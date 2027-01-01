/**
 * Schedules where a skipped automatic retry does not own its turn, or where nothing skips it: each row asserts the
 * parent's requests and saga ends. A rival run that answers during the backoff closes the saga, and the old retry's
 * skip leaves it closed. A turn that a person stopped records its stop once, also when the next turn's retry is
 * dropped. An old retry whose backoff ends while a newer run's terminal error is still settling strips that error and
 * sends. A run started while the retry's 1 ms wait is held answers, and the old continuation sends nothing.
 */
import { afterEach, expect, it, spyOn, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Context } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const MODEL = getBundledModel("anthropic", "claude-sonnet-4-5");
if (!MODEL) throw new Error("Missing bundled test model");

const ORIGINAL = "ORIGINAL_PROMPT_BODY";
const STOPPED = "STOPPED_PROMPT_BODY";
/** The bodies whose first request fails with a 503, checked in this order against each request's history. */
const FAILING_ONCE = [ORIGINAL, STOPPED];
const TEMPORARY: MockResponse = { throw: "503 service unavailable: overloaded_error" };
/** A 429 whose backoff, 37 ms, names the backoff's own wait among the session's other waits. */
const BACKOFF_RATE_LIMIT =
	'429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your rate limit"}} retry-after-ms=37';
const RATE_LIMIT = BACKOFF_RATE_LIMIT.replace("retry-after-ms=37", "retry-after-ms=5");
const TOOL_CALL: MockResponse = { content: [{ type: "toolCall", name: "noop", arguments: {} }] };
const DONE: MockResponse = { content: ["Done."] };

const NOOP: AgentTool = {
	name: "noop",
	label: "Noop",
	description: "Does nothing",
	parameters: type({}),
	execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
};

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/**
 * Whether `promise` settles within `ms`. The deadline only turns a wait that never ends (a saga nothing closes, a
 * prompt waiting on it) into a failed expectation; a passing run never reaches it.
 */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
	const deadline = new AbortController();
	try {
		return await Promise.race([
			promise.then(() => true),
			scheduler.wait(ms, { signal: deadline.signal }).then(() => false),
		]);
	} finally {
		deadline.abort();
	}
}

/** A session on one model whose provider answers request `attempt` (1-based) with `answer(attempt, context)`. */
function session(options: {
	answer: (attempt: number, context: Context) => MockResponse;
	tools?: AgentTool[];
	settings?: Record<string, unknown>;
}): { live: AgentSession; requests: Context[] } {
	const dir = TempDir.createSync("@pi-dropped-retry-parity-");
	const auth = createInMemoryAuthStorage();
	auth.keys.setRuntime("anthropic", "test-key");
	const requests: Context[] = [];
	const mock = createMockModel({
		handler: context => {
			requests.push(context);
			return options.answer(requests.length, context);
		},
	});
	const tools = options.tools ?? [];
	const live = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: MODEL, systemPrompt: ["Test"], tools, messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		}),
		sessionManager: SessionManager.inMemory(dir.path()),
		settings: Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": true,
			"retry.baseDelayMs": 1,
			"retry.maxRetries": 3,
			...options.settings,
		}),
		modelRegistry: new ModelRegistry(auth),
		toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
	});
	cleanups.push(async () => {
		await live.abort();
		await live.dispose();
		auth.close();
		dir.remove();
	});
	return { live, requests };
}

/** The skips of scheduled retry continuations, by reason, as the session logs them. */
function retrySkips(): { next(reason: string): Promise<void>; reasons: string[] } {
	const waiters: { reason: string; resolve: () => void }[] = [];
	const reasons: string[] = [];
	const debug = logger.debug.bind(logger);
	spyOn(logger, "debug").mockImplementation((message: string, context?: Record<string, unknown>) => {
		if (message === "agent.continue skipped after scheduling" && context?.source === "automatic-retry") {
			const reason = String(context.reason);
			reasons.push(reason);
			const index = waiters.findIndex(waiter => waiter.reason === reason);
			if (index >= 0) waiters.splice(index, 1)[0].resolve();
		}
		return debug(message, context);
	});
	return {
		next(reason) {
			const { promise, resolve } = Promise.withResolvers<void>();
			waiters.push({ reason, resolve });
			return promise;
		},
		reasons,
	};
}

/** A seeded session whose provider fails the first request carrying each of {@link FAILING_ONCE} with a 503. */
async function seededSession() {
	const failed = new Set<string>();
	const { live, requests } = session({
		settings: { "retry.baseDelayMs": 500, "retry.maxDelayMs": 900, "retry.maxRetries": 1 },
		answer: (_attempt, context) => {
			const text = JSON.stringify(context.messages);
			const body = FAILING_ONCE.find(candidate => text.includes(candidate));
			if (body === undefined || failed.has(body)) return { content: ["Reply"] };
			failed.add(body);
			return TEMPORARY;
		},
	});
	const retryEnds: { attempt: number; success: boolean }[] = [];
	const retryStarts: (() => void)[] = [];
	live.subscribe(event => {
		if (event.type === "auto_retry_start") retryStarts.shift()?.();
		if (event.type === "auto_retry_end") retryEnds.push({ attempt: event.attempt, success: event.success });
	});
	await live.prompt("First seed prompt");
	await live.prompt("Second seed prompt");
	return {
		live,
		requests,
		retryEnds,
		nextRetryStart() {
			const { promise, resolve } = Promise.withResolvers<void>();
			retryStarts.push(resolve);
			return promise;
		},
		/** Stored replies that end aborted: the records of stopped turns. */
		stoppedTurns: () =>
			live.sessionManager
				.getEntries()
				.filter(
					entry =>
						entry.type === "message" &&
						entry.message.role === "assistant" &&
						entry.message.stopReason === "aborted",
				).length,
	};
}

/**
 * Holds the automatic retry's 1 ms wait (`scheduler.wait` in `AgentSession.#schedulePostPromptTask`) until
 * `release`, and the backoff (`sleepLong`, one `scheduler.wait` of at most 37 ms) until `releaseBackoff`. `skips`
 * lists the reasons of the retry continuations the session skipped.
 */
function holdRetryWaits(): {
	backingOff: Promise<void>;
	releaseBackoff: () => void;
	held: Promise<void>;
	release: () => void;
	skips: string[];
} {
	const skips: string[] = [];
	const backingOff = Promise.withResolvers<void>();
	const backoffReleased = Promise.withResolvers<void>();
	const held = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	let retryScheduled = false;
	let backoffHeld = false;
	const debug = logger.debug.bind(logger);
	spyOn(logger, "debug").mockImplementation((message: string, context?: Record<string, unknown>) => {
		if (context?.source === "automatic-retry") {
			if (message === "agent.continue scheduled") retryScheduled = true;
			if (message === "agent.continue skipped after scheduling") skips.push(String(context.reason));
		}
		return debug(message, context);
	});
	const wait = scheduler.wait.bind(scheduler);
	spyOn(scheduler, "wait").mockImplementation((delay: number, options?: { signal?: AbortSignal }) => {
		if (retryScheduled && delay === 1) {
			retryScheduled = false;
			held.resolve();
			return released.promise;
		}
		if (!backoffHeld && delay > 30 && delay <= 37) {
			backoffHeld = true;
			backingOff.resolve();
			return backoffReleased.promise;
		}
		return wait(delay, options);
	});
	return {
		backingOff: backingOff.promise,
		releaseBackoff: () => backoffReleased.resolve(),
		held: held.promise,
		release: () => released.resolve(),
		skips,
	};
}

it("leaves closed a retry saga another turn closed before its continuation ran", async () => {
	const fixture = await seededSession();
	const skips = retrySkips();
	const retryStarted = fixture.nextRetryStart();
	const retrySkipped = skips.next("should-continue-false");
	const original = fixture.live.prompt(ORIGINAL).catch(error => String(error));
	await retryStarted;
	// A run the session's own checks did not start answers during the backoff and closes the saga.
	await fixture.live.agent.prompt({ role: "user", content: "RIVAL_RUN", timestamp: Date.now() });
	expect(await settlesWithin(retrySkipped, 3000)).toBe(true);
	expect(await settlesWithin(original, 3000)).toBe(true);

	// Two seed requests, the original's failed one and the rival run's.
	expect(fixture.requests).toHaveLength(4);
	expect(fixture.retryEnds).toEqual([{ attempt: 1, success: true }]);
	expect(fixture.live.getLastAssistantMessage()?.stopReason).toBe("stop");
}, 20_000);

it("records no stop for a turn whose retry continuation compaction dropped after an earlier stop", async () => {
	const fixture = await seededSession();
	const skips = retrySkips();
	const firstRetry = fixture.nextRetryStart();
	const stoppedPrompt = fixture.live.prompt(STOPPED).catch(error => String(error));
	await firstRetry;
	// The user stops the first retry.
	fixture.live.abortRetry();
	expect(await settlesWithin(stoppedPrompt, 3000)).toBe(true);
	const stoppedAfterStop = fixture.stoppedTurns();

	// Compaction owns the session when the next turn's backoff (500-900 ms) ends, so its retry's continuation is dropped.
	const secondRetry = fixture.nextRetryStart();
	const retrySkipped = skips.next("session-unavailable");
	const original = fixture.live.prompt(ORIGINAL).catch(error => String(error));
	await secondRetry;
	Object.defineProperty(fixture.live, "isCompacting", { configurable: true, get: () => true });
	expect(await settlesWithin(retrySkipped, 3000)).toBe(true);
	Reflect.deleteProperty(fixture.live, "isCompacting");
	expect(await settlesWithin(original, 3000)).toBe(true);

	// Two seed requests and each turn's failed request; neither retry is sent. The dropped retry adds no stop record.
	expect(fixture.requests).toHaveLength(4);
	expect({ retryEnds: fixture.retryEnds, stoppedTurns: fixture.stoppedTurns() }).toEqual({
		retryEnds: [
			{ attempt: 1, success: false },
			{ attempt: 1, success: false },
		],
		stoppedTurns: stoppedAfterStop,
	});
}, 20_000);

it("an old retry whose backoff ends while a newer run's terminal error is still settling strips it and sends, as the parent's did", async () => {
	const rejected = "The following request has a terminal error";
	const { live, requests } = session({
		tools: [NOOP],
		answer: attempt =>
			(
				[
					TOOL_CALL,
					{ stopReason: "error", errorMessage: BACKOFF_RATE_LIMIT },
					{ stopReason: "error", errorMessage: rejected },
				] satisfies MockResponse[]
			)[attempt - 1] ?? DONE,
	});
	// The newer run's terminal error, held in its saga bookkeeping until the old backoff has ended.
	const newerPersisting = Promise.withResolvers<void>();
	const releasePersistence = Promise.withResolvers<void>();
	const persist = TurnRecovery.prototype.persistTerminalEmptyErrorTurn;
	vi.spyOn(TurnRecovery.prototype, "persistTerminalEmptyErrorTurn").mockImplementation(async function (
		this: TurnRecovery,
		message,
	) {
		if (message.errorMessage === rejected) {
			newerPersisting.resolve();
			await releasePersistence.promise;
		}
		return persist.call(this, message);
	});
	// What the old retry's continuation did: failed before its request, or sent it and got the answer.
	const outcome = Promise.withResolvers<string>();
	const warn = logger.warn.bind(logger);
	vi.spyOn(logger, "warn").mockImplementation((message: string, context?: Record<string, unknown>) => {
		if (message === "agent.continue failed after scheduling" && context?.source === "automatic-retry") {
			outcome.resolve("failed locally");
		}
		return warn(message, context);
	});
	const waits = holdRetryWaits();
	waits.release();
	const ends: { success: boolean; finalError?: string }[] = [];
	live.subscribe(event => {
		if (
			event.type === "message_end" &&
			event.message.role === "assistant" &&
			event.message.content.some(block => block.type === "text" && block.text === "Done.")
		) {
			outcome.resolve("sent and answered");
		}
		if (event.type === "auto_retry_end") ends.push({ success: event.success, finalError: event.finalError });
	});
	let newer: Promise<unknown> | undefined;
	let observed: string | undefined;
	try {
		await live.steer("Run the tool, then answer");
		await waits.backingOff;
		newer = live.sendCustomMessage(
			{ customType: "test", content: "Answer a newer turn", display: true },
			{ triggerTurn: true },
		);
		await newerPersisting.promise;
		await live.agent.waitForIdle();
		// The newer run's request and its error, the context's tail, before the old backoff ends.
		expect(requests).toHaveLength(3);
		expect(live.messages.findLast(message => message.role === "assistant")).toMatchObject({ errorMessage: rejected });
		waits.releaseBackoff();
		// 2 s is far past the retry's answer here (milliseconds): a continuation that never ends fails the row on this
		// check rather than on the test's timeout.
		observed = (await settlesWithin(outcome.promise, 2000)) ? await outcome.promise : "nothing within 2 s";
	} finally {
		waits.releaseBackoff();
		releasePersistence.resolve();
		await newer;
		await live.waitForIdle();
	}

	// As the parent: the old retry's request goes out, and its answer closes the saga and is the run's reply.
	expect(observed).toBe("sent and answered");
	expect(requests).toHaveLength(4);
	expect(ends).toEqual([{ success: true, finalError: undefined }]);
	expect(live.getLastAssistantMessage()?.stopReason).toBe("stop");
});

it("a run started while the retry's 1 ms wait is held answers, and the old continuation sends nothing", async () => {
	const { live, requests } = session({
		tools: [NOOP],
		answer: attempt =>
			[TOOL_CALL, { stopReason: "error", errorMessage: BACKOFF_RATE_LIMIT } satisfies MockResponse][attempt - 1] ??
			DONE,
	});
	const ends: { success: boolean; finalError?: string }[] = [];
	live.subscribe(event => {
		if (event.type === "auto_retry_end") ends.push({ success: event.success, finalError: event.finalError });
	});
	const waits = holdRetryWaits();
	waits.releaseBackoff();

	await live.steer("Answer the question");
	await waits.held;
	// The session reads as idle while the retry's continuation waits: a run started from the context's end answers.
	await live.agent.prompt([]);
	await live.agent.waitForIdle();
	waits.release();
	await live.waitForIdle();

	expect(requests).toHaveLength(3);
	expect(ends).toEqual([{ success: true, finalError: undefined }]);
	expect(waits.skips).toEqual(["should-continue-false"]);
	expect(live.getLastAssistantMessage()?.stopReason).toBe("stop");
});

it("control: a retry whose 1 ms wait ends with no other run sends its request and answers", async () => {
	const { live, requests } = session({
		tools: [NOOP],
		answer: attempt =>
			[TOOL_CALL, { stopReason: "error", errorMessage: RATE_LIMIT } satisfies MockResponse][attempt - 1] ?? DONE,
	});
	const skips = retrySkips();
	await live.prompt("Run the tool, then answer");
	await live.waitForIdle();

	expect(requests).toHaveLength(3);
	expect(skips.reasons).toEqual([]);
	expect(live.getLastAssistantMessage()?.stopReason).toBe("stop");
});
