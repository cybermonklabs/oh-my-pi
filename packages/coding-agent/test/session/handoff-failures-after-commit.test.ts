/**
 * A handoff commits when its compaction is published. The entry, the eval snapshot after it and the context the agent
 * then takes are made in one atomic batch of the journal first: a failure up to the publish rejects, and the session,
 * its journal and its conversation are as they were. A step after it that fails does not undo the handoff: it
 * resolves, and the failure is reported once, to the caller's FailuresAfterCommit when it passed one, else as an
 * `error` notice.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { defaultConvertToLlm } from "@oh-my-pi/pi-agent-core/compaction";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	FailuresAfterCommit,
	failureAfterCommitMessage,
} from "@oh-my-pi/pi-coding-agent/session/failures-after-commit";
import { SessionHandoff } from "@oh-my-pi/pi-coding-agent/session/session-handoff";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { outcomeOf } from "../helpers/transition-journals";

const DOCUMENT_MARK = "HANDOFF-DOCUMENT-MARK";
const BEFORE_APPEND_FAILURE = "BEFORE-APPEND-FAILURE";
const BUILD_FAILURE = "BUILD-FAILURE";
const INSTALL_FAILURE = "INSTALL-FAILURE";

describe("AgentSession handoff: the publish of its compaction is the commit", () => {
	let tempDir: TempDir;
	let sessionManager: SessionManager;
	let session: AgentSession;
	/** The session's `error` notices. */
	let errors: string[];

	beforeEach(async () => {
		tempDir = TempDir.createSync("@omp-handoff-commit-");
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected the bundled claude-sonnet-4-5 model");
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm: defaultConvertToLlm,
		});
		session = new AgentSession({
			agent,
			sessionManager,
			// The newest turn is kept and the one before it is handed off.
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.autoContinue": false,
				"compaction.asyncEnabled": false,
				"compaction.keepRecentTokens": 1,
			}),
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
		});
		errors = [];
		session.subscribe((event: AgentSessionEvent) => {
			if (event.type === "notice" && event.level === "error") errors.push(event.message);
		});
		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "seed" }],
			timestamp: Date.now() - 2,
		});
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "seed response" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			usage: {
				input: 16,
				output: 8,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 24,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now() - 1,
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session.dispose();
		tempDir.removeSync();
	});

	/** The handoff document comes from a stub; `generation` fails it instead when it is an error. */
	function stubGeneration(generation?: Error): void {
		vi.spyOn(SessionHandoff.prototype, "generateDocument").mockImplementation(async () => {
			if (generation) throw generation;
			return { document: `## Goal\n${DOCUMENT_MARK}` };
		});
	}

	/** The first install of a conversation after the compaction's append throws; every other install runs. */
	function failFirstInstallAfterAppend(): void {
		const leafBefore = sessionManager.getLeafId();
		const replace = session.replaceMessagesFromSessionContext.bind(session);
		let failed = false;
		vi.spyOn(session, "replaceMessagesFromSessionContext").mockImplementation(messages => {
			if (!failed && sessionManager.getLeafId() !== leafBefore) {
				failed = true;
				throw new Error(INSTALL_FAILURE);
			}
			replace(messages);
		});
	}

	/** Every install of a conversation after the compaction was staged throws. */
	function failEveryInstallAfterAppend(): void {
		const leafBefore = sessionManager.getLeafId();
		const replace = session.replaceMessagesFromSessionContext.bind(session);
		vi.spyOn(session, "replaceMessagesFromSessionContext").mockImplementation(messages => {
			if (sessionManager.getLeafId() !== leafBefore) throw new Error(INSTALL_FAILURE);
			replace(messages);
		});
	}

	/** What the session holds: its id, file, leaf, entries and the agent's conversation. */
	function sessionState() {
		return {
			id: session.sessionId,
			file: session.sessionFile,
			leaf: sessionManager.getLeafId(),
			entries: sessionManager.getEntries().map(entry => entry.type),
			messages: JSON.stringify(session.messages),
		};
	}

	/** The journal on disk; a journal not written yet holds nothing. */
	async function journalText(): Promise<string> {
		await sessionManager.flush();
		const file = session.sessionFile;
		if (!file) throw new Error("Expected a persisted session");
		const journal = Bun.file(file);
		return (await journal.exists()) ? journal.text() : "";
	}

	it("rejects a failure before the append, and the session, journal and conversation are as they were", async () => {
		stubGeneration(new Error(BEFORE_APPEND_FAILURE));
		const before = sessionState();

		const outcome = await session.handoff().then(
			() => "resolved",
			(error: Error) => `rejected: ${error.message}`,
		);

		expect(outcome).toBe(`rejected: ${BEFORE_APPEND_FAILURE}`);
		expect(sessionState()).toEqual(before);
		expect(await journalText()).not.toContain(DOCUMENT_MARK);
		expect(errors).toEqual([]);
	});

	it("rejects a context build that fails before the publish: the staged compaction is gone and nothing changed", async () => {
		stubGeneration();
		const leafBefore = sessionManager.getLeafId();
		const build = session.buildDisplaySessionContext.bind(session);
		const builds = vi.spyOn(session, "buildDisplaySessionContext").mockImplementation((model, options) => {
			if (sessionManager.getLeafId() !== leafBefore) throw new Error(BUILD_FAILURE);
			return build(model, options);
		});
		const before = sessionState();

		const outcome = await session.handoff().then(
			() => "resolved",
			(error: Error) => `rejected: ${error.message}`,
		);

		expect(outcome).toBe(`rejected: ${BUILD_FAILURE}`);
		expect(sessionState()).toEqual(before);
		expect(await journalText()).not.toContain(DOCUMENT_MARK);
		expect(errors).toEqual([]);
		// The session was left able to hand off: the same handoff commits once the build works.
		builds.mockRestore();
		const retried = await session.handoff();
		expect(retried?.document).toContain(DOCUMENT_MARK);
		expect(await journalText()).toContain(DOCUMENT_MARK);
	});

	it("resolves after an install that fails past the append, installs it once more, and reports it once as a notice", async () => {
		stubGeneration();
		failFirstInstallAfterAppend();
		const id = session.sessionId;

		const result = await session.handoff();

		expect(result?.document).toContain(DOCUMENT_MARK);
		expect(session.sessionId).toBe(id);
		expect(await journalText()).toContain(DOCUMENT_MARK);
		// The agent agrees with the manager: the retried install put the handed-off conversation in place.
		expect(JSON.stringify(session.messages)).toContain(DOCUMENT_MARK);
		expect(errors).toEqual([
			failureAfterCommitMessage("Handed off the session", "handoff", new Error(INSTALL_FAILURE)),
		]);
	});

	it("records the failure in the caller's FailuresAfterCommit, and emits no notice for it", async () => {
		stubGeneration();
		failFirstInstallAfterAppend();
		const failuresAfterCommit = new FailuresAfterCommit();

		const result = await session.handoff(undefined, { failuresAfterCommit });

		expect(result?.document).toContain(DOCUMENT_MARK);
		expect(failuresAfterCommit.messages).toEqual([
			failureAfterCommitMessage("Handed off the session", "handoff", new Error(INSTALL_FAILURE)),
		]);
		expect(errors).toEqual([]);
	});

	it("reports an install that fails every time once, and the agent still takes the conversation the journal holds", async () => {
		stubGeneration();
		failEveryInstallAfterAppend();
		const failuresAfterCommit = new FailuresAfterCommit();

		const result = await session.handoff(undefined, { failuresAfterCommit });

		expect(result?.document).toContain(DOCUMENT_MARK);
		// The journal holds the handoff: a resume or reload reads it.
		expect(await journalText()).toContain(DOCUMENT_MARK);
		// The agent agrees with it: it took the built conversation without the install that kept failing.
		expect(JSON.stringify(session.messages)).toContain(DOCUMENT_MARK);
		// One report for the install, however often it was tried.
		expect(failuresAfterCommit.messages).toEqual([
			failureAfterCommitMessage("Handed off the session", "handoff", new Error(INSTALL_FAILURE)),
		]);
		expect(errors).toEqual([]);
	});

	it("refuses a send when a committed handoff fails to install, then sends the saved handoff", async () => {
		stubGeneration();
		const leafBefore = sessionManager.getLeafId();
		const replace = session.agent.replaceMessages.bind(session.agent);
		const fault = vi.spyOn(session.agent, "replaceMessages").mockImplementation(messages => {
			if (sessionManager.getLeafId() !== leafBefore) throw new Error(INSTALL_FAILURE);
			replace(messages);
		});
		const failuresAfterCommit = new FailuresAfterCommit();

		const result = await session.handoff(undefined, { failuresAfterCommit });
		const matchedAfterHandoff = session.contextMatchesJournal;
		const mock = createMockModel({ handler: { content: ["done"] } });
		session.agent.streamFn = mock.stream;
		const refusal = await outcomeOf(session.prompt("Send while the handoff cannot be installed"));
		const callsWhileFaulted = mock.calls.length;
		fault.mockRestore();
		const sent = await session.prompt("Send after fixing the fault");
		const requests = mock.calls.slice(callsWhileFaulted);

		expect(result?.document).toContain(DOCUMENT_MARK);
		expect(await journalText()).toContain(DOCUMENT_MARK);
		expect(refusal).toMatch(/^failed: .*INSTALL-FAILURE/);
		expect(callsWhileFaulted).toBe(0);
		expect(sent).toBeTrue();
		expect(requests).toHaveLength(1);
		expect(JSON.stringify(requests[0]?.context.messages)).toContain(DOCUMENT_MARK);
		expect(result?.liveContextMatches).toBeFalse();
		expect(matchedAfterHandoff).toBeFalse();
		expect(session.contextMatchesJournal).toBeTrue();
		expect(failuresAfterCommit.messages).toEqual([
			failureAfterCommitMessage("Handed off the session", "handoff", new Error(INSTALL_FAILURE)),
		]);
		expect(errors).toEqual([]);
	});

	it("control: a handoff whose steps all succeed resolves and reports nothing", async () => {
		stubGeneration();
		const failuresAfterCommit = new FailuresAfterCommit();

		const result = await session.handoff(undefined, { failuresAfterCommit });

		expect(result?.document).toContain(DOCUMENT_MARK);
		expect(await journalText()).toContain(DOCUMENT_MARK);
		expect(JSON.stringify(session.messages)).toContain(DOCUMENT_MARK);
		expect(failuresAfterCommit.messages).toEqual([]);
		expect(errors).toEqual([]);
	});
});
