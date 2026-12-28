/**
 * `retry.rateLimitMaxTotalDelayMs`: the waits a turn makes after HTTP 429 rate limits, wherever the
 * fallback chain has moved it, add up to at most the setting. A stated wait is never cut short: when the
 * next one does not fit, the turn goes to a model that can serve now or ends. Unset, nothing changes.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { CacheWarmer } from "@oh-my-pi/pi-coding-agent/session/cache-warmer";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "../src/ui/theme/service";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

const FIRST = "claude-opus-5-5";
const SECOND = "claude-fable-5-2";
const THIRD = "claude-opus-5";
/** `retry.maxDelayMs` and the total: one stated wait of {@link WAIT_S} fits under either, two do not fit the total. */
const LIMIT_MS = 310_000;
const WAIT_S = 301;
const WAIT_MS = WAIT_S * 1000;
/** Under and over the default `retry.rateLimitFallbackMaxContextTokens` of 100,000. */
const SMALL_CONTEXT_TOKENS = 50_000;
const LARGE_CONTEXT_TOKENS = 150_000;
const TOTAL = { "retry.rateLimitMaxTotalDelayMs": LIMIT_MS };
const WALKS = { "retry.rateLimitWalksChain": true };
/** A backstop so a session that cycles ends its turn instead of hanging the test. */
const MAX_REQUESTS = 12;

/** How a request is refused: a 429 that states a wait of this many seconds, or an HTTP 500. */
type Refusal = number | "server-error";

function anthropicModel(id: string): Model<Api> {
	const model = getBundledModel("anthropic", id);
	if (!model) throw new Error(`Expected bundled anthropic/${id}`);
	return model;
}

function usage(input: number): AssistantMessage["usage"] {
	return {
		input,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** The refusal as the Anthropic provider finalizes it: HTTP status, JSON body, and any `retry-after` header. */
function finalizeRefusal(refusal: Refusal, model: string): Promise<AIError.FinalizeResult> {
	const [status, type, message] =
		refusal === "server-error"
			? [500, "api_error", "Internal server error"]
			: [429, "rate_limit_error", `priority shed: retry after ${refusal} s`];
	const body = JSON.stringify({ type: "error", error: { type, message } });
	return AIError.finalize(
		Object.assign(new Error(`${status} ${body}`), {
			status,
			headers: refusal === "server-error" ? {} : { "retry-after": String(refusal), "x-should-retry": "false" },
		}),
		{ api: "anthropic-messages", provider: "anthropic", model },
	);
}

/** A stream that ends with `refusal` after `requestMs` of clock time, as a provider stream does. */
function refusedStream(
	model: Model<Api>,
	refusal: Refusal,
	requestMs: number,
	onRefused: () => void,
): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	void (async () => {
		const failure = await finalizeRefusal(refusal, model.id);
		if (requestMs > 0) await scheduler.wait(requestMs);
		onRefused();
		const error: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: usage(0),
			stopReason: failure.stopReason,
			errorMessage: failure.message,
			errorStatus: failure.status,
			errorId: failure.id,
			errorRetryAfterMs: failure.retryAfterMs,
			timestamp: Date.now(),
		};
		stream.push({ type: "error", reason: "error", error });
	})();
	return stream;
}

const NOOP: AgentTool = {
	name: "noop",
	label: "Noop",
	description: "Does nothing",
	parameters: { type: "object", properties: {} },
	execute: async () => ({ content: [{ type: "text", text: "done" }] }),
};

/** An answer from `model` that calls {@link NOOP}, so its turn goes on with another request. */
function toolCallStream(model: Model<Api>, inputTokens: number): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: "call_1", name: NOOP.name, arguments: {} }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: usage(inputTokens),
			stopReason: "toolUse",
			timestamp: Date.now(),
		};
		stream.push({ type: "start", partial: message });
		stream.push({ type: "done", reason: "toolUse", message });
	});
	return stream;
}

/** A plain-text answer from `model` whose usage reports `inputTokens` of prompt. */
function answerStream(model: Model<Api>, text: string, inputTokens: number): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: usage(inputTokens),
			stopReason: "stop",
			timestamp: Date.now(),
		};
		stream.push({ type: "start", partial: message });
		stream.push({ type: "text_start", contentIndex: 0, partial: message });
		stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
		stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
		stream.push({ type: "done", reason: "stop", message });
	});
	return stream;
}

/** Advances the clocks as {@link mockSchedulerWaitWithClock} does, but holds the first long wait until its abort. */
function mockClockHoldingFirstWait(holdMs: number): Promise<void> {
	const waits = mockSchedulerWaitWithClock();
	const advance = waits.getMockImplementation();
	const started = Promise.withResolvers<void>();
	let holding = true;
	waits.mockImplementation(async (delayMs, options) => {
		if (holding && delayMs >= holdMs) {
			holding = false;
			started.resolve();
			const aborted = Promise.withResolvers<void>();
			options?.signal?.addEventListener("abort", () => aborted.reject(options.signal?.reason), { once: true });
			await aborted.promise;
		}
		await advance?.(delayMs, options);
	});
	return started.promise;
}

interface SentRequest {
	model: string;
	prompt: number;
	sentAtMs: number;
	/** When its refusal arrived plus the wait that refusal stated: no request goes to this model before then. */
	mayResendAtMs?: number;
}

describe("retry.rateLimitMaxTotalDelayMs", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeAll(async () => {
		tempDir = TempDir.createSync("@pi-retry-wait-budget-");
		await initTheme();
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	beforeEach(() => {
		modelRegistry.clearSuppressedSelectors();
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		vi.restoreAllMocks();
	});

	/**
	 * A session on {@link FIRST} with one answered turn. Each later request is refused as `refuses` says for its
	 * model, its 1-based attempt on that model in its prompt, and its prompt, and answered when it says nothing.
	 */
	async function openSession(options: {
		refuses: (request: { model: string; attempt: number; prompt: number }) => Refusal | undefined;
		contextTokens?: number;
		settings?: Record<string, unknown>;
		chains?: Record<string, string[]>;
		requestMs?: number;
		/** Whether an answered request calls a tool, by the same three counts. */
		callsTool?: (request: { model: string; attempt: number; prompt: number }) => boolean;
	}) {
		const contextTokens = options.contextTokens ?? SMALL_CONTEXT_TOKENS;
		const requests: SentRequest[] = [];
		let prompt = 0;
		let seeded = false;
		// Started for each request as `createAgentSession` starts it; its refresh is a request of its own.
		const cacheWarmer = new CacheWarmer({
			stream: model => answerStream(model, "warm", contextTokens),
			getPromptTokens: () => contextTokens,
			getMode: () => "streaming",
		});
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model: anthropicModel(FIRST), systemPrompt: ["Test"], tools: [NOOP], messages: [] },
			streamFn: (model, context, streamOptions) => {
				if (!seeded) {
					seeded = true;
					return answerStream(model, "Seeded turn", contextTokens);
				}
				cacheWarmer.start({ model, context, options: { ...streamOptions } }, () => undefined);
				const attempt =
					requests.filter(request => request.prompt === prompt && request.model === model.id).length + 1;
				const request: SentRequest = { model: model.id, prompt, sentAtMs: Date.now() };
				requests.push(request);
				const counts = { model: model.id, attempt, prompt };
				const refusal = requests.length < MAX_REQUESTS ? options.refuses(counts) : undefined;
				if (refusal === undefined) {
					return options.callsTool?.(counts)
						? toolCallStream(model, contextTokens)
						: answerStream(model, `Answered on ${model.id}`, contextTokens);
				}
				return refusedStream(model, refusal, options.requestMs ?? 0, () => {
					if (refusal !== "server-error") request.mayResendAtMs = Date.now() + refusal * 1000;
				});
			},
		});
		const opened = new AgentSession({
			agent,
			cacheWarmer,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.baseDelayMs": 1,
				"retry.maxRetries": 2,
				"retry.maxDelayMs": LIMIT_MS,
				"retry.fallbackChains": options.chains ?? {
					[`anthropic/${FIRST}`]: [`anthropic/${SECOND}`, `anthropic/${THIRD}`],
				},
				...options.settings,
			}),
			modelRegistry,
		});
		session = opened;
		const retryDelays: number[] = [];
		const retryEnds: { success: boolean; finalError?: string; resetAtMs?: number }[] = [];
		const warmingAtRetry: string[] = [];
		opened.subscribe(event => {
			if (event.type === "auto_retry_start") {
				retryDelays.push(event.delayMs);
				warmingAtRetry.push(cacheWarmer.status.state);
			}
			if (event.type === "auto_retry_end") {
				const { success, finalError, resetAtMs } = event;
				retryEnds.push({ success, finalError, resetAtMs });
			}
		});
		await opened.prompt("Seed the session");
		await opened.waitForIdle();
		return {
			session: opened,
			retryDelays,
			retryEnds,
			warmingAtRetry,
			/** Sends `text`; the clock time the turn took, all of it waits unless `requestMs` is set. */
			async turn(text: string): Promise<number> {
				prompt++;
				const startedAt = Date.now();
				await opened.prompt(text);
				await opened.waitForIdle();
				return Date.now() - startedAt;
			},
			modelsOf(promptIndex: number) {
				return requests.filter(request => request.prompt === promptIndex).map(request => request.model);
			},
			last() {
				const last = opened.messages.at(-1);
				if (last?.role !== "assistant") throw new Error("Expected a final assistant message");
				return last;
			},
			/** The requests that went to a model before the wait its last refusal stated had passed. */
			earlyResends() {
				return requests.filter((request, index) => {
					const refused = requests
						.slice(0, index)
						.findLast(earlier => earlier.model === request.model && earlier.mayResendAtMs !== undefined);
					return refused?.mayResendAtMs !== undefined && request.sentAtMs < refused.mayResendAtMs;
				});
			},
		};
	}

	/** Asserts a turn's waits: `waitedMs` of clock time, with room for the test's own run time. */
	function expectWaited(turnMs: number, waitedMs: number): void {
		expect(turnMs).toBeGreaterThanOrEqual(waitedMs);
		expect(turnMs).toBeLessThan(waitedMs + 5_000);
	}

	it("leaves the waits, the walk and the cache warming as they are when unset", async () => {
		mockSchedulerWaitWithClock();
		const run = await openSession({ refuses: ({ model }) => (model === THIRD ? undefined : WAIT_S) });
		expectWaited(await run.turn("Answer after the shed"), 4 * WAIT_MS);

		// Each model waits out its own attempts, and the walk goes back to the first once its stated wait is over.
		expect(run.modelsOf(1)).toEqual([FIRST, FIRST, FIRST, SECOND, SECOND, FIRST, FIRST, THIRD]);
		expect(run.retryDelays).toEqual([WAIT_MS, WAIT_MS, 0, WAIT_MS, 0, WAIT_MS, 0]);
		expect(new Set(run.warmingAtRetry)).toEqual(new Set(["scheduled"]));
		expect(run.last()).toMatchObject({ stopReason: "stop", model: THIRD });
	});

	it("waits the full stated wait on the same model when it fits, with the refused request's warm-up stopped", async () => {
		mockSchedulerWaitWithClock();
		const run = await openSession({
			refuses: ({ model, attempt }) => (model === FIRST && attempt === 1 ? WAIT_S : undefined),
			settings: TOTAL,
		});
		expectWaited(await run.turn("Answer after the shed"), WAIT_MS);

		expect(run.modelsOf(1)).toEqual([FIRST, FIRST]);
		expect(run.earlyResends()).toEqual([]);
		expect(run.warmingAtRetry).toEqual(["inactive"]);
		expect(run.last()).toMatchObject({ stopReason: "stop", model: FIRST });
	});

	it("moves down the chain with no second wait once the total cannot hold one", async () => {
		mockSchedulerWaitWithClock();
		const run = await openSession({
			refuses: ({ model }) => (model === THIRD ? undefined : WAIT_S),
			settings: TOTAL,
		});
		expectWaited(await run.turn("Answer after the shed"), WAIT_MS);

		expect(run.modelsOf(1)).toEqual([FIRST, FIRST, SECOND, THIRD]);
		expect(run.retryDelays).toEqual([WAIT_MS, 0, 0]);
		expect(run.earlyResends()).toEqual([]);
		expect(run.last()).toMatchObject({ stopReason: "stop", model: THIRD });
	});

	it("charges a fallback's shorter wait to the same total", async () => {
		mockSchedulerWaitWithClock();
		const run = await openSession({
			// 301 s on the first model leaves 9 s: the second model's 5 s fits once, not twice.
			refuses: ({ model }) => (model === THIRD ? undefined : model === SECOND ? 5 : WAIT_S),
			settings: { ...TOTAL, "retry.maxRetries": 5 },
		});
		expectWaited(await run.turn("Answer after the shed"), WAIT_MS + 5_000);

		expect(run.modelsOf(1)).toEqual([FIRST, FIRST, SECOND, SECOND, THIRD]);
		expect(run.retryDelays).toEqual([WAIT_MS, 0, 5_000, 0]);
		expect(run.earlyResends()).toEqual([]);
		expect(run.last()).toMatchObject({ stopReason: "stop", model: THIRD });
	});

	it("ends the turn as every turn whose models all cool ends, when no model can take it", async () => {
		mockSchedulerWaitWithClock();
		const run = await openSession({ refuses: () => WAIT_S, settings: TOTAL });
		expectWaited(await run.turn("Answer after the shed"), WAIT_MS);

		expect(run.modelsOf(1)).toEqual([FIRST, FIRST, SECOND, THIRD]);
		const stop = run.session.lastRouteStop;
		expect(stop).toMatchObject({ code: "model_cooldown", retryable: true, route: `anthropic/${FIRST}` });
		expect(stop?.reason).toContain(`ms left of retry.rateLimitMaxTotalDelayMs (${LIMIT_MS}ms)`);
		expect(run.retryEnds).toEqual([{ success: false, finalError: stop?.reason, resetAtMs: stop?.retryAtMs }]);
	});

	it("ends a turn whose context may not move with the provider's error, naming the setting", async () => {
		mockSchedulerWaitWithClock();
		const run = await openSession({
			refuses: ({ model }) => (model === FIRST ? WAIT_S : undefined),
			contextTokens: LARGE_CONTEXT_TOKENS,
			settings: TOTAL,
		});
		expectWaited(await run.turn("Answer after the shed"), WAIT_MS);

		expect(run.modelsOf(1)).toEqual([FIRST, FIRST]);
		expect(run.last()).toMatchObject({ stopReason: "error", errorStatus: 429 });
		expect(run.retryEnds.at(-1)?.finalError).toContain(
			`Provider requested ${WAIT_MS}ms wait, exceeds the ${LIMIT_MS - WAIT_MS}ms left of retry.rateLimitMaxTotalDelayMs (${LIMIT_MS}ms). Original error: 429`,
		);
	});

	// `retry.rateLimitWalksChain` leaves each model at its first refusal, so the wait is the router's, for the
	// first model to stop cooling, and not a same-model retry's.
	it.each<{ name: string; settings: Record<string, unknown>; waits: number; models: string[] }>([
		{ name: "unset, the turn waits on", settings: {}, waits: 3, models: [FIRST, SECOND, THIRD, FIRST, FIRST, FIRST] },
		{ name: "set, the wait is counted", settings: TOTAL, waits: 1, models: [FIRST, SECOND, THIRD, FIRST] },
	])("a wait for the first model to stop cooling: $name", async ({ settings, waits, models }) => {
		mockSchedulerWaitWithClock();
		const run = await openSession({
			refuses: () => WAIT_S,
			settings: { ...WALKS, "retry.maxRetries": 5, ...settings },
		});
		expectWaited(await run.turn("Answer after the shed"), waits * WAIT_MS);

		expect(run.modelsOf(1)).toEqual(models);
		expect(run.earlyResends()).toEqual([]);
		expect(run.last().stopReason).toBe("error");
	});

	it("limits no wait after a server error", async () => {
		mockSchedulerWaitWithClock();
		const run = await openSession({
			// Every model fails with a 500, which cools it for 20 s; the first then answers.
			refuses: ({ attempt }) => (attempt === 1 ? "server-error" : undefined),
			settings: { "retry.rateLimitMaxTotalDelayMs": 1_000 },
		});
		expectWaited(await run.turn("Answer after the outage"), 20_000);

		expect(run.modelsOf(1)).toEqual([FIRST, SECOND, THIRD, FIRST]);
		expect(run.last()).toMatchObject({ stopReason: "stop", model: FIRST });
	});

	it("leaves the whole total to a rate limit after a wait for a server error", async () => {
		mockSchedulerWaitWithClock();
		const run = await openSession({
			refuses: ({ attempt }) => (attempt === 1 ? WAIT_S : undefined),
			settings: TOTAL,
			chains: {},
		});
		modelRegistry.suppressSelector(`anthropic/${FIRST}`, Date.now() + 20_000, "error: 500");
		expectWaited(await run.turn("Answer after the outage"), 20_000 + WAIT_MS);

		expect(run.modelsOf(1)).toEqual([FIRST, FIRST]);
		expect(run.last()).toMatchObject({ stopReason: "stop", model: FIRST });
	});

	// `retry.maxDelayMs` holds each wait, the total their sum: whichever is passed first moves the turn on.
	it.each([
		{ name: "the single wait", maxDelayMs: 60_000, totalMs: 200_000, waitS: 70, waitedMs: 0, sent: 1 },
		{ name: "the sum", maxDelayMs: 60_000, totalMs: 100_000, waitS: 50, waitedMs: 100_000, sent: 3 },
	])("holds a turn to $name when both limits are set", async ({ maxDelayMs, totalMs, waitS, waitedMs, sent }) => {
		mockSchedulerWaitWithClock();
		const run = await openSession({
			refuses: ({ model }) => (model === FIRST ? waitS : undefined),
			settings: {
				"retry.maxRetries": 5,
				"retry.maxDelayMs": maxDelayMs,
				"retry.rateLimitMaxTotalDelayMs": totalMs,
			},
		});
		expectWaited(await run.turn("Answer after the shed"), waitedMs);

		expect(run.modelsOf(1)).toEqual([...Array.from({ length: sent }, () => FIRST), SECOND]);
		expect(run.last()).toMatchObject({ stopReason: "stop", model: SECOND });
	});

	it("ends a turn on chains that name each other, with no request before a stated wait has passed", async () => {
		mockSchedulerWaitWithClock();
		const run = await openSession({
			refuses: () => WAIT_S,
			settings: { ...TOTAL, "retry.maxRetries": 5 },
			chains: { [`anthropic/${FIRST}`]: [`anthropic/${SECOND}`], [`anthropic/${SECOND}`]: [`anthropic/${FIRST}`] },
			// A refused request outlasts the stated wait, so a model the walk left no longer cools at its next step.
			requestMs: WAIT_MS + 1_000,
		});
		await run.turn("Answer after the shed");

		// The first model is asked once more, since the wait it stated is over; the second stays left.
		expect(run.modelsOf(1)).toEqual([FIRST, FIRST, SECOND, FIRST]);
		expect(run.retryDelays).toEqual([WAIT_MS, 0, 0]);
		expect(run.earlyResends()).toEqual([]);
		expect(run.last().stopReason).toBe("error");
	});

	it("counts the wait a turn starts with while its models cool, and gives each turn a total of its own", async () => {
		mockSchedulerWaitWithClock();
		const run = await openSession({
			refuses: ({ prompt, attempt }) => (prompt < 3 || attempt === 1 ? WAIT_S : undefined),
			settings: TOTAL,
			chains: {},
		});
		expectWaited(await run.turn("First"), WAIT_MS);
		expect(run.modelsOf(1)).toEqual([FIRST, FIRST]);

		// The first turn left its model cooling. This turn waits for it, is refused again, and may not wait twice.
		expectWaited(await run.turn("Second"), WAIT_MS);
		expect(run.modelsOf(2)).toEqual([FIRST]);
		expect(run.last().stopReason).toBe("error");

		modelRegistry.clearSuppressedSelectors();
		expectWaited(await run.turn("Third"), WAIT_MS);
		expect(run.modelsOf(3)).toEqual([FIRST, FIRST]);
		expect(run.last()).toMatchObject({ stopReason: "stop", model: FIRST });
	});

	it("starts the count again at an answer that came after a retry", async () => {
		mockSchedulerWaitWithClock();
		const run = await openSession({
			refuses: ({ attempt }) => (attempt === 1 || attempt === 3 ? WAIT_S : undefined),
			callsTool: ({ attempt }) => attempt === 2,
			settings: TOTAL,
			chains: {},
		});
		expectWaited(await run.turn("Use the tool"), 2 * WAIT_MS);

		expect(run.modelsOf(1)).toEqual([FIRST, FIRST, FIRST, FIRST]);
		expect(run.last()).toMatchObject({ stopReason: "stop", model: FIRST });
	});

	it("starts the count again at an answer that needed no retry", async () => {
		mockSchedulerWaitWithClock();
		const run = await openSession({
			// The turn waits for a cooling model, gets a tool call, and is refused once on the request after it.
			refuses: ({ attempt }) => (attempt === 2 ? WAIT_S : undefined),
			callsTool: ({ attempt }) => attempt === 1,
			settings: TOTAL,
			chains: {},
		});
		modelRegistry.suppressSelector(`anthropic/${FIRST}`, Date.now() + WAIT_MS, "error: 429", undefined, true);
		expectWaited(await run.turn("Use the tool"), 2 * WAIT_MS);

		expect(run.modelsOf(1)).toEqual([FIRST, FIRST, FIRST]);
		expect(run.last()).toMatchObject({ stopReason: "stop", model: FIRST });
	});

	it("gives the turn after one that ended before its first request a total of its own", async () => {
		const waits = mockSchedulerWaitWithClock();
		const run = await openSession({
			refuses: ({ attempt }) => (attempt === 1 ? WAIT_S : undefined),
			settings: TOTAL,
			chains: {},
		});
		// While the turn waits for its model, another session's refusal cools that model for as long again.
		const cool = () =>
			modelRegistry.suppressSelector(`anthropic/${FIRST}`, Date.now() + WAIT_MS, "error: 429", undefined, true);
		cool();
		const advance = waits.getMockImplementation();
		waits.mockImplementationOnce(async (delayMs, options) => {
			await advance?.(delayMs, options);
			cool();
		});
		expectWaited(await run.turn("Ask"), WAIT_MS);
		expect(run.modelsOf(1)).toEqual([]);
		expect(run.session.lastRouteStop).toMatchObject({ code: "model_cooldown" });

		modelRegistry.clearSuppressedSelectors();
		expectWaited(await run.turn("Ask again"), WAIT_MS);
		expect(run.modelsOf(2)).toEqual([FIRST, FIRST]);
		expect(run.last()).toMatchObject({ stopReason: "stop", model: FIRST });
	});

	it("gives the turn after a cancelled wait a total of its own", async () => {
		const waitStarted = mockClockHoldingFirstWait(WAIT_MS / 2);
		const run = await openSession({
			refuses: ({ attempt }) => (attempt === 1 ? WAIT_S : undefined),
			settings: TOTAL,
		});
		const cancelled = run.turn("Answer after the shed").catch(() => undefined);
		await waitStarted;
		run.session.abortRetry();
		await cancelled;
		expect(run.modelsOf(1)).toEqual([FIRST]);

		expectWaited(await run.turn("Ask again"), WAIT_MS);
		expect(run.modelsOf(2)).toEqual([FIRST, FIRST]);
		expect(run.last()).toMatchObject({ stopReason: "stop", model: FIRST });
	});
});
