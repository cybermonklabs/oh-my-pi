/**
 * Rows (INFRA-3570 rule 8): a compaction pass commits only on the branch it read.
 *
 * `/compact`, `/handoff` and an automatic (idle) pass build their summary or document from the branch the session
 * runs, A's root turn, a kept turn and A's later turn, then wait for the side provider: it holds the first request at
 * a gate. While it waits:
 * - `none`: nothing happens (control): the pass commits on its branch;
 * - `append`: a turn is appended to the same branch (control; a live turn during a handoff writes so): the pass still
 *   commits, and keeps that turn;
 * - `clean`: a `/tree` move back from A's later turn commits and installs the branch it lands on;
 * - `stale`: the same move commits and its install fails.
 * After a move the pass appends nothing and tells the user why (the error a terminal shows as "Compaction failed: …"
 * or "Handoff failed: …", or the automatic pass's end event); no compaction on the branch the session runs names a
 * kept entry off that branch, and the context holds none of A's later turn.
 *
 * The last rows: an automatic pass that meets a snapcompact archive over the threshold rebuilds it, and the rebuilt
 * entry keeps the stale archive's kept entry. A `/tree` move that lands while the archive renders leaves the rebuild
 * undone.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import "@oh-my-pi/pi-coding-agent/sdk";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import {
	A_LATER,
	A_ROOT,
	B_TEXT,
	bounded,
	gate,
	marksIn,
	outcomeOf,
	writeJournal,
} from "../helpers/transition-journals";

const KEPT_TURN = "a second turn on the kept branch";
/** A's root turn is long, so its summary shrinks the context: an automatic pass commits only a compaction that does. */
const ROOT_TURN = `${A_ROOT} ${"an early request with a long body. ".repeat(1500)}`;
const INSTALL_FAILURE = "cannot install the landed branch";
/** What the user is told when the pass refuses, by pass. */
const MOVED = {
	compact:
		"failed: The session moved to another branch while the compaction ran, so nothing was compacted. Run /compact again to compact this branch.",
	handoff:
		"failed: The session moved to another branch while the handoff document was generated, so nothing was handed off. Run /handoff again to hand off this branch.",
	auto: "Auto-compaction failed: the session moved to another branch while the compaction ran, so nothing was compacted",
} as const;

type Pass = keyof typeof MOVED;
type Kind = "none" | "append" | "clean" | "stale";

function isCompaction(entry: SessionEntry): entry is CompactionEntry {
	return entry.type === "compaction";
}

/** The compactions on the branch the session runs that keep an entry off that branch. */
function keptOffBranch(sessionManager: SessionManager): string[] {
	const branch = sessionManager.getBranch();
	const ids = new Set(branch.map(entry => entry.id));
	return branch
		.filter(isCompaction)
		.filter(entry => entry.firstKeptEntryId !== "" && !ids.has(entry.firstKeptEntryId))
		.map(entry => entry.id);
}

function entryOf(session: AgentSession, text: string): string {
	const entry = session.sessionManager
		.getEntries()
		.find(candidate => candidate.type === "message" && JSON.stringify(candidate.message).includes(text));
	if (!entry) throw new Error(`Expected the turn ${text}`);
	return entry.id;
}

describe("rows: a compaction pass commits only on the branch it read", () => {
	let sharedDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const openSessions: AgentSession[] = [];
	const openManagers: SessionManager[] = [];

	beforeAll(async () => {
		sharedDir = TempDir.createSync("@omp-row-compaction-branch-commit-");
		authStorage = await AuthStorage.create(path.join(sharedDir.path(), "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(sharedDir.path(), "models.yml"));
	});

	afterAll(() => {
		authStorage.close();
		sharedDir.removeSync();
	});

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const session of openSessions.splice(0)) await session.dispose();
		for (const manager of openManagers.splice(0)) await manager.close();
		await AgentLifecycleManager.global().dispose();
	});

	it.each(
		(["compact", "handoff", "auto"] as const).flatMap(pass =>
			(["none", "append", "clean", "stale"] as const).map(kind => ({ pass, kind })),
		),
	)("$pass whose request waits while $kind lands", async ({ pass, kind }: { pass: Pass; kind: Kind }) => {
		using tempDir = TempDir.createSync("@omp-row-compaction-branch-commit-");
		const a = await writeJournal(tempDir.join("a"), tempDir.path(), [ROOT_TURN, KEPT_TURN, A_LATER]);
		const sessionManager = await SessionManager.open(a, path.dirname(a), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		openManagers.push(sessionManager);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected the bundled claude-sonnet-4-5 model");
		const hold = gate();
		let held = false;
		const side = createMockModel({
			handler: async context => {
				const sent = marksIn(context.messages);
				if (!held) {
					held = true;
					await hold.pass();
				}
				return { content: [`## Goal\nSynthetic ${pass} output; the request carried ${sent.join(" ")}`] };
			},
		});
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				convertToLlm,
				streamFn: createMockModel({ handler: { content: ["done"] } }).stream,
			}),
			sessionManager,
			sideStreamFn: side.stream,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.autoContinue": false,
				"compaction.asyncEnabled": false,
				"compaction.keepRecentTokens": 1,
				"compaction.methodOrder": ["soft"],
				"retry.enabled": false,
				"todo.enabled": false,
			}),
			modelRegistry,
		});
		openSessions.push(session);
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		const autoEnds: Array<string | undefined> = [];
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") autoEnds.push(event.errorMessage);
		});
		const before = new Set(sessionManager.getEntries().map(entry => entry.id));

		const outcome = outcomeOf(
			pass === "compact" ? session.compact() : pass === "handoff" ? session.handoff() : session.runIdleCompaction(),
		);
		const reached = await Promise.race([hold.reached.then(() => true), outcome.then(() => false)]);
		let moved: string | undefined;
		if (kind === "append") {
			sessionManager.appendMessage({
				role: "user",
				content: "a turn written while the pass waited",
				timestamp: Date.now(),
			});
		} else if (kind !== "none") {
			const install =
				kind === "stale"
					? spyOn(session, "replaceMessagesFromSessionContext").mockImplementation(() => {
							throw new Error(INSTALL_FAILURE);
						})
					: undefined;
			// A move that waited for the pass would never land while the gate holds it: bounded, real time.
			moved = (await bounded(outcomeOf(session.navigateTree(entryOf(session, A_LATER))), 5_000)).slice(0, 4);
			install?.mockRestore();
		}
		hold.open();
		const result = await outcome;
		await sessionManager.flush();

		const branchIds = new Set(sessionManager.getBranch().map(entry => entry.id));
		const appended = sessionManager
			.getEntries()
			.filter(isCompaction)
			.filter(entry => !before.has(entry.id))
			.map(entry => ({
				onBranch: branchIds.has(entry.id),
				firstKeptOnBranch: branchIds.has(entry.firstKeptEntryId),
			}));
		const seen = {
			reached,
			moved,
			appended,
			keptOffBranch: keptOffBranch(sessionManager),
			laterInContext: marksIn(sessionManager.buildSessionContext().messages).includes(A_LATER),
			// The cause the user is told: the pass's rejection, or the automatic pass's end event.
			told: pass === "auto" ? autoEnds.at(-1) : result.startsWith("failed:") ? result : undefined,
		};
		console.log(`ROW ${JSON.stringify({ pass, kind, result: result.slice(0, 160), autoEnds, ...seen })}`);

		if (kind === "none" || kind === "append") {
			// The branch the pass read is the session's at its commit: it commits there.
			expect(seen).toEqual({
				reached: true,
				moved: undefined,
				appended: [{ onBranch: true, firstKeptOnBranch: true }],
				keptOffBranch: [],
				laterInContext: true,
				told: undefined,
			});
		} else {
			// The session moved back to A's root branch while the pass waited: it appends nothing, and says why.
			expect(seen).toEqual({
				reached: true,
				moved: "ran:",
				appended: [],
				keptOffBranch: [],
				laterInContext: false,
				told: MOVED[pass],
			});
		}
	});
});

describe("rows: the snapcompact frame rescue of an automatic pass keeps no entry off the branch", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let tempDir: TempDir | undefined;
	let session: AgentSession | undefined;

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => {
		authStorage.close();
	});

	afterEach(async () => {
		try {
			await session?.dispose();
		} finally {
			await tempDir?.remove();
			vi.restoreAllMocks();
		}
	});

	function archive(frameCount: number): Record<string, unknown> {
		return {
			snapcompact: {
				frames: Array.from({ length: frameCount }, (_, i) => ({
					data: btoa(`stale-frame-${i}`),
					mimeType: "image/png",
					cols: 4,
					rows: 2,
					chars: 8,
				})),
				text: `HEAD sentinel. ${"Archived history line. ".repeat(200)}TAIL sentinel.`,
				totalChars: 4600,
				truncatedChars: 0,
			},
		};
	}

	function assistant(text: string, input: number) {
		return {
			role: "assistant" as const,
			content: [{ type: "text" as const, text }],
			api: "anthropic-messages" as const,
			provider: "anthropic" as const,
			model: "claude-sonnet-4-5",
			stopReason: "stop" as const,
			usage: {
				input,
				output: 1000,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: input + 1000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		};
	}

	it.each(["none", "clean"] as const)("a /tree move (%s) while the rebuilt archive renders", async kind => {
		tempDir = TempDir.createSync("@omp-row-compaction-branch-rescue-");
		const sessionManager = SessionManager.inMemory(tempDir.path());
		// The branch a move lands on: B's turn and its reply, under a root of their own.
		sessionManager.appendMessage({ role: "user", content: B_TEXT, timestamp: Date.now() });
		const otherReply = sessionManager.appendMessage(assistant("B's reply", 1000));
		sessionManager.resetLeaf();
		// The branch the session runs: one turn, then a snapcompact archive billed past the threshold as its last entry.
		const keptEntryId = sessionManager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		const staleId = sessionManager.appendCompaction(
			"Archived history onto stale snapcompact frames.",
			"stale snapcompact archive",
			keptEntryId,
			150_000,
			{ details: { readFiles: [], modifiedFiles: [] }, preserveData: archive(16) },
		);
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected the bundled claude-sonnet-4-5 model");
		const live = new AgentSession({
			agent: new Agent({
				initialState: {
					model: { ...bundled, contextWindow: 200_000, maxTokens: 64_000 },
					systemPrompt: ["Test"],
					tools: [],
					messages: [],
				},
			}),
			sessionManager,
			settings: Settings.isolated({
				"compaction.autoContinue": true,
				"compaction.methodOrder": ["snapcompact", "soft"],
				"compaction.thresholdTokens": 60_000,
			}),
			modelRegistry,
		});
		session = live;
		vi.spyOn(live.agent, "prompt").mockResolvedValue(undefined as never);
		vi.spyOn(live.agent, "continue").mockResolvedValue();
		// Over the band until a rebuilt archive is on the branch the session runs, then well under.
		vi.spyOn(live, "getContextUsage").mockImplementation(() =>
			sessionManager.getBranch().some(entry => isCompaction(entry) && entry.id !== staleId)
				? { tokens: 30_000, contextWindow: 200_000, percent: 15 }
				: { tokens: 190_000, contextWindow: 200_000, percent: 95 },
		);
		vi.spyOn(live, "shake").mockResolvedValue({
			mode: "elide",
			toolResultsDropped: 0,
			blocksDropped: 0,
			tokensFreed: 0,
		});
		let moved: string | undefined;
		const rebuild = vi.spyOn(snapcompact, "compact").mockImplementation(async () => {
			if (kind === "clean") moved = (await bounded(outcomeOf(live.navigateTree(otherReply)), 5_000)).slice(0, 4);
			return {
				summary: "Rebuilt archive at a smaller frame budget.",
				shortSummary: "rebuilt snapcompact archive",
				firstKeptEntryId: keptEntryId,
				tokensBefore: 150_000,
				details: { readFiles: [], modifiedFiles: [] },
				preserveData: archive(4),
			};
		});
		const ended = Promise.withResolvers<void>();
		live.subscribe(event => {
			if (event.type === "auto_compaction_end") ended.resolve();
		});
		live.agent.emitExternalEvent({ type: "agent_end", messages: [assistant("Done.", 190_000)] });
		await bounded(
			ended.promise.then(() => "ended"),
			20_000,
		);
		await live.waitForIdle();

		const branchIds = new Set(sessionManager.getBranch().map(entry => entry.id));
		const rebuilt = sessionManager
			.getEntries()
			.filter(isCompaction)
			.filter(entry => entry.id !== staleId);
		const seen = {
			rebuildRan: rebuild.mock.calls.length > 0,
			moved,
			rebuiltOnBranch: rebuilt.filter(entry => branchIds.has(entry.id)).length,
			keptOffBranch: keptOffBranch(sessionManager),
		};
		console.log(`ROW ${JSON.stringify({ kind, ...seen })}`);
		expect(seen).toEqual(
			kind === "none"
				? { rebuildRan: true, moved: undefined, rebuiltOnBranch: 1, keptOffBranch: [] }
				: { rebuildRan: true, moved: "ran:", rebuiltOnBranch: 0, keptOffBranch: [] },
		);
	});
});
