import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage, createSyntheticToolResultMessage } from "@oh-my-pi/pi-agent-core";
import {
	type AssistantMessage,
	type DispatchHold,
	type Message,
	type SimpleStreamOptions,
	streamSimple,
	type ToolResultMessage,
} from "@oh-my-pi/pi-ai";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel, type MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { getLeftOutTurns, setLeftOutTurns } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	convertToLlm,
	isFromOutsideRuns,
	isReplyOutsideRuns,
	kPersistedSessionEntryId,
	markOutsideRuns,
	markReplyOutsideRuns,
	markRunMessage,
	type PersistedAssistantMessage,
	RETRY_REPLACED_TURN_ENTRY_TYPE,
	restoreLeftOutTurns,
	runIdOf,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { retryOwnershipChecks } from "@oh-my-pi/pi-coding-agent/session/retry-ownership";
import { isOrphanedSyntheticResult } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { sessionMessagePersistenceKey } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { mockSchedulerWaitWithClock } from "../helpers/mock-scheduler-clock";

const RETRIABLE_SERVER_ERROR = "503 service unavailable: overloaded_error";
const RATE_LIMIT_429 = "429 Too Many Requests: rate limit exceeded, retry-after-ms=1";
/** An error no automatic retry asks again (HTTP 400). */
const BAD_REQUEST_400 = "400 Bad Request: invalid_request_error: NOT_RETRIABLE";
/** The text of a reply from outside the runs, with output, that a row sends after the failed copy. */
const OUTSIDE_NOTE = "Outside note.";
/** The text of the placeholder result the loop writes for the call of a turn whose stream stalled. */
const STALL_PLACEHOLDER =
	"Tool call was not executed because the provider stream ended with an error before the tool could run.";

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
	 * content, or an empty stop), whose HTTP status is `errorStatus` when given (a function gives it per failed reply).
	 * At that message_end the replies from outside the agent's runs `outsides` gives arrive, after it in the live
	 * context; by default one, a separate copy of the first reply, with the same persistence key, content and error
	 * text. The session stamps them as no run's replies and queues their writes after the first reply's, so all the
	 * entries are on the branch when the recovery looks for the run's turn. The session writes to `storage` (the
	 * default storage when not given). With `autoRetry` false, the session retries no failed turn by itself.
	 */
	function startSession(
		responses: MockHandler[],
		errorStatus?: number | ((error: AssistantMessage) => number | undefined),
		storage?: SessionStorage,
		outsides: (first: AssistantMessage) => AssistantMessage[] = first => [structuredClone(first)],
		autoRetry = true,
	) {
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
						if (event.type !== "error") {
							stream.push(event);
							continue;
						}
						const status = typeof errorStatus === "function" ? errorStatus(event.error) : errorStatus;
						stream.push({ ...event, error: { ...event.error, errorStatus: status } });
					}
				})();
				return stream;
			},
		});
		const sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "sessions"), storage);
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": autoRetry,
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
			for (const outside of outsides(event.message)) {
				session.agent.emitExternalEvent({ type: "message_end", message: outside });
			}
			// The session stamps each as it handles its message_end, after this: the stamps are read at the end.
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

	/**
	 * A session whose model's first turn stalls on a tool call (the loop then writes a placeholder result for the call)
	 * and whose second answers; with `autoRetry`, the session continues from the stalled turn by itself. At the
	 * message_end of the first message with role `arrival` (the stalled turn's, or its placeholder result's) a reply from
	 * outside the runs that stopped with `outsideStop` arrives; with `sameKey`, at the stalled turn's time, so a failed
	 * one has its persistence key.
	 */
	function startStalledToolCall(
		arrival: "assistant" | "toolResult",
		outsideStop: "error" | "stop",
		{ autoRetry = false, sameKey = false }: { autoRetry?: boolean; sameKey?: boolean } = {},
	) {
		const started = startSession(
			[
				{
					content: [{ type: "toolCall", name: "write", arguments: { path: "draft.md", content: "unfinished" } }],
					stopReason: "error",
					errorMessage: "OpenAI completions stream stalled while waiting for the next event",
				},
				{ content: ["Recovered from the stall."] },
			],
			undefined,
			undefined,
			() => [],
			autoRetry,
		);
		const { session, run } = started;
		let sent = false;
		session.subscribe(event => {
			if (sent || event.type !== "message_end" || event.message.role !== arrival || !run.firstReply) return;
			sent = true;
			session.agent.emitExternalEvent({
				type: "message_end",
				message: {
					...structuredClone(run.firstReply),
					content: [{ type: "text", text: "Outside during the stall." }],
					stopReason: outsideStop,
					errorMessage: outsideStop === "error" ? "Outside failure." : undefined,
					timestamp: run.firstReply.timestamp + (sameKey ? 0 : 7),
				},
			});
		});
		return started;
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

	it.each(["file", "SQL"] as const)(
		"sends the same next request live and after a reload once the retry answered without the outside reply, on %s storage",
		async storageKind => {
			const client =
				storageKind === "SQL" ? new SQL(`sqlite://${path.join(tempDir.path(), "sessions.db")}`) : undefined;
			const storage = client ? await SqlSessionStorage.create({ client }) : new FileSessionStorage();
			let atRetry: { live: Turn[]; request: Turn[] } | undefined;
			const { session, sessionManager, mock, run } = startSession(
				[
					{ content: ["Partial answer."], stopReason: "error", errorMessage: RETRIABLE_SERVER_ERROR },
					context => {
						atRetry = {
							live: conversation(session.agent.state.messages),
							request: conversation(context.messages),
						};
						return { content: ["Recovered."] };
					},
				],
				undefined,
				storage,
			);
			try {
				// Buffered text is not committed to the output, so the failed turn with text is dropped and its input
				// replayed.
				session.setTextOutputCommitted(false);

				await session.prompt("First task.");
				await session.waitForIdle();
				await sessionManager.flush();
				if (storage instanceof SqlSessionStorage) await storage.drain();

				const sessionFile = sessionManager.getSessionFile();
				if (!sessionFile) throw new Error("Expected a session file");
				const reloaded = await SessionManager.open(sessionFile, sessionManager.getSessionDir(), storage, {
					suppressBreadcrumb: true,
				});
				let rebuilt: AgentMessage[];
				try {
					rebuilt = reloaded.buildSessionContext().messages;
				} finally {
					await reloaded.close();
				}

				const outsideReply: Turn = { role: "assistant", text: "Partial answer.", outsideRuns: true };
				const live = session.agent.state.messages;
				expect({
					calls: mock.calls.length,
					retryEnds: run.retryEnds,
					atRetry,
					context: conversation(live),
					carried: conversation(live[0] ? (getLeftOutTurns(live[0]) ?? []) : []),
					nextRequest: await nextRequest(live),
					reloadedNextRequest: await nextRequest(rebuilt),
				}).toEqual({
					calls: 2,
					retryEnds: [{ success: true, attempt: 1 }],
					// The retry took the run's failed turn out and left the outside reply where it was; its request replays
					// the input the failed turn answered and carries no reply from outside the runs.
					atRetry: {
						live: [{ role: "user", text: "First task." }, outsideReply],
						request: [{ role: "user", text: "First task." }],
					},
					// The retried answer came after the failed outside reply without it: the reply rides on the message
					// before it, as a rebuild carries a failed turn no turn continued.
					context: [
						{ role: "user", text: "First task." },
						{ role: "assistant", text: "Recovered." },
					],
					carried: [outsideReply],
					nextRequest: [
						{ role: "user", text: "First task." },
						{ role: "assistant", text: "Recovered." },
						{ role: "user", text: "Next task." },
					],
					reloadedNextRequest: [
						{ role: "user", text: "First task." },
						{ role: "assistant", text: "Recovered." },
						{ role: "user", text: "Next task." },
					],
				});
			} finally {
				sessions.splice(sessions.indexOf(session), 1);
				await session.dispose();
				client?.close();
			}
		},
	);

	it.each([
		{ storageKind: "file", second: false, removal: "identity" },
		{ storageKind: "file", second: true, removal: "identity" },
		{ storageKind: "file", second: false, removal: "position" },
		{ storageKind: "file", second: true, removal: "position" },
		{ storageKind: "SQL", second: false, removal: "identity" },
		{ storageKind: "SQL", second: true, removal: "identity" },
	] as const)(
		"keeps each reply from outside the runs the journal holds where a reload and a reopen carry it, once the retry answered (a reply with output after the failed copy: $second; the retry finds its failed turn by $removal), on $storageKind storage",
		async ({ storageKind, second, removal }) => {
			const client =
				storageKind === "SQL" ? new SQL(`sqlite://${path.join(tempDir.path(), "sessions.db")}`) : undefined;
			const storage = client ? await SqlSessionStorage.create({ client }) : new FileSessionStorage();
			// The failed copy of the run's reply arrives from outside the runs; with `second`, an outside reply with
			// output follows it, which the failed copy then rides on the run's failed turn before.
			const { session, sessionManager, mock, run } = startSession(
				[
					{ content: ["Partial answer."], stopReason: "error", errorMessage: RETRIABLE_SERVER_ERROR },
					{ content: ["Recovered."] },
				],
				undefined,
				storage,
				first => [
					structuredClone(first),
					...(second
						? [
								{
									...structuredClone(first),
									content: [{ type: "text" as const, text: OUTSIDE_NOTE }],
									stopReason: "stop" as const,
									errorMessage: undefined,
									timestamp: first.timestamp + 7,
								},
							]
						: []),
				],
			);
			if (removal === "position") {
				// As a context rebuild between the failure and the retry leaves it (issue #5382): the live context holds a
				// copy of the run's failed turn that its identity check does not match, so the retry takes it out by its
				// position after the wait.
				session.subscribe(event => {
					if (event.type !== "auto_retry_start") return;
					const messages = session.agent.state.messages;
					const index = messages.findIndex(
						message =>
							message.role === "assistant" && !isReplyOutsideRuns(message) && message.stopReason === "error",
					);
					const failed = messages[index];
					if (failed?.role !== "assistant") throw new Error("Expected the run's failed turn in the live context");
					const copied = [...messages];
					copied[index] = { ...failed, timestamp: failed.timestamp + 1 };
					session.agent.replaceMessages(copied);
				});
			}
			try {
				// Buffered text is not committed to the output, so the failed turn with text is dropped and its input
				// replayed.
				session.setTextOutputCommitted(false);

				await session.prompt("First task.");
				await session.waitForIdle();
				await sessionManager.flush();
				if (storage instanceof SqlSessionStorage) await storage.drain();

				const sessionFile = sessionManager.getSessionFile();
				if (!sessionFile) throw new Error("Expected a session file");
				const reopened = await SessionManager.open(sessionFile, sessionManager.getSessionDir(), storage, {
					suppressBreadcrumb: true,
				});
				let reopenedContext: AgentMessage[];
				try {
					reopenedContext = reopened.buildSessionContext().messages;
				} finally {
					await reopened.close();
				}

				const failedCopy: Turn = { role: "assistant", text: "Partial answer.", outsideRuns: true };
				const note: Turn = { role: "assistant", text: OUTSIDE_NOTE, outsideRuns: true };
				// The retried answer came after the failed copy without it: the copy rides on the message before it, which
				// sends it in no later request.
				const carried: CarryingTurn[] = [
					{ role: "user", text: "First task.", carries: [failedCopy] },
					...(second ? [note] : []),
					{ role: "assistant", text: "Recovered." },
				];
				const live = session.agent.state.messages;
				expect({
					calls: mock.calls.length,
					retryEnds: run.retryEnds,
					retryRequest: conversation(mock.calls[1]?.context.messages ?? []),
					journal: conversation(
						sessionManager
							.getBranch()
							.flatMap(entry =>
								entry.type === "message" && isReplyOutsideRuns(entry.message) ? [entry.message] : [],
							),
					),
					live: carryingConversation(live),
					reloaded: carryingConversation(sessionManager.buildSessionContext().messages),
					reopened: carryingConversation(reopenedContext),
					reopenedNextRequest: await nextRequest(reopenedContext),
				}).toEqual({
					calls: 2,
					retryEnds: [{ success: true, attempt: 1 }],
					// The retry replays the input its failed turn answered, with no reply from outside the runs.
					retryRequest: [{ role: "user", text: "First task." }],
					journal: second ? [failedCopy, note] : [failedCopy],
					live: carried,
					reloaded: carried,
					reopened: carried,
					reopenedNextRequest: await nextRequest(live),
				});
			} finally {
				sessions.splice(sessions.indexOf(session), 1);
				await session.dispose();
				client?.close();
			}
		},
	);

	it.each([
		{ storageKind: "file", second: false },
		{ storageKind: "file", second: true },
		{ storageKind: "SQL", second: false },
		{ storageKind: "SQL", second: true },
	] as const)(
		"a manual Retry asks again the run's failed turn, not the failed copy from outside the runs after it, and keeps every reply from outside the runs, live and after a reopen (a reply with output after the failed copy: $second), on $storageKind storage",
		async ({ storageKind, second }) => {
			const client =
				storageKind === "SQL" ? new SQL(`sqlite://${path.join(tempDir.path(), "sessions.db")}`) : undefined;
			const storage = client ? await SqlSessionStorage.create({ client }) : new FileSessionStorage();
			// No automatic retry: the run's failed turn stays in the live context, with the failed copy from outside the
			// runs after it (or, with `second`, on it, under the outside reply with output after it), until a Retry.
			const { session, sessionManager, mock, retryReplacedMarks } = startSession(
				[
					{ content: ["Partial answer."], stopReason: "error", errorMessage: RETRIABLE_SERVER_ERROR },
					{ content: ["Recovered."] },
				],
				undefined,
				storage,
				first => [
					structuredClone(first),
					...(second
						? [
								{
									...structuredClone(first),
									content: [{ type: "text" as const, text: OUTSIDE_NOTE }],
									stopReason: "stop" as const,
									errorMessage: undefined,
									timestamp: first.timestamp + 7,
								},
							]
						: []),
				],
				false,
			);
			try {
				session.setTextOutputCommitted(false);
				await session.prompt("First task.");
				await session.waitForIdle();
				const retried = await session.retry();
				await session.waitForIdle();
				await sessionManager.flush();
				if (storage instanceof SqlSessionStorage) await storage.drain();

				const sessionFile = sessionManager.getSessionFile();
				if (!sessionFile) throw new Error("Expected a session file");
				const reopened = await SessionManager.open(sessionFile, sessionManager.getSessionDir(), storage, {
					suppressBreadcrumb: true,
				});
				let reopenedContext: AgentMessage[];
				try {
					reopenedContext = reopened.buildSessionContext().messages;
				} finally {
					await reopened.close();
				}

				const failedCopy: Turn = { role: "assistant", text: "Partial answer.", outsideRuns: true };
				const note: Turn = { role: "assistant", text: OUTSIDE_NOTE, outsideRuns: true };
				const carried: CarryingTurn[] = [
					{ role: "user", text: "First task.", carries: [failedCopy] },
					...(second ? [note] : []),
					{ role: "assistant", text: "Recovered." },
				];
				expect({
					retried,
					calls: mock.calls.length,
					retryRequest: conversation(mock.calls[1]?.context.messages ?? []),
					marks: retryReplacedMarks(),
					live: carryingConversation(session.agent.state.messages),
					reloaded: carryingConversation(sessionManager.buildSessionContext().messages),
					reopened: carryingConversation(reopenedContext),
				}).toEqual({
					retried: true,
					calls: 2,
					// The Retry replays the input the run's failed turn answered, with no reply from outside the runs.
					retryRequest: [{ role: "user", text: "First task." }],
					// The Retry replaced the run's turn, not the copy from outside the runs.
					marks: [{ outsideRuns: false, dropped: false }],
					live: carried,
					reloaded: carried,
					reopened: carried,
				});
			} finally {
				sessions.splice(sessions.indexOf(session), 1);
				await session.dispose();
				client?.close();
			}
		},
	);

	it.each([
		{ storageKind: "file", outsides: "a reply with output" },
		{ storageKind: "file", outsides: "the failed copy, then a reply with output" },
		{ storageKind: "file", outsides: "the failed copy" },
		{ storageKind: "SQL", outsides: "a reply with output" },
		{ storageKind: "SQL", outsides: "the failed copy, then a reply with output" },
		{ storageKind: "SQL", outsides: "the failed copy" },
	] as const)(
		"keeps the run's failed turn that no retry replaced where a reload and a reopen hold it, past the replies from outside the runs after it ($outsides), on $storageKind storage",
		async ({ storageKind, outsides }) => {
			const client =
				storageKind === "SQL" ? new SQL(`sqlite://${path.join(tempDir.path(), "sessions.db")}`) : undefined;
			const storage = client ? await SqlSessionStorage.create({ client }) : new FileSessionStorage();
			const copy = outsides !== "a reply with output";
			const note = outsides !== "the failed copy";
			// The run's turn fails with an error no retry asks again. No run's turn follows it: only replies from outside
			// the runs, which answer no retry.
			const { session, sessionManager, mock, run } = startSession(
				[{ content: ["Partial answer."], stopReason: "error", errorMessage: BAD_REQUEST_400 }],
				400,
				storage,
				first => [...(copy ? [structuredClone(first)] : []), ...(note ? [outsideNote(first)] : [])],
			);
			try {
				session.setTextOutputCommitted(false);
				await session.prompt("First task.");
				await session.waitForIdle();
				await sessionManager.flush();
				if (storage instanceof SqlSessionStorage) await storage.drain();

				const sessionFile = sessionManager.getSessionFile();
				if (!sessionFile) throw new Error("Expected a session file");
				const reopened = await SessionManager.open(sessionFile, sessionManager.getSessionDir(), storage, {
					suppressBreadcrumb: true,
				});
				let reopenedContext: AgentMessage[];
				try {
					reopenedContext = reopened.buildSessionContext().messages;
				} finally {
					await reopened.close();
				}

				const live = session.agent.state.messages;
				const reloaded = sessionManager.buildSessionContext().messages;
				const turns = [
					"run:error:Partial answer.",
					...(copy ? ["outside:error:Partial answer."] : []),
					...(note ? [`outside:stop:${OUTSIDE_NOTE}`] : []),
				].sort();
				expect({
					calls: mock.calls.length,
					retryEnds: run.retryEnds,
					live: assistantTurns(live),
					reloaded: assistantTurns(reloaded),
					reopened: assistantTurns(reopenedContext),
					liveNextRequest: await nextRequest(live),
					reloadedNextRequest: await nextRequest(reloaded),
					reopenedNextRequest: await nextRequest(reopenedContext),
				}).toEqual({
					calls: 1,
					retryEnds: [],
					live: turns,
					reloaded: turns,
					reopened: turns,
					// The next request sends the run's failed turn where the live context holds it: before the replies from
					// outside the runs. A failed copy that a reply with output came after goes out in no request.
					liveNextRequest: [
						{ role: "user", text: "First task." },
						{ role: "assistant", text: "Partial answer." },
						...(copy && !note ? [{ role: "assistant", text: "Partial answer." }] : []),
						...(note ? [{ role: "assistant", text: OUTSIDE_NOTE }] : []),
						{ role: "user", text: "Next task." },
					],
					reloadedNextRequest: await nextRequest(live),
					reopenedNextRequest: await nextRequest(live),
				});
			} finally {
				sessions.splice(sessions.indexOf(session), 1);
				await session.dispose();
				client?.close();
			}
		},
	);

	it.each([
		{ arrival: "assistant", outsideStop: "error" },
		{ arrival: "assistant", outsideStop: "stop" },
		{ arrival: "toolResult", outsideStop: "error" },
		{ arrival: "toolResult", outsideStop: "stop" },
	] as const)(
		"keeps a stalled run turn that no Retry replaced and its placeholder result where a reload holds them, past an outside $outsideStop reply that arrived at the $arrival's message_end",
		async ({ arrival, outsideStop }) => {
			const { session, sessionManager, mock, run } = startStalledToolCall(arrival, outsideStop);
			await session.prompt("Write the draft.");
			await session.waitForIdle();
			await sessionManager.flush();

			const live = session.agent.state.messages;
			const reloaded = sessionManager.buildSessionContext().messages;
			const turns = [`outside:${outsideStop}:Outside during the stall.`, "run:error:"].sort();
			expect({
				calls: mock.calls.length,
				retryEnds: run.retryEnds,
				live: assistantTurns(live),
				reloaded: assistantTurns(reloaded),
				reloadedToolResults: withCarriedTurns(reloaded).filter(message => message.role === "toolResult").length,
				reloadedNextRequest: await nextRequest(reloaded),
			}).toEqual({
				calls: 1,
				retryEnds: [],
				live: turns,
				reloaded: turns,
				reloadedToolResults: 1,
				reloadedNextRequest: await nextRequest(live),
			});
		},
	);

	it.each([
		{ arrival: "assistant", outsideStop: "error" },
		{ arrival: "assistant", outsideStop: "stop" },
		{ arrival: "toolResult", outsideStop: "error" },
		{ arrival: "toolResult", outsideStop: "stop" },
	] as const)(
		"a manual Retry asks again a stalled run turn without its placeholder result, and keeps an outside $outsideStop reply that arrived at the $arrival's message_end, live and in the rebuild",
		async ({ arrival, outsideStop }) => {
			const { session, sessionManager, mock, retryReplacedMarks } = startStalledToolCall(arrival, outsideStop);
			await session.prompt("Write the draft.");
			await session.waitForIdle();
			await sessionManager.flush();
			const outline = (messages: readonly AgentMessage[]) =>
				messages.map(message =>
					message.role === "assistant"
						? isReplyOutsideRuns(message)
							? "outside"
							: message.stopReason
						: message.role,
				);
			// The loop writes the placeholder result after the turn's message_end: an outside reply that arrives there
			// sits between them.
			expect(outline(session.agent.state.messages)).toEqual(
				arrival === "assistant"
					? ["user", "error", "outside", "toolResult"]
					: ["user", "error", "toolResult", "outside"],
			);
			const offered = session.hasAbortedToolCallTail;
			const retried = await session.retry();
			await session.waitForIdle();
			await sessionManager.flush();

			const live = session.agent.state.messages;
			const rebuilt = sessionManager.buildSessionContext().messages;
			const outsiders = (messages: readonly AgentMessage[]) =>
				withCarriedTurns(messages).filter(message => isReplyOutsideRuns(message)).length;
			expect({
				offered,
				retried,
				calls: mock.calls.length,
				request: conversation(mock.calls[1]?.context.messages ?? []),
				marks: retryReplacedMarks(),
				liveOutsiders: outsiders(live),
				rebuiltOutsiders: outsiders(rebuilt),
				liveToolResults: live.filter(message => message.role === "toolResult").length,
			}).toEqual({
				offered: true,
				retried: true,
				calls: 2,
				// The Retry asks again the input the run's turn answered: no outside reply, no placeholder.
				request: [{ role: "user", text: "Write the draft." }],
				// It replaced the run's turn, not the outside reply.
				marks: [{ outsideRuns: false, dropped: false }],
				liveOutsiders: 1,
				rebuiltOutsiders: 1,
				liveToolResults: 0,
			});
		},
	);

	it.each([
		{ arrival: "assistant", outsideStop: "error", sameKey: false },
		{ arrival: "assistant", outsideStop: "stop", sameKey: false },
		{ arrival: "toolResult", outsideStop: "error", sameKey: false },
		{ arrival: "toolResult", outsideStop: "stop", sameKey: false },
		{ arrival: "assistant", outsideStop: "error", sameKey: true },
	] as const)(
		"the automatic continuation of a stalled run turn sends the turn with its placeholder result and marks the run's entry continued, past an outside $outsideStop reply that arrived at the $arrival's message_end (same key: $sameKey)",
		async ({ arrival, outsideStop, sameKey }) => {
			const { session, sessionManager, mock, run } = startStalledToolCall(arrival, outsideStop, {
				autoRetry: true,
				sameKey,
			});
			await session.prompt("Write the draft.");
			await session.waitForIdle();
			await sessionManager.flush();

			const live = session.agent.state.messages;
			const rebuilt = sessionManager.buildSessionContext().messages;
			const outsiders = (messages: readonly AgentMessage[]) =>
				withCarriedTurns(messages).filter(message => isReplyOutsideRuns(message)).length;
			const toolResults = (messages: readonly AgentMessage[]) =>
				withCarriedTurns(messages).filter(message => message.role === "toolResult").length;
			expect({
				calls: mock.calls.length,
				retryEnds: run.retryEnds,
				request: conversation(mock.calls[1]?.context.messages ?? []),
				continued: sessionManager
					.getEntries()
					.flatMap(entry =>
						entry.type === "message" && entry.message.role === "assistant" && entry.message.continued === true
							? [isReplyOutsideRuns(entry.message) ? "outside" : "run"]
							: [],
					),
				liveOutsiders: outsiders(live),
				rebuiltOutsiders: outsiders(rebuilt),
				liveToolResults: toolResults(live),
				rebuiltToolResults: toolResults(rebuilt),
				rebuiltNextRequest: await nextRequest(rebuilt),
			}).toEqual({
				calls: 2,
				retryEnds: [{ success: true, attempt: 1 }],
				// The continuation sends the run's turn with the placeholder result of its call, wherever the outside reply
				// sits between them in the live context, and no outside reply.
				request: [
					{ role: "user", text: "Write the draft." },
					{ role: "assistant", text: "" },
					{ role: "toolResult", text: STALL_PLACEHOLDER },
				],
				// The run's entry is continued, never the outside reply, though it may have the turn's key.
				continued: ["run"],
				liveOutsiders: 1,
				rebuiltOutsiders: 1,
				liveToolResults: 1,
				rebuiltToolResults: 1,
				rebuiltNextRequest: await nextRequest(live),
			});
		},
	);

	it("writes no continued stamp for a kept run turn the live context dropped, though an outside copy with its persistence key is there", async () => {
		const { session, sessionManager, mock, run, sameKeyEntries } = startSession(
			[
				{ content: ["Partial answer."], stopReason: "error", errorMessage: RATE_LIMIT_429 },
				{ content: ["Continued."] },
			],
			429,
		);
		// A rate limit after committed text: the turn is kept and continued after the wait. The continuation's request
		// goes out with it; then the live context drops it, as a prune does, and keeps the outside copy, which has the
		// turn's key and is no run's turn.
		let dropped = false;
		session.subscribe(event => {
			if (dropped || event.type !== "message_start" || event.message.role !== "assistant") return;
			if (mock.calls.length < 2) return;
			dropped = true;
			session.agent.replaceMessages(session.agent.state.messages.filter(message => message !== run.firstReply));
		});

		await session.prompt("First task.");
		await session.waitForIdle();
		await sessionManager.flush();

		expect({
			calls: mock.calls.length,
			retryEnds: run.retryEnds,
			dropped,
			liveFailedRunTurns: session.agent.state.messages.filter(
				message => message.role === "assistant" && !isReplyOutsideRuns(message) && message.stopReason === "error",
			).length,
			sameKeyEntries: sameKeyEntries(),
		}).toEqual({
			calls: 2,
			retryEnds: [{ success: true, attempt: 1 }],
			dropped: true,
			liveFailedRunTurns: 0,
			// A rebuild leaves the turn out, as the live context does: no entry is marked continued.
			sameKeyEntries: [
				{ outsideRuns: false, retryRecovery: "recovered", continued: undefined },
				{ outsideRuns: true, retryRecovery: undefined, continued: undefined },
			],
		});
	});

	it.each(["live", "rebuilt"] as const)(
		"a manual Retry returns false and changes nothing when no failed run turn ends the conversation, only a failed reply from outside the runs (%s context)",
		async stage => {
			const { session, sessionManager, mock, run, retryReplacedMarks } = startSession(
				[{ content: ["The run answered."] }],
				undefined,
				undefined,
				() => [],
				false,
			);
			await session.prompt("A finished task.");
			await session.waitForIdle();
			const answer = run.firstReply;
			if (!answer) throw new Error("Expected the run's answer");
			session.agent.emitExternalEvent({
				type: "message_end",
				message: {
					...structuredClone(answer),
					content: [{ type: "text", text: "Only outside failure." }],
					stopReason: "error",
					errorMessage: "Outside error.",
					timestamp: answer.timestamp + 7,
				},
			});
			await session.waitForIdle();
			await sessionManager.flush();
			if (stage === "rebuilt") session.agent.replaceMessages(sessionManager.buildSessionContext().messages);
			const context = carryingConversation(session.agent.state.messages);
			const entries = sessionManager.getEntries().map(entry => entry.id);
			expect(withCarriedTurns(session.agent.state.messages).filter(isReplyOutsideRuns)).toHaveLength(1);

			const retried = await session.retry();
			await session.waitForIdle();
			await sessionManager.flush();
			expect({
				retried,
				calls: mock.calls.length,
				marks: retryReplacedMarks(),
				context: carryingConversation(session.agent.state.messages),
				entries: sessionManager.getEntries().map(entry => entry.id),
			}).toEqual({ retried: false, calls: 1, marks: [], context, entries });
		},
	);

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

	it("records the run's id on its turn and placeholder, and none on an outside reply that copied the turn with it", async () => {
		const { session, sessionManager, run } = startStalledToolCall("assistant", "error", { sameKey: true });
		await session.prompt("Write the draft.");
		await session.waitForIdle();
		await sessionManager.flush();
		const stored = sessionManager.getEntries().flatMap(entry => (entry.type === "message" ? [entry.message] : []));
		const turn = stored.find(message => message.role === "assistant" && !isReplyOutsideRuns(message));
		const outside = stored.find(message => isReplyOutsideRuns(message));
		const placeholder = stored.find(message => message.role === "toolResult");
		const runId = runIdOf(turn);
		expect({
			runId: typeof runId === "string" && runId.length > 0,
			sameKey: !!outside && sessionMessagePersistenceKey(outside) === sessionMessagePersistenceKey(run.firstReply!),
			placeholder: runIdOf(placeholder) === runId,
			// The outside reply arrived as a copy of the run's turn, with its id: the session cleared it.
			outside: outside !== undefined && !("runId" in outside),
		}).toEqual({ runId: true, sameKey: true, placeholder: true, outside: true });
	});

	it.each([
		{ sameKey: false, pruneSecond: true },
		{ sameKey: true, pruneSecond: false },
		{ sameKey: true, pruneSecond: true },
	] as const)(
		"marks continued only the held turn of the run a stall continuation continued, after a reopen and a manual Retry that raced it (same key: $sameKey, prune second: $pruneSecond)",
		async ({ sameKey, pruneSecond }) => {
			vi.spyOn(Date, "now").mockReturnValue(Date.now());
			const manual: Array<Promise<boolean>> = [];
			let requestsBeforeManual: number | undefined;
			const { session, sessionManager, mock, run, retryReplacedMarks } = startSession(
				[
					{
						content: [
							"First partial reply.",
							{ type: "toolCall", id: "first-call", name: "write", arguments: {} },
						],
						stopReason: "error",
						errorMessage: BAD_REQUEST_400,
						responseId: "first-response",
					},
					{
						content: [
							"Second partial reply.",
							{ type: "toolCall", id: "second-call", name: "write", arguments: {} },
						],
						stopReason: "error",
						errorMessage: "OpenAI completions stream stalled while waiting for the next event",
						responseId: sameKey ? "first-response" : "second-response",
					},
					async () => {
						manual.push(session.retry());
						await manual.at(-1);
						return { content: ["Recovered from the second run."] };
					},
				],
				error => (error.errorMessage === BAD_REQUEST_400 ? 400 : undefined),
				undefined,
				first => [
					{
						...structuredClone(first),
						content: [{ type: "text", text: "Outside the first run." }],
						stopReason: "stop",
						errorMessage: undefined,
					},
				],
			);
			await session.prompt("First work.");
			await session.waitForIdle();
			await sessionManager.flush();
			expect(mock.calls).toHaveLength(1);
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a stored session");
			const reopened = await SessionManager.open(file, sessionManager.getSessionDir(), undefined, {
				suppressBreadcrumb: true,
			});
			try {
				session.agent.replaceMessages(reopened.buildSessionContext().messages);
			} finally {
				await reopened.close();
			}
			const failedRuns = (messages: readonly AgentMessage[]) =>
				messages.flatMap(message =>
					message.role === "assistant" && !isReplyOutsideRuns(message) && message.stopReason === "error"
						? [message]
						: [],
				);
			expect(failedRuns(session.agent.state.messages).map(reply => textOf(reply.content))).toEqual([
				"First partial reply.",
			]);
			let secondFailedReply: AssistantMessage | undefined;
			let pruned = false;
			session.subscribe(event => {
				if (event.type === "auto_retry_start") {
					requestsBeforeManual = mock.calls.length;
					manual.push(session.retry());
				}
				if (
					event.type === "message_end" &&
					event.message.role === "assistant" &&
					event.message.errorMessage?.includes("stream stalled")
				) {
					secondFailedReply = event.message;
					session.agent.emitExternalEvent({
						type: "message_end",
						message: {
							...structuredClone(event.message),
							content: [{ type: "text", text: "Outside the second run." }],
							stopReason: "stop",
							errorMessage: undefined,
						},
					});
				}
				if (
					pruneSecond &&
					event.type === "message_start" &&
					event.message.role === "assistant" &&
					mock.calls.length === 3
				) {
					pruned = session.agent.state.messages.includes(secondFailedReply!);
					session.agent.replaceMessages(
						session.agent.state.messages.filter(
							message =>
								message !== secondFailedReply &&
								!(message.role === "toolResult" && message.toolCallId === "second-call"),
						),
					);
				}
			});
			await session.prompt("Second work.");
			await session.waitForIdle();
			await sessionManager.flush();
			const stored = sessionManager
				.getEntries()
				.flatMap(entry => (entry.type === "message" ? failedRuns([entry.message]) : []));
			expect(stored.map(reply => textOf(reply.content))).toEqual(["First partial reply.", "Second partial reply."]);
			const [first, second] = stored;
			expect(sessionMessagePersistenceKey(first!) === sessionMessagePersistenceKey(second!)).toBe(sameKey);
			expect(requestsBeforeManual).toBe(2);
			expect(await Promise.all(manual)).toEqual([false, false]);
			expect(mock.calls).toHaveLength(3);
			expect(run.retryEnds).toEqual([{ success: true, attempt: 1 }]);
			expect(retryReplacedMarks()).toEqual([]);
			expect(
				mock.calls[2]!.context.messages.flatMap(message =>
					message.role === "toolResult" ? [message.toolCallId] : [],
				),
			).toEqual(["first-call", "second-call"]);
			expect(conversation(mock.calls[2]!.context.messages).map(turn => turn.text)).not.toContain(
				"Outside the second run.",
			);
			expect(pruned).toBe(pruneSecond);
			expect(failedRuns(session.agent.state.messages).map(reply => textOf(reply.content))).toEqual(
				pruneSecond ? ["First partial reply."] : ["First partial reply.", "Second partial reply."],
			);
			// The first run's held turn has the second's persistence key in two of the rows: it holds no turn of the second
			// run, which the live context pruned, so nothing marks the second turn continued and a rebuild leaves it out.
			expect({
				stamps: [first?.continued, second?.continued],
				rebuilt: failedRuns(sessionManager.buildSessionContext().messages).map(reply => textOf(reply.content)),
			}).toEqual({
				stamps: [undefined, pruneSecond ? undefined : true],
				rebuilt: pruneSecond ? ["First partial reply."] : ["First partial reply.", "Second partial reply."],
			});
		},
	);

	it.each([
		{ copiedCallId: false, autoRetry: false },
		{ copiedCallId: true, autoRetry: false },
		{ copiedCallId: false, autoRetry: true },
		{ copiedCallId: true, autoRetry: true },
	] as const)(
		"keeps the run's placeholder live and after a reopen when a failed outside reply copied its call (copied call ID: $copiedCallId, automatic stall continuation: $autoRetry)",
		async ({ copiedCallId, autoRetry }) => {
			const { session, sessionManager, mock, run, sameKeyStamps } = startSession(
				[
					{
						content: [
							{ type: "toolCall", name: "write", arguments: { path: "draft.md", content: "unfinished" } },
						],
						stopReason: "error",
						errorMessage: "OpenAI completions stream stalled while waiting for the next event",
					},
					{ content: ["Recovered."] },
				],
				undefined,
				undefined,
				first => [
					{
						...structuredClone(first),
						content: [
							{ type: "text", text: OUTSIDE_NOTE },
							...first.content.map(block =>
								block.type === "toolCall" && !copiedCallId ? { ...block, id: "outside-only-call" } : block,
							),
						],
					},
				],
				autoRetry,
			);
			await session.prompt("Write the draft.");
			await session.waitForIdle();
			await sessionManager.flush();
			const call = run.firstReply?.content.find(block => block.type === "toolCall");
			if (!call) throw new Error("Expected the run's tool call");
			expect(sameKeyStamps(run.contextAtFirstReply ?? [])).toEqual([{ outsideRuns: false }, { outsideRuns: true }]);
			const placeholders = (messages: readonly AgentMessage[]) =>
				messages.flatMap(message => (message.role === "toolResult" ? [message.toolCallId] : []));
			expect(placeholders(session.agent.state.messages)).toEqual([call.id]);
			expect(
				placeholders(
					sessionManager.getBranch().flatMap(entry => (entry.type === "message" ? [entry.message] : [])),
				),
			).toEqual([call.id]);
			if (autoRetry) {
				expect(mock.calls).toHaveLength(2);
				expect(placeholders(mock.calls[1]!.context.messages)).toEqual([call.id]);
			} else {
				expect(mock.calls).toHaveLength(1);
			}
			const sessionFile = sessionManager.getSessionFile();
			if (!sessionFile) throw new Error("Expected a session file");
			const reopened = await SessionManager.open(sessionFile, sessionManager.getSessionDir(), undefined, {
				suppressBreadcrumb: true,
			});
			try {
				const rebuilt = reopened.buildSessionContext().messages;
				// With no continuation nothing marks the failed turn continued. It is the last failed turn of its run, and
				// no message of the runs follows it: the rebuild keeps it with its placeholder as messages, where the live
				// context holds them, as it does with no outside reply. The outside reply stays out of the list.
				if (!autoRetry) expect(rebuilt.map(message => message.role)).toEqual(["user", "assistant", "toolResult"]);
				expect(await nextRequest(rebuilt)).toEqual(await nextRequest(session.agent.state.messages));
				const path = autoRetry ? rebuilt : withCarriedTurns(rebuilt);
				expect(placeholders(path)).toEqual([call.id]);
				expect(
					path.flatMap(message =>
						message.role === "assistant" && !isReplyOutsideRuns(message)
							? message.content.flatMap(block => (block.type === "toolCall" ? [block.id] : []))
							: [],
					),
				).toEqual([call.id]);
			} finally {
				await reopened.close();
			}
		},
	);

	// Regression: a manual Retry whose provider made the call again with the failed turn's call id; the reopened session
	// dropped the successful retry's tool result with the failed turn's placeholder, as the retried calls were kept by
	// bare id across the whole branch.
	it.each([true, false])("reopen retains the successful retry's tool result (reused call ID: %s)", async reused => {
		const firstId = "provider-call-1";
		const secondId = reused ? firstId : "provider-call-2";
		const { session, sessionManager, mock } = startSession(
			[
				{
					content: [{ type: "toolCall", id: firstId, name: "lookup", arguments: {} }],
					stopReason: "error",
					errorMessage: BAD_REQUEST_400,
				},
				{ content: [{ type: "toolCall", id: secondId, name: "lookup", arguments: {} }] },
				{ content: ["I found the value."] },
			],
			400,
			undefined,
			() => [],
			false,
		);
		let calls = 0;
		session.agent.setTools([
			{
				name: "lookup",
				label: "Lookup",
				description: "Look up the fixture value",
				parameters: { type: "object", properties: {} },
				execute: async () => {
					calls++;
					return { content: [{ type: "text", text: "The fixture value is 47." }], details: {} };
				},
			},
		]);
		await session.prompt("Find the value.");
		await session.waitForIdle();
		expect(calls).toBe(0);
		expect(await session.retry()).toBe(true);
		await session.waitForIdle();
		await sessionManager.flush();
		expect(mock.calls).toHaveLength(3);
		expect(calls).toBe(1);
		const resultIds = (messages: readonly AgentMessage[]) =>
			messages.flatMap(message =>
				message.role === "toolResult" && textOf(message.content) === "The fixture value is 47."
					? [message.toolCallId]
					: [],
			);
		expect(resultIds(mock.calls[2]!.context.messages)).toEqual([secondId]);
		expect(resultIds(session.agent.state.messages)).toEqual([secondId]);
		expect(
			sessionManager
				.getEntries()
				.some(entry => entry.type === "custom" && entry.customType === RETRY_REPLACED_TURN_ENTRY_TYPE),
		).toBe(true);
		const file = sessionManager.getSessionFile();
		if (!file) throw new Error("Expected a stored session file");
		const reopened = await SessionManager.open(file, sessionManager.getSessionDir(), undefined, {
			suppressBreadcrumb: true,
		});
		try {
			const rawMessages = reopened.getEntries().flatMap(entry => (entry.type === "message" ? [entry.message] : []));
			expect(resultIds(rawMessages)).toEqual([secondId]);
			expect(resultIds(reopened.buildSessionContext().messages)).toEqual([secondId]);
		} finally {
			await reopened.close();
		}
	});

	// Regression: a reply from outside the runs whose call has the id of a call a replaced run's turn made, and its
	// result. A reopen dropped that result with the replaced turn's own (the replay filter read the outside stamp as
	// no run id and matched the call id alone), and the reopened request sent a stand-in for the outside call's result.
	it.each([false, true])(
		"reopen keeps a result from outside the runs (call id of a replaced run's call: %s)",
		async reused => {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected bundled Anthropic test model to exist");
			const outsideValue = "The independently obtained value is 47.";
			const failedValue = "The replaced call did not run.";
			const usage: AssistantMessage["usage"] = {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			};
			const callingReply = (id: string, timestamp: number): AssistantMessage => ({
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: model.id,
				content: [{ type: "toolCall", id, name: "lookup", arguments: {} }],
				stopReason: "toolUse",
				usage,
				timestamp,
			});
			const lookupResult = (toolCallId: string, text: string, timestamp: number): ToolResultMessage => ({
				role: "toolResult",
				toolCallId,
				toolName: "lookup",
				content: [{ type: "text", text }],
				isError: false,
				timestamp,
			});
			const replacedId = "toolu_replaced_call";
			const outsideId = reused ? replacedId : "toolu_outside_call";
			const user: AgentMessage = { role: "user", content: "Look up a value.", timestamp: 1 };
			const replaced = callingReply(replacedId, 2);
			replaced.stopReason = "error";
			replaced.errorMessage = "The request failed.";
			markRunMessage(replaced, "replaced-run");
			const replacedResult = lookupResult(replacedId, failedValue, 3);
			markRunMessage(replacedResult, "replaced-run");
			const outside = callingReply(outsideId, 4);
			markOutsideRuns(outside);
			const outsideResult = lookupResult(outsideId, outsideValue, 5);
			markOutsideRuns(outsideResult);
			const sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "sessions"));
			try {
				for (const message of [user, replaced, replacedResult, outside, outsideResult]) {
					sessionManager.appendMessage(message);
				}
				const replacedEntry = sessionManager
					.getEntries()
					.find(entry => entry.type === "message" && entry.message.timestamp === replaced.timestamp);
				if (!replacedEntry) throw new Error("Expected the replaced turn's entry");
				// What an automatic retry writes on the turn it replaced.
				await sessionManager.patchEntries([
					{
						entryId: replacedEntry.id,
						message: {
							retryRecovery: {
								kind: "auto-retry",
								status: "superseded",
								attempt: 1,
								recovery: "plain",
								note: "Retry replaced this attempt.",
							},
						},
					},
				]);
				await sessionManager.flush();
				const file = sessionManager.getSessionFile();
				if (!file) throw new Error("Expected a stored session file");
				const reopened = await SessionManager.open(file, sessionManager.getSessionDir(), undefined, {
					suppressBreadcrumb: true,
				});
				try {
					const stored = reopened
						.getEntries()
						.flatMap(entry => (entry.type === "message" ? [entry.message] : []))
						.find(message => message.role === "toolResult" && isFromOutsideRuns(message));
					expect(stored).toMatchObject({ toolCallId: outsideId, content: [{ type: "text", text: outsideValue }] });
					// The live context dropped the replaced turn with its result, and keeps the outside reply and its result.
					const live = await wireRequest([user, outside, outsideResult]);
					expect(live.converted).toContain(`toolResult:${outsideId}:${outsideValue}`);
					const rebuilt = await wireRequest(reopened.buildSessionContext().messages);
					expect(rebuilt).toEqual(live);
				} finally {
					await reopened.close();
				}
			} finally {
				await sessionManager.close();
			}
		},
	);

	it("a manual Retry removes the run's turn with its own placeholder only: not its run's placeholder for another call, nor one from outside the runs with its call's id", async () => {
		const { session, sessionManager, mock } = startStalledToolCall("assistant", "error");
		await session.prompt("Write the draft.");
		await session.waitForIdle();
		await sessionManager.flush();
		const live = session.agent.state.messages;
		const turn = live.find(message => message.role === "assistant" && !isReplyOutsideRuns(message));
		const own = live.find(message => message.role === "toolResult");
		if (turn?.role !== "assistant" || own?.role !== "toolResult")
			throw new Error("Expected the run's turn and placeholder");
		// Two placeholders in the same tail that are not the turn's: its run's for a call the turn did not make, and one
		// from outside the runs with the turn's call id.
		const otherCall = { ...structuredClone(own), toolCallId: "unrelated-call" };
		const outsideCopy = structuredClone(own);
		markOutsideRuns(outsideCopy);
		expect([runIdOf(otherCall), runIdOf(outsideCopy)]).toEqual([runIdOf(turn), undefined]);
		session.agent.replaceMessages([...live, otherCall, outsideCopy]);

		const retried = await session.retry();
		await session.waitForIdle();
		const after = session.agent.state.messages;
		expect({
			retried,
			calls: mock.calls.length,
			turn: after.includes(turn),
			own: after.includes(own),
			otherCall: after.includes(otherCall),
			outsideCopy: after.includes(outsideCopy),
		}).toEqual({ retried: true, calls: 2, turn: false, own: false, otherCall: true, outsideCopy: true });
	});

	it("a manual Retry takes a carried run turn out with its own placeholder only, not one from outside the runs with its call's id carried after it", async () => {
		const { session, sessionManager, mock } = startSession(
			[{ content: ["Recovered."] }],
			undefined,
			undefined,
			() => [],
			false,
		);
		const own = createSyntheticToolResultMessage(
			{ type: "toolCall", id: "call-x", name: "write", arguments: {} },
			"error",
		);
		markRunMessage(own, "run-a");
		const messages: Message[] = [
			userPrompt("Write the draft.", 900),
			failedTurn("", ["call-x"], "run-a", 1_000),
			own,
		];
		for (const message of messages) sessionManager.appendMessage(message);
		// The last failed turn of a run, which nothing follows, stays listed with its placeholder in a rebuild. Where a
		// message of the runs follows them, a rebuild leaves them out and the message before them carries them: here
		// the prompt carries them, and a placeholder from outside the runs with the turn's call id right after them.
		const rebuilt = sessionManager.buildSessionContext().messages;
		expect(rebuilt.map(message => message.role)).toEqual(["user", "assistant", "toolResult"]);
		const [prompt, turn, placeholder] = rebuilt;
		if (!prompt || turn?.role !== "assistant" || placeholder?.role !== "toolResult") {
			throw new Error("Expected the prompt, the run's turn and its placeholder");
		}
		const outsideCopy = structuredClone(own);
		markOutsideRuns(outsideCopy);
		const carrier = { ...prompt };
		setLeftOutTurns(carrier, [turn, placeholder, outsideCopy]);
		session.agent.replaceMessages([carrier]);
		const results = () =>
			withCarriedTurns(session.agent.state.messages).flatMap(message =>
				message.role === "toolResult"
					? [runIdOf(message) ?? (isFromOutsideRuns(message) ? "outside" : "none")]
					: [],
			);
		expect(results()).toEqual(["run-a", "outside"]);

		const retried = await session.retry();
		await session.waitForIdle();
		expect({ retried, calls: mock.calls.length, results: results() }).toEqual({
			retried: true,
			calls: 1,
			results: ["outside"],
		});
	});

	it.each([
		{ copiedCallId: true, laterPrompt: false },
		{ copiedCallId: false, laterPrompt: false },
		{ copiedCallId: true, laterPrompt: true },
		{ copiedCallId: false, laterPrompt: true },
	] as const)(
		"a rebuild keeps listed a failed run turn that a tool result from outside the runs follows (copied call ID: $copiedCallId, later prompt: $laterPrompt)",
		({ copiedCallId, laterPrompt }) => {
			const { sessionManager } = startSession([], undefined, undefined, () => [], false);
			const own = createSyntheticToolResultMessage(
				{ type: "toolCall", id: "call-x", name: "write", arguments: {} },
				"error",
			);
			markRunMessage(own, "run-a");
			const outsideResult: ToolResultMessage = {
				role: "toolResult",
				toolCallId: copiedCallId ? "call-x" : "outside-call",
				toolName: "read",
				content: [{ type: "text", text: "Outside result." }],
				isError: false,
				timestamp: 1_009,
			};
			markOutsideRuns(outsideResult);
			const messages: Message[] = [
				userPrompt("Write the draft.", 900),
				failedTurn("", ["call-x"], "run-a", 1_000),
				own,
				outsideResult,
				...(laterPrompt ? [userPrompt("And then?", 2_000)] : []),
			];
			for (const message of messages) sessionManager.appendMessage(message);
			// A result from outside the runs came after the failed turn and its placeholder: the live context keeps the
			// turn, and so does a rebuild, also when the outside result has the turn's call id. With a later prompt the
			// turn is no longer the last of the context: the outside result, no result of the turn, keeps it listed.
			expect(
				sessionManager
					.buildSessionContext()
					.messages.map(message =>
						message.role === "toolResult" ? `toolResult:${runIdOf(message) ?? "none"}` : message.role,
					),
			).toEqual(["user", "assistant", "toolResult:run-a", "toolResult:none", ...(laterPrompt ? ["user"] : [])]);
		},
	);

	it.each([
		{ placeholder: "the run's", own: true },
		{ placeholder: "an outside copy of the run's", own: false },
	] as const)(
		"offers the tool-call Retry for a failed run turn only by its own placeholder ($placeholder placeholder)",
		async ({ own }) => {
			const { session, sessionManager } = startSession([], undefined, undefined, () => [], false);
			const turn = failedTurn("", ["call-x"], "run-a", 1_000);
			const placeholder = createSyntheticToolResultMessage(
				{ type: "toolCall", id: "call-x", name: "write", arguments: {} },
				"error",
			);
			if (own) markRunMessage(placeholder, "run-a");
			else markOutsideRuns(placeholder);
			const messages: Message[] = [userPrompt("Write the draft.", 900), turn, placeholder];
			for (const message of messages) sessionManager.appendMessage(message);
			session.agent.replaceMessages(messages);
			expect(session.hasAbortedToolCallTail).toBe(own);
		},
	);

	it("a manual Retry asks again the run's failed turn past a tool result from outside the runs after it", async () => {
		const { session, sessionManager, mock } = startStalledToolCall("assistant", "error");
		await session.prompt("Write the draft.");
		await session.waitForIdle();
		await sessionManager.flush();
		const turn = session.agent.state.messages.find(
			message => message.role === "assistant" && !isReplyOutsideRuns(message),
		);
		if (turn?.role !== "assistant") throw new Error("Expected the run's turn");
		// A result an external event ends after the run's turn and its placeholder: a call ran outside the runs.
		const outsideResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "outside-call",
			toolName: "read",
			content: [{ type: "text", text: "Outside result." }],
			isError: false,
			timestamp: turn.timestamp + 9,
		};
		session.agent.emitExternalEvent({ type: "message_end", message: outsideResult });
		await sessionManager.flush();

		const retried = await session.retry();
		await session.waitForIdle();
		const after = session.agent.state.messages;
		expect({
			retried,
			calls: mock.calls.length,
			turn: after.includes(turn),
			outsideResult: after.includes(outsideResult),
		}).toEqual({ retried: true, calls: 2, turn: false, outsideResult: true });
	});

	it("pairs a placeholder being written with the newest turn of its own run, past a later run's turn", () => {
		const turn = failedTurn("", ["call-x"], "run-a", 1_000);
		const later = failedTurn("Later run.", ["call-y"], "run-b", 2_000);
		const branch = [turn, later].map((message, index) => ({ type: "message", id: `entry-${index}`, message }));
		const placeholderOf = (runId: string | undefined) => {
			const placeholder = createSyntheticToolResultMessage(
				{ type: "toolCall", id: "call-x", name: "write", arguments: {} },
				"error",
			);
			if (runId) markRunMessage(placeholder, runId);
			return placeholder;
		};
		const orphaned = (runId: string | undefined) =>
			isOrphanedSyntheticResult(() => branch as unknown as SessionEntry[], placeholderOf(runId));
		// The run's placeholder pairs with its turn; another run's with the same call id does not. A placeholder stored
		// before run ids pairs with the newest turn that is no reply from outside the runs, as before run ids: here the
		// later run's, which made no such call.
		expect({ own: orphaned("run-a"), otherRun: orphaned("run-c"), beforeRunIds: orphaned(undefined) }).toEqual({
			own: false,
			otherRun: true,
			beforeRunIds: true,
		});
	});

	it.each([
		// The later run's turn is the last failed turn of its run, and no message of the runs follows it: the rebuild
		// keeps it listed with its own placeholder, where the live context holds them.
		{ runIds: true, laterPrompt: false, listed: ["user", "assistant:run-b", "toolResult:run-b"], carried: [] },
		// A later prompt follows the later run's turn: the rebuild leaves it out with its own placeholder, and the
		// prompt before both runs' turns carries them.
		{ runIds: true, laterPrompt: true, listed: ["user", "user"], carried: ["assistant:run-b", "toolResult:run-b"] },
		// Entries stored before run ids record none: the rebuild reads them as before run ids, where the later failed
		// turn replaced the first, and the call id took both placeholders with it.
		{ runIds: false, laterPrompt: false, listed: ["user"], carried: ["assistant:none"] },
	] as const)(
		"a rebuild leaves out the failed turn of a run that a later run's turn replaced, with only its own placeholder, though both used one call id (run ids: $runIds, later prompt: $laterPrompt)",
		({ runIds, laterPrompt, listed, carried }) => {
			const { sessionManager } = startSession([], undefined, undefined, () => [], false);
			const placeholderOf = (runId: string | undefined) => {
				const placeholder = createSyntheticToolResultMessage(
					{ type: "toolCall", id: "call-x", name: "write", arguments: {} },
					"error",
				);
				if (runId) markRunMessage(placeholder, runId);
				return placeholder;
			};
			const first = runIds ? "run-a" : undefined;
			const second = runIds ? "run-b" : undefined;
			const messages: Message[] = [
				userPrompt("Write the draft.", 900),
				failedTurn("First try.", ["call-x"], first, 1_000),
				placeholderOf(first),
				failedTurn("Second try.", ["call-x"], second, 2_000),
				placeholderOf(second),
				...(laterPrompt ? [userPrompt("And then?", 3_000)] : []),
			];
			for (const message of messages) sessionManager.appendMessage(message);
			const rebuilt = sessionManager.buildSessionContext().messages;
			expect({
				listed: rebuilt.map(message =>
					message.role === "user" ? "user" : `${message.role}:${runIdOf(message) ?? "none"}`,
				),
				carried: (getLeftOutTurns(rebuilt[0]!) ?? []).map(turn => `${turn.role}:${runIdOf(turn) ?? "none"}`),
			}).toEqual({ listed: [...listed], carried: [...carried] });
		},
	);

	it("a manual Retry of a stalled turn stored before run ids finds it past an outside reply, as before run ids", async () => {
		const { session, sessionManager, mock } = startSession(
			[{ content: ["Recovered."] }],
			undefined,
			undefined,
			() => [],
			false,
		);
		const turn = failedTurn("", ["call-x"], undefined, 1_000);
		const outside: AssistantMessage = { ...failedTurn("Outside.", [], undefined, 1_000), stopReason: "stop" };
		markReplyOutsideRuns(outside);
		const placeholder = createSyntheticToolResultMessage(
			{ type: "toolCall", id: "call-x", name: "write", arguments: {} },
			"error",
		);
		const messages: Message[] = [userPrompt("Write the draft.", 900), turn, outside, placeholder];
		for (const message of messages) sessionManager.appendMessage(message);
		session.agent.replaceMessages(messages);

		const retried = await session.retry();
		await session.waitForIdle();
		const after = session.agent.state.messages;
		expect({
			retried,
			calls: mock.calls.length,
			turn: after.includes(turn),
			placeholder: after.includes(placeholder),
			outside: after.includes(outside),
		}).toEqual({ retried: true, calls: 1, turn: false, placeholder: false, outside: true });
	});

	// Regression: a failed reply from outside the runs with a call of its own, which no run answers. The live context
	// holds the reply as it came, so the next request sends the call with the result the conversion makes for it; the
	// rebuild of a reopened session stripped the call as dangling, and its request sent neither.
	it.each([
		{ copiedCallId: false, autoRetry: false },
		{ copiedCallId: true, autoRetry: false },
		{ copiedCallId: false, autoRetry: true },
		{ copiedCallId: true, autoRetry: true },
	] as const)(
		"after a failed outside reply beside the run's stalled call, the next request is the same live and after a reopen (copied call ID: $copiedCallId, automatic stall continuation: $autoRetry)",
		async ({ copiedCallId, autoRetry }) => {
			const { session, sessionManager, mock } = startSession(
				[
					{
						content: [
							{ type: "toolCall", name: "write", arguments: { path: "draft.md", content: "unfinished" } },
						],
						stopReason: "error",
						errorMessage: "OpenAI completions stream stalled while waiting for the next event",
					},
					...(autoRetry ? [{ content: ["Recovered."] }] : []),
				],
				undefined,
				undefined,
				first => [
					{
						...structuredClone(first),
						content: [
							{ type: "text", text: OUTSIDE_NOTE },
							...first.content.map(block =>
								block.type === "toolCall" && !copiedCallId ? { ...block, id: "outside-only-call" } : block,
							),
						],
					},
				],
				autoRetry,
			);
			await session.prompt("Write the draft.");
			await session.waitForIdle();
			await sessionManager.flush();
			expect(mock.calls).toHaveLength(autoRetry ? 2 : 1);
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a session file");
			const reopened = await SessionManager.open(file, sessionManager.getSessionDir(), undefined, {
				suppressBreadcrumb: true,
			});
			let rebuilt: AgentMessage[];
			try {
				rebuilt = reopened.buildSessionContext().messages;
			} finally {
				await reopened.close();
			}
			const live = await wireRequest(session.agent.state.messages);
			// The control: the live request sends the outside reply with its call.
			expect(live.converted.filter(line => line.startsWith(`assistant:error:${OUTSIDE_NOTE}:[`))).toEqual([
				`assistant:error:${OUTSIDE_NOTE}:[${copiedCallId ? "mock-tc-1" : "outside-only-call"}]`,
			]);
			expect(await wireRequest(rebuilt)).toEqual(live);
		},
	);

	// Regression: a turn with a tool call whose retry failed too. The live context keeps the first attempt with its
	// call's placeholder (the retry continued from it) beside the second; a reopened session sent only the second, as
	// nothing in the file said the first was kept. A file without run ids or without the retry's annotation gives the
	// same request, from the same `continued` stamp.
	it.each([
		{ toolCall: false, strip: false, stripRecovery: false },
		{ toolCall: false, strip: true, stripRecovery: false },
		{ toolCall: true, strip: false, stripRecovery: false },
		{ toolCall: true, strip: true, stripRecovery: false },
		{ toolCall: false, strip: false, stripRecovery: true },
		{ toolCall: false, strip: true, stripRecovery: true },
		{ toolCall: true, strip: false, stripRecovery: true },
		{ toolCall: true, strip: true, stripRecovery: true },
	] as const)(
		"two failed attempts (the retry failed again), reopened, give the live request (tool call: $toolCall, run ids stripped: $strip, retryRecovery stripped: $stripRecovery)",
		async ({ toolCall, strip, stripRecovery }) => {
			const { session, sessionManager, mock, run } = startSession(
				[
					{
						content: toolCall
							? ["Partial answer.", { type: "toolCall", name: "write", arguments: { path: "a.md" } }]
							: ["Partial answer."],
						stopReason: "error",
						errorMessage: RETRIABLE_SERVER_ERROR,
					},
					{
						content: toolCall
							? ["Partial again.", { type: "toolCall", name: "write", arguments: { path: "b.md" } }]
							: ["Partial again."],
						stopReason: "error",
						errorMessage: RETRIABLE_SERVER_ERROR,
					},
				],
				undefined,
				undefined,
				() => [],
			);
			session.setTextOutputCommitted(false);
			await session.prompt("First task.");
			await session.waitForIdle();
			await sessionManager.flush();
			expect({ calls: mock.calls.length, retryEnds: run.retryEnds }).toEqual({
				calls: 2,
				retryEnds: [{ success: false, attempt: 1 }],
			});
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a session file");
			let target = file;
			let dir = sessionManager.getSessionDir();
			const removed = { runId: 0, retryRecovery: 0 };
			if (strip || stripRecovery) {
				// The same lines without `runId` (as an omp before run ids wrote them) and, with `stripRecovery`, without
				// `retryRecovery` (an omp before that field, or a stop before the retry saga closed).
				dir = path.join(tempDir.path(), "older-copy");
				target = path.join(dir, path.basename(file));
				const scrub = (value: unknown): void => {
					if (Array.isArray(value)) {
						for (const item of value) scrub(item);
						return;
					}
					if (!value || typeof value !== "object") return;
					const record = value as Record<string, unknown>;
					if (strip && "runId" in record && "role" in record) {
						delete record.runId;
						removed.runId++;
					}
					if (stripRecovery && "retryRecovery" in record) {
						delete record.retryRecovery;
						removed.retryRecovery++;
					}
					for (const field of Object.values(record)) scrub(field);
				};
				const lines = (await Bun.file(file).text()).split("\n").map(line => {
					if (!line.trim()) return line;
					const record = JSON.parse(line);
					scrub(record);
					return JSON.stringify(record);
				});
				await Bun.write(target, lines.join("\n"));
			}
			// The control: each stripped field was in the file.
			expect({ runId: removed.runId > 0, retryRecovery: removed.retryRecovery > 0 }).toEqual({
				runId: strip,
				retryRecovery: stripRecovery,
			});
			const reopened = await SessionManager.open(target, dir, undefined, { suppressBreadcrumb: true });
			let rebuilt: AgentMessage[];
			try {
				rebuilt = reopened.buildSessionContext().messages;
			} finally {
				await reopened.close();
			}
			const live = await wireRequest(session.agent.state.messages);
			// The control: with a tool call, the live request sends both attempts.
			expect(live.converted.filter(line => line.startsWith("assistant:error:"))).toHaveLength(toolCall ? 2 : 1);
			expect(await wireRequest(rebuilt)).toEqual(live);
		},
	);

	/** A user prompt at `timestamp`. */
	function userPrompt(text: string, timestamp: number): Message {
		return { role: "user", content: text, timestamp };
	}

	/**
	 * A failed assistant turn (a 400) with `text` and a call for each of `calls`, at `timestamp`, which records `runId`
	 * as its run's id when given; with none, it reads as stored before run ids.
	 */
	function failedTurn(text: string, calls: readonly string[], runId: string | undefined, timestamp: number) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		const turn: AssistantMessage = {
			role: "assistant",
			content: [
				...(text ? [{ type: "text" as const, text }] : []),
				...calls.map(id => ({ type: "toolCall" as const, id, name: "write", arguments: {} })),
			],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage: BAD_REQUEST_400,
			timestamp,
		};
		if (runId) markRunMessage(turn, runId);
		return turn;
	}

	/** A message's role and text, and whether it is a reply from outside the runs. */
	interface Turn {
		role: string;
		text: string | undefined;
		outsideRuns?: true;
	}

	/** A {@link Turn}, with the turns the message carries ({@link getLeftOutTurns}) when it carries any. */
	interface CarryingTurn extends Turn {
		carries?: Turn[];
	}

	/** Each of `messages` as a {@link Turn}. */
	function conversation(messages: readonly AgentMessage[]): Turn[] {
		return messages.map(message => {
			const text = "content" in message ? textOf(message.content) : undefined;
			return isReplyOutsideRuns(message)
				? { role: message.role, text, outsideRuns: true }
				: { role: message.role, text };
		});
	}

	/** Each of `messages` as a {@link CarryingTurn}: where each reply from outside the runs is, listed or carried. */
	function carryingConversation(messages: readonly AgentMessage[]): CarryingTurn[] {
		return messages.map(message => {
			const turn = conversation([message])[0]!;
			const carries = getLeftOutTurns(message);
			return carries?.length ? { ...turn, carries: conversation(carries) } : turn;
		});
	}

	/**
	 * The request a run sends for a next prompt after `messages`, as roles and texts: through the conversion the
	 * session's requests go through, which puts back a turn a message carries only where no assistant turn follows it.
	 */
	async function nextRequest(messages: readonly AgentMessage[]): Promise<Array<{ role: string; text?: string }>> {
		const mock = createMockModel({ responses: [{ content: ["Next answer."] }] });
		const agent = new Agent({
			initialState: { model: mock.model, systemPrompt: ["Test"], tools: [], messages: [...messages] },
			streamFn: mock.stream,
			convertToLlm,
			transformContext: async history => restoreLeftOutTurns(history),
		});
		await agent.prompt("Next task.");
		return conversation(mock.calls[0]?.context.messages ?? []).map(({ role, text }) => ({ role, text }));
	}

	/**
	 * The request a session sends for a next prompt after `messages`: the messages as the conversion gives them (role,
	 * stop, text, call ids, result ids), and the Anthropic provider's wire body, read at its payload hook, then
	 * aborted before it goes out.
	 */
	async function wireRequest(messages: readonly AgentMessage[]): Promise<{ converted: string[]; wire: string[] }> {
		const prompt: AgentMessage = { role: "user", content: "Next.", timestamp: 9_999_999_999_999 };
		const converted = convertToLlm(restoreLeftOutTurns([...messages, prompt]));
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		const controller = new AbortController();
		const payload = Promise.withResolvers<unknown>();
		const stream = streamSimple(
			model,
			{ systemPrompt: ["Test"], messages: converted, tools: [] },
			{
				apiKey: "test-key",
				signal: controller.signal,
				onPayload: body => {
					payload.resolve(body);
					controller.abort();
				},
			},
		);
		void stream.result().then(
			message => payload.reject(new Error(`No request body was built (${message.errorMessage})`)),
			error => payload.reject(error),
		);
		const body = (await payload.promise) as { messages?: Array<{ role: string; content: unknown }> };
		const blockShape = (block: Record<string, unknown>): string => {
			if (block.type === "text") return `text(${String(block.text).slice(0, 40)})`;
			if (block.type === "tool_use") return `tool_use(${String(block.id)})`;
			if (block.type === "tool_result") return `tool_result(${String(block.tool_use_id)})`;
			return String(block.type);
		};
		return {
			converted: converted.map(message => {
				if (message.role === "assistant") {
					const calls = message.content.flatMap(block => (block.type === "toolCall" ? [block.id] : []));
					return `assistant:${message.stopReason}:${textOf(message.content)}:[${calls.join(",")}]`;
				}
				if (message.role === "toolResult") return `toolResult:${message.toolCallId}:${textOf(message.content)}`;
				return `${message.role}:${textOf(message.content)}`;
			}),
			wire: (body.messages ?? []).map(({ role, content }) => {
				const blocks =
					typeof content === "string" ? [{ type: "text", text: content }] : (content as Record<string, unknown>[]);
				return `${role}:${blocks.map(blockShape).join("+")}`;
			}),
		};
	}

	/** Each of `messages`, each followed by the turns it carries ({@link getLeftOutTurns}): path order. */
	function withCarriedTurns(messages: readonly AgentMessage[]): AgentMessage[] {
		return messages.flatMap(message => [message, ...(getLeftOutTurns(message) ?? [])]);
	}

	/**
	 * Every assistant turn in `messages`, listed or carried, as whether a run or no run wrote it, its stop and its text,
	 * sorted: what the context holds, wherever it holds it.
	 */
	function assistantTurns(messages: readonly AgentMessage[]): string[] {
		return withCarriedTurns(messages)
			.flatMap(message =>
				message.role === "assistant"
					? [`${isReplyOutsideRuns(message) ? "outside" : "run"}:${message.stopReason}:${textOf(message.content)}`]
					: [],
			)
			.sort();
	}

	/** A reply from outside the runs with output, {@link OUTSIDE_NOTE}, after `first`, with its persistence key. */
	function outsideNote(first: AssistantMessage): AssistantMessage {
		return {
			...structuredClone(first),
			content: [{ type: "text", text: OUTSIDE_NOTE }],
			stopReason: "stop",
			errorMessage: undefined,
			timestamp: first.timestamp + 7,
		};
	}

	/** The text blocks of a message's content, joined, or the content when it is a string. */
	function textOf(content: unknown): string | undefined {
		if (typeof content === "string") return content;
		if (!Array.isArray(content)) return undefined;
		return content
			.flatMap(block =>
				block && typeof block === "object" && "type" in block && block.type === "text" && "text" in block
					? [String(block.text)]
					: [],
			)
			.join("");
	}
});
