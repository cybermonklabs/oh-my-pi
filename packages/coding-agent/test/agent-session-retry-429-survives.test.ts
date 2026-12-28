/**
 * A gateway 429 that asks to be retried later must not end the run.
 *
 * On 2026-12-25 one box's processes ended 12,291 turns on an organisation-wide
 * Anthropic input-token ceiling the gateway reported as `429` with a
 * `retry-after` header of 1 to 5 seconds. A subagent whose very first request
 * met one died with no final message, and its parent relaunched it, which sent
 * the whole prompt again — the budget that caused the 429.
 *
 * The run must wait the stated delay and send again, for a first request and a
 * later one alike, until the cumulative bound `retry.retryAfterTotalWaitMs`
 * ends it with the rate limit named.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { ModelRouter } from "@oh-my-pi/pi-coding-agent/session/model-router";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

const PROVIDER = "anthropic";
const PRIMARY = "claude-opus-5-5";
/** The one chain entry the P1 case cools. */
const FALLBACK = "claude-opus-5";
/** The attempt budget. Small on purpose: a 429 must outlive it. */
const MAX_RETRIES = 2;
/** The per-wait ceiling. Every stated wait below stays under it. */
const MAX_DELAY_MS = 120_000;
/** The wait the gateway stated in the measured responses. */
const STATED_WAIT_SECONDS = 2;
/** The cumulative bound under test. */
const TOTAL_WAIT_MS = 60_000;

/** The organisation ceiling the gateway reported, word for word from omp.2026-12-25.3798469.log. */
const ORG_CEILING_BODY = JSON.stringify({
	type: "error",
	error: {
		type: "rate_limit_error",
		message:
			"litellm.RateLimitError: AnthropicException - This request would exceed your organization's rate limit of 10,000,000 input tokens per minute (org: d0529c17-8bdc-42a1-9569-875928df83fe, model: claude-opus-5-5). For details, refer to: https://docs.claude.com/en/api/rate-limits. You can see the response headers for current usage. Reduce the prompt length or the maximum tokens requested, or try again later.",
	},
});

function anthropicModel(id: string): Model<Api> {
	const model = getBundledModel(PROVIDER, id);
	if (!model) throw new Error(`Expected bundled ${PROVIDER}/${id}`);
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

/** The gateway's 429, with the `retry-after` header it carried (omitted when `retryAfterSeconds` is undefined). */
function orgCeiling429(retryAfterSeconds: number | undefined): Promise<AIError.FinalizeResult> {
	return AIError.finalize(
		Object.assign(new Error(`429 ${ORG_CEILING_BODY}`), {
			status: 429,
			headers: retryAfterSeconds === undefined ? {} : { "retry-after": String(retryAfterSeconds) },
		}),
		{ api: "anthropic-messages", provider: PROVIDER, model: PRIMARY },
	);
}

/** A hard HTTP 400 that still states a wait: the provider's pacing on an error no retry takes. */
function hardError400(retryAfterSeconds: number): Promise<AIError.FinalizeResult> {
	return AIError.finalize(
		Object.assign(
			new Error(
				'400 {"type":"error","error":{"type":"invalid_request_error","message":"Invalid request argument"}}',
			),
			{ status: 400, headers: { "retry-after": String(retryAfterSeconds) } },
		),
		{ api: "anthropic-messages", provider: PROVIDER, model: PRIMARY },
	);
}

/** A gateway throttle whose text names no reason the backoff recognises, so it has no wait of its own. */
function unknownThrottle429(): Promise<AIError.FinalizeResult> {
	return AIError.finalize(Object.assign(new Error("429 Traffic throttled by gateway"), { status: 429, headers: {} }), {
		api: "anthropic-messages",
		provider: PROVIDER,
		model: PRIMARY,
	});
}

/** A request-validation rejection: it replays identically, so nothing retries it. */
function invalidRequest400(): Promise<AIError.FinalizeResult> {
	return AIError.finalize(
		Object.assign(new Error('400 {"type":"error","error":{"type":"invalid_request_error","message":"bad input"}}'), {
			status: 400,
			headers: {},
		}),
		{ api: "anthropic-messages", provider: PROVIDER, model: PRIMARY },
	);
}

/**
 * A quota window: a usage limit, whose own wait is `retry.waitForUsageReset`'s business, not this bound's. Its
 * stated wait is deliberately under `retry.maxDelayMs`, so the fail-fast cap cannot end the turn first and hide
 * what the exclusion does.
 */
function usageLimit(): Promise<AIError.FinalizeResult> {
	return AIError.finalize(
		Object.assign(
			new Error(
				'429 {"type":"error","error":{"type":"rate_limit_error","message":"You have exceeded your account\'s usage limit."}}',
			),
			{ status: 429, headers: { "retry-after": "10" } },
		),
		{ api: "anthropic-messages", provider: PROVIDER, model: PRIMARY },
	);
}

/** A transient server error that states no wait: retryable, but it does not ask to be retried later. */
function overloaded529(): Promise<AIError.FinalizeResult> {
	return AIError.finalize(
		Object.assign(new Error('529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'), {
			status: 529,
			headers: {},
		}),
		{ api: "anthropic-messages", provider: PROVIDER, model: PRIMARY },
	);
}

/** A stream that ends with a finalized provider error, as a provider stream does. */
function refusedStream(model: Model<Api>, failure: AIError.FinalizeResult): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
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
		const { retryAfterMs } = failure as { retryAfterMs?: number };
		if (retryAfterMs !== undefined) Object.assign(partial, { errorRetryAfterMs: retryAfterMs });
		stream.push({ type: "error", reason: "error", error: partial });
	});
	return stream;
}

/** A plain-text answer from `model`. */
function answerStream(model: Model<Api>, text: string): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: usage(1_000),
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

type RunOptions = {
	/** How many of the turn's requests the gateway refuses before it answers. */
	refusals: number;
	failure: AIError.FinalizeResult;
	/** Whether one answered turn precedes the refused one (a mid-run failure). */
	seedTurn: boolean;
	settings?: Record<string, unknown>;
	/** A second prompt in the same session, with its own refusal count. */
	after?: { refusals: number };
	/** Runs inside the model call, before its reply: the time a request itself takes. */
	beforeReply?: () => Promise<void>;
};

describe("a gateway 429 that asks to be retried later does not end the run", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeAll(async () => {
		tempDir = TempDir.createSync("@pi-retry-429-survives-");
		await initTheme();
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime(PROVIDER, "anthropic-test-key");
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
	 * Runs one prompt whose first `refusals` requests the gateway refuses with
	 * `failure`. No fallback chain is configured: the gateway refuses every
	 * route, as it did on the measured night, so only waiting can recover.
	 */
	async function run(options: RunOptions) {
		const requests: number[] = [];
		const waits: number[] = [];
		const skippedContinuations: Array<Record<string, unknown>> = [];
		let seeded = !options.seedTurn;
		let refusals = options.refusals;
		let refused = 0;
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model: anthropicModel(PRIMARY), systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: model => {
				if (!seeded) {
					seeded = true;
					return answerStream(model, "Seeded turn");
				}
				requests.push(Date.now());
				const reply = (): AssistantMessageEventStream => {
					if (refused < refusals) {
						refused++;
						return refusedStream(model, options.failure);
					}
					return answerStream(model, `Answered on ${model.id}`);
				};
				if (!options.beforeReply) return reply();
				const slow = new AssistantMessageEventStream();
				void options.beforeReply().then(() => {
					const source = reply();
					void (async () => {
						for await (const event of source) slow.push(event);
					})();
				});
				return slow;
			},
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.baseDelayMs": 1,
				"retry.maxRetries": MAX_RETRIES,
				"retry.maxDelayMs": MAX_DELAY_MS,
				"retry.retryAfterTotalWaitMs": TOTAL_WAIT_MS,
				...options.settings,
			}),
			modelRegistry,
		});
		mockSchedulerWaitWithClock();
		vi.spyOn(logger, "debug").mockImplementation((message: string, fields?: Record<string, unknown>) => {
			if (message === "agent.continue skipped after scheduling") skippedContinuations.push({ ...fields });
		});
		const current = session;
		const retryEnds: Array<Extract<AgentSessionEvent, { type: "auto_retry_end" }>> = [];
		current.subscribe(event => {
			if (event.type === "auto_retry_start") waits.push(event.delayMs);
			if (event.type === "auto_retry_end") retryEnds.push(event);
		});

		if (options.seedTurn) {
			await current.prompt("Seed the session");
			await current.waitForIdle();
		}
		const startedAtMs = Date.now();
		await current.prompt("Answer after the gateway's 429");
		await current.waitForIdle();
		const firstAttempts = requests.length;
		const firstElapsedMs = Date.now() - startedAtMs;

		// A second prompt of the same session: its own saga, and its own whole bound.
		if (options.after) {
			refusals = options.after.refusals;
			refused = 0;
			await current.prompt("Answer again after the gateway's 429");
			await current.waitForIdle();
		}

		const last = current.messages.at(-1);
		if (last?.role !== "assistant") throw new Error("Expected a final assistant message");
		return {
			attempts: firstAttempts,
			afterAttempts: requests.length - firstAttempts,
			waits,
			retryEnds,
			last,
			elapsedMs: firstElapsedMs,
			/** The measured log shape: a scheduled retry the scheduler then refused to start. */
			skippedRetries: skippedContinuations.filter(
				fields => fields.source === "automatic-retry" && fields.reason === "should-continue-false",
			),
		};
	}

	it("completes a subagent's first request after the gateway's 429 asks it to wait", async () => {
		const result = await run({ failure: await orgCeiling429(STATED_WAIT_SECONDS), refusals: 1, seedTurn: false });

		expect(result.attempts).toBe(2);
		expect(result.waits).toEqual([STATED_WAIT_SECONDS * 1_000]);
		expect(result.last).toMatchObject({ stopReason: "stop", model: PRIMARY });
		expect(result.skippedRetries).toEqual([]);
	});

	it("completes a mid-run request after the gateway's 429 asks it to wait", async () => {
		const result = await run({ failure: await orgCeiling429(STATED_WAIT_SECONDS), refusals: 1, seedTurn: true });

		expect(result.attempts).toBe(2);
		expect(result.waits).toEqual([STATED_WAIT_SECONDS * 1_000]);
		expect(result.last).toMatchObject({ stopReason: "stop", model: PRIMARY });
		expect(result.skippedRetries).toEqual([]);
	});

	it("keeps retrying a 429 past the attempt budget while the cumulative bound has room", async () => {
		// The budget is MAX_RETRIES, so today's policy stops at MAX_RETRIES + 1
		// requests. A stated wait of 2s against a 60s bound leaves room for far
		// more, and the run must take them.
		const result = await run({
			failure: await orgCeiling429(STATED_WAIT_SECONDS),
			refusals: MAX_RETRIES + 3,
			seedTurn: false,
		});

		expect(result.attempts).toBe(MAX_RETRIES + 4);
		expect(result.last).toMatchObject({ stopReason: "stop", model: PRIMARY });
		expect(result.skippedRetries).toEqual([]);
	});

	it("ends a 429 that never clears at the cumulative bound, naming the rate limit", async () => {
		const result = await run({
			failure: await orgCeiling429(STATED_WAIT_SECONDS),
			refusals: Number.POSITIVE_INFINITY,
			seedTurn: false,
		});

		// It waited out the bound instead of stopping at the attempt budget.
		expect(result.attempts).toBeGreaterThan(MAX_RETRIES + 1);
		expect(result.elapsedMs).toBeGreaterThanOrEqual(TOTAL_WAIT_MS);
		expect(result.last.stopReason).toBe("error");
		expect(result.last.errorStatus).toBe(429);
		expect(result.last.errorMessage).toContain("rate_limit_error");
		// The end names the bound that stopped it, so a reader knows the run did
		// not fail on its own work.
		expect(result.retryEnds.at(-1)?.finalError).toContain("retry.retryAfterTotalWaitMs");
	});

	it("waits out a 429 that carries no retry-after on the rate limit's own backoff", async () => {
		// Nothing stated a wait, so the rate limit's own backoff paces it (tens of
		// seconds, under retry.maxDelayMs), it still outlives the attempt budget,
		// and the same cumulative bound — here wide enough for those waits — is
		// what would end it.
		const result = await run({
			failure: await orgCeiling429(undefined),
			refusals: MAX_RETRIES + 1,
			seedTurn: false,
			settings: { "retry.retryAfterTotalWaitMs": 10 * 60_000 },
		});

		expect(result.attempts).toBe(MAX_RETRIES + 2);
		expect(result.waits.every(wait => wait >= 30_000)).toBe(true);
		expect(result.last).toMatchObject({ stopReason: "stop", model: PRIMARY });
		expect(result.skippedRetries).toEqual([]);
	});

	it("spends the bound on the waits it sleeps, not on the time a slow request takes", async () => {
		// Review of this commit (both families): the bound charged the time that passed, so a provider that answers
		// slowly ended the run with its attempt budget untouched and claimed a wait it never took. Each refused
		// request here takes longer than the whole bound; only the two stated waits may count against it.
		const result = await run({
			failure: await orgCeiling429(STATED_WAIT_SECONDS),
			refusals: 2,
			seedTurn: false,
			beforeReply: async () => {
				await scheduler.wait(TOTAL_WAIT_MS + 1_000);
			},
		});

		expect(result.attempts).toBe(3);
		expect(result.waits).toEqual([STATED_WAIT_SECONDS * 1_000, STATED_WAIT_SECONDS * 1_000]);
		expect(result.last).toMatchObject({ stopReason: "stop", model: PRIMARY });
	});

	it("retries the rate-limited model when the only fallback cools past the wait cap", async () => {
		// Review of this commit, P1: the walk classified a fallback cooling past the cap as `await`, cooled the
		// primary and announced a continuation that ended `model_cooldown` before it sent. The attempt the policy
		// had granted on the primary would have been answered, so the walk must call the primary a candidate.
		modelRegistry.suppressSelector(`${PROVIDER}/${FALLBACK}`, Date.now() + 120_000, "cooling in this test");
		const result = await run({
			failure: await orgCeiling429(1),
			refusals: 2,
			seedTurn: false,
			settings: {
				"retry.maxRetries": 1,
				"retry.maxDelayMs": 80_000,
				"retry.fallbackChains": { [`${PROVIDER}/${PRIMARY}`]: [`${PROVIDER}/${FALLBACK}`] },
			},
		});

		expect(result.attempts).toBe(3);
		expect(result.last).toMatchObject({ stopReason: "stop", model: PRIMARY });
	});

	it("still cools the route when the stated wait is past the per-wait cap", async () => {
		// Review of this commit, P2: the grant ignored `retry.maxDelayMs`, so routing took its same-model branch
		// and recorded no cooldown for a route the turn was about to leave. The policy ends here after one
		// request; the router must hear about the failure exactly as it did before this commit.
		const failures: string[] = [];
		vi.spyOn(ModelRouter.prototype, "recordFailure").mockImplementation((route): number => {
			failures.push(typeof route === "string" ? route : route.id);
			return 0;
		});
		const result = await run({
			failure: await orgCeiling429(30),
			refusals: Number.POSITIVE_INFINITY,
			seedTurn: false,
			settings: { "retry.maxDelayMs": 1_000 },
		});

		expect(result.attempts).toBe(1);
		expect(result.waits).toEqual([]);
		expect(failures).toEqual([PRIMARY]);
		expect(result.last.stopReason).toBe("error");
	});

	it("ends a 429 that asks for no wait at the attempt budget, not at a budget it can never spend", async () => {
		// Review of this commit, P3: with a zero backoff and no stated wait, each granted attempt added nothing to
		// the slept total, so the attempt budget renewed for ever and a 1 ms bound was unreachable. A failure with
		// no later to wait for is an ordinary retryable error, and `retry.maxRetries` bounds it.
		const result = await run({
			failure: await orgCeiling429(undefined),
			refusals: Number.POSITIVE_INFINITY,
			seedTurn: false,
			settings: { "retry.baseDelayMs": 0, "retry.maxDelayMs": 0, "retry.retryAfterTotalWaitMs": 1 },
		});

		// One wait of the rate limit's own backoff spends the 1 ms bound, so the turn ends there and says so,
		// instead of renewing the attempt budget for ever on a wait it never takes.
		expect(result.attempts).toBe(2);
		expect(result.last.stopReason).toBe("error");
		expect(result.retryEnds.at(-1)?.finalError).toContain("retry.retryAfterTotalWaitMs");
	});

	it("leaves a hard error to the chain, even when the provider stated a wait for it", async () => {
		// Review of this commit, P1: a 400 is not retried on its own model, but its `Retry-After` made the router
		// keep the failed route, and the policy then refused the attempt — so the one fallback, cooling well
		// inside the cap, was never asked. The router must read the policy's own answer, not the header.
		modelRegistry.suppressSelector(`${PROVIDER}/${FALLBACK}`, Date.now() + 4_500, "cooling in this test");
		const result = await run({
			failure: await hardError400(2),
			refusals: 1,
			seedTurn: false,
			settings: {
				"retry.maxRetries": 2,
				"retry.maxDelayMs": 10_000,
				"retry.fallbackChains": { [`${PROVIDER}/${PRIMARY}`]: [`${PROVIDER}/${FALLBACK}`] },
			},
		});

		expect(result.attempts).toBe(2);
		expect(result.last).toMatchObject({ stopReason: "stop", model: FALLBACK });
	});

	it("cools the route when the wait budget is spent, with attempts still left", async () => {
		// Review of this commit, P2: the ordinary attempt branch told the router the route was eligible while the
		// cumulative wait budget was spent, so the turn ended on that budget and the route kept no cooldown.
		const failures: string[] = [];
		vi.spyOn(ModelRouter.prototype, "recordFailure").mockImplementation((route): number => {
			failures.push(typeof route === "string" ? route : route.id);
			return 0;
		});
		// One stated wait of 2s spends the 1,300 ms budget, so the second failure has attempts left (5) and no
		// wait budget: exactly the disagreement.
		const result = await run({
			failure: await orgCeiling429(2),
			refusals: Number.POSITIVE_INFINITY,
			seedTurn: false,
			settings: { "retry.maxRetries": 5, "retry.retryAfterTotalWaitMs": 1_300, "retry.rateLimitWalksChain": true },
		});

		expect(result.attempts).toBe(2);
		expect(failures).toContain(PRIMARY);
		expect(result.last.stopReason).toBe("error");
	});

	it("takes no renewal from a throttle that asks for no wait at all", async () => {
		// Review of this commit, P3, now reachable: this throttle's text names no reason the backoff recognises,
		// so with a zero base delay the wait is 0 ms. A renewal that sleeps nothing would spend no part of the
		// wait budget, so the turn could never reach either bound; `retry.maxRetries` bounds it instead.
		const result = await run({
			failure: await unknownThrottle429(),
			refusals: Number.POSITIVE_INFINITY,
			seedTurn: false,
			settings: { "retry.baseDelayMs": 0, "retry.maxRetries": 1 },
		});

		expect(result.attempts).toBe(2);
		expect(result.waits).toEqual([0]);
		expect(result.last.stopReason).toBe("error");
	});

	it("walks a ready fallback after the total wait expires with attempts left", async () => {
		// The reader's case for the one behaviour my own probe could not see: with ordinary attempts left and the
		// cumulative wait budget spent by the first 2s wait, the policy's decision must reach the chain consult,
		// so the ready fallback answers. Reverting `sameModelRetryAvailable` to its own expression gives 2.
		const result = await run({
			failure: await orgCeiling429(2),
			refusals: 2,
			seedTurn: false,
			settings: {
				"retry.maxRetries": 5,
				"retry.retryAfterTotalWaitMs": 1_300,
				"retry.fallbackChains": { [`${PROVIDER}/${PRIMARY}`]: [`${PROVIDER}/${FALLBACK}`] },
			},
		});

		expect(result.attempts).toBe(3);
		expect(result.last).toMatchObject({ stopReason: "stop", model: FALLBACK });
	});

	it("names the wait budget, not a cooling fallback, when both budgets are spent", async () => {
		// Review of this commit, P2: the cap comparison was gated on the policy, so a turn that would not send
		// again stopped comparing, the ladder awaited an alternate cooling 60s past the 10s cap, and that skipped
		// the terminal check — the end then blamed the fallback's cooldown for a turn the cumulative wait budget
		// had ended (docs/non-compaction-retry-policy.md step 9 promises the cumulative reason).
		modelRegistry.suppressSelector(`${PROVIDER}/${FALLBACK}`, Date.now() + 60_000, "cooling in this test");
		const result = await run({
			failure: await orgCeiling429(2),
			refusals: Number.POSITIVE_INFINITY,
			seedTurn: false,
			settings: {
				"retry.maxRetries": 1,
				"retry.retryAfterTotalWaitMs": 2_000,
				"retry.maxDelayMs": 10_000,
				"retry.rateLimitWalksChain": true,
				"retry.fallbackChains": { [`${PROVIDER}/${PRIMARY}`]: [`${PROVIDER}/${FALLBACK}`] },
			},
		});

		expect(result.attempts).toBe(2);
		expect(result.last).toMatchObject({ stopReason: "error", model: PRIMARY });
		expect(result.retryEnds.at(-1)?.finalError).toContain("retry.retryAfterTotalWaitMs");
	});

	it("ends a non-retryable provider error at once, waiting nowhere", async () => {
		const result = await run({ failure: await invalidRequest400(), refusals: 1, seedTurn: false });

		expect(result.attempts).toBe(1);
		expect(result.waits).toEqual([]);
		expect(result.last.stopReason).toBe("error");
		expect(result.last.errorStatus).toBe(400);
	});

	it("waits nowhere when the first request succeeds", async () => {
		const result = await run({ failure: await orgCeiling429(STATED_WAIT_SECONDS), refusals: 0, seedTurn: false });

		expect(result.attempts).toBe(1);
		expect(result.waits).toEqual([]);
		expect(result.elapsedMs).toBeLessThan(1_000);
		expect(result.last).toMatchObject({ stopReason: "stop", model: PRIMARY });
	});

	it("still ends a retryable error that states no wait when the attempt budget is spent", async () => {
		// An overload is retryable but asks for no later moment, so nothing about
		// the attempt budget changes for it.
		const result = await run({
			failure: await overloaded529(),
			refusals: Number.POSITIVE_INFINITY,
			seedTurn: false,
		});

		expect(result.attempts).toBe(MAX_RETRIES + 1);
		expect(result.last.stopReason).toBe("error");
		expect(result.last.errorStatus).toBe(529);
	});

	it("still ends a usage limit when the attempt budget is spent, not waiting out the bound", async () => {
		// A quota window is not a moment to wait out: its own wait is
		// retry.waitForUsageReset's, and this bound must not adopt it.
		const failure = await usageLimit();
		// The fixture really is one, and its wait really does fit under the
		// fail-fast cap, so nothing but the exclusion can end this turn.
		expect(AIError.is(failure.id, AIError.Flag.UsageLimit)).toBe(true);
		expect(failure.retryAfterMs).toBe(10_000);
		expect(failure.retryAfterMs).toBeLessThan(MAX_DELAY_MS);
		const result = await run({ failure, refusals: Number.POSITIVE_INFINITY, seedTurn: false });

		expect(result.attempts).toBeLessThanOrEqual(MAX_RETRIES + 1);
		expect(result.last.stopReason).toBe("error");
		expect(result.retryEnds.at(-1)?.finalError ?? "").not.toContain("retry.retryAfterTotalWaitMs");
	});

	it("waits a 429 out however long it lasts when the bound is 0", async () => {
		// 0 disables the bound. The waits must be long enough to pass the 20-minute default, or the case also
		// passes when 0 is made to mean that default: seven four-minute waits are 28 minutes (review of this
		// commit, P3). Each single wait stays under the per-wait cap this run allows.
		const longWaitSeconds = 4 * 60;
		const result = await run({
			failure: await orgCeiling429(longWaitSeconds),
			refusals: 7,
			seedTurn: false,
			settings: { "retry.retryAfterTotalWaitMs": 0, "retry.maxDelayMs": 5 * 60_000 },
		});

		expect(result.attempts).toBe(8);
		expect(result.elapsedMs).toBeGreaterThan(20 * 60_000);
		expect(result.last).toMatchObject({ stopReason: "stop", model: PRIMARY });
	});

	it("gives a later prompt of the same session the whole bound again", async () => {
		// The first prompt spends the whole bound and ends on the 429. The second
		// must not inherit that spent clock: one 429 and it recovers.
		const result = await run({
			failure: await orgCeiling429(STATED_WAIT_SECONDS),
			refusals: Number.POSITIVE_INFINITY,
			seedTurn: false,
			after: { refusals: 1 },
		});

		expect(result.elapsedMs).toBeGreaterThanOrEqual(TOTAL_WAIT_MS);
		expect(result.afterAttempts).toBe(2);
		expect(result.last).toMatchObject({ stopReason: "stop", model: PRIMARY });
	});
});

/**
 * The same two ends through a real subagent (`runSubprocess`), the shape that died on the measured night: the
 * gateway refuses a task subagent's very first request.
 */
describe("a task subagent whose first request is rate-limited", () => {
	let tempDir: TempDir;
	let fixtureDir: TempDir;
	let authStorage: AuthStorage;
	let runs = 0;

	beforeAll(async () => {
		fixtureDir = TempDir.createSync("@pi-retry-429-subagent-fixture-");
		authStorage = await AuthStorage.create(path.join(fixtureDir.path(), "testauth.db"));
	});

	afterAll(() => {
		authStorage.close();
		fixtureDir.removeSync();
	});

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-retry-429-subagent-");
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
	});

	afterEach(() => {
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	/**
	 * The gateway's refusal as a subagent's model sees it. The mock provider carries a message, not a response, so
	 * this is the short 429 wording the rest of the retry suite uses, with the wait the headers stated in the hint
	 * form `finalize` appends. The organisation ceiling's own wording needs the HTTP status beside it to read as a
	 * rate limit rather than an account cap, and the session cases above carry both.
	 */
	const GATEWAY_429 = `429 Too Many Requests: rate limit exceeded retry-after-ms=${STATED_WAIT_SECONDS * 1_000}`;

	/** Runs a task subagent whose first `refusals` requests the gateway refuses. */
	async function runSubagent(refusals: number, totalWaitMs: number) {
		const id = `Retry429Survives${++runs}`;
		const mockApiSource = "test/retry-429-survives";
		let refused = 0;
		const mock = createMockModel({
			id: "retry-429-tool",
			provider: "openai",
			handler: () => (refused++ < refusals ? { throw: GATEWAY_429 } : { content: ["The subagent's answer."] }),
		});
		authStorage.keys.setRuntime("openai", "test-key");
		const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		vi.spyOn(registry, "getAvailable").mockReturnValue([mock]);
		registerMockApi(mockApiSource);
		mockSchedulerWaitWithClock();
		try {
			const result = await withTimeout(
				runSubprocess({
					cwd: tempDir.path(),
					artifactsDir: tempDir.path(),
					agent: { name: "task", description: "test", systemPrompt: "test", tools: [], source: "bundled" },
					task: "Answer in one line.",
					index: 0,
					id,
					modelOverride: "openai/retry-429-tool",
					keepAlive: false,
					authStorage,
					modelRegistry: registry,
					settings: Settings.isolated({
						"async.enabled": false,
						"compaction.enabled": false,
						"retry.enabled": true,
						"retry.modelFallback": false,
						"retry.usageAwareFallback": false,
						"retry.baseDelayMs": 1,
						"retry.maxDelayMs": MAX_DELAY_MS,
						"retry.maxRetries": MAX_RETRIES,
						"retry.retryAfterTotalWaitMs": totalWaitMs,
						"todo.enabled": false,
						"advisor.enabled": false,
						modelRoles: { default: "openai/retry-429-tool" },
					}),
					enableLsp: false,
					enableMCP: false,
					enableIrc: false,
				}),
				60_000,
				"The subagent did not finish",
			);
			return { result, calls: mock.calls.length };
		} finally {
			unregisterCustomApis(mockApiSource);
			authStorage.keys.removeRuntime("openai");
		}
	}

	it("completes after the wait the gateway stated, past the attempt budget", async () => {
		const { result, calls } = await runSubagent(MAX_RETRIES + 2, TOTAL_WAIT_MS);

		// The gateway refused more times than retry.maxRetries allows, and the run still reached its answer.
		expect(calls).toBeGreaterThan(MAX_RETRIES + 1);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("The subagent's answer.");
	});

	it("ends at the cumulative bound with the rate limit and the bound named", async () => {
		const { result, calls } = await runSubagent(Number.POSITIVE_INFINITY, TOTAL_WAIT_MS);

		expect(calls).toBeGreaterThan(MAX_RETRIES + 1);
		expect(result.exitCode).toBe(1);
		// What the parent reads: the provider's own 429, then why the run stopped waiting.
		expect(result.stderr).toContain("429 Too Many Requests: rate limit exceeded");
		expect(result.stderr).toContain("retry.retryAfterTotalWaitMs");
		expect(result.stderr).toContain("The assignment did not fail.");
	});
});
