import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, DispatchHold, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel, type MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { getLeftOutTurns } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	convertToLlm,
	isReplyOutsideRuns,
	kPersistedSessionEntryId,
	type PersistedAssistantMessage,
	RETRY_REPLACED_TURN_ENTRY_TYPE,
	restoreLeftOutTurns,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { retryOwnershipChecks } from "@oh-my-pi/pi-coding-agent/session/retry-ownership";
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
	 * content, or an empty stop), whose HTTP status is `errorStatus` when given. At that message_end the replies from
	 * outside the agent's runs `outsides` gives arrive, after it in the live context; by default one, a separate copy of
	 * the first reply, with the same persistence key, content and error text. The session stamps them as no run's
	 * replies and queues their writes after the first reply's, so all the entries are on the branch when the recovery
	 * looks for the run's turn. The session writes to `storage` (the default storage when not given). With `autoRetry`
	 * false, the session retries no failed turn by itself.
	 */
	function startSession(
		responses: MockHandler[],
		errorStatus?: number,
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
						stream.push(event.type === "error" ? { ...event, error: { ...event.error, errorStatus } } : event);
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
