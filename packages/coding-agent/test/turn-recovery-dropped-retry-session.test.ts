/**
 * A scheduled automatic retry that its session skips (`should-continue-false`) must end the run on the failure it
 * would have replaced, through the real `AgentSession` host: its `retainTerminalFailure`, prompt generation and run
 * identity (`endedLatestRun`).
 *
 * The saga is ended the moment the retry is scheduled, before its 1 ms continuation starts, as a route stop ends it
 * (`TurnRecovery.endTurnOnRouteStop`, which takes the saga before its first await). Nothing else starts a run, so
 * the continuation's predicate is false: the live skip, which process 355066 logged 69 times up to 16:30Z on
 * 2026-12-29. One row holds the retry's 1 ms wait open; the later rows start a newer run while the failed run's end
 * settles or while its retry backs off, and the old retry's skip must then leave the turn to that newer run: it keeps
 * no 429 over a reply that run gave. A newer run that gave no reply, and whose end read the 429 as its own as that end
 * arrived, is the run that ended on the 429: the skip then ends the run on it. Two rows keep paths the skip must not
 * change: a retry the user cancels ends as cancelled, and an old retry's skip leaves a newer retry to run.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import { ASIDE_MESSAGE_COMMIT, Agent, type AgentTool, type CommittableAsideMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { GoalRuntime } from "@oh-my-pi/pi-coding-agent/goals/runtime";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const MODEL = getBundledModel("anthropic", "claude-sonnet-4-5");
if (!MODEL) throw new Error("Missing bundled test model");
const ROUTE = `${MODEL.provider}/${MODEL.id}`;

const RATE_LIMIT =
	'429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your rate limit"}} retry-after-ms=5';
const OVERLOADED =
	'503 {"type":"error","error":{"type":"overloaded_error","message":"Service is overloaded"}} retry-after-ms=5';
const RATE_LIMITED: MockResponse = { stopReason: "error", errorMessage: RATE_LIMIT };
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

/** A session on one model whose provider answers request `attempt` (1-based) with `answer(attempt)`. */
function session(options: { answer: (attempt: number) => MockResponse; tools?: AgentTool[] }): {
	live: AgentSession;
	requests: Context[];
} {
	const dir = TempDir.createSync("@pi-dropped-retry-session-");
	const auth = createInMemoryAuthStorage();
	auth.keys.setRuntime("anthropic", "test-key");
	const requests: Context[] = [];
	const mock = createMockModel({
		handler: context => {
			requests.push(context);
			return options.answer(requests.length);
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

async function turn(live: AgentSession, text: string): Promise<void> {
	await live.prompt(text);
	await live.waitForIdle();
}

function lastAssistant(live: AgentSession): AssistantMessage | undefined {
	const message = live.messages.findLast(entry => entry.role === "assistant");
	return message?.role === "assistant" ? message : undefined;
}

/**
 * Stops every later run before its first request, as the cost cap does: no turn opens, so the run ends with no reply.
 * (A route hook's stop gives the run its own error reply here.)
 */
function stopBeforeRequest(live: AgentSession, reason: string): void {
	cleanups.push(live.agent.addBeforeModelCall(() => ({ stop: true, reason })));
}

/** Ends each saga as soon as its retry is scheduled, as a route stop would, so the retry's continuation is skipped. */
function endSagaOnceScheduled(): void {
	const handleRetryableError = TurnRecovery.prototype.handleRetryableError;
	vi.spyOn(TurnRecovery.prototype, "handleRetryableError").mockImplementation(async function (
		this: TurnRecovery,
		...args: Parameters<TurnRecovery["handleRetryableError"]>
	) {
		const retrying = await handleRetryableError.apply(this, args);
		if (retrying) {
			void this.endTurnOnRouteStop(args[0], {
				code: "no_route",
				reason: "No route serves the run",
				retryable: false,
				route: ROUTE,
			});
		}
		return retrying;
	});
}

/**
 * Holds the automatic retry's 1 ms wait (`scheduler.wait` in `AgentSession.#schedulePostPromptTask`) until
 * `release`. The session logs `agent.continue scheduled` just before that wait, in the same synchronous step.
 * `onSkip` runs as the session logs the retry's skip, just before the skip's own handler runs.
 */
function holdRetryWait(onSkip?: () => void): { held: Promise<void>; release: () => void } {
	const held = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	let retryScheduled = false;
	const debug = logger.debug.bind(logger);
	vi.spyOn(logger, "debug").mockImplementation((message: string, context?: Record<string, unknown>) => {
		if (context?.source === "automatic-retry") {
			if (message === "agent.continue scheduled") retryScheduled = true;
			if (message === "agent.continue skipped after scheduling") onSkip?.();
		}
		return debug(message, context);
	});
	const wait = scheduler.wait.bind(scheduler);
	vi.spyOn(scheduler, "wait").mockImplementation((delay: number, options?: { signal?: AbortSignal }) => {
		if (!retryScheduled) return wait(delay, options);
		retryScheduled = false;
		held.resolve();
		return released.promise;
	});
	return { held: held.promise, release: () => released.resolve() };
}

/**
 * Holds the next two automatic retries' 1 ms waits (`scheduler.wait` in `AgentSession.#schedulePostPromptTask`) until
 * `release`, which lets both go in the order they were scheduled. `held[n]` resolves once wait `n` is held.
 */
function holdRetryWaits(): { held: Promise<void>[]; release: () => void } {
	const held = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	const released = Promise.withResolvers<void>();
	let scheduled = 0;
	let waits = 0;
	const debug = logger.debug.bind(logger);
	vi.spyOn(logger, "debug").mockImplementation((message: string, context?: Record<string, unknown>) => {
		if (context?.source === "automatic-retry" && message === "agent.continue scheduled") scheduled++;
		return debug(message, context);
	});
	const wait = scheduler.wait.bind(scheduler);
	vi.spyOn(scheduler, "wait").mockImplementation((delay: number, options?: { signal?: AbortSignal }) => {
		// The session logs `agent.continue scheduled` just before the retry's wait, in the same synchronous step.
		if (waits >= scheduled || waits >= held.length) return wait(delay, options);
		held[waits++].resolve();
		return released.promise;
	});
	return { held: held.map(entry => entry.promise), release: () => released.resolve() };
}

async function run(endSaga: boolean, failure: string = RATE_LIMIT) {
	const { live, requests } = session({
		tools: [NOOP],
		answer: attempt =>
			[TOOL_CALL, { stopReason: "error", errorMessage: failure } satisfies MockResponse][attempt - 1] ?? DONE,
	});
	const ends: { success: boolean; finalError?: string }[] = [];
	live.subscribe(event => {
		if (event.type === "auto_retry_end") ends.push({ success: event.success, finalError: event.finalError });
	});
	if (endSaga) endSagaOnceScheduled();
	await turn(live, "Run the tool, then answer");
	return { live, requests: requests.length, ends };
}

/** The run's reply as a reader gets it (`AgentSession.getLastAssistantMessage`). */
interface Reply {
	stopReason: AssistantMessage["stopReason"] | undefined;
	errorMessage: string | undefined;
}

function reply(live: AgentSession): Reply {
	const last = live.getLastAssistantMessage();
	return { stopReason: last?.stopReason, errorMessage: last?.errorMessage };
}

/** A 429 whose backoff, 37 ms, names the backoff's own wait among the session's other waits. */
const BACKOFF_RATE_LIMIT = RATE_LIMIT.replace("retry-after-ms=5", "retry-after-ms=37");

/**
 * Holds the retry's backoff (`sleepLong`, one `scheduler.wait` of at most 37 ms) until `release`; the backoff then
 * ends at once, as its deadline has passed. No wall clock decides which run goes first.
 */
function holdBackoff(): { backingOff: Promise<void>; release: () => void } {
	const backingOff = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const wait = scheduler.wait.bind(scheduler);
	let held = false;
	vi.spyOn(scheduler, "wait").mockImplementation((delay: number, options?: { signal?: AbortSignal }) => {
		if (held || !(delay > 30 && delay <= 37)) return wait(delay, options);
		held = true;
		backingOff.resolve();
		return released.promise;
	});
	return { backingOff: backingOff.promise, release: () => released.resolve() };
}

/** The `ownsTurn` of each retry the session dropped (`A scheduled retry was dropped`), in order. */
function droppedRetries(): boolean[] {
	const owned: boolean[] = [];
	const warn = logger.warn.bind(logger);
	vi.spyOn(logger, "warn").mockImplementation((message: string, context?: Record<string, unknown>) => {
		if (message === "A scheduled retry was dropped") owned.push(context?.ownsTurn === true);
		return warn(message, context);
	});
	return owned;
}

/**
 * Holds the first run's end in its goal bookkeeping (`GoalRuntime.onAgentEnd`), which the session awaits before it
 * reads the run's reply, until `release`. `secondEnded` resolves once the next run's end has left the same
 * bookkeeping: that end reads its own reply in the microtask that follows.
 */
function holdFirstRunEnd(): { holding: Promise<void>; secondEnded: Promise<void>; release: () => void } {
	const holding = Promise.withResolvers<void>();
	const secondEnded = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const onAgentEnd = GoalRuntime.prototype.onAgentEnd;
	let ends = 0;
	vi.spyOn(GoalRuntime.prototype, "onAgentEnd").mockImplementation(async function (
		this: GoalRuntime,
		...args: Parameters<GoalRuntime["onAgentEnd"]>
	) {
		const end = ++ends;
		if (end === 1) {
			holding.resolve();
			await released.promise;
		}
		const result = await onAgentEnd.apply(this, args);
		if (end === 2) secondEnded.resolve();
		return result;
	});
	return { holding: holding.promise, secondEnded: secondEnded.promise, release: () => released.resolve() };
}

/**
 * Holds each of the first two run ends in its goal bookkeeping (`GoalRuntime.onAgentEnd`), which the session awaits
 * before it reads the run's reply, until `release(end)`. `left[end]` resolves once that end has left the bookkeeping:
 * it reads its reply and binds it to its run in the microtask run that follows.
 */
function holdTwoRunEnds(): { holding: Promise<void>[]; left: Promise<void>[]; release: (end: 0 | 1) => void } {
	const holding = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	const released = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	const left = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	const onAgentEnd = GoalRuntime.prototype.onAgentEnd;
	let ends = 0;
	vi.spyOn(GoalRuntime.prototype, "onAgentEnd").mockImplementation(async function (
		this: GoalRuntime,
		...args: Parameters<GoalRuntime["onAgentEnd"]>
	) {
		const end = ends++;
		if (end < 2) {
			holding[end].resolve();
			await released[end].promise;
		}
		const result = await onAgentEnd.apply(this, args);
		if (end < 2) left[end].resolve();
		return result;
	});
	return {
		holding: holding.map(held => held.promise),
		left: left.map(gone => gone.promise),
		release: end => released[end].resolve(),
	};
}

describe("a skipped automatic retry, in a real session", () => {
	it("control: with the saga left open, the retry runs and its answer is the run's reply", async () => {
		const { live, requests, ends } = await run(false);

		expect(requests).toBe(3);
		expect(reply(live)).toEqual({ stopReason: "stop", errorMessage: undefined });
		expect(ends).toEqual([{ success: true, finalError: undefined }]);
	});

	it.each([
		["429", RATE_LIMIT],
		["503", OVERLOADED],
	])(
		"with the saga ended before the retry starts, the run's reply is the %s, not the tool-call reply before it",
		async (status, failure) => {
			const { live, requests, ends } = await run(true, failure);

			// The retry sent nothing.
			expect(requests).toBe(2);
			expect(reply(live)).toEqual({ stopReason: "error", errorMessage: failure });
			// The retry took the failure out of the context; without it kept, the reader would get this reply.
			expect(lastAssistant(live)?.stopReason).toBe("toolUse");
			// The route stop ended the saga, once; the skip ends nothing more.
			expect(ends).toEqual([{ success: false, finalError: "No route serves the run" }]);
		},
	);

	it("a run started by prompt(): while the retry's 1 ms wait is held, a prompt is refused and a steer waits until the 429 is kept", async () => {
		const { live, requests } = session({
			tools: [NOOP],
			answer: attempt => [TOOL_CALL, RATE_LIMITED][attempt - 1] ?? DONE,
		});
		// The provider requests sent before each run started, and the run's reply at each run's end.
		const starts: number[] = [];
		const replies: Reply[] = [];
		live.subscribe(event => {
			if (event.type === "agent_start") starts.push(requests.length);
			if (event.type === "agent_end") replies.push(reply(live));
		});
		// The run's reply just after the retry's skip, before the steer's run starts.
		const atSkip: Reply[] = [];
		const owned = droppedRetries();
		const hold = holdRetryWait(() => queueMicrotask(() => atSkip.push(reply(live))));
		endSagaOnceScheduled();

		const first = turn(live, "Run the tool, then answer");
		await hold.held;
		await expect(live.prompt("A new question")).rejects.toThrow("Agent is already processing");
		await live.steer("Answer now");
		// 50 ms is 50 times the retry's own wait: room for any run the steer could start.
		await Bun.sleep(50);
		expect(starts).toEqual([0]);

		hold.release();
		await first;
		await live.waitForIdle();

		// The skip kept the 429 as the first run's reply; the steer's run, which started only after it, answered.
		expect(starts).toEqual([0, 2]);
		expect(requests).toHaveLength(3);
		expect(owned).toEqual([true]);
		expect(atSkip).toEqual([{ stopReason: "error", errorMessage: RATE_LIMIT }]);
		// As the parent: the session publishes one end for the two runs, the steer's.
		expect(replies).toEqual([{ stopReason: "stop", errorMessage: undefined }]);
	});

	it("a retry the user cancels while its 1 ms wait is held ends as cancelled: the skip keeps no 429", async () => {
		const { live, requests } = session({
			tools: [NOOP],
			answer: attempt => [TOOL_CALL, RATE_LIMITED][attempt - 1] ?? DONE,
		});
		const ends: { success: boolean; finalError?: string }[] = [];
		live.subscribe(event => {
			if (event.type === "auto_retry_end") ends.push({ success: event.success, finalError: event.finalError });
		});
		const owned = droppedRetries();
		const hold = holdRetryWait();

		const first = turn(live, "Run the tool, then answer");
		await hold.held;
		// Esc, or an RPC `abort_retry`, after the backoff and before the retry's request.
		live.abortRetry();
		hold.release();
		await first;
		await live.waitForIdle();

		expect(requests).toHaveLength(2);
		expect(ends).toEqual([{ success: false, finalError: "Retry cancelled" }]);
		// A cancelled retry is not a dropped one: the session keeps no 429 as the run's reply.
		expect(owned).toEqual([]);
		expect(reply(live)).toEqual({ stopReason: "toolUse", errorMessage: undefined });
	});

	it("an old retry's skip after a newer run's retry was scheduled leaves that retry to run", async () => {
		const { live, requests } = session({
			tools: [NOOP],
			answer: attempt => [TOOL_CALL, RATE_LIMITED, RATE_LIMITED][attempt - 1] ?? DONE,
		});
		const ends: { success: boolean; finalError?: string }[] = [];
		live.subscribe(event => {
			if (event.type === "auto_retry_end") ends.push({ success: event.success, finalError: event.finalError });
		});
		const owned = droppedRetries();
		const hold = holdRetryWaits();

		// A steer starts the first run, whose prompt bracket ends before its recovery does.
		await live.steer("Run the tool, then answer");
		await hold.held[0];
		// While the first retry's wait is held, an extension's `triggerTurn` starts a newer run, which fails too: its
		// retry is scheduled after the first, and its wait is held behind it.
		const newer = live.sendCustomMessage(
			{ customType: "test", content: "Answer the newer turn", display: true },
			{ triggerTurn: true },
		);
		await hold.held[1];
		hold.release();
		await newer;
		await live.waitForIdle();

		// The first retry's skip ended nothing; the newer retry sent its request and answered.
		expect(requests).toHaveLength(4);
		expect(ends).toEqual([{ success: true, finalError: undefined }]);
		expect(owned).toEqual([]);
		expect(reply(live)).toEqual({ stopReason: "stop", errorMessage: undefined });
	});

	it("a newer run that answers during the retry's backoff is the run's reply: the skip after it keeps no 429", async () => {
		const { live, requests } = session({
			tools: [NOOP],
			answer: attempt =>
				[TOOL_CALL, { stopReason: "error", errorMessage: BACKOFF_RATE_LIMIT } satisfies MockResponse][
					attempt - 1
				] ?? DONE,
		});
		const timeline: unknown[] = [];
		let starts = 0;
		const debug = logger.debug.bind(logger);
		vi.spyOn(logger, "debug").mockImplementation((message: string, context?: Record<string, unknown>) => {
			if (message.startsWith("agent.continue") && context?.source === "automatic-retry") {
				timeline.push([message, context.reason, starts]);
			}
			return debug(message, context);
		});
		// The backoff is held until the newer run has answered.
		const { backingOff, release } = holdBackoff();
		const answered = Promise.withResolvers<void>();
		live.subscribe(event => {
			if (event.type === "agent_start") timeline.push([event.type, ++starts]);
			if (event.type === "auto_retry_start") timeline.push([event.type, event.delayMs, live.isStreaming]);
			if (event.type === "auto_retry_end") {
				timeline.push([event.type, event.success, live.getLastAssistantMessage()?.stopReason]);
				if (event.success) answered.resolve();
			}
		});

		// A steer starts the first run, whose prompt bracket ends before its recovery does.
		await live.steer("Run the tool, then answer");
		await backingOff;
		// During the backoff the session reads as idle: an extension's `triggerTurn` starts a run of the same prompt.
		const newer = live.sendCustomMessage(
			{ customType: "test", content: "Answer the newer turn", display: true },
			{ triggerTurn: true },
		);
		await answered.promise;
		release();
		await newer;
		await live.waitForIdle();

		// The newer run answered and ended the saga; then the old retry's continuation was scheduled and skipped.
		expect(timeline).toEqual([
			["agent_start", 1],
			["auto_retry_start", 37, false],
			["agent_start", 2],
			["auto_retry_end", true, "stop"],
			["agent.continue scheduled", undefined, 2],
			["agent.continue skipped after scheduling", "should-continue-false", 2],
		]);
		expect(requests).toHaveLength(3);
		expect(reply(live)).toEqual({ stopReason: "stop", errorMessage: undefined });
	});

	it("a newer run that a gate stops with no reply, while the failed run's end settles, is the latest run: the old retry's skip leaves the turn to it", async () => {
		const { live, requests } = session({
			tools: [NOOP],
			answer: attempt => [TOOL_CALL, RATE_LIMITED][attempt - 1] ?? DONE,
		});
		const retries: (string | undefined)[] = [];
		live.subscribe(event => {
			if (event.type === "auto_retry_start") retries.push(event.errorMessage);
		});
		const owned = droppedRetries();
		const firstEnd = holdFirstRunEnd();
		endSagaOnceScheduled();

		await live.steer("Run the tool, then answer");
		await firstEnd.holding;
		// The newer run sends nothing: a gate stops it before any request, so it ends with no reply.
		stopBeforeRequest(live, "The newer run may send no request");
		const newer = live.sendCustomMessage(
			{ customType: "test", content: "Run with no request", display: true },
			{ triggerTurn: true },
		);
		// The first run's end resumes only after the newer run's end has read its reply: one macrotask lets that
		// read, which follows the bookkeeping in the same microtask run, go first.
		await firstEnd.secondEnded;
		await Bun.sleep(0);
		firstEnd.release();
		await newer;
		await live.waitForIdle();

		expect(requests).toHaveLength(2);
		// As the parent: the newer run's end reads the 429 as its own reply and retries it too; the gate stops that retry
		// before any request.
		expect(retries).toEqual([RATE_LIMIT, RATE_LIMIT]);
		// The newer run is the latest, so the old retry's skip leaves the turn to it.
		expect(owned).toEqual([false]);
	});

	it("a newer run that starts while the failed run's end settles and answers after the old retry's skip is the run's reply", async () => {
		const order: string[] = [];
		const { live, requests } = session({
			tools: [NOOP],
			answer: attempt => {
				order.push(`request ${attempt}`);
				return [TOOL_CALL, RATE_LIMITED][attempt - 1] ?? DONE;
			},
		});
		const retries: (string | undefined)[] = [];
		let starts = 0;
		live.subscribe(event => {
			if (event.type === "agent_start") starts++;
			if (event.type === "auto_retry_start") retries.push(event.errorMessage);
		});
		const owned = droppedRetries();
		const firstEnd = holdFirstRunEnd();
		endSagaOnceScheduled();
		const skipped = Promise.withResolvers<void>();
		const debug = logger.debug.bind(logger);
		vi.spyOn(logger, "debug").mockImplementation((message: string, context?: Record<string, unknown>) => {
			if (message === "agent.continue skipped after scheduling" && context?.source === "automatic-retry") {
				order.push(`skip ${String(context.reason)}`);
				skipped.resolve();
			}
			return debug(message, context);
		});

		await live.steer("Run the tool, then answer");
		await firstEnd.holding;
		// The newer run starts while the first run's end is held, and waits in its route hook for the old retry's skip
		// (2 s is far past that skip, milliseconds here). The first run's end binds its 429 after the newer run started.
		const routed = Promise.withResolvers<void>();
		live.agent.setRouteHook({
			choose: async () => {
				routed.resolve();
				await Promise.race([skipped.promise, Bun.sleep(2_000)]);
				return { model: MODEL };
			},
		});
		const newer = live.sendCustomMessage(
			{ customType: "test", content: "Answer the newer turn", display: true },
			{ triggerTurn: true },
		);
		await routed.promise;
		firstEnd.release();
		await newer;
		await live.waitForIdle();

		expect(order).toEqual(["request 1", "request 2", "skip should-continue-false", "request 3"]);
		expect(starts).toBe(2);
		expect(requests).toHaveLength(3);
		expect(retries).toEqual([RATE_LIMIT]);
		// The 429 belongs to the first run, and the newer run is the latest: the skip keeps no 429 over its answer.
		expect(owned).toEqual([false]);
		expect(reply(live)).toEqual({ stopReason: "stop", errorMessage: undefined });
	});

	it("a newer run that a gate stops with no reply, whose end read the 429 as it arrived, ends on the old retry's 429", async () => {
		const { live, requests } = session({
			tools: [NOOP],
			answer: attempt => [TOOL_CALL, RATE_LIMITED][attempt - 1] ?? DONE,
		});
		const retries: (string | undefined)[] = [];
		live.subscribe(event => {
			if (event.type === "auto_retry_start") retries.push(event.errorMessage);
		});
		const owned = droppedRetries();
		const ends = holdTwoRunEnds();
		const retryWait = holdRetryWait();
		endSagaOnceScheduled();

		await live.steer("Run the tool, then answer");
		await ends.holding[0];
		// The newer run sends nothing: a gate stops it before any request, so it ends with no reply. Its end arrives
		// while the first run's end still holds the 429 as the session's last reply.
		stopBeforeRequest(live, "The newer run may send no request");
		const newer = live.sendCustomMessage(
			{ customType: "test", content: "Run with no request", display: true },
			{ triggerTurn: true },
		);
		await ends.holding[1];
		// The first run's end takes the 429 and schedules its retry, whose 1 ms wait is held.
		ends.release(0);
		await retryWait.held;
		// The newer run's end then finds no reply after its awaits; one macrotask lets it bind what it read on arrival.
		ends.release(1);
		await ends.left[1];
		await Bun.sleep(0);
		retryWait.release();
		await newer;
		await live.waitForIdle();

		expect(requests).toHaveLength(2);
		expect(retries).toEqual([RATE_LIMIT]);
		// The newer run ended on the 429 its end read as it arrived, and nothing sent the retry: the run ends on the 429.
		expect(reply(live)).toEqual({ stopReason: "error", errorMessage: RATE_LIMIT });
		expect(owned).toEqual([true]);
	});

	it("a newer run whose prompt fails before the run starts publishes no start, but its end is the latest: the old retry's skip keeps no 429", async () => {
		const { live, requests } = session({
			tools: [NOOP],
			answer: attempt =>
				[TOOL_CALL, { stopReason: "error", errorMessage: BACKOFF_RATE_LIMIT } satisfies MockResponse][
					attempt - 1
				] ?? DONE,
		});
		let starts = 0;
		live.subscribe(event => {
			if (event.type === "agent_start") starts++;
		});
		const { backingOff, release } = holdBackoff();
		const newerError = "The newer prompt's input commit hook failed";

		await live.steer("Run the tool, then answer");
		await backingOff;
		// The core runs a prompt's input commit hook before the run starts; a hook that throws ends the prompt there.
		const failing: CommittableAsideMessage = {
			role: "user",
			content: "Start another run",
			timestamp: Date.now(),
			[ASIDE_MESSAGE_COMMIT]: () => {
				throw new Error(newerError);
			},
		};
		await live.agent.prompt(failing);
		release();
		await live.waitForIdle();

		// The core publishes no `agent_start` for a prompt that ends before its loop starts, so the old run's epoch still
		// reads as the latest. The newer run's `agent_end` still arrives after the old one, so the old 429 is not the
		// latest end's reply: the old retry's skip leaves the turn, as the parent does.
		expect(starts).toBe(1);
		expect(requests).toHaveLength(2);
		expect(reply(live)).toEqual({ stopReason: "toolUse", errorMessage: undefined });
		// As the parent: the old retry's strip of a failed tail after its backoff takes the newer error out of the
		// context, so the context ends on the tool-call reply.
		expect(lastAssistant(live)?.stopReason).toBe("toolUse");
	});

	it("a newer run that ends in a terminal error during the retry's backoff is the latest run: the old retry's skip keeps no 429", async () => {
		const rejected = "The newer run's request could not be represented";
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
		let starts = 0;
		const newerEnded = Promise.withResolvers<void>();
		live.subscribe(event => {
			if (event.type === "agent_start") starts++;
			if (event.type === "auto_retry_end" && event.finalError === rejected) newerEnded.resolve();
		});
		const owned = droppedRetries();
		const { backingOff, release } = holdBackoff();

		await live.steer("Run the tool, then answer");
		await backingOff;
		const newer = live.sendCustomMessage(
			{ customType: "test", content: "Answer the newer turn", display: true },
			{ triggerTurn: true },
		);
		// The newer run's error ended the saga; the old retry's backoff ends after it.
		await newerEnded.promise;
		release();
		await newer;
		await live.waitForIdle();

		expect(starts).toBe(2);
		expect(requests).toHaveLength(3);
		expect(owned).toEqual([false]);
		// As the parent: the old retry's strip of a failed tail after its backoff takes the newer error out of the
		// context, so the run's reply is the tool-call reply before it.
		expect(reply(live)).toEqual({ stopReason: "toolUse", errorMessage: undefined });
		expect(lastAssistant(live)?.stopReason).toBe("toolUse");
	});

	it("a newer run whose first reply ends while the failed run's end settles is the run's reply, and the 429 is not retried", async () => {
		// The newer run's first reply calls `wait`, which returns once a retry has begun, or after 1 s. The first run's
		// end reads the reply it finds after its awaits, the newer run's tool call, as the parent's does: no retry begins.
		const retryStarted = Promise.withResolvers<void>();
		const WAIT: AgentTool = {
			name: "wait",
			label: "Wait",
			description: "Returns once the retry has begun",
			parameters: type({}),
			execute: async () => {
				// 1 s is far past any retry start here (milliseconds).
				await Promise.race([retryStarted.promise, Bun.sleep(1_000)]);
				return { content: [{ type: "text", text: "ok" }] };
			},
		};
		const { live, requests } = session({
			tools: [NOOP, WAIT],
			answer: attempt =>
				(
					[
						TOOL_CALL,
						{ stopReason: "error", errorMessage: BACKOFF_RATE_LIMIT },
						{ content: [{ type: "toolCall", name: "wait", arguments: {} }] },
					] satisfies MockResponse[]
				)[attempt - 1] ?? DONE,
		});
		let starts = 0;
		let retryStarts = 0;
		const firstEnd = holdFirstRunEnd();
		live.subscribe(event => {
			if (event.type === "agent_start") starts++;
			// The first run's end resumes only once the newer run's first reply has ended.
			if (event.type === "message_end" && event.message.role === "assistant" && starts === 2) firstEnd.release();
			if (event.type === "auto_retry_start") {
				retryStarts++;
				retryStarted.resolve();
			}
		});
		const owned = droppedRetries();

		try {
			await live.steer("Run the tool, then answer");
			await firstEnd.holding;
			const newer = live.sendCustomMessage(
				{ customType: "test", content: "Answer the newer turn", display: true },
				{ triggerTurn: true },
			);
			await newer;
			await live.waitForIdle();
		} finally {
			firstEnd.release();
		}

		expect(starts).toBe(2);
		expect(retryStarts).toBe(0);
		expect(requests).toHaveLength(4);
		expect(owned).toEqual([]);
		expect(reply(live)).toEqual({ stopReason: "stop", errorMessage: undefined });
	});

	it("a newer run's 429 whose end arrives after the older run's end cleared the shared reply is still its run's reply", async () => {
		// The older run's end waits in goal bookkeeping until the newer run's 429 has ended; it then clears the shared
		// last reply before the newer run's `agent_end` arrives. That end takes its reply from its own messages.
		const { live, requests } = session({
			tools: [NOOP],
			answer: attempt =>
				(
					[
						TOOL_CALL,
						{ stopReason: "error", errorMessage: "First terminal error" },
						RATE_LIMITED,
					] satisfies MockResponse[]
				)[attempt - 1] ?? DONE,
		});
		const firstHeld = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const onAgentEnd = GoalRuntime.prototype.onAgentEnd;
		let ends = 0;
		vi.spyOn(GoalRuntime.prototype, "onAgentEnd").mockImplementation(function (
			this: GoalRuntime,
			...args: Parameters<GoalRuntime["onAgentEnd"]>
		) {
			if (++ends === 1) {
				firstHeld.resolve();
				return releaseFirst.promise;
			}
			return onAgentEnd.apply(this, args);
		});
		const wait = holdRetryWaits();
		const owned = droppedRetries();
		endSagaOnceScheduled();
		live.subscribe(event => {
			const message = event.type === "message_end" ? event.message : undefined;
			if (message?.role === "assistant" && message.errorMessage === RATE_LIMIT) releaseFirst.resolve();
		});

		try {
			await live.steer("Start the older run");
			await firstHeld.promise;
			const newer = live.sendCustomMessage(
				{ customType: "test", content: "Start the newer run", display: true },
				{ triggerTurn: true },
			);
			await wait.held[0];
			wait.release();
			await newer;
			await live.waitForIdle();
		} finally {
			releaseFirst.resolve();
			wait.release();
		}

		expect(requests).toHaveLength(3);
		expect(owned).toEqual([true]);
		expect(reply(live)).toEqual({ stopReason: "error", errorMessage: RATE_LIMIT });
	});
});
