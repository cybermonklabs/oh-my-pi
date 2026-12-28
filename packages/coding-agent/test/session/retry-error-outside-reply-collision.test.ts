import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, DispatchHold, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	isReplyOutsideRuns,
	kPersistedSessionEntryId,
	type PersistedAssistantMessage,
	RETRY_REPLACED_TURN_ENTRY_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { retryOwnershipChecks } from "@oh-my-pi/pi-coding-agent/session/retry-ownership";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sessionMessagePersistenceKey } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { TempDir } from "@oh-my-pi/pi-utils";
import { mockSchedulerWaitWithClock } from "../helpers/mock-scheduler-clock";

const RETRIABLE_SERVER_ERROR = "503 service unavailable: overloaded_error";
const RATE_LIMIT_429 = "429 Too Many Requests: rate limit exceeded, retry-after-ms=1";

describe("a run's turn beside an outside reply with the same persistence key", () => {
	let tempDir: TempDir;
	let fixtureDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let sessions: AgentSession[];
	/** Retry-ownership violations the transition reported during the test: each test must end with none. */
	const violations: string[] = [];

	beforeAll(async () => {
		fixtureDir = TempDir.createSync("@pi-retry-outside-collision-fixture-");
		authStorage = await AuthStorage.create(path.join(fixtureDir.path(), "testauth.db"));
		modelRegistry = new ModelRegistry(authStorage, path.join(fixtureDir.path(), "models.yml"));
	});

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-retry-outside-collision-");
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		await authStorage.credentials.remove("anthropic");
		authStorage.keys.removeRuntime("anthropic");
		modelRegistry.clearSuppressedSelectors();
		sessions = [];
		violations.length = 0;
		retryOwnershipChecks.onViolation = violation => violations.push(violation);
	});

	afterEach(async () => {
		for (const activeSession of sessions.splice(0).reverse()) {
			await activeSession.dispose();
		}
		tempDir.removeSync();
		vi.restoreAllMocks();
		retryOwnershipChecks.onViolation = undefined;
		expect(violations).toEqual([]);
	});

	afterAll(() => {
		authStorage.close();
		fixtureDir.removeSync();
	});

	/**
	 * A session whose model answers `responses` in order, the first written at its message_end (a failed turn with
	 * content, or an empty stop), whose HTTP status is `errorStatus` when given. At that message_end a reply from
	 * outside the agent's runs arrives: a separate copy of the first reply, with the same persistence key, content and
	 * error text, after it in the live context. The session stamps it as no run's reply and queues its write after the
	 * first reply's, so both entries are on the branch when the recovery looks for the run's turn.
	 */
	function startSession(responses: MockResponse[], errorStatus?: number) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const mock = createMockModel({ responses });
		const agent = new Agent({
			getApiKey: requestedModel => modelRegistry.resolver(requestedModel, agent.sessionId),
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			// As a transport does: the request goes out past the loop's hold, which hears of it, before the model answers.
			// A failure carries the response's HTTP status, as a provider sets it; the mock sets none.
			streamFn: (requestedModel, context, options?: SimpleStreamOptions) => {
				(options?.beforeDispatch as DispatchHold | undefined)?.onDispatch?.();
				const source = mock.stream(requestedModel, context, options);
				if (errorStatus === undefined) return source;
				const stream = new AssistantMessageEventStream();
				void (async () => {
					for await (const event of source) {
						stream.push(event.type === "error" ? { ...event, error: { ...event.error, errorStatus } } : event);
					}
				})();
				return stream;
			},
		});
		const sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "sessions"));
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": true,
				"retry.baseDelayMs": 5,
				"retry.maxDelayMs": 100,
				"retry.maxRetries": 1,
				"retry.modelFallback": false,
				"features.unexpectedStopDetection": "none",
			}),
			modelRegistry,
		});
		sessions.push(session);
		mockSchedulerWaitWithClock();

		const run: {
			firstReply?: AssistantMessage;
			contextAtFirstReply?: readonly AgentMessage[];
			retryEnds: Array<{ success: boolean; attempt: number }>;
		} = { retryEnds: [] };
		session.subscribe(event => {
			if (event.type === "auto_retry_end") run.retryEnds.push({ success: event.success, attempt: event.attempt });
			if (event.type !== "message_end" || event.message.role !== "assistant" || run.firstReply) return;
			run.firstReply = event.message;
			session.agent.emitExternalEvent({ type: "message_end", message: structuredClone(event.message) });
			// The session stamps the copy as it handles its message_end, after this: the stamps are read at the end.
			run.contextAtFirstReply = [...session.agent.state.messages];
		});

		const firstKey = (): string | undefined => {
			if (!run.firstReply) throw new Error("Expected a first reply");
			return sessionMessagePersistenceKey(run.firstReply);
		};
		/** Whether each of `messages` with the first reply's persistence key is stamped as a reply outside the runs. */
		const sameKeyStamps = (messages: readonly AgentMessage[]) =>
			messages.flatMap(message =>
				message.role === "assistant" && sessionMessagePersistenceKey(message) === firstKey()
					? [{ outsideRuns: isReplyOutsideRuns(message) }]
					: [],
			);

		/** The entries with the first reply's persistence key, in file order, with what a recovery stamped on them. */
		const sameKeyEntries = () => {
			const failedKey = firstKey();
			return sessionManager.getEntries().flatMap(entry =>
				entry.type === "message" &&
				entry.message.role === "assistant" &&
				sessionMessagePersistenceKey(entry.message) === failedKey
					? [
							{
								outsideRuns: isReplyOutsideRuns(entry.message),
								retryRecovery: entry.message.retryRecovery?.status,
								continued: entry.message.continued,
							},
						]
					: [],
			);
		};
		/** Each retry-replaced mark in file order: whether the entry it names is the outside reply's, and its kind. */
		const retryReplacedMarks = () => {
			const entries = sessionManager.getEntries();
			return entries.flatMap(entry => {
				if (entry.type !== "custom" || entry.customType !== RETRY_REPLACED_TURN_ENTRY_TYPE) return [];
				const data = entry.data as { entryId?: string; dropped?: boolean };
				const target = entries.find(candidate => candidate.id === data.entryId);
				return [
					{
						outsideRuns: target?.type === "message" ? isReplyOutsideRuns(target.message) : undefined,
						dropped: data.dropped === true,
					},
				];
			});
		};
		return { session, sessionManager, mock, run, sameKeyStamps, sameKeyEntries, retryReplacedMarks };
	}

	it("annotates the run's failed turn with the retry's recovery, not the outside reply written after it", async () => {
		const { session, sessionManager, mock, run, sameKeyEntries } = startSession([
			{ content: ["Partial answer."], stopReason: "error", errorMessage: RETRIABLE_SERVER_ERROR },
			{ content: ["Recovered."] },
		]);
		// Text a main session streamed is committed to its output, and no retry replays it; buffered text (print mode)
		// is not, so the failed turn with text is retried.
		session.setTextOutputCommitted(false);

		await session.prompt("First task.");
		await session.waitForIdle();
		await sessionManager.flush();

		expect({
			calls: mock.calls.length,
			retryEnds: run.retryEnds,
			last: session.getLastAssistantMessage()?.content,
			// The run's failed turn and the outside reply are two entries with one key; the retry's recovery is recorded
			// on the run's.
			sameKeyEntries: sameKeyEntries(),
		}).toEqual({
			calls: 2,
			retryEnds: [{ success: true, attempt: 1 }],
			last: [{ type: "text", text: "Recovered." }],
			sameKeyEntries: [
				{ outsideRuns: false, retryRecovery: "recovered", continued: undefined },
				{ outsideRuns: true, retryRecovery: undefined, continued: undefined },
			],
		});
	});

	it("marks the run's kept turn continued, not the outside reply, when the turn does not name its entry", async () => {
		const { session, sessionManager, mock, run, sameKeyEntries } = startSession(
			[
				{ content: ["Partial answer."], stopReason: "error", errorMessage: RATE_LIMIT_429 },
				{ content: ["Continued."] },
			],
			429,
		);
		// A rate limit after committed text (a main session's default): the turn is kept and continued after the wait.
		// Once the retry recorded it and kept it, the kept turn forgets the entry the session wrote it to, as a copy of
		// it does, so the `continued` stamp finds that entry by its persistence key.
		let hadEntryId: boolean | undefined;
		session.subscribe(event => {
			if (event.type !== "auto_retry_start" || !run.firstReply) return;
			const kept = run.firstReply as PersistedAssistantMessage;
			hadEntryId = kept[kPersistedSessionEntryId] !== undefined;
			delete kept[kPersistedSessionEntryId];
		});

		await session.prompt("First task.");
		await session.waitForIdle();
		await sessionManager.flush();

		expect({
			calls: mock.calls.length,
			retryEnds: run.retryEnds,
			hadEntryId,
			last: session.getLastAssistantMessage()?.content,
			sameKeyEntries: sameKeyEntries(),
		}).toEqual({
			calls: 2,
			retryEnds: [{ success: true, attempt: 1 }],
			hadEntryId: true,
			last: [{ type: "text", text: "Continued." }],
			sameKeyEntries: [
				{ outsideRuns: false, retryRecovery: "recovered", continued: true },
				{ outsideRuns: true, retryRecovery: undefined, continued: undefined },
			],
		});
	});

	it("marks the run's dropped turn, not the outside reply, when the turn does not name its entry", async () => {
		const { session, sessionManager, mock, run, sameKeyEntries, retryReplacedMarks } = startSession([
			{ content: ["Partial answer."], stopReason: "error", errorMessage: RETRIABLE_SERVER_ERROR },
			{ content: ["Recovered."] },
		]);
		session.setTextOutputCommitted(false);
		// The retry takes the failed turn out of the live context before its wait, and marks the turn's entry dropped
		// (`retry-replaced-turn`). Once the retry started, the failed turn forgets the entry the session wrote it to, as
		// a copy of it does, so the mark finds that entry by the turn's fields.
		let hadEntryId: boolean | undefined;
		session.subscribe(event => {
			if (event.type !== "auto_retry_start" || !run.firstReply) return;
			const failed = run.firstReply as PersistedAssistantMessage;
			hadEntryId = failed[kPersistedSessionEntryId] !== undefined;
			delete failed[kPersistedSessionEntryId];
		});

		await session.prompt("First task.");
		await session.waitForIdle();
		await sessionManager.flush();

		expect({
			calls: mock.calls.length,
			retryEnds: run.retryEnds,
			hadEntryId,
			last: session.getLastAssistantMessage()?.content,
			sameKeyEntries: sameKeyEntries(),
			marks: retryReplacedMarks(),
		}).toEqual({
			calls: 2,
			retryEnds: [{ success: true, attempt: 1 }],
			hadEntryId: true,
			last: [{ type: "text", text: "Recovered." }],
			sameKeyEntries: [
				{ outsideRuns: false, retryRecovery: "recovered", continued: undefined },
				{ outsideRuns: true, retryRecovery: undefined, continued: undefined },
			],
			marks: [{ outsideRuns: false, dropped: true }],
		});
	});

	it("takes the run's empty reply out of the live context and keeps the outside reply after it", async () => {
		const { session, sessionManager, mock, run, sameKeyStamps } = startSession([
			{ content: [] },
			{ content: ["Recovered."] },
		]);

		await session.prompt("First task.");
		await session.waitForIdle();
		await sessionManager.flush();

		expect({
			calls: mock.calls.length,
			last: session.getLastAssistantMessage()?.content,
			// The live context held the run's empty reply and the outside reply after it, with one key.
			collision: sameKeyStamps(run.contextAtFirstReply ?? []),
			// The empty-stop retry took the run's reply out of the live context and moved the branch past its entry; the
			// outside reply stays in both.
			context: sameKeyStamps(session.agent.state.messages),
			branch: sameKeyStamps(
				sessionManager.getBranch().flatMap(entry => (entry.type === "message" ? [entry.message] : [])),
			),
		}).toEqual({
			calls: 2,
			last: [{ type: "text", text: "Recovered." }],
			collision: [{ outsideRuns: false }, { outsideRuns: true }],
			context: [{ outsideRuns: true }],
			branch: [{ outsideRuns: true }],
		});
	});
});
