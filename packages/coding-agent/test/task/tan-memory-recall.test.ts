/**
 * `/tan` inherits the parent's conversation for context, not as new memory.
 * The clone sends the parent's recalled prompt unchanged and retains only
 * the work added to its own transcript, also once it reopens from its newest
 * compaction; a copy of the clone, whose boundary names the clone, retains it all.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { hindsightBackend } from "@oh-my-pi/pi-coding-agent/hindsight/backend";
import { persistRetainedThrough } from "@oh-my-pi/pi-coding-agent/hindsight/retain-entry";
import { mnemopiBackend } from "@oh-my-pi/pi-coding-agent/mnemopi/backend";
import { getMnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TAN_FORK_BOUNDARY_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { mockSessionStream, openMockSession, runTanJob } from "../helpers/Ucodingagen10";
import {
	assistantMessage,
	entryIdOf,
	FakeBank,
	Process,
	retainScope,
	sessionFileOf,
	startClock,
	stopClock,
} from "../hindsight-retain-harness";

const MEMORY = "The deploy host is alpha-7.";

afterEach(() => {
	vi.restoreAllMocks();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	stopClock();
});

/** The texts of the user turn `question`: the question and its reply. */
function turnTexts(question: string): string[] {
	return [question, `reply to ${question}`];
}

function appendTurn(manager: SessionManager, question: string): void {
	manager.appendMessage({ role: "user", content: question, timestamp: Date.now() });
	manager.appendMessage(assistantMessage([{ type: "text", text: `reply to ${question}` }], "stop"));
}

/**
 * A parent of four turns, retained through its third to the scope a {@link Process} retains to, and a `/tan` fork of
 * it as the `/tan` command writes one (the parent's entries, then a boundary naming the fork), with two turns of its
 * own. `padding` characters lengthen each of the parent's first two questions. The fork is stored and open.
 */
async function tanFork(dir: TempDir, padding = 0): Promise<SessionManager> {
	const sessions = dir.join("sessions");
	const parent = SessionManager.create(dir.path(), sessions);
	appendTurn(parent, `parent question one ${"p".repeat(padding)}`);
	appendTurn(parent, `parent question two ${"p".repeat(padding)}`);
	appendTurn(parent, "parent question three");
	persistRetainedThrough(parent, retainScope(), entryIdOf(parent, "reply to parent question three"));
	appendTurn(parent, "parent question four");
	await parent.ensureOnDisk();
	await parent.flush();
	const parentFile = sessionFileOf(parent);
	await parent.close();
	const fork = await SessionManager.forkFrom(parentFile, dir.path(), sessions, undefined, {
		trigger: "tan",
		suppressBreadcrumb: true,
	});
	fork.appendCustomEntry(TAN_FORK_BOUNDARY_CUSTOM_TYPE, fork.getSessionId());
	appendTurn(fork, "fork question one");
	appendTurn(fork, "fork question two");
	await fork.ensureOnDisk();
	await fork.flush();
	return fork;
}

function createParent(dir: TempDir, auth: AuthStorage, settings: Settings) {
	return openMockSession(dir, auth, {
		settings,
		sessionManager: SessionManager.create(dir.path(), dir.join("parent")),
	});
}

async function runTan(parent: AgentSession, work: string, onClone: () => Promise<void>) {
	const realCreate = sdk.createAgentSession;
	vi.spyOn(sdk, "createAgentSession").mockImplementation(async options => {
		const created = await realCreate(options);
		await onClone();
		return created;
	});
	await runTanJob(parent, work);
}

it("sends the parent's recalled system prompt unchanged from a /tan clone", async () => {
	using dir = TempDir.createSync("@omp-tan-memory-recall-");
	const auth = await AuthStorage.create(dir.join("auth.db"));
	auth.keys.setRuntime("muse-code", "test-key");
	const systemPrompts: string[][] = [];
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network is disabled in this test"));
	mockSessionStream("alpha-7", (_model, context) => {
		systemPrompts.push([...(context.systemPrompt ?? [])]);
	});
	// Sessions start Mnemopi in the background: [parent, clone] settle as each start finishes.
	const mnemopiStarts = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	const realStart = mnemopiBackend.start;
	const pendingStarts = [...mnemopiStarts];
	vi.spyOn(mnemopiBackend, "start").mockImplementation(async options => {
		await realStart.call(mnemopiBackend, options);
		pendingStarts.shift()?.resolve();
	});
	const settings = Settings.isolated({
		"async.enabled": true,
		"marketplace.autoUpdate": "off",
		"compaction.enabled": false,
		"task.enableLsp": false,
		"memory.backend": "mnemopi",
		"mnemopi.scoping": "global",
		"mnemopi.dbPath": dir.join("mnemopi.db"),
		"mnemopi.noEmbeddings": true,
		"mnemopi.llmMode": "none",
		"mnemopi.autoRetain": false,
		"mnemopi.recallRelevance": "off",
	});
	try {
		const parent = await createParent(dir, auth, settings);
		try {
			await mnemopiStarts[0]!.promise;
			await getMnemopiSessionState(parent)!.rememberScoped(MEMORY);
			await parent.prompt("Where is the deploy host?");
			await parent.prompt("And which host serves staging?");
			const parentPrompt = systemPrompts.at(-1)!;
			expect(parentPrompt.join("\n").split(MEMORY)).toHaveLength(2);

			const requestsBeforeClone = systemPrompts.length;
			await runTan(parent, "Check the deploy host", () => mnemopiStarts[1]!.promise);
			const clonePrompt = systemPrompts[requestsBeforeClone];
			expect(clonePrompt).toEqual(parentPrompt);
		} finally {
			await parent.dispose();
		}
	} finally {
		auth.close();
	}
});

it("retains only new /tan turns in a separate Hindsight document", async () => {
	using dir = TempDir.createSync("@omp-tan-hindsight-retain-");
	const auth = await AuthStorage.create(dir.join("auth.db"));
	auth.keys.setRuntime("muse-code", "test-key");
	const apiUrl = "http://hindsight.test";
	const documents = new Map<string, string>();
	const parentRetained = Promise.withResolvers<void>();
	const forkRetained = Promise.withResolvers<void>();
	const captureRetain = async (input: string | URL | Request, init?: RequestInit | BunFetchRequestInit) => {
		const url = String(input);
		if (!url.startsWith(`${apiUrl}/`)) throw new Error(`Unexpected request: ${url}`);
		if (url.endsWith("/memories") && init?.method === "POST") {
			const { items }: { items: { document_id: string; content: string }[] } = JSON.parse(String(init.body));
			for (const item of items) {
				documents.set(item.document_id, item.content);
				(item.document_id.includes(":tan:") ? forkRetained : parentRetained).resolve();
			}
		}
		return Response.json({});
	};
	const fetchMock = Object.assign(captureRetain, { preconnect: globalThis.fetch.preconnect });
	vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
	let reply = "The parent deploy host is alpha-7.";
	mockSessionStream(() => reply);
	const parentStarted = Promise.withResolvers<void>();
	const cloneStarted = Promise.withResolvers<void>();
	const realStart = hindsightBackend.start;
	vi.spyOn(hindsightBackend, "start").mockImplementation(async options => {
		await realStart.call(hindsightBackend, options);
		(options.session.sessionId.includes(":tan:") ? cloneStarted : parentStarted).resolve();
	});
	const settings = Settings.isolated({
		"async.enabled": true,
		"marketplace.autoUpdate": "off",
		"compaction.enabled": false,
		"task.enableLsp": false,
		"memory.backend": "hindsight",
		"hindsight.apiUrl": apiUrl,
		"hindsight.autoRecall": false,
		"hindsight.mentalModelsEnabled": false,
		"hindsight.retainEveryNTurns": 1,
	});
	try {
		const parent = await createParent(dir, auth, settings);
		try {
			await parentStarted.promise;
			await parent.prompt("Parent transcript: the deploy host is alpha-7.");
			await parentRetained.promise;
			const parentDocument = documents.get(parent.sessionId);
			expect(parentDocument).toContain("the deploy host is alpha-7");
			expect(parentDocument).toContain("The parent deploy host is alpha-7.");
			reply = "Staging deploys from beta-2.";

			await runTan(parent, "Tan transcript: inspect staging.", () => cloneStarted.promise);
			await forkRetained.promise;
			const forkDocument = [...documents].find(([id]) => id.startsWith(`${parent.sessionId}:tan:`))?.[1];
			expect(forkDocument).toContain("inspect staging");
			expect(forkDocument).toContain("Staging deploys from beta-2.");
			expect(forkDocument).not.toContain("the deploy host is alpha-7");
			expect(forkDocument).not.toContain("The parent deploy host is alpha-7.");
			expect(documents.get(parent.sessionId)).toBe(parentDocument);
		} finally {
			await parent.dispose();
		}
	} finally {
		auth.close();
	}
});

it.each(["last-turn", "append", "full-session"] as const)(
	"retains only a compacted /tan fork's own turns once it reopens from its newest compaction, and recalls with the copied transcript (%s)",
	async retainMode => {
		startClock();
		using dir = TempDir.createSync("@omp-tan-partial-retain-");
		// The two long parent questions make the fork long enough, over 1 MiB, that a resume reads it from its newest
		// compaction on.
		const fork = await tanFork(dir, 600_000);
		fork.appendCompaction("fork summary", undefined, entryIdOf(fork, "fork question two"), 100);
		await fork.flush();
		const file = sessionFileOf(fork);
		await fork.close();
		const reopened = await SessionManager.open(file, dir.join("sessions"));
		const bank = new FakeBank();
		// A window of four turns reaches past the fork's three into the copied transcript, unless the retain cuts there.
		const omp = new Process(reopened, bank, {
			retainMode,
			retainEveryNTurns: 4,
			retainOverlapTurns: 0,
			autoRecall: true,
			recallContextTurns: 4,
			recallMaxQueryChars: 100_000,
		});
		try {
			expect(reopened.isHistoryLoaded()).toBe(false);
			await omp.state.beforeAgentStartPrompt("fork question three");
			omp.userTurn("fork question three");
			await omp.enqueue();

			expect(bank.recallRequests.map(request => request.query).join("\n")).toContain("parent question four");
			// Cut to 40 characters: a failure prints none of the long questions whole.
			expect(bank.sent().map(texts => texts.map(text => text.slice(0, 40)))).toEqual([
				[...turnTexts("fork question one"), ...turnTexts("fork question two"), ...turnTexts("fork question three")],
			]);
		} finally {
			await omp.exit();
		}
	},
);

it("retains the copied transcript from a copy of a /tan fork, whose boundary names the fork", async () => {
	startClock();
	using dir = TempDir.createSync("@omp-tan-copy-retain-");
	const fork = await tanFork(dir);
	const forkFile = sessionFileOf(fork);
	await fork.close();
	const copy = await SessionManager.forkFrom(forkFile, dir.path(), dir.join("sessions"), undefined, {
		suppressBreadcrumb: true,
	});
	const bank = new FakeBank();
	const omp = new Process(copy, bank, { retainMode: "last-turn", retainEveryNTurns: 4, retainOverlapTurns: 0 });
	try {
		omp.userTurn("copy question three");
		await omp.enqueue();

		expect(bank.sent()).toEqual([
			[
				...turnTexts("parent question four"),
				...turnTexts("fork question one"),
				...turnTexts("fork question two"),
				...turnTexts("copy question three"),
			],
		]);
	} finally {
		await omp.exit();
	}
});
