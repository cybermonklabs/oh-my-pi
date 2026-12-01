/**
 * `retry.rateLimitMaxTotalDelayMs`: the waits one retry saga sleeps on HTTP 429
 * rate limits, wherever the fallback chain has moved it, add up to at most the
 * setting. A stated wait is never cut short: when the next one does not fit, the
 * same route gets no request, the chain is walked (each model once), and the turn
 * ends with the provider's error when no model is left. Unset, nothing changes.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Api, AssistantMessage, Model, ModelUsageHealth } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

const FIRST = "claude-opus-5-5";
const SECOND = "claude-fable-5-2";
const THIRD = "claude-opus-5";
const MAX_RETRIES = 2;
/** `retry.maxDelayMs` and the wait budget: a single stated wait fits under either. */
const WAIT_LIMIT_MS = 310_000;
/** A stated wait that fits once, but not twice. */
const SHED_RETRY_AFTER_S = 301;
const SHED_WAIT_MS = SHED_RETRY_AFTER_S * 1000;
/** Under the default `retry.rateLimitFallbackMaxContextTokens` of 100,000. */
const SMALL_CONTEXT_TOKENS = 50_000;
/** Over the default `retry.rateLimitFallbackMaxContextTokens` of 100,000. */
const LARGE_CONTEXT_TOKENS = 150_000;
const BUDGET = { "retry.rateLimitMaxTotalDelayMs": WAIT_LIMIT_MS };
const LINEAR_CHAIN = { [`anthropic/${FIRST}`]: [`anthropic/${SECOND}`, `anthropic/${THIRD}`] };
/** A backstop so a session that cycles ends its turn instead of hanging the test. */
const MAX_REQUESTS = 9;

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

/**
 * The gateway's priority shed as the Anthropic provider finalizes it: HTTP 429, its body and its
 * headers, with a stated wait of `retryAfterS` seconds.
 */
function gatewayShed(retryAfterS = SHED_RETRY_AFTER_S): Promise<AIError.FinalizeResult> {
	const detail = `priority shed: retry after ${retryAfterS} s`;
	const body = JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: detail } });
	return AIError.finalize(
		Object.assign(new Error(`429 ${body}`), {
			status: 429,
			headers: { "retry-after": String(retryAfterS), "x-should-retry": "false" },
		}),
		{ api: "anthropic-messages", provider: "anthropic", model: FIRST },
	);
}

/**
 * A stream that ends with `failure` after `requestMs` of clock time (the time the
 * request spent before its answer), as a provider stream does.
 */
function refusedStream(
	model: Model<Api>,
	failure: AIError.FinalizeResult,
	requestMs: number,
	onRefused: () => void,
): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	void (async () => {
		if (requestMs > 0) await scheduler.wait(requestMs);
		else await Promise.resolve();
		onRefused();
		const partial: AssistantMessage = {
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
			timestamp: Date.now(),
		};
		// A build whose finalized error carries the header delay hands it to the turn
		// as `errorRetryAfterMs`, as a provider stream does.
		if ("retryAfterMs" in failure && typeof failure.retryAfterMs === "number") {
			Object.assign(partial, { errorRetryAfterMs: failure.retryAfterMs });
		}
		stream.push({ type: "error", reason: "error", error: partial });
	})();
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

/**
 * Advances the clock as {@link mockSchedulerWaitWithClock} does, but holds the first
 * wait of at least `holdMs` until its signal aborts. Resolves once that wait starts.
 */
function mockClockHoldingFirstWait(holdMs: number): Promise<void> {
	const now = performance.now.bind(performance);
	const wallNow = Date.now.bind(Date);
	let advancedMs = 0;
	vi.spyOn(performance, "now").mockImplementation(() => now() + advancedMs);
	vi.spyOn(Date, "now").mockImplementation(() => Math.floor(wallNow() + advancedMs));
	const started = Promise.withResolvers<void>();
	let holding = true;
	vi.spyOn(scheduler, "wait").mockImplementation(async (delayMs, options) => {
		options?.signal?.throwIfAborted();
		if (holding && delayMs >= holdMs) {
			holding = false;
			started.resolve();
			const aborted = Promise.withResolvers<void>();
			options?.signal?.addEventListener("abort", () => aborted.reject(options.signal?.reason), { once: true });
			await aborted.promise;
		}
		advancedMs += delayMs;
		options?.signal?.throwIfAborted();
	});
	return started.promise;
}

interface SentRequest {
	model: string;
	prompt: number;
	sentAtMs: number;
	refusedAtMs?: number;
	/** The wait the refusal stated, in ms. */
	statedWaitMs?: number;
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
	 * A session on {@link FIRST} with one answered turn whose usage reports
	 * `contextTokens`. Each later request is refused with the gateway's shed when
	 * `refuses` says so for its model and its 1-based attempt on that model in its
	 * prompt, and answered otherwise. A refusal states the wait `retryAfterS` gives
	 * its model, {@link SHED_RETRY_AFTER_S} by default.
	 */
	async function openSession(options: {
		refuses: (request: { model: string; attempt: number; prompt: number }) => boolean;
		contextTokens: number;
		settings?: Record<string, unknown>;
		chains?: Record<string, string[]>;
		requestMs?: number;
		retryAfterS?: (model: string) => number;
	}) {
		const sheds = new Map(
			await Promise.all(
				[FIRST, SECOND, THIRD].map(async id => {
					const retryAfterS = options.retryAfterS?.(id) ?? SHED_RETRY_AFTER_S;
					return [id, { failure: await gatewayShed(retryAfterS), waitMs: retryAfterS * 1000 }] as const;
				}),
			),
		);
		const requests: SentRequest[] = [];
		let prompt = 0;
		let seeded = false;
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model: anthropicModel(FIRST), systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: model => {
				if (!seeded) {
					seeded = true;
					return answerStream(model, "Seeded turn", options.contextTokens);
				}
				const attempt = requests.filter(request => request.prompt === prompt && request.model === model.id).length + 1;
				const request: SentRequest = { model: model.id, prompt, sentAtMs: Date.now() };
				requests.push(request);
				const shed = sheds.get(model.id);
				if (shed && requests.length < MAX_REQUESTS && options.refuses({ model: model.id, attempt, prompt })) {
					return refusedStream(model, shed.failure, options.requestMs ?? 0, () => {
						request.refusedAtMs = Date.now();
						request.statedWaitMs = shed.waitMs;
					});
				}
				return answerStream(model, `Answered on ${model.id}`, options.contextTokens);
			},
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.baseDelayMs": 1,
				"retry.maxRetries": MAX_RETRIES,
				"retry.maxDelayMs": WAIT_LIMIT_MS,
				"retry.fallbackChains": options.chains ?? LINEAR_CHAIN,
				...options.settings,
			}),
			modelRegistry,
		});
		const fallbackTargets: string[] = [];
		const retryDelays: number[] = [];
		const retryEnds: { success: boolean; finalError?: string }[] = [];
		session.subscribe(event => {
			if (event.type === "retry_fallback_applied") fallbackTargets.push(event.to);
			if (event.type === "auto_retry_start") retryDelays.push(event.delayMs);
			if (event.type === "auto_retry_end") retryEnds.push({ success: event.success, finalError: event.finalError });
		});
		const opened = session;
		await opened.prompt("Seed the session");
		await opened.waitForIdle();
		return {
			session: opened,
			requests,
			fallbackTargets,
			retryDelays,
			retryEnds,
			async turn(text: string) {
				prompt++;
				await opened.prompt(text);
				await opened.waitForIdle();
			},
			modelsOf(promptIndex: number) {
				return requests.filter(request => request.prompt === promptIndex).map(request => request.model);
			},
			last() {
				const last = opened.messages.at(-1);
				if (last?.role !== "assistant") throw new Error("Expected a final assistant message");
				return last;
			},
		};
	}

	/** Every request to a model that refused earlier went out once that refusal's stated wait had passed. */
	function expectNoEarlyResend(requests: readonly SentRequest[]): void {
		for (const [index, request] of requests.entries()) {
			const earlier = requests
				.slice(0, index)
				.findLast(previous => previous.model === request.model && previous.refusedAtMs !== undefined);
			if (earlier?.refusedAtMs === undefined || earlier.statedWaitMs === undefined) continue;
			expect(request.sentAtMs - earlier.refusedAtMs).toBeGreaterThanOrEqual(earlier.statedWaitMs);
		}
	}

	it("leaves the waits as they are when unset: each model waits out its own attempts", async () => {
		mockSchedulerWaitWithClock();
		const run = await openSession({
			refuses: ({ model }) => model !== THIRD,
			contextTokens: SMALL_CONTEXT_TOKENS,
		});
		await run.turn("Answer after the shed");

		expect(run.modelsOf(1)).toEqual([FIRST, FIRST, FIRST, SECOND, SECOND, THIRD]);
		expect(run.retryDelays).toEqual([SHED_WAIT_MS, SHED_WAIT_MS, 0, SHED_WAIT_MS, 0]);
		expect(run.last()).toMatchObject({ stopReason: "stop", model: THIRD });
	});

	it("waits the full stated 301 s on the same model when the budget holds it, then answers there", async () => {
		mockSchedulerWaitWithClock();
		const run = await openSession({
			refuses: ({ model, attempt }) => model === FIRST && attempt === 1,
			contextTokens: SMALL_CONTEXT_TOKENS,
			settings: BUDGET,
		});
		await run.turn("Answer after the shed");

		expect(run.modelsOf(1)).toEqual([FIRST, FIRST]);
		expect(run.retryDelays).toEqual([SHED_WAIT_MS]);
		expect(run.fallbackTargets).toEqual([]);
		expectNoEarlyResend(run.requests);
		expect(run.last()).toMatchObject({ stopReason: "stop", model: FIRST });
	});

	it("moves to the second model and then the third, with no second 301 s wait, once the budget cannot hold one", async () => {
		mockSchedulerWaitWithClock();
		const run = await openSession({
			refuses: ({ model }) => model !== THIRD,
			contextTokens: SMALL_CONTEXT_TOKENS,
			settings: BUDGET,
		});
		await run.turn("Answer after the shed");

		expect(run.modelsOf(1)).toEqual([FIRST, FIRST, SECOND, THIRD]);
		expect(run.retryDelays).toEqual([SHED_WAIT_MS, 0, 0]);
		expect(run.retryDelays.reduce((total, delayMs) => total + delayMs, 0)).toBeLessThanOrEqual(WAIT_LIMIT_MS);
		expect(run.fallbackTargets).toEqual([`anthropic/${SECOND}`, `anthropic/${THIRD}`]);
		expectNoEarlyResend(run.requests);
		expect(run.last()).toMatchObject({ stopReason: "stop", model: THIRD });
	});

	it("ends the turn with the provider's error once every model is rate-limited and the budget is spent", async () => {
		mockSchedulerWaitWithClock();
		const run = await openSession({
			refuses: () => true,
			contextTokens: SMALL_CONTEXT_TOKENS,
			settings: BUDGET,
		});
		await run.turn("Answer after the shed");

		expect(run.modelsOf(1)).toEqual([FIRST, FIRST, SECOND, THIRD]);
		expect(run.retryDelays).toEqual([SHED_WAIT_MS, 0, 0]);
		expectNoEarlyResend(run.requests);
		const last = run.last();
		expect(last.stopReason).toBe("error");
		expect(last.errorMessage).toContain("priority shed");
		expect(run.retryEnds.at(-1)?.success).toBe(false);
		expect(run.retryEnds.at(-1)?.finalError).toContain("retry.rateLimitMaxTotalDelayMs");
	});

	it("keeps a context past retry.rateLimitFallbackMaxContextTokens on its model and ends the turn when the next wait does not fit", async () => {
		mockSchedulerWaitWithClock();
		const run = await openSession({
			refuses: ({ model }) => model === FIRST,
			contextTokens: LARGE_CONTEXT_TOKENS,
			settings: BUDGET,
		});
		await run.turn("Answer after the shed");

		expect(run.modelsOf(1)).toEqual([FIRST, FIRST]);
		expect(run.retryDelays).toEqual([SHED_WAIT_MS]);
		expect(run.fallbackTargets).toEqual([]);
		expect(run.last().stopReason).toBe("error");
		expect(run.retryEnds.at(-1)?.finalError).toContain("retry.rateLimitMaxTotalDelayMs");
	});

	it("walks chains that name each other once, even when a model's stated wait has passed by its next turn in the walk", async () => {
		mockSchedulerWaitWithClock();
		const run = await openSession({
			refuses: () => true,
			contextTokens: SMALL_CONTEXT_TOKENS,
			settings: BUDGET,
			chains: { [`anthropic/${FIRST}`]: [`anthropic/${SECOND}`], [`anthropic/${SECOND}`]: [`anthropic/${FIRST}`] },
			// Each refused request spends longer than the shed's stated wait, so the
			// cooldown the walk puts on a refused model is over at its next hop.
			requestMs: SHED_WAIT_MS + 1_000,
		});
		await run.turn("Answer after the shed");

		expect(run.modelsOf(1)).toEqual([FIRST, FIRST, SECOND]);
		expect(run.retryDelays).toEqual([SHED_WAIT_MS, 0]);
		expectNoEarlyResend(run.requests);
		// The second model's refusal also spends retry.maxRetries, so the turn ends
		// on either bound; what this test holds is that nothing follows it.
		expect(run.last().stopReason).toBe("error");
		expect(run.retryEnds.at(-1)?.success).toBe(false);
	});

	it("charges a fallback's shorter stated wait to the same budget, and walks on once the next one does not fit", async () => {
		mockSchedulerWaitWithClock();
		const run = await openSession({
			refuses: ({ model }) => model !== THIRD,
			contextTokens: SMALL_CONTEXT_TOKENS,
			// Attempts to spare, so the budget alone decides when each model is left.
			settings: { ...BUDGET, "retry.maxRetries": 5 },
			// 301 s on the first model leaves 9 s: the second model's 5 s fits once, not twice.
			retryAfterS: model => (model === SECOND ? 5 : SHED_RETRY_AFTER_S),
		});
		await run.turn("Answer after the shed");

		expect(run.modelsOf(1)).toEqual([FIRST, FIRST, SECOND, SECOND, THIRD]);
		expect(run.retryDelays).toEqual([SHED_WAIT_MS, 0, 5_000, 0]);
		expect(run.retryDelays.reduce((total, delayMs) => total + delayMs, 0)).toBeLessThanOrEqual(WAIT_LIMIT_MS);
		expect(run.fallbackTargets).toEqual([`anthropic/${SECOND}`, `anthropic/${THIRD}`]);
		expectNoEarlyResend(run.requests);
		expect(run.last()).toMatchObject({ stopReason: "stop", model: THIRD });
	});

	it("passes over a model the budget moved off when the walk goes past a fallback whose usage is spent", async () => {
		mockSchedulerWaitWithClock();
		// With retry.usageAwareFallback on, the walk from the second model meets the
		// third, whose usage is spent, and searches the third model's chain, which
		// names the first. The first model's cooldown is over by then.
		const spent: ModelUsageHealth = {
			state: "depleted",
			accounts: [{ credentialId: 1, credentialType: "oauth", state: "depleted", depletedBy: "usage" }],
		};
		vi.spyOn(modelRegistry.authStorage.health, "model").mockImplementation(async (_provider, options) =>
			options.modelId === THIRD ? spent : { state: "healthy", accounts: [] },
		);
		const run = await openSession({
			refuses: () => true,
			contextTokens: SMALL_CONTEXT_TOKENS,
			settings: { ...BUDGET, "retry.usageAwareFallback": true },
			chains: {
				[`anthropic/${FIRST}`]: [`anthropic/${SECOND}`, `anthropic/${THIRD}`],
				[`anthropic/${THIRD}`]: [`anthropic/${FIRST}`],
			},
			// Each refused request spends longer than the shed's stated wait, so the
			// cooldown the walk puts on a refused model is over at its next hop.
			requestMs: SHED_WAIT_MS + 1_000,
		});
		await run.turn("Answer after the shed");

		expect(run.modelsOf(1)).toEqual([FIRST, FIRST, SECOND]);
		expect(run.retryDelays).toEqual([SHED_WAIT_MS, 0]);
		expectNoEarlyResend(run.requests);
		expect(run.last().stopReason).toBe("error");
		expect(run.retryEnds.at(-1)?.success).toBe(false);
	});

	it("gives the next turn a budget of its own", async () => {
		mockSchedulerWaitWithClock();
		const run = await openSession({
			refuses: ({ model, attempt }) => model === FIRST && attempt === 1,
			contextTokens: SMALL_CONTEXT_TOKENS,
			settings: BUDGET,
		});
		await run.turn("Answer after the shed");
		await run.turn("Answer after another shed");

		expect(run.modelsOf(1)).toEqual([FIRST, FIRST]);
		expect(run.modelsOf(2)).toEqual([FIRST, FIRST]);
		expect(run.retryDelays).toEqual([SHED_WAIT_MS, SHED_WAIT_MS]);
		expect(run.fallbackTargets).toEqual([]);
		expectNoEarlyResend(run.requests);
	});

	it("gives the turn after a cancelled wait a budget of its own", async () => {
		const waitStarted = mockClockHoldingFirstWait(SHED_WAIT_MS / 2);
		const run = await openSession({
			refuses: ({ model, attempt }) => model === FIRST && attempt === 1,
			contextTokens: SMALL_CONTEXT_TOKENS,
			settings: BUDGET,
		});
		const cancelled = run.turn("Answer after the shed").catch(() => undefined);
		await waitStarted;
		run.session.abortRetry();
		await cancelled;

		expect(run.modelsOf(1)).toEqual([FIRST]);
		expect(run.retryEnds).toEqual([{ success: false, finalError: "Retry cancelled" }]);

		await run.turn("Ask again");

		expect(run.modelsOf(2)).toEqual([FIRST, FIRST]);
		expect(run.retryDelays).toEqual([SHED_WAIT_MS, SHED_WAIT_MS]);
		expect(run.fallbackTargets).toEqual([]);
		expect(run.last()).toMatchObject({ stopReason: "stop", model: FIRST });
	});
});
