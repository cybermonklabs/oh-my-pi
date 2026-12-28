/**
 * The session's run-only reader (`getLastAssistantMessage({ runsOnly: true })`) skips every reply from outside the
 * agent's runs, also once the session has handed those replies back as copies. A task's outcome and a cancelled
 * drive's salvage read it, so an outside reply it returned would stand as a run's answer.
 *
 * Each row gives a journaled session a run's reply, emits two replies from outside the agent's runs after it (as an
 * extension's `message_end` does), and reads both ways: the reader without the option returns an outside reply, so
 * the outside replies are in the context; the run-only reader returns the run's reply, so the filter is what skips
 * them and a reader that returned nothing would fail too. Then the session replaces its context: a reload reads it
 * back from the session file, a model-context rebuild drops a failed reply and carries the message before it as a
 * copy, or hands a cut-off reply out as a copy, and a new session resumes the journal. None of those keeps the reply
 * objects the session saw at `message_end`, so a set of those objects stopped skipping the replies there; the stamp
 * stored with each reply (`ReplyOutsideRuns`) is in every copy.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";

/** The text of the run's reply the journal ends with: what the run-only reader must keep returning. */
const RUN_REPLY = "RUN_REPLY the agent's own run gave";
/** The texts of the two replies from outside the agent's runs, oldest first. */
const FIRST_OUTSIDE = "FIRST_OUTSIDE reply from outside the agent's runs";
const LAST_OUTSIDE = "LAST_OUTSIDE reply from outside the agent's runs";

function textOf(message: AssistantMessage | undefined): string {
	const content = message?.content;
	if (!Array.isArray(content)) return "";
	return content.map(block => (block.type === "text" ? block.text : "")).join("");
}

describe("the run-only reader skips replies from outside the agent's runs", () => {
	let sharedDir: TempDir;
	let authStorage: AuthStorage;
	let tempDir: TempDir;
	const openSessions: AgentSession[] = [];
	const openManagers: SessionManager[] = [];
	let replies = 0;

	beforeAll(async () => {
		sharedDir = TempDir.createSync("@omp-run-only-reader-shared-");
		authStorage = await AuthStorage.create(path.join(sharedDir.path(), "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
	});

	afterAll(() => {
		authStorage.close();
		sharedDir.removeSync();
	});

	beforeEach(() => {
		tempDir = TempDir.createSync("@omp-run-only-reader-");
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});

	afterEach(async () => {
		for (const session of openSessions.splice(0)) await session.dispose();
		for (const manager of openManagers.splice(0)) await manager.close();
		await AgentLifecycleManager.global().dispose();
		tempDir.removeSync();
	});

	/** A reply with its own timestamp: two replies never share the key the journal tells replies apart by. */
	function reply(text: string, fields?: Partial<AssistantMessage>): AssistantMessage {
		return { ...createAssistantMessage(text), timestamp: Date.now() + ++replies, ...fields };
	}

	/** A journal of one user turn. */
	async function writeJournal(): Promise<string> {
		const dir = tempDir.join("journal");
		fs.mkdirSync(dir, { recursive: true });
		const manager = SessionManager.create(tempDir.path(), dir, new FileSessionStorage());
		await manager.ensureOnDisk();
		manager.appendSessionInit({ systemPrompt: ["binding prompt"], task: "binding task", tools: ["read"] });
		manager.appendMessage({ role: "user", content: "the task", timestamp: Date.now() });
		await manager.flush();
		const file = manager.getSessionFile();
		await manager.close();
		if (!file) throw new Error("Expected the journal's file");
		return file;
	}

	/** The agent's real session on `file`, built as `omp --resume` builds one. */
	async function open(file: string): Promise<AgentSession> {
		const sessionManager = await SessionManager.open(file, path.dirname(file), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		openManagers.push(sessionManager);
		const { session } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		openSessions.push(session);
		return session;
	}

	/**
	 * Gives the session the reply of a run of its own, stored as a run's reply is, then emits the two outside replies,
	 * the last with `last`'s fields, and waits until the journal holds them.
	 */
	async function addReplies(session: AgentSession, last: Partial<AssistantMessage>): Promise<void> {
		const model = session.model;
		if (!model) throw new Error("Expected the session's model");
		const route = { api: model.api, provider: model.provider, model: model.id };
		const runReply = reply(RUN_REPLY, route);
		session.agent.appendMessage(runReply);
		session.sessionManager.appendMessage(runReply);
		for (const message of [reply(FIRST_OUTSIDE, route), reply(LAST_OUTSIDE, { ...route, ...last })]) {
			session.agent.emitExternalEvent({ type: "message_end", message });
		}
		await session.settleInFlightMessagePersistence();
		await session.sessionManager.flush();
	}

	/** What the session's reader answers without the option and with it. */
	function reads(session: AgentSession) {
		return {
			anyReply: textOf(session.getLastAssistantMessage()),
			runsOnly: textOf(session.getLastAssistantMessage({ runsOnly: true })),
		};
	}

	it("after a reload reads the context back from the session file", async () => {
		const session = await open(await writeJournal());
		await addReplies(session, { stopReason: "stop" });
		expect(reads(session)).toEqual({ anyReply: LAST_OUTSIDE, runsOnly: RUN_REPLY });

		await session.reload();

		expect(reads(session)).toEqual({ anyReply: LAST_OUTSIDE, runsOnly: RUN_REPLY });
	}, 30_000);

	it("after a model-context rebuild drops a failed outside reply and copies the one before it", async () => {
		const session = await open(await writeJournal());
		await addReplies(session, { stopReason: "error", errorMessage: "outside failure" });
		expect(reads(session)).toEqual({ anyReply: LAST_OUTSIDE, runsOnly: RUN_REPLY });

		session.replaceMessagesFromSessionContext(session.buildDisplaySessionContext().messages);

		// The rebuild leaves the failed reply out: the newest reply is the copy carrying it.
		expect(reads(session)).toEqual({ anyReply: FIRST_OUTSIDE, runsOnly: RUN_REPLY });
	}, 30_000);

	it("after a model-context rebuild hands a cut-off outside reply out as a copy", async () => {
		const session = await open(await writeJournal());
		await addReplies(session, { stopReason: "length" });
		expect(reads(session)).toEqual({ anyReply: LAST_OUTSIDE, runsOnly: RUN_REPLY });

		session.replaceMessagesFromSessionContext(session.buildDisplaySessionContext().messages);

		expect(reads(session)).toEqual({ anyReply: LAST_OUTSIDE, runsOnly: RUN_REPLY });
	}, 30_000);

	it("in a new session that resumes the journal", async () => {
		const file = await writeJournal();
		const first = await open(file);
		await addReplies(first, { stopReason: "stop" });
		expect(reads(first)).toEqual({ anyReply: LAST_OUTSIDE, runsOnly: RUN_REPLY });
		await first.dispose();
		openSessions.splice(openSessions.indexOf(first), 1);
		for (const manager of openManagers.splice(0)) await manager.close();

		const second = await open(file);

		expect(reads(second)).toEqual({ anyReply: LAST_OUTSIDE, runsOnly: RUN_REPLY });
	}, 30_000);
});
