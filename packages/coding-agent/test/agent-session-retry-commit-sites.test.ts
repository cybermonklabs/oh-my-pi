/**
 * Ownership at the commit sites (retry cut (1) plan v5.3, §5 row 7; §3c rows `ownership at the commit sites` and
 * `manual retry`).
 *
 * A retry policy writes only while it owns the attempt it began: when a newer run took that attempt over while the
 * policy awaited, and the newer run's failure armed the next attempt, the older policy finds its failure decided
 * elsewhere and writes nothing (no pending error, no abort of the newer attempt's controller, no second start). A
 * manual retry commits only on the history it read: when a run appended to it while the retry awaited, the retry
 * returns false and writes nothing (no replaced-turn mark, no leaf move, no replacement of the live history, no
 * continuation).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, DispatchHold, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel, type MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { RETRY_REPLACED_TURN_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import * as requestCapture from "@oh-my-pi/pi-coding-agent/session/provider-request-capture";
import { retryOwnershipChecks } from "@oh-my-pi/pi-coding-agent/session/retry-ownership";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";

const violations: string[] = [];
beforeEach(() => {
	violations.length = 0;
	retryOwnershipChecks.onViolation = violation => violations.push(violation);
});
afterEach(() => {
	retryOwnershipChecks.onViolation = undefined;
	expect(violations).toEqual([]);
});

type AutoRetryEndEvent = Extract<AgentSessionEvent, { type: "auto_retry_end" }>;
/** What a manual retry may write: the stored branch's leaf, its replaced-turn marks, and the live history. */
type HistoryState = { leaf: string | null; marks: unknown[]; messages: string[] };

/** The older run's failure. */
const RETRIABLE_SERVER_ERROR = "503 service unavailable: overloaded_error";
/** The newer run's failure: retryable as well, with its own text so the two failed turns can be told apart. */
const OVERLOADED_529 = "529 Overloaded";
/** The `finalError` of a cancelled retry, and the error of the record a stop ends its turn with. */
const RETRY_CANCELLED = "Retry cancelled";
/** An upper bound that turns a hang into a failure; nothing waits for it to pass. */
const BOUND_MS = 10_000;

type Hold = { held: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> };
const newHold = (): Hold => ({ held: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() });

/**
 * Whether the call being made comes, synchronously, through every one of `frames`. A held collaborator is shared by
 * the whole session; the frames tell the one commit site the probe holds from every other caller.
 */
function calledThrough(...frames: string[]): boolean {
	const limit = Error.stackTraceLimit;
	Error.stackTraceLimit = 200;
	try {
		const stack = new Error().stack ?? "";
		return frames.every(frame => stack.includes(frame));
	} finally {
		Error.stackTraceLimit = limit;
	}
}

/** One line per live message: its role and text, a failed assistant turn by its error. */
function describeMessage(message: AgentMessage): string {
	if (message.role === "assistant" && message.stopReason === "error") {
		return `assistant error: ${message.errorMessage}`;
	}
	const content: unknown = "content" in message ? message.content : undefined;
	const text =
		typeof content === "string"
			? content
			: Array.isArray(content)
				? content.map(block => (block?.type === "text" ? block.text : `[${block?.type}]`)).join("")
				: "";
	return `${message.role}: ${text}`;
}

describe("AgentSession retry commit sites", () => {
	let tempDir: TempDir;
	let fixtureDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let sessions: AgentSession[];

	beforeAll(async () => {
		fixtureDir = TempDir.createSync("@pi-retry-commit-sites-fixture-");
		authStorage = await AuthStorage.create(path.join(fixtureDir.path(), "testauth.db"));
		modelRegistry = new ModelRegistry(authStorage, path.join(fixtureDir.path(), "models.yml"));
	});

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-retry-commit-sites-");
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		await authStorage.credentials.remove("anthropic");
		authStorage.keys.removeRuntime("anthropic");
		modelRegistry.clearSuppressedSelectors();
		sessions = [];
	});

	afterEach(async () => {
		for (const activeSession of sessions.splice(0).reverse()) {
			await activeSession.dispose();
		}
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
		fixtureDir.removeSync();
	});

	/**
	 * A session on the mock model whose settled run ends are seen through their extension notification, whose retry
	 * continuation can be held at the 1 ms delay it is scheduled with, and whose `when` resolves once its test holds,
	 * re-checked on every session event, settled end, model call and held wait. Its stream function reports the
	 * request's dispatch to the loop's hold before the mock answers, as a transport does. `continueTask` makes a second
	 * request through a synthetic follow-up that a session-owned continuation takes: it starts no new prompt.
	 */
	function createSession(responses: MockHandler[], retry: { enabled: boolean; maxRetries: number }) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const mock = createMockModel({ responses });
		const waiters: Array<{ test: () => boolean; resolve: () => void }> = [];
		const recheck = () => {
			// A waiter leaves the list as it resolves: the ready ones are taken out first.
			for (const waiter of waiters.filter(candidate => candidate.test())) {
				waiters.splice(waiters.indexOf(waiter), 1);
				waiter.resolve();
			}
		};
		const when = (test: () => boolean, label: string): Promise<void> => {
			if (test()) return Promise.resolve();
			const { promise, resolve } = Promise.withResolvers<void>();
			waiters.push({ test, resolve });
			return withTimeout(promise, BOUND_MS, label);
		};
		const agent = new Agent({
			getApiKey: requestedModel => modelRegistry.resolver(requestedModel, agent.sessionId),
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			// As a transport does: the request goes out past the loop's hold, which hears of it, before the model answers.
			streamFn: (requestedModel, context, options?: SimpleStreamOptions) => {
				(options?.beforeDispatch as DispatchHold | undefined)?.onDispatch?.();
				const stream = mock.stream(requestedModel, context, options);
				recheck();
				return stream;
			},
		});
		const settledEnds: AgentMessage[][] = [];
		const extensionRunner = {
			hasHandlers: (type: string) => type === "agent_end",
			emit: async (event: { type: string; messages?: AgentMessage[] }) => {
				if (event.type === "agent_end" && event.messages) {
					settledEnds.push(event.messages);
					recheck();
				}
				return undefined;
			},
			emitBeforeAgentStart: async () => undefined,
		};
		const sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "sessions"));
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": retry.enabled,
				"retry.baseDelayMs": 25,
				"retry.maxDelayMs": 100,
				"retry.maxRetries": retry.maxRetries,
				"retry.modelFallback": false,
				"features.unexpectedStopDetection": "none",
			}),
			modelRegistry,
			extensionRunner: extensionRunner as never,
		});
		sessions.push(session);
		const retryEvents: string[] = [];
		const retryEnds: AutoRetryEndEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryEvents.push(`start ${event.attempt}`);
			if (event.type === "auto_retry_end") {
				retryEvents.push(`end ${event.attempt}: ${event.success ? "success" : event.finalError}`);
				retryEnds.push(event);
			}
			recheck();
		});
		const retryContinuation = { hold: false, ...newHold() };
		const wait = scheduler.wait.bind(scheduler);
		vi.spyOn(scheduler, "wait").mockImplementation(async (delay, waitOptions) => {
			if (delay === 1 && retryContinuation.hold && retryEvents.length > 0) {
				retryContinuation.held.resolve();
				recheck();
				await retryContinuation.release.promise;
			}
			await wait(delay, waitOptions);
		});
		const continueTask = async (text: string): Promise<void> => {
			await session.agent.waitForIdle();
			await session.followUp(text, undefined, { synthetic: true });
			session.resumeAfterAskReanswer();
		};
		return {
			session,
			sessionManager,
			mock,
			retryEvents,
			retryEnds,
			retryContinuation,
			settledEnds,
			continueTask,
			recheck,
			when,
		};
	}

	/**
	 * Holds the older failure's retry policy as it records its pending error, at its read of the stored branch for the
	 * failed turn's entry: the newest part read from the cut does not hold the entry (as when a compaction appended
	 * meanwhile put the cut past it), so the whole history is read first, and that read is held. Only the first such
	 * read is held; a later policy reads its branch unheld, and every other caller reads the history as it is.
	 */
	function holdPendingErrorBranchRead(sessionManager: SessionManager, recheck: () => void): Hold {
		const hold = newHold();
		let armed = true;
		const inBranchRead = () => armed && calledThrough("storedBranchFor", "recordPendingRetryError");
		const isHistoryLoaded = sessionManager.isHistoryLoaded.bind(sessionManager);
		vi.spyOn(sessionManager, "isHistoryLoaded").mockImplementation(() =>
			inBranchRead() ? false : isHistoryLoaded(),
		);
		const getBranchFromCut = sessionManager.getBranchFromCut.bind(sessionManager);
		vi.spyOn(sessionManager, "getBranchFromCut").mockImplementation(() => (inBranchRead() ? [] : getBranchFromCut()));
		const loadHistory = sessionManager.loadHistory.bind(sessionManager);
		vi.spyOn(sessionManager, "loadHistory").mockImplementation(async (reason?: string) => {
			if (inBranchRead()) {
				armed = false;
				hold.held.resolve();
				recheck();
				await hold.release.promise;
			}
			return loadHistory(reason);
		});
		return hold;
	}

	/**
	 * Holds the older failure's retry policy as it records its pending error, in the write that stores its content-less
	 * failed turn: at the request-capture settle, the last wait before the append. Only the first such settle is held;
	 * every other turn's capture settles as it is.
	 */
	function holdPendingErrorPersistence(recheck: () => void): Hold {
		const hold = newHold();
		let armed = true;
		const settleRequestCapture = requestCapture.settleRequestCapture;
		vi.spyOn(requestCapture, "settleRequestCapture").mockImplementation(async (message: AssistantMessage) => {
			if (armed && calledThrough("recordPendingRetryError")) {
				armed = false;
				hold.held.resolve();
				recheck();
				await hold.release.promise;
			}
			return settleRequestCapture(message);
		});
		return hold;
	}

	/**
	 * Whether an assistant error comes after the newer run's input in `messages`; `"no newer input"` when that input is
	 * not there at all, so a missing input never reads as a clean order.
	 */
	function errorAfterNewerInput(messages: readonly AgentMessage[]): boolean | "no newer input" {
		const newerInput = messages.findIndex(message => describeMessage(message).endsWith(": Second request."));
		if (newerInput < 0) return "no newer input";
		return messages
			.slice(newerInput + 1)
			.some(message => message.role === "assistant" && message.stopReason === "error");
	}

	/**
	 * Holds a manual retry as it marks the failed turn replaced, at its read of the whole stored branch for the turn's
	 * entry and marks (a history read from the newest cut is read whole first). Only the mark's read is held: every
	 * other caller reads the history as it is.
	 */
	function holdRetryMarkRead(sessionManager: SessionManager, recheck: () => void): Hold {
		const hold = newHold();
		let armed = true;
		const inMarkRead = () => armed && calledThrough("recordRetryReplacedTurn");
		const isHistoryLoaded = sessionManager.isHistoryLoaded.bind(sessionManager);
		vi.spyOn(sessionManager, "isHistoryLoaded").mockImplementation(() => (inMarkRead() ? false : isHistoryLoaded()));
		const loadHistory = sessionManager.loadHistory.bind(sessionManager);
		vi.spyOn(sessionManager, "loadHistory").mockImplementation(async (reason?: string) => {
			if (inMarkRead()) {
				armed = false;
				hold.held.resolve();
				recheck();
				await hold.release.promise;
			}
			return loadHistory(reason);
		});
		return hold;
	}

	/** The ended retry's `retryErrors`, each by the error of the stored failed turn it names. */
	function endedRetryErrors(sessionManager: SessionManager, end: AutoRetryEndEvent | undefined) {
		const failedTurnErrors = new Map(
			sessionManager
				.getEntries()
				.flatMap(entry =>
					entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "error"
						? [[entry.id, entry.message.errorMessage] as const]
						: [],
				),
		);
		return (end?.retryErrors ?? []).map(update => ({
			failure: failedTurnErrors.get(update.entryId) ?? `no failed turn: ${update.entryId}`,
			attempt: update.retryRecovery.attempt,
			status: update.retryRecovery.status,
		}));
	}

	/** The session's {@link HistoryState} now. */
	function historyState(session: AgentSession, sessionManager: SessionManager): HistoryState {
		return {
			leaf: sessionManager.getLeafId(),
			marks: sessionManager
				.getEntries()
				.flatMap(entry =>
					entry.type === "custom" && entry.customType === RETRY_REPLACED_TURN_ENTRY_TYPE ? [entry.data] : [],
				),
			messages: session.agent.state.messages.map(describeMessage),
		};
	}

	it("leaves attempt 2 to the newer failure when the older failure's policy reads its branch after the newer run armed it", async () => {
		const held = createSession(
			[{ throw: RETRIABLE_SERVER_ERROR }, { throw: OVERLOADED_529 }, { content: ["Recovered."] }],
			{ enabled: true, maxRetries: 3 },
		);
		const olderBranchRead = holdPendingErrorBranchRead(held.sessionManager, held.recheck);
		held.retryContinuation.hold = true;
		let attemptAtHold: number | undefined;
		const first = held.session.prompt("First task.");
		try {
			await withTimeout(olderBranchRead.held.promise, BOUND_MS, "The older policy's branch read was not held");
			attemptAtHold = held.session.retryAttempt;
			// A newer run sends and fails; its failure arms attempt 2, whose continuation waits at its delay.
			await held.continueTask("Second request.");
			await withTimeout(held.retryContinuation.held.promise, BOUND_MS, "The newer failure armed no retry");
			await held.when(() => held.settledEnds.length >= 1, "The newer failure's end did not settle");
			olderBranchRead.release.resolve();
			await held.when(() => held.settledEnds.length >= 2, "The older failure's end did not settle");
			held.retryContinuation.release.resolve();
			await held.when(() => held.retryEnds.length >= 1, "The retry did not end");
		} finally {
			olderBranchRead.release.resolve();
			held.retryContinuation.release.resolve();
			await first.catch(() => {});
		}
		await withTimeout(held.session.waitForIdle(), BOUND_MS, "The session did not go idle");
		await held.sessionManager.flush();
		expect({
			attemptAtHold,
			calls: held.mock.calls.length,
			retryEvents: held.retryEvents,
			retryErrors: endedRetryErrors(held.sessionManager, held.retryEnds[0]),
			retryCancelledRecord: JSON.stringify(held.sessionManager.getEntries()).includes(RETRY_CANCELLED),
			retrying: held.session.isRetrying,
			last: held.session.getLastAssistantMessage()?.content,
		}).toEqual({
			// The older policy had begun attempt 1 when its read was held.
			attemptAtHold: 1,
			calls: 3,
			// Attempt 2 announced once and ended once on its own run's answer: the older policy started nothing.
			retryEvents: ["start 2", "end 2: success"],
			// Only the newer failure's pending error, recorded by attempt 2's policy: none from the older policy.
			retryErrors: [{ failure: OVERLOADED_529, attempt: 2, status: "recovered" }],
			retryCancelledRecord: false,
			retrying: false,
			last: [{ type: "text", text: "Recovered." }],
		});
	});

	it.each(["its branch read", "its failed turn's persistence"] as const)(
		"lets a policy that still owns its attempt record its error after %s was held (control)",
		async at => {
			const held = createSession([{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Recovered."] }], {
				enabled: true,
				maxRetries: 3,
			});
			const policyWrite =
				at === "its branch read"
					? holdPendingErrorBranchRead(held.sessionManager, held.recheck)
					: holdPendingErrorPersistence(held.recheck);
			let attemptAtHold: number | undefined;
			const first = held.session.prompt("First task.");
			try {
				await withTimeout(policyWrite.held.promise, BOUND_MS, `The policy's ${at} was not held`);
				attemptAtHold = held.session.retryAttempt;
				policyWrite.release.resolve();
				await held.when(() => held.retryEnds.length >= 1, "The retry did not end");
			} finally {
				policyWrite.release.resolve();
				await first.catch(() => {});
			}
			await withTimeout(held.session.waitForIdle(), BOUND_MS, "The session did not go idle");
			await held.sessionManager.flush();
			expect({
				attemptAtHold,
				calls: held.mock.calls.length,
				retryEvents: held.retryEvents,
				// Each names a stored failed turn: the held persistence stored the content-less one.
				retryErrors: endedRetryErrors(held.sessionManager, held.retryEnds[0]),
				retrying: held.session.isRetrying,
				last: held.session.getLastAssistantMessage()?.content,
			}).toEqual({
				attemptAtHold: 1,
				calls: 2,
				retryEvents: ["start 1", "end 1: success"],
				retryErrors: [{ failure: RETRIABLE_SERVER_ERROR, attempt: 1, status: "recovered" }],
				retrying: false,
				last: [{ type: "text", text: "Recovered." }],
			});
		},
	);

	it("writes no stale failed turn after a newer run's input when the newer run sent while the older policy's persistence waited", async () => {
		const newerSent = Promise.withResolvers<void>();
		const answerNewer = Promise.withResolvers<void>();
		const held = createSession(
			[
				{ throw: RETRIABLE_SERVER_ERROR },
				async () => {
					newerSent.resolve();
					await answerNewer.promise;
					return { content: ["Second answer."] };
				},
				{ content: ["Extra answer."] },
				{ content: ["Extra answer."] },
			],
			{ enabled: true, maxRetries: 3 },
		);
		const persistence = holdPendingErrorPersistence(held.recheck);
		let attemptAtHold: number | undefined;
		let newerSentAtRelease: boolean | undefined;
		const first = held.session.prompt("First task.");
		try {
			await withTimeout(persistence.held.promise, BOUND_MS, "The older failure's persistence was not held");
			attemptAtHold = held.session.retryAttempt;
			// A newer run starts and sends: the stream function reports the dispatch before the mock takes the call.
			await held.continueTask("Second request.");
			await withTimeout(newerSent.promise, BOUND_MS, "The newer request was not sent");
			newerSentAtRelease = held.mock.calls.length === 2;
			persistence.release.resolve();
			await held.when(() => held.settledEnds.length >= 1, "The older failure's end did not settle");
			answerNewer.resolve();
		} finally {
			persistence.release.resolve();
			answerNewer.resolve();
			await first.catch(() => {});
		}
		await withTimeout(held.session.waitForIdle(), BOUND_MS, "The session did not go idle");
		await held.sessionManager.flush();
		const stored = held.sessionManager
			.getEntries()
			.flatMap(entry => (entry.type === "message" ? [entry.message] : []));
		expect({
			attemptAtHold,
			newerSentAtRelease,
			calls: held.mock.calls.length,
			retryEvents: held.retryEvents,
			liveErrorAfterNewerInput: errorAfterNewerInput(held.session.agent.state.messages),
			storedErrorAfterNewerInput: errorAfterNewerInput(stored),
			retrying: held.session.isRetrying,
			last: held.session.getLastAssistantMessage()?.content,
		}).toEqual({
			// The older policy had begun attempt 1 when its write was held, and the newer request had gone out at release.
			attemptAtHold: 1,
			newerSentAtRelease: true,
			calls: 2,
			// The newer run's answer settles the attempt nobody announced: no start, no end.
			retryEvents: [],
			// The older policy lost its attempt to the newer run's send while it waited: it writes nothing, so its
			// content-less failed turn lands neither in the live history nor in the store after the newer input.
			liveErrorAfterNewerInput: false,
			storedErrorAfterNewerInput: false,
			retrying: false,
			last: [{ type: "text", text: "Second answer." }],
		});
	});

	it.each(["a new prompt", "a queued follow-up"] as const)(
		"commits no manual retry when %s appends to the history while the retry's durable mark waits",
		async start => {
			const held = createSession(
				[{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Second answer."] }, { content: ["Retried."] }],
				{ enabled: false, maxRetries: 0 },
			);
			await held.session.prompt("First task.");
			await withTimeout(held.session.waitForIdle(), BOUND_MS, "The failed turn's session did not go idle");
			const failedTail = held.session.agent.state.messages.at(-1);
			const markRead = holdRetryMarkRead(held.sessionManager, held.recheck);
			const retried = held.session.retry();
			let result: boolean | undefined;
			let before: HistoryState | undefined;
			try {
				await withTimeout(markRead.held.promise, BOUND_MS, "The manual retry's durable mark was not held");
				// A run appends to the history while the retry waits.
				if (start === "a new prompt") {
					await withTimeout(held.session.prompt("Second request."), BOUND_MS, "The new prompt did not end");
				} else {
					await held.continueTask("Second request.");
					await held.when(() => held.settledEnds.length >= 2, "The follow-up's run did not end");
					await withTimeout(held.session.agent.waitForIdle(), BOUND_MS, "The follow-up's run did not stop");
				}
				before = historyState(held.session, held.sessionManager);
				markRead.release.resolve();
				result = await withTimeout(retried, BOUND_MS, "The manual retry did not return");
			} finally {
				markRead.release.resolve();
				await retried.catch(() => {});
			}
			await withTimeout(held.session.waitForIdle(), BOUND_MS, "The session did not go idle");
			await held.sessionManager.flush();
			expect({
				failedTail: failedTail ? describeMessage(failedTail) : undefined,
				appendedDuringHold: before?.messages.includes("assistant: Second answer.") ?? false,
				retried: result,
				calls: held.mock.calls.length,
				...historyState(held.session, held.sessionManager),
			}).toEqual({
				failedTail: `assistant error: ${RETRIABLE_SERVER_ERROR}`,
				appendedDuringHold: true,
				// The history changed under the retry: it returns false and writes nothing.
				retried: false,
				// No continuation re-attempted the turn.
				calls: 2,
				// No replaced-turn mark, no leaf move, and the live history the run appended to is not replaced.
				...before,
			});
		},
	);

	it("commits the manual retry when nothing appends while its durable mark waits (control)", async () => {
		const held = createSession([{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Retried."] }], {
			enabled: false,
			maxRetries: 0,
		});
		await held.session.prompt("First task.");
		await withTimeout(held.session.waitForIdle(), BOUND_MS, "The failed turn's session did not go idle");
		const failedEntry = held.sessionManager
			.getEntries()
			.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
		const markRead = holdRetryMarkRead(held.sessionManager, held.recheck);
		const retried = held.session.retry();
		let result: boolean | undefined;
		try {
			await withTimeout(markRead.held.promise, BOUND_MS, "The manual retry's durable mark was not held");
			markRead.release.resolve();
			result = await withTimeout(retried, BOUND_MS, "The manual retry did not return");
		} finally {
			markRead.release.resolve();
			await retried.catch(() => {});
		}
		await withTimeout(held.session.waitForIdle(), BOUND_MS, "The session did not go idle");
		await held.sessionManager.flush();
		const { marks, messages } = historyState(held.session, held.sessionManager);
		expect({ retried: result, calls: held.mock.calls.length, marks, messages }).toEqual({
			retried: true,
			calls: 2,
			// The failed turn is marked replaced once, and the retry's answer replaces it in the live history.
			marks: [{ entryId: failedEntry?.id }],
			messages: ["user: First task.", "assistant: Retried."],
		});
	});
});
