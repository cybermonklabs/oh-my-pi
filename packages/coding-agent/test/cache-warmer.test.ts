import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import type { AssistantMessage, AssistantMessageEvent, SimpleStreamOptions, ToolChoice, Usage } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { Api, Model, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { factoryModel } from "../../ai/test/helpers/factory-droid";
import {
	type CacheBridgeCompactor,
	type CacheBridgeOutcome,
	CacheWarmer,
	type CacheRefreshOutcome,
	type CacheWarmerDeps,
	type CacheWarmingRefreshEnd,
	type CacheWarmingRefreshStart,
	type CacheWarmingStrategy,
	type CacheWarmStream,
	capCacheWarmingMode,
	getCacheWarmingDelayMs,
	getPromptCacheTtlMs,
	isReplayable,
	type PromptCacheChange,
	resolveBridgeCompactionThreshold,
} from "../src/session/cache-warmer";

const SHORT_DELAY_MS = 4.5 * 60_000; // 90% of the 300s short tier
const LONG_DELAY_MS = 54 * 60_000; // 90% of the 3600s long tier
const PROMPT_TOKENS = 100_000;
/** A gateway reusing the provider id: no `max_tokens: 0` pre-warm, so refreshes replay. */
const GATEWAY_BASE_URL = "https://claude-gateway.example.com";
const BEDROCK = "https://bedrock-runtime.us-east-1.amazonaws.com";

function makeModel<TApi extends Api = "anthropic-messages">(overrides: Partial<ModelSpec<TApi>> = {}): Model<TApi> {
	return buildModel({
		id: "claude-sonnet-5",
		name: "Claude Sonnet 5",
		api: "anthropic-messages",
		provider: "anthropic",
		// The official endpoint is what enables the 1h tier for OAuth seats.
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		input: ["text"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		promptCache: { short: 300, long: 3600 },
		contextWindow: 200_000,
		maxTokens: 8_192,
		...overrides,
	} as ModelSpec<TApi>);
}

type UsageTokens = Partial<Pick<Usage, "cacheRead" | "cacheWrite" | "output" | "cttl">>;

/** Usage with the given tokens; `dollars` overrides the billed total. */
function makeUsage(tokens: UsageTokens, dollars = 0): Usage {
	const usage: Usage = {
		input: 1,
		output: tokens.output ?? 0,
		cacheRead: tokens.cacheRead ?? 0,
		cacheWrite: tokens.cacheWrite ?? 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: dollars },
		...(tokens.cttl ? { cttl: tokens.cttl } : {}),
	};
	usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
	return usage;
}

function makeMessage(usage: Usage, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	return {
		role: "assistant",
		timestamp: Date.now(),
		content: [],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-5",
		usage,
		stopReason,
	};
}

type ReplayScript =
	/** Envelope carries `usage`, then the model starts generating (the warmer cuts it off). */
	| { kind: "generate"; usage: Usage }
	/** The replay completes without generating (e.g. a one-token cap on a non-thinking model). */
	| { kind: "done"; usage: Usage }
	/** A refresh stays in flight until its run is cancelled. */
	| { kind: "pending"; usage: Usage }
	/** The provider rejects the replay. */
	| { kind: "error" };

interface ReplayRecord {
	options?: SimpleStreamOptions;
	/** Event types the warmer actually consumed before it stopped reading. */
	consumed: AssistantMessageEvent["type"][];
	cutOff: boolean;
}

/** A provider event stream that honors the replay's abort signal like a real stream. */
function scriptedStream(script: ReplayScript, record: ReplayRecord): CacheWarmStream {
	const signal = record.options?.signal;
	const events: AssistantMessageEvent[] = [];
	let final: AssistantMessage;
	if (script.kind === "error") {
		final = makeMessage(makeUsage({}), "error");
		events.push({ type: "error", reason: "error", error: final });
	} else {
		const partial = makeMessage(script.usage);
		events.push({ type: "start", partial });
		if (script.kind === "generate") {
			events.push({ type: "thinking_start", contentIndex: 0, partial });
			events.push({ type: "thinking_delta", contentIndex: 0, delta: "more thinking", partial });
		}
		final = script.kind === "done" ? partial : makeMessage(script.usage, "aborted");
		if (script.kind === "done") events.push({ type: "done", reason: "stop", message: final });
	}
	return {
		async *[Symbol.asyncIterator]() {
			try {
				for (const event of events) {
					if (signal?.aborted) return;
					record.consumed.push(event.type);
					yield event;
				}
				if (script.kind === "pending" && !signal?.aborted) {
					const aborted = Promise.withResolvers<void>();
					signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
					await aborted.promise;
				}
			} finally {
				record.cutOff = signal?.aborted === true;
			}
		},
		result: () => Promise.resolve(final),
	};
}

const replayStream = (options: SimpleStreamOptions | undefined, usage = makeUsage({ cacheRead: PROMPT_TOKENS })) =>
	scriptedStream({ kind: "generate", usage }, { options, consumed: [], cutOff: false });

interface Harness {
	warmer: CacheWarmer;
	replays: ReplayRecord[];
	script: ReplayScript;
	promptTokens: number;
	mode: "off" | "streaming" | "idle";
	current: boolean;
	warmed: Array<{ message: AssistantMessage; extensionOverride: boolean }>;
	refreshes: Array<({ type: "start" } & CacheWarmingRefreshStart) | ({ type: "end" } & CacheWarmingRefreshEnd)>;
}

function harness(overrides: Partial<CacheWarmerDeps> = {}, script?: ReplayScript): Harness {
	const state: Omit<Harness, "warmer"> = {
		replays: [],
		script: script ?? { kind: "generate", usage: makeUsage({ cacheRead: PROMPT_TOKENS }) },
		promptTokens: PROMPT_TOKENS,
		mode: "idle",
		current: true,
		warmed: [],
		refreshes: [],
	};
	const warmer = new CacheWarmer({
		stream: (_model, _context, options) => {
			const record: ReplayRecord = { options, consumed: [], cutOff: false };
			state.replays.push(record);
			return scriptedStream(state.script, record);
		},
		getPromptTokens: () => state.promptTokens,
		getMode: () => state.mode,
		...overrides,
	});
	warmer.onWarmed = (message, extensionOverride) => state.warmed.push({ message, extensionOverride });
	warmer.onRefreshStart = refresh => state.refreshes.push({ type: "start", ...refresh });
	warmer.onRefreshEnd = refresh => state.refreshes.push({ type: "end", ...refresh });
	return Object.assign(state, { warmer });
}

/** Drains pending promise continuations after firing fake timers (no real time). */
async function drain(): Promise<void> {
	for (let i = 0; i < 100; i++) await Promise.resolve();
}

const change = (h: Harness): PromptCacheChange | undefined => (h.current ? undefined : { kind: "history" });

function start(h: Harness, options: SimpleStreamOptions = {}, model: Model = makeModel()): void {
	h.warmer.start({ model, context: { messages: [] }, options }, () => change(h));
}

async function advance(ms: number, times = 1): Promise<void> {
	for (let i = 0; i < times; i++) {
		vi.advanceTimersByTime(ms);
		await drain();
	}
}

/** A refresh lifecycle event for the default streaming anthropic model. */
function refreshEvent(
	type: "start" | "end",
	method: "replay" | "prewarm",
	end: object = {},
): Harness["refreshes"][number] {
	return {
		type,
		phase: "streaming",
		method,
		provider: "anthropic",
		model: "claude-sonnet-5",
		...end,
	} as Harness["refreshes"][number];
}

const nextWarmIn = (h: Harness, delay: number) => expect(h.warmer.status.nextWarmAt).toBe(Date.now() + delay);

describe("cache warming scheduling math", () => {
	test("caps, thresholds, and delays", () => {
		// A session cap lowers the configured mode but never raises it.
		expect(capCacheWarmingMode("idle", "streaming")).toBe("streaming");
		expect(capCacheWarmingMode("streaming", "idle")).toBe("streaming");
		expect(capCacheWarmingMode("off", "streaming")).toBe("off");
		// Bridge compaction starts at the lower of the window share and the token cap.
		expect(resolveBridgeCompactionThreshold(200_000, 60, 150_000)).toBe(120_000);
		expect(resolveBridgeCompactionThreshold(1_000_000, 60, 150_000)).toBe(150_000);
		expect(resolveBridgeCompactionThreshold(0, 60, 150_000)).toBe(150_000);
		// 90% of the TTL with a ten-second margin, clamped to 1ms, refusing tiny lifetimes.
		expect(getCacheWarmingDelayMs(300_000)).toBe(270_000);
		expect(getCacheWarmingDelayMs(3600_000)).toBe(3_240_000);
		expect(getCacheWarmingDelayMs(10_001)).toBe(1);
		expect(getCacheWarmingDelayMs(10_000)).toBeUndefined();
	});

	test("reads the tier matching the request retention and the OAuth default", () => {
		// PI_CACHE_RETENTION feeds the default tier; scrub it for the undefined-options assertions.
		const savedRetention = process.env.PI_CACHE_RETENTION;
		delete process.env.PI_CACHE_RETENTION;
		try {
			const model = makeModel();
			expect(getPromptCacheTtlMs(model, { cacheRetention: "short" })).toBe(300_000);
			expect(getPromptCacheTtlMs(model, { cacheRetention: "long" })).toBe(3_600_000);
			expect(getPromptCacheTtlMs(model, undefined)).toBe(300_000);
			// OAuth seats default to the 1h tier, but an explicit retention still wins.
			expect(getPromptCacheTtlMs(model, undefined, true)).toBe(3_600_000);
			expect(getPromptCacheTtlMs(model, { cacheRetention: "short" }, true)).toBe(300_000);
			// Never warms without a declared lifetime or with caching off.
			expect(getPromptCacheTtlMs({ ...model, promptCache: undefined }, undefined)).toBeUndefined();
			expect(getPromptCacheTtlMs(model, { cacheRetention: "none" })).toBeUndefined();
		} finally {
			if (savedRetention !== undefined) process.env.PI_CACHE_RETENTION = savedRetention;
		}
	});

	test("uses the actual short TTL when Bedrock emits its five-minute fallback for long retention", () => {
		const bedrockMessages = makeModel({
			provider: "amazon-bedrock",
			baseUrl: `${BEDROCK}/anthropic`,
			promptCache: { short: 300 },
			compat: { supportsLongCacheRetention: false },
		});
		expect(getPromptCacheTtlMs(bedrockMessages, { cacheRetention: "long" })).toBe(300_000);

		const converse = makeModel<"bedrock-converse-stream">({
			api: "bedrock-converse-stream",
			provider: "amazon-bedrock",
			baseUrl: BEDROCK,
			compat: {
				promptCacheMode: "explicit",
				supportsLongPromptCacheRetention: false,
				promptCacheMinimumTokens: 0,
				promptCacheMaximumCheckpoints: 2,
			},
		});
		expect(getPromptCacheTtlMs(converse, { cacheRetention: "long" })).toBe(300_000);
		converse.compat.supportsLongPromptCacheRetention = true;
		expect(getPromptCacheTtlMs(converse, { cacheRetention: "long" })).toBe(3_600_000);
	});

	test("rejects budget-based reasoning replays on Converse but preserves adaptive and effort models", () => {
		const model = makeModel({ thinking: { mode: "anthropic-budget-effort", efforts: [Effort.High] } });
		expect(isReplayable(model, { reasoning: Effort.High })).toBe(false);
		model.thinking = { mode: "anthropic-adaptive", efforts: [Effort.High] };
		expect(isReplayable(model, { reasoning: Effort.High })).toBe(true);
		expect(isReplayable(model, { reasoning: Effort.High, forceReasoningOff: true })).toBe(true);
		expect(isReplayable(model, undefined)).toBe(true);

		const bedrock = makeModel<"bedrock-converse-stream">({
			api: "bedrock-converse-stream",
			provider: "amazon-bedrock",
			baseUrl: BEDROCK,
			thinking: { mode: "budget", efforts: [Effort.High], requiresEffort: true },
			promptCache: undefined,
		});
		expect(isReplayable(bedrock, { reasoning: Effort.High })).toBe(false);
		expect(isReplayable(bedrock, undefined)).toBe(false);
		expect(isReplayable(bedrock, { forceReasoningOff: true })).toBe(false);
		bedrock.thinking = { mode: "anthropic-adaptive", efforts: [Effort.High], requiresEffort: true };
		expect(isReplayable(bedrock, { forceReasoningOff: true })).toBe(true);
		bedrock.thinking = { mode: "effort", efforts: [Effort.High] };
		expect(isReplayable(bedrock, { reasoning: Effort.High })).toBe(false);

		const openai = makeModel<"openai-responses">({
			id: "gpt-5.4",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://example.invalid",
		});
		expect(isReplayable(openai, { reasoning: Effort.High })).toBe(true);
	});
});

describe("cache warmer lifecycle", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		delete process.env.PI_CACHE_RETENTION;
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	test("cuts the replay off at the first generated block and re-arms on a cache hit", async () => {
		const h = harness();
		start(h, {}, makeModel({ baseUrl: GATEWAY_BASE_URL }));
		expect(h.warmer.status.state).toBe("scheduled");
		await advance(SHORT_DELAY_MS);
		// The replay's signal is aborted at `thinking_start`; the delta after it is never read.
		expect(h.replays).toMatchObject([
			{ options: { maxTokens: 1 }, cutOff: true, consumed: ["start", "thinking_start"] },
		]);
		const usage = h.warmed[0]?.message.usage;
		expect(usage?.cacheRead).toBe(PROMPT_TOKENS);
		expect(usage?.cost.total).toBeGreaterThan(0);
		expect(h.warmer.status.state).toBe("scheduled");
		expect(h.refreshes).toEqual([
			refreshEvent("start", "replay"),
			refreshEvent("end", "replay", { outcome: "hit", usage }),
		]);
		await advance(SHORT_DELAY_MS);
		expect(h.replays).toHaveLength(2);
	});

	test("stops after a refresh that re-wrote the prefix instead of reading it", async () => {
		const h = harness({}, { kind: "done", usage: makeUsage({ cacheWrite: PROMPT_TOKENS, output: 1 }) });
		start(h);
		await advance(SHORT_DELAY_MS);
		// The paid miss is still recorded.
		expect(h.warmed).toHaveLength(1);
		expect(h.warmer.status).toMatchObject({ state: "inactive", reason: "refresh missed the cache" });
		expect(h.refreshes).toMatchObject([
			{ type: "start" },
			{ outcome: "miss", usage: h.warmed[0]?.message.usage, warmingStopReason: "refresh missed the cache" },
		]);
		await advance(SHORT_DELAY_MS * 4);
		expect(h.replays).toHaveLength(1);
	});

	test("stops after a failed refresh instead of retrying every interval", async () => {
		const rejected = harness({}, { kind: "error" });
		start(rejected);
		await advance(SHORT_DELAY_MS);
		expect(rejected.warmer.status).toMatchObject({ state: "inactive", reason: "refresh failed" });
		expect(rejected.refreshes).toMatchObject([
			{ type: "start" },
			{ outcome: "error", usage: rejected.warmed[0]?.message.usage, warmingStopReason: "refresh failed" },
		]);

		const thrown = harness({
			stream: () => {
				throw new Error("network down");
			},
		});
		start(thrown);
		await advance(SHORT_DELAY_MS);
		expect(thrown.warmer.status).toMatchObject({ state: "inactive", reason: "refresh failed" });
		expect(thrown.refreshes).toEqual([
			refreshEvent("start", "prewarm"),
			refreshEvent("end", "prewarm", { outcome: "error", warmingStopReason: "refresh failed" }),
		]);
		expect(thrown.warmed).toEqual([]);
	});

	test("stops with the below-threshold reason for a tiny context", async () => {
		const h = harness();
		h.promptTokens = 1_000;
		start(h);
		await advance(SHORT_DELAY_MS);
		expect(h.replays).toHaveLength(0);
		expect(h.warmer.status).toMatchObject({ state: "inactive", reason: "expected savings below threshold" });
		expect(h.refreshes).toEqual([]);
	});

	test("idle phase uses a continuation probability", async () => {
		const h = harness();
		start(h);
		// The first refresh passes the $0.05 floor at probability 1 (streaming); settled, 15% drops below it.
		await advance(SHORT_DELAY_MS);
		expect(h.replays).toHaveLength(1);
		h.warmer.onAgentSettled();
		await advance(SHORT_DELAY_MS);
		expect(h.warmer.status).toMatchObject({
			state: "inactive",
			reason: "expected savings below threshold",
			decision: { continuationProbability: 0.15 },
		});
	});

	test.each([
		{ elapsed: 600_000, requests: 0 },
		{ elapsed: 290_001, requests: 0 },
		{ elapsed: 290_000, requests: 1 },
	])("makes $requests idle refresh requests when the timer wakes at $elapsed ms", async ({ elapsed, requests }) => {
		const h = harness();
		// Price a 100k-token prompt high enough to clear the idle savings floor.
		const model = makeModel({ cost: { input: 3, output: 15, cacheRead: 0.5, cacheWrite: 7.5 } });
		const touchedAt = Date.now();
		start(h, { cacheRetention: "short" }, model);
		h.warmer.onResponse(makeMessage(makeUsage({ cacheWrite: PROMPT_TOKENS })));
		h.warmer.onAgentSettled();
		// Suspend advances the wall clock without advancing the pending timer.
		vi.spyOn(Date, "now").mockReturnValue(touchedAt + elapsed);
		await advance(SHORT_DELAY_MS);
		expect(h.replays).toHaveLength(requests);
		if (requests === 0) {
			expect(h.warmer.status).toMatchObject({ state: "inactive", reason: "cache expiry safety margin reached" });
		}
	});

	test.each([
		{ late: 1, requests: 1 },
		{ late: 5_000, requests: 1 },
		{ late: 5_001, requests: 0 },
		{ late: 10_001, requests: 0 },
	])(
		"makes $requests idle refresh requests when an 11-second entry's timer wakes $late ms late",
		async ({ late, requests }) => {
			const h = harness();
			const model = makeModel({ cost: { input: 3, output: 15, cacheRead: 0.5, cacheWrite: 7.5 } });
			// buildModel reapplies catalog TTLs.
			model.promptCache = { short: 11 };
			const touchedAt = Date.now();
			start(h, { cacheRetention: "short" }, model);
			h.warmer.onResponse(makeMessage(makeUsage({ cacheWrite: PROMPT_TOKENS })));
			h.warmer.onAgentSettled();
			// Due ten seconds before the entry expires; a late timer still refreshes while five seconds remain.
			const delayMs = 1_000;
			expect(h.warmer.status.nextWarmAt).toBe(touchedAt + delayMs);
			vi.spyOn(Date, "now").mockReturnValue(touchedAt + delayMs + late);
			await advance(delayMs);
			expect(h.replays).toHaveLength(requests);
			if (requests === 0) {
				expect(h.warmer.status).toMatchObject({ state: "inactive", reason: "cache expiry safety margin reached" });
			}
		},
	);

	/**
	 * An idle 11-second entry, touched at `touchedAt`, whose refresh the provider holds until `release()`, as a
	 * request queued for a provider slot waits, then calls `onPayload` as it sends. A send the hook refuses never
	 * reaches `sends`, and ends as a provider ends a request it never sent: aborted, with no usage.
	 */
	function heldRefresh() {
		const release = Promise.withResolvers<void>();
		const sends: number[] = [];
		const sessionOnPayload = vi.fn();
		const unsent = makeMessage({ ...makeUsage({}), input: 0, totalTokens: 0 }, "aborted");
		const h = harness({
			stream: (model, _context, options) => {
				const replay = replayStream(options);
				return {
					async *[Symbol.asyncIterator](): AsyncGenerator<AssistantMessageEvent> {
						await release.promise;
						try {
							await options?.onPayload?.({}, model, options.signal);
						} catch {
							yield { type: "error", reason: "aborted", error: unsent };
							return;
						}
						sends.push(Date.now());
						yield* replay;
					},
					result: () => replay.result(),
				};
			},
		});
		const model = makeModel({ cost: { input: 3, output: 15, cacheRead: 0.5, cacheWrite: 7.5 } });
		// buildModel reapplies catalog TTLs.
		model.promptCache = { short: 11 };
		const arm = () => start(h, { cacheRetention: "short", onPayload: sessionOnPayload }, model);
		const touchedAt = Date.now();
		arm();
		h.warmer.onResponse(makeMessage(makeUsage({ cacheWrite: PROMPT_TOKENS })));
		h.warmer.onAgentSettled();
		return { h, sends, sessionOnPayload, touchedAt, arm, release: () => release.resolve() };
	}

	test.each([
		{ dispatchAt: 6_000, sends: 1 },
		{ dispatchAt: 6_001, sends: 0 },
		{ dispatchAt: 11_001, sends: 0 },
	])(
		"sends $sends refreshes when the provider holds an 11-second entry's refresh until $dispatchAt ms",
		async ({ dispatchAt, sends }) => {
			const held = heldRefresh();
			await advance(1_000);
			expect(held.h.refreshes).toMatchObject([{ type: "start" }]);
			vi.spyOn(Date, "now").mockReturnValue(held.touchedAt + dispatchAt);
			held.release();
			await drain();
			expect(held.sends).toHaveLength(sends);
			if (sends === 0) {
				expect(held.h.warmer.status).toMatchObject({
					state: "inactive",
					reason: "cache expiry safety margin reached",
				});
			}
		},
	);

	test("a refresh refused as it is sent records nothing and the next request warms its entry", async () => {
		const held = heldRefresh();
		await advance(1_000);
		vi.spyOn(Date, "now").mockReturnValue(held.touchedAt + 11_001);
		held.release();
		await drain();
		expect(held.sessionOnPayload).not.toHaveBeenCalled();
		expect(held.h.warmed).toEqual([]);
		expect(held.h.refreshes).toEqual([
			{ type: "start", phase: "idle", method: "prewarm", provider: "anthropic", model: "claude-sonnet-5" },
			{
				type: "end",
				phase: "idle",
				method: "prewarm",
				provider: "anthropic",
				model: "claude-sonnet-5",
				outcome: "aborted",
				warmingStopReason: "cache expiry safety margin reached",
			},
		]);
		expect(held.h.warmer.status).toMatchObject({ state: "inactive", reason: "cache expiry safety margin reached" });

		held.arm();
		expect(held.h.warmer.status).toMatchObject({ state: "scheduled", nextWarmAt: held.touchedAt + 12_001 });
		await advance(1_000);
		expect(held.sends).toHaveLength(1);
		expect(held.sessionOnPayload).toHaveBeenCalledTimes(1);
	});

	test("does not refresh when an extension decision resumes inside the expiry margin", async () => {
		const override = Promise.withResolvers<"warm">();
		const decide = vi.fn(() => override.promise);
		const h = harness({ decide });
		start(h, { cacheRetention: "short" });
		await advance(SHORT_DELAY_MS);
		expect(decide).toHaveBeenCalledTimes(1);
		vi.spyOn(Date, "now").mockReturnValue(Date.now() + 21_000);
		override.resolve("warm");
		await drain();
		expect(h.replays).toHaveLength(0);
		expect(h.warmer.status).toMatchObject({ state: "inactive", reason: "cache expiry safety margin reached" });
	});

	test("idle warming stops at the 30-minute safety limit", async () => {
		const forced = harness({ decide: () => Promise.resolve("warm") });
		start(forced);
		forced.warmer.onAgentSettled();
		await advance(60_000, 40);
		expect(forced.replays.length).toBeGreaterThan(0);
		expect(forced.warmer.status).toMatchObject({ state: "inactive", reason: "30-minute idle safety limit reached" });
	});

	test("warms a 1h entry during an active run but not after it settles", async () => {
		const running = harness();
		start(running, { cacheRetention: "long" });
		await advance(LONG_DELAY_MS);
		expect(running.replays).toHaveLength(1);

		const settled = harness({ decide: () => Promise.resolve("warm") });
		start(settled, { cacheRetention: "long" });
		settled.warmer.onAgentSettled();
		expect(settled.warmer.status).toMatchObject({
			state: "inactive",
			reason: "cache entry outlives the 30-minute idle window",
		});
	});

	test("adopts the 1h tier the provider reports writing for a resolver-keyed request", async () => {
		const h = harness();
		// A rotating credential arrives as a resolver, so the schedule starts on the short tier.
		start(h, { apiKey: () => "resolved-at-request-time" });
		nextWarmIn(h, SHORT_DELAY_MS);
		h.warmer.onResponse(makeMessage(makeUsage({ cacheWrite: 500, cttl: { ephemeral1h: 500 } })));
		nextWarmIn(h, LONG_DELAY_MS);
		await advance(SHORT_DELAY_MS);
		expect(h.replays).toHaveLength(0);
		// A settled 1h run no longer idle-warms every 4.5 minutes.
		h.warmer.onAgentSettled();
		expect(h.warmer.status.reason).toBe("cache entry outlives the 30-minute idle window");
	});

	describe("Factory Droid tiers", () => {
		const reply = (model: Model, cttl: Usage["cttl"], served = model.id): AssistantMessage => ({
			...makeMessage(makeUsage({ cacheWrite: 500, cttl })),
			provider: model.provider,
			model: served,
		});

		test("schedules Claude models at the tier their upstream actually writes", () => {
			const model = factoryModel("claude-opus-4-6", ["snowflake"]);
			const h = harness();
			start(h, {}, model);
			nextWarmIn(h, SHORT_DELAY_MS);
			// Long retention on an upstream that writes 5m entries keeps the 5m schedule.
			start(h, { cacheRetention: "long" }, model);
			nextWarmIn(h, SHORT_DELAY_MS);
			h.warmer.onResponse(reply(model, { ephemeral5m: 500 }));
			nextWarmIn(h, SHORT_DELAY_MS);
			// A reported 1h write moves the schedule to the 1h lifetime.
			h.warmer.onResponse(reply(model, { ephemeral1h: 500 }));
			nextWarmIn(h, LONG_DELAY_MS);
		});

		test("warms an override declaring only the 1h lifetime and stops on an undeclared 5m write", () => {
			const model = factoryModel("claude-opus-4-6", ["anthropic"]);
			model.promptCache = { long: 3600 };
			const h = harness();
			start(h, { cacheRetention: "long" }, model);
			nextWarmIn(h, LONG_DELAY_MS);
			h.warmer.onResponse(reply(model, { ephemeral1h: 500 }));
			nextWarmIn(h, LONG_DELAY_MS);
			start(h, { cacheRetention: "long" }, model);
			h.warmer.onResponse(reply(model, { ephemeral5m: 500 }));
			expect(h.warmer.status).toMatchObject({ state: "inactive", reason: "cache lifetime unavailable" });
		});

		test("adopts the tier a server-side fallback response reports", () => {
			const model = factoryModel("claude-fable-5", ["anthropic"]);
			const h = harness();
			start(h, { cacheRetention: "long" }, model);
			nextWarmIn(h, SHORT_DELAY_MS);
			// The refused request retried on claude-opus-5; the response carries the served id.
			h.warmer.onResponse({
				...reply(model, { ephemeral1h: 500 }, "claude-opus-5"),
				content: [{ type: "fallback", from: { model: model.id }, to: { model: "claude-opus-5" } }],
			});
			nextWarmIn(h, LONG_DELAY_MS);
			expect(h.warmer.cacheEntry).toMatchObject({ tier: "long", ttlMs: 3_600_000 });
		});
	});

	test.each([
		{ mode: "streaming" as const, settle: true, reason: "agent run settled" },
		{ mode: "off" as const, settle: false, reason: "cache warming disabled" },
	])("$mode mode stops with '$reason'", ({ mode, settle, reason }) => {
		const h = harness();
		h.mode = mode;
		start(h);
		if (settle) h.warmer.onAgentSettled();
		expect(h.warmer.status).toMatchObject({ state: "inactive", reason });
	});

	test("stops when the context changes", async () => {
		const h = harness();
		start(h);
		h.current = false;
		await advance(SHORT_DELAY_MS);
		expect(h.replays).toHaveLength(0);
		expect(h.warmer.status).toMatchObject({ state: "inactive", reason: "conversation context changed" });
	});

	test("publishes the cache entry only once a response reports cache usage, even with warming off", () => {
		const h = harness();
		h.mode = "off";
		const sentAt = Date.now();
		start(h, { apiKey: () => "resolved-at-request-time" });
		expect(h.warmer.cacheEntry).toBeUndefined();
		// The provider's reported write tier wins over the credential guess.
		h.warmer.onResponse(makeMessage(makeUsage({ cacheWrite: 500, cttl: { ephemeral1h: 500 } })));
		expect(h.warmer.cacheEntry).toEqual({ touchedAt: sentAt, tier: "long", ttlMs: 3_600_000 });
		h.current = false;
		expect(h.warmer.cacheEntry).toBeUndefined();
	});

	test("a failed or uncached response never publishes its entry", () => {
		for (const response of [makeMessage(makeUsage({ cacheWrite: 500 }), "error"), makeMessage(makeUsage({}))]) {
			const h = harness();
			start(h, { cacheRetention: "long" });
			h.warmer.onResponse(response);
			expect(h.warmer.cacheEntry).toBeUndefined();
		}
		// A later failure keeps the earlier confirmed entry with its own timestamp.
		const kept = harness();
		const confirmedAt = Date.now();
		start(kept);
		kept.warmer.onResponse(makeMessage(makeUsage({ cacheWrite: 500 })));
		vi.advanceTimersByTime(1_000);
		start(kept);
		kept.warmer.onResponse(makeMessage(makeUsage({}), "error"));
		expect(kept.warmer.cacheEntry).toEqual({ touchedAt: confirmedAt, tier: "short", ttlMs: 300_000 });
	});

	test("a refresh that hits the cache extends the entry; a rewrite extends it and stops; a miss does not", async () => {
		const h = harness();
		start(h);
		const firstTouch = Date.now();
		await advance(SHORT_DELAY_MS);
		expect(h.warmer.cacheEntry).toEqual({ touchedAt: firstTouch + SHORT_DELAY_MS, tier: "short", ttlMs: 300_000 });

		// A rewrite leaves the prefix cached from its send; one reading and writing nothing no longer reaches it.
		for (const [tokens, touchDelay] of [
			[{ cacheWrite: PROMPT_TOKENS }, SHORT_DELAY_MS],
			[{}, 0],
		] as const) {
			const other = harness({}, { kind: "generate", usage: makeUsage(tokens) });
			start(other);
			const expectedTouch = Date.now() + touchDelay;
			other.warmer.onResponse(makeMessage(makeUsage({ cacheWrite: 500 })));
			await advance(SHORT_DELAY_MS);
			expect(other.warmer.status.reason).toBe("refresh missed the cache");
			expect(other.warmer.cacheEntry?.touchedAt).toBe(expectedTouch);
		}
	});

	test("counts a refresh from when the provider sent it, past a wait for an in-flight slot", async () => {
		const slot = Promise.withResolvers<void>();
		const h = harness({
			stream: async (model, _context, options) => {
				await slot.promise;
				await options?.onPayload?.({}, model);
				return replayStream(options);
			},
		});
		const refreshes: Array<CacheRefreshOutcome | undefined> = [];
		h.warmer.onWarmed = (_message, _extensionOverride, refresh) => refreshes.push(refresh);
		const payloads: unknown[] = [];
		start(h, { onPayload: payload => void payloads.push(payload) });
		h.warmer.onResponse(makeMessage(makeUsage({ cacheWrite: 500 })));
		await advance(SHORT_DELAY_MS);
		await advance(20_000);
		const sentAt = Date.now();
		slot.resolve();
		await drain();
		expect(refreshes).toEqual([{ sentAt, hit: true }]);
		expect(h.warmer.cacheEntry?.touchedAt).toBe(sentAt);
		// The request's own payload hook still runs.
		expect(payloads).toEqual([{}]);
	});

	test("extensions can stop a refresh and force one past the threshold", async () => {
		const stopped = harness({ decide: () => Promise.resolve("stop") });
		start(stopped);
		await advance(SHORT_DELAY_MS);
		expect(stopped.replays).toHaveLength(0);
		expect(stopped.refreshes).toEqual([]);
		expect(stopped.warmer.status).toMatchObject({
			state: "inactive",
			reason: "stopped by extension",
			extensionOverride: true,
		});

		const forced = harness({ decide: () => Promise.resolve("warm") });
		forced.promptTokens = 1_000;
		start(forced);
		await advance(SHORT_DELAY_MS);
		expect(forced.replays).toHaveLength(1);
		expect(forced.warmed[0]?.extensionOverride).toBe(true);
	});

	test("extension failures and slow answers fall back to the warmer's own decision", async () => {
		const failing = harness({ decide: () => Promise.reject(new Error("extension blew up")) });
		start(failing);
		await advance(SHORT_DELAY_MS);
		expect(failing.replays).toHaveLength(1);

		const slow = harness({ decide: () => Promise.withResolvers<"warm">().promise });
		start(slow);
		await advance(SHORT_DELAY_MS);
		expect(slow.replays).toHaveLength(0);
		await advance(2_000);
		expect(slow.replays).toHaveLength(1);
	});

	test("mode off aborts an in-flight refresh and still records the usage it was billed", async () => {
		const h = harness({}, { kind: "pending", usage: makeUsage({ cacheRead: PROMPT_TOKENS }) });
		start(h);
		await advance(SHORT_DELAY_MS);
		expect(h.refreshes).toEqual([refreshEvent("start", "prewarm")]);
		h.warmer.onAgentSettled();
		h.mode = "off";
		h.warmer.onModeChanged();
		expect(h.replays[0]?.options?.signal?.aborted).toBe(true);
		await drain();
		const usage = h.warmed[0]?.message.usage;
		expect(usage?.cacheRead).toBe(PROMPT_TOKENS);
		expect(h.refreshes[1]).toEqual(
			refreshEvent("end", "prewarm", { outcome: "aborted", usage, warmingStopReason: "cache warming disabled" }),
		);
		await advance(SHORT_DELAY_MS * 2);
		expect(h.replays).toHaveLength(1);
	});

	test("an aborted refresh the provider never accepted records no usage", async () => {
		const h = harness({
			stream: (_model, _context, options) => {
				const rejected = Promise.withResolvers<never>();
				options?.signal?.addEventListener("abort", () => rejected.reject(new Error("aborted")), { once: true });
				return rejected.promise;
			},
		});
		start(h);
		await advance(SHORT_DELAY_MS);
		h.mode = "off";
		h.warmer.onModeChanged();
		await drain();
		expect(h.warmed).toEqual([]);
		expect(h.refreshes.at(-1)).toEqual(
			refreshEvent("end", "prewarm", { outcome: "aborted", warmingStopReason: "cache warming disabled" }),
		);
	});

	test("a new real request closes the superseded refresh without stopping the replacement", async () => {
		const h = harness({}, { kind: "pending", usage: makeUsage({ cacheRead: PROMPT_TOKENS }) });
		start(h);
		await advance(SHORT_DELAY_MS);
		start(h);
		await drain();
		expect(h.replays[0]?.options?.signal?.aborted).toBe(true);
		expect(h.refreshes).toEqual([
			refreshEvent("start", "prewarm"),
			refreshEvent("end", "prewarm", { outcome: "aborted", usage: h.warmed[0]?.message.usage }),
		]);
		expect(h.warmer.status.state).toBe("scheduled");
		h.warmer.cancel();
	});
});

function bridge(
	outcome: CacheBridgeOutcome,
	compactions: number[],
	overrides: Partial<CacheBridgeCompactor> = {},
): CacheBridgeCompactor {
	return {
		strategy: () => "auto",
		thresholdTokens: () => 50_000,
		estimate: () => ({ summaryTokens: 5_000, keptTokens: 20_000 }),
		compact: async () => {
			compactions.push(Date.now());
			return outcome;
		},
		...overrides,
	};
}

/** Every refresh bills $0.10 against a $0.03 pre-warm estimate. */
const BILLED: ReplayScript = { kind: "done", usage: makeUsage({ cacheRead: PROMPT_TOKENS }, 0.1) };

describe("cache warmer rent and buy-out", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		delete process.env.PI_CACHE_RETENTION;
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	test("pre-warms where the endpoint takes max_tokens 0 and replays for the session once it refuses", async () => {
		const h = harness({}, { kind: "done", usage: makeUsage({ cacheRead: PROMPT_TOKENS }) });
		start(h, { maxTokens: 4_096 });
		await advance(SHORT_DELAY_MS);
		expect(h.replays[0]?.options).toMatchObject({ prewarm: true, maxTokens: 4_096 });
		expect(h.warmer.status.state).toBe("scheduled");

		const sent: string[] = [];
		const refused = harness({
			stream: (_model, _context, options) => {
				sent.push(options?.prewarm ? "prewarm" : `maxTokens ${options?.maxTokens}`);
				if (!options?.prewarm) return replayStream(options);
				const error: AssistantMessage = {
					...makeMessage(makeUsage({}), "error"),
					errorStatus: 400,
					errorMessage: "invalid_request_error",
				};
				return {
					async *[Symbol.asyncIterator]() {
						yield { type: "error", reason: "error", error } as AssistantMessageEvent;
					},
					result: () => Promise.resolve(error),
				};
			},
		});
		start(refused);
		await advance(SHORT_DELAY_MS);
		expect(sent).toEqual(["prewarm", "maxTokens 1"]);
		expect(refused.refreshes.map(event => `${event.type} ${event.method}`)).toEqual([
			"start prewarm",
			"end prewarm",
			"start replay",
			"end replay",
		]);
		expect(refused.warmer.status.state).toBe("scheduled");
		await advance(SHORT_DELAY_MS);
		expect(sent).toEqual(["prewarm", "maxTokens 1", "maxTokens 1"]);
	});

	test("prices a replay with the output this session's replays of the model were billed", async () => {
		const h = harness({}, { kind: "generate", usage: makeUsage({ cacheRead: PROMPT_TOKENS, output: 2_000 }) });
		start(h, {}, makeModel({ baseUrl: GATEWAY_BASE_URL }));
		const read = (PROMPT_TOKENS * 0.3) / 1e6;
		expect(h.warmer.status.decision).toMatchObject({ method: "replay" });
		expect(h.warmer.status.decision?.warmCost).toBeCloseTo(read + (512 * 15) / 1e6, 9);
		await advance(SHORT_DELAY_MS);
		expect(h.warmer.status.decision?.warmCost).toBeCloseTo(read + (2_000 * 15) / 1e6, 9);
	});

	test("streaming warming rents past an hour until the spend would pass the cost of losing the entry", async () => {
		// Losing a 1h entry costs a 1h write minus a read: (6 - 0.3) × 0.1M = $0.57; the sixth refresh is the last within it.
		const h = harness({}, BILLED);
		start(h, { cacheRetention: "long" });
		await advance(LONG_DELAY_MS, 8);
		expect(h.replays).toHaveLength(6);
		expect(h.warmer.status).toMatchObject({
			state: "inactive",
			reason: "refresh spend reached the cost of losing the cache",
		});
	});

	test("compacts a minute before expiry once renting stops paying", async () => {
		const compactions: number[] = [];
		// Compacting: read $0.03 + 5k summary $0.075 + re-writing 20k (3.75 - 0.3) $0.069 = $0.174 < expire $0.345.
		const h = harness({ bridge: bridge("armed", compactions) }, BILLED);
		start(h);
		await advance(SHORT_DELAY_MS, 2);
		expect(h.replays.map(record => record.options?.prewarm)).toEqual([true, true]);
		const compactAt = (h.warmer.cacheEntry?.touchedAt ?? 0) + 240_000;
		expect(h.warmer.status).toMatchObject({
			state: "scheduled",
			nextWarmAt: compactAt,
			decision: { action: "compact" },
		});
		await advance(240_000);
		expect(compactions).toEqual([compactAt]);
		expect(h.replays).toHaveLength(2);
		expect(h.warmer.status).toMatchObject({
			state: "inactive",
			reason: "bridged by compaction",
			decision: { action: "compact" },
		});
	});

	test.each<[string, Partial<CacheBridgeCompactor>]>([
		["under the threshold", { thresholdTokens: () => PROMPT_TOKENS + 1 }],
		["under the keepalive strategy", { strategy: (): CacheWarmingStrategy => "keepalive" }],
	])("never compacts a prompt %s", async (_label, overrides) => {
		const compactions: number[] = [];
		const h = harness({ bridge: bridge("armed", compactions, overrides) }, BILLED);
		start(h);
		await advance(SHORT_DELAY_MS, 5);
		expect(compactions).toEqual([]);
		// Expire ($0.345) is the only buy-out: refreshes at $0, $0.10, $0.20, $0.30 spent.
		expect(h.replays).toHaveLength(4);
		expect(h.warmer.status.reason).toBe("refresh spend reached the cost of losing the cache");
	});

	test("a bridge compaction that never reached the provider is replaced by one refresh", async () => {
		const compactions: number[] = [];
		const h = harness({ bridge: bridge("failed-unaccepted", compactions) }, BILLED);
		start(h);
		await advance(SHORT_DELAY_MS, 2);
		await advance(240_000);
		expect(compactions).toHaveLength(1);
		// The fallback refresh went out at the compaction point; compaction is no longer a buy-out.
		expect(h.replays).toHaveLength(3);
		expect(h.warmer.status.decision?.compactCost).toBeUndefined();
		await advance(SHORT_DELAY_MS, 3);
		expect(compactions).toHaveLength(1);
		expect(h.warmer.status.reason).toBe("refresh spend reached the cost of losing the cache");

		// One that read the entry already refreshed it: warming stops without another request.
		const accepted = harness({ bridge: bridge("failed-accepted", compactions) }, BILLED);
		start(accepted);
		await advance(SHORT_DELAY_MS, 2);
		await advance(240_000);
		expect(accepted.replays).toHaveLength(2);
		expect(accepted.warmer.status.reason).toBe("bridge compaction failed");
	});

	test("the compact strategy compacts at the first decision once the prompt reaches the threshold", async () => {
		const compactions: number[] = [];
		const h = harness({ bridge: bridge("armed", compactions, { strategy: () => "compact" }) });
		start(h);
		const compactAt = Date.now() + 240_000;
		expect(h.warmer.status).toMatchObject({ nextWarmAt: compactAt, decision: { action: "compact" } });
		await advance(240_000);
		expect(compactions).toEqual([compactAt]);
		expect(h.replays).toHaveLength(0);
	});

	// A refresh replays the request that was just sent. When OpenAI refused that request for cyber
	// policy, a replay is the same refused content sent again. Synthetic refusal text only.
	test("never replays a request OpenAI refused for cyber policy", async () => {
		const h = harness();
		start(h);
		expect(h.warmer.status.state).toBe("scheduled");
		h.warmer.onResponse({
			...makeMessage(makeUsage({}), "error"),
			errorMessage: "cyber_policy: This content was flagged for possible cybersecurity risk.",
		});
		await advance(SHORT_DELAY_MS);
		expect(h.replays).toHaveLength(0);
		expect(h.warmer.status.state).toBe("inactive");
	});

	// A session that limits the sum of its rate-limit waits sends a refused request again only once the wait is over.
	test.each([
		{ name: "a 429, when the session asks for it", stopOnRateLimit: true, errorStatus: 429, replays: 0 },
		{ name: "a 429, when the session does not ask", stopOnRateLimit: undefined, errorStatus: 429, replays: 1 },
		{ name: "an overload, when the session asks", stopOnRateLimit: true, errorStatus: 529, replays: 1 },
	])("replays after $name: $replays", async ({ stopOnRateLimit, errorStatus, replays }) => {
		const h = harness();
		start(h);
		h.warmer.onResponse({ ...makeMessage(makeUsage({}), "error"), errorStatus }, stopOnRateLimit);
		await advance(SHORT_DELAY_MS);
		expect(h.replays).toHaveLength(replays);
		h.warmer.cancel();
	});

	test("cuts off a refresh in flight when a 429 refuses its request and the session asks for it", async () => {
		const h = harness({}, { kind: "pending", usage: makeUsage({ cacheRead: PROMPT_TOKENS }) });
		start(h);
		await advance(SHORT_DELAY_MS);
		expect(h.replays).toMatchObject([{ cutOff: false }]);
		h.warmer.onResponse({ ...makeMessage(makeUsage({}), "error"), errorStatus: 429 }, true);
		await advance(SHORT_DELAY_MS, 3);
		expect(h.replays).toMatchObject([{ cutOff: true }]);
	});

	test("still refreshes after an ordinary failed response, as before", async () => {
		const h = harness();
		start(h);
		h.warmer.onResponse({ ...makeMessage(makeUsage({}), "error"), errorMessage: "503 Service Unavailable" });
		await advance(SHORT_DELAY_MS);
		expect(h.replays).toHaveLength(1);
		h.warmer.cancel();
	});
	// Anthropic keys the cached messages on `tool_choice`: a request with another choice than the default writes
	// messages the next default request does not read, and refreshes none of the entry the request before it left.
	test.each([
		{ choice: "a forced tool", toolChoice: { type: "tool", name: "write" } },
		{ choice: "no tool", toolChoice: "none" },
	] satisfies { choice: string; toolChoice: ToolChoice }[])(
		"keeps warming the request before one whose tool choice is $choice",
		async ({ toolChoice }) => {
			const h = harness();
			const model = makeModel();
			// Precondition: the model takes a forced tool choice, so the request sends the choice as given.
			expect(model.compat).toMatchObject({ supportsForcedToolChoice: true });
			start(h);
			const dispatched = h.warmer.start({ model, context: { messages: [] }, options: { toolChoice } }, () =>
				change(h),
			);

			expect(dispatched).toBeUndefined();
			await advance(SHORT_DELAY_MS);
			expect(h.replays).toHaveLength(1);
			expect(h.replays[0]?.options?.toolChoice).toBeUndefined();
		},
	);

	test("arms a forced tool choice the model sends as no tool_choice", async () => {
		const h = harness();
		const model = buildModel({
			id: "claude-opus-5-5",
			name: "Claude Opus 5.5",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
			input: ["text"],
			cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
			promptCache: { short: 300, long: 3600 },
			contextWindow: 200_000,
			maxTokens: 8_192,
		});
		// Precondition: the model takes no forced tool choice; the provider sends the request with no `tool_choice`.
		expect(model.compat).toMatchObject({ supportsForcedToolChoice: false });
		const toolChoice: ToolChoice = { type: "tool", name: "write" };
		h.warmer.start({ model, context: { messages: [] }, options: {} }, () => change(h));
		h.warmer.start({ model, context: { messages: [] }, options: { toolChoice } }, () => change(h));

		await advance(SHORT_DELAY_MS);
		expect(h.replays).toHaveLength(1);
		expect(h.replays[0]?.options?.toolChoice).toEqual(toolChoice);
	});

	// The provider's own downgrade decides what the wire carries: a forced choice Bedrock sends as `auto` for a
	// prefix-bound line thinking on the request, or one a chat completions host takes no `tool_choice` for, leaves the
	// request on the default choice, so its entry is the one the next request reads.
	test.each([
		{ thinking: "on", options: { reasoning: Effort.High }, armed: true },
		{ thinking: "off", options: {}, armed: false },
	] satisfies { thinking: string; options: SimpleStreamOptions; armed: boolean }[])(
		"on Bedrock's prefix-bound Haiku 5.5 with thinking $thinking, arms a forced tool choice only when it goes out as auto",
		({ options, armed }) => {
			const h = harness();
			const model = getBundledModel("amazon-bedrock", "anthropic.claude-haiku-5-5") as Model;
			// Precondition: the model takes a forced tool choice, and binds thinking to its prompt prefix.
			expect({ compat: model.compat, prefixBinding: model.thinking?.prefixBinding }).toMatchObject({
				compat: { supportsForcedToolChoice: true, disabledThinking: "disabled" },
				prefixBinding: true,
			});
			const toolChoice: ToolChoice = { type: "tool", name: "write" };
			const dispatched = h.warmer.start(
				{ model, context: { messages: [] }, options: { ...options, toolChoice } },
				() => change(h),
			);
			expect(dispatched !== undefined).toBe(armed);
			h.warmer.cancel();
		},
	);

	test("arms a forced tool choice a chat completions host takes no tool_choice for", () => {
		const h = harness();
		const model = buildModel({
			id: "gpt-4.1",
			name: "GPT-4.1",
			api: "openai-completions",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 },
			promptCache: { short: 300 },
			contextWindow: 200_000,
			maxTokens: 8_192,
			compat: { supportsToolChoice: false },
		});
		// Precondition: the host takes no `tool_choice`, though a forced one would be taken were it sent.
		expect(model.compat).toMatchObject({ supportsToolChoice: false, supportsForcedToolChoice: true });
		const toolChoice: ToolChoice = { type: "tool", name: "write" };
		const dispatched = h.warmer.start({ model, context: { messages: [] }, options: { toolChoice } }, () => change(h));
		expect(dispatched).toBeDefined();
		h.warmer.cancel();
	});

	// Chat completions decides the request's `tool_choice` under the compat it resolves for the request: the
	// `whenThinking` view when thinking is on. A forced choice that view takes none of goes out as `auto`.
	test.each([
		{ thinking: "on", options: { reasoning: Effort.High }, armed: true },
		{ thinking: "off", options: {}, armed: false },
	] satisfies { thinking: string; options: SimpleStreamOptions; armed: boolean }[])(
		"on a chat completions host that takes no forced tool choice while thinking, with thinking $thinking, arms a forced tool choice only when it goes out as auto",
		({ options, armed }) => {
			const h = harness();
			const model = buildModel({
				id: "gpt-5",
				name: "GPT-5",
				api: "openai-completions",
				provider: "openai",
				baseUrl: "https://api.openai.com/v1",
				reasoning: true,
				input: ["text"],
				cost: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
				promptCache: { short: 300 },
				contextWindow: 400_000,
				maxTokens: 8_192,
				compat: { whenThinking: { supportsForcedToolChoice: false } },
			});
			// Precondition: the host takes a forced tool choice, except on a request with thinking on.
			expect(model.compat).toMatchObject({
				supportsForcedToolChoice: true,
				whenThinking: { supportsForcedToolChoice: false },
			});
			const toolChoice: ToolChoice = { type: "tool", name: "write" };
			const dispatched = h.warmer.start(
				{ model, context: { messages: [] }, options: { ...options, toolChoice } },
				() => change(h),
			);
			expect(dispatched !== undefined).toBe(armed);
			h.warmer.cancel();
		},
	);

	// A wrapper transport sends the request as a model of its own: Factory Droid's Claude route as an Anthropic model,
	// whose provider sends no `tool_choice` for a forced choice the model line takes none of.
	test("arms a forced tool choice Factory Droid's Claude Opus 5.5 route sends as no tool_choice", () => {
		const h = harness();
		const model = { ...factoryModel("claude-opus-5-5"), promptCache: { short: 300, long: 3600 } };
		// Precondition: the model line takes no forced tool choice on any host.
		expect(getBundledModel("anthropic", "claude-opus-5-5").compat).toMatchObject({ supportsForcedToolChoice: false });
		const toolChoice: ToolChoice = { type: "tool", name: "write" };
		const dispatched = h.warmer.start({ model, context: { messages: [] }, options: { toolChoice } }, () => change(h));
		expect(dispatched).toBeDefined();
		h.warmer.cancel();
	});

	// An `openrouter` model goes out on Responses, which sends no `tool_choice` to a model that takes none.
	test.each([
		{ choice: "a forced tool", toolChoice: { type: "tool", name: "write" } },
		{ choice: "no tool", toolChoice: "none" },
	] satisfies { choice: string; toolChoice: ToolChoice }[])(
		"arms a request whose tool choice is $choice on an OpenRouter model that takes no tool_choice",
		({ toolChoice }) => {
			const h = harness();
			const model = { ...getBundledModel("openrouter", "meta/muse-spark-1.3"), promptCache: { short: 300 } };
			// Precondition: the model takes no `tool_choice`, though a forced one would be taken were it sent.
			expect(model.compat).toMatchObject({ supportsToolChoice: false, supportsForcedToolChoice: true });
			const dispatched = h.warmer.start({ model, context: { messages: [] }, options: { toolChoice } }, () =>
				change(h),
			);
			expect(dispatched).toBeDefined();
			h.warmer.cancel();
		},
	);
});
