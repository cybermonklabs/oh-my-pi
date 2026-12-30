/**
 * `retry.rateLimitMaxTotalDelayMs`: the waits a turn makes after HTTP 429 rate limits, wherever the
 * fallback chain has moved it, add up to at most the setting. A stated wait is never cut short: when the
 * next one does not fit, the turn goes to a model that can serve now or ends. Unset, nothing changes.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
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
/** What one wait of {@link WAIT_MS} leaves of {@link LIMIT_MS}. */
const LEFT_MS = LIMIT_MS - WAIT_MS;
const CONTEXT_TOKENS = 50_000;
const TOTAL = { "retry.rateLimitMaxTotalDelayMs": LIMIT_MS };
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
			headers: refusal === "server-error" ? {} : { "retry-after": String(refusal) },
		}),
		{ api: "anthropic-messages", provider: "anthropic", model },
	);
}

/** A stream that ends with `refusal`, as a provider stream does. */
function refusedStream(model: Model<Api>, refusal: Refusal, onRefused: () => void): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	void (async () => {
		const failure = await finalizeRefusal(refusal, model.id);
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
		settings?: Record<string, unknown>;
		chains?: Record<string, string[]>;
		/** Whether an answered request calls a tool, by the same three counts. */
		callsTool?: (request: { model: string; attempt: number; prompt: number }) => boolean;
	}) {
		const contextTokens = CONTEXT_TOKENS;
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
				return refusedStream(model, refusal, () => {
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
		const retryEnds: { success: boolean; finalError?: string }[] = [];
		const warmingAtRetry: string[] = [];
		opened.subscribe(event => {
			if (event.type === "auto_retry_start") {
				retryDelays.push(event.delayMs);
				warmingAtRetry.push(cacheWarmer.status.state);
			}
			if (event.type === "auto_retry_end") {
				const { success, finalError } = event;
				retryEnds.push({ success, finalError });
			}
		});
		await opened.prompt("Seed the session");
		await opened.waitForIdle();
		return {
			session: opened,
			retryDelays,
			retryEnds,
			warmingAtRetry,
			/** Sends `text`; the clock time the turn took, all of it waits. */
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
			/** When the last request of prompt `promptIndex` may be sent again, as its refusal stated. */
			refusedUntil(promptIndex: number) {
				return requests.findLast(request => request.prompt === promptIndex)?.mayResendAtMs;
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

	it("waits each stated wait when unset", async () => {
		mockSchedulerWaitWithClock();
		const run = await openSession({
			refuses: ({ attempt }) => (attempt <= 2 ? WAIT_S : undefined),
			chains: {},
		});
		expectWaited(await run.turn("Answer after the shed"), 2 * WAIT_MS);

		expect(run.modelsOf(1)).toEqual([FIRST, FIRST, FIRST]);
		expect(run.retryDelays).toEqual([WAIT_MS, WAIT_MS]);
		expect(run.earlyResends()).toEqual([]);
		expect(run.warmingAtRetry).toEqual(["scheduled", "scheduled"]);
		expect(run.last()).toMatchObject({ stopReason: "stop", model: FIRST });
		expect(run.session.rateLimitEnd).toBeUndefined();
	});

	it("waits once, then ends with the provider's error, naming the setting and the time to try again", async () => {
		mockSchedulerWaitWithClock();
		const run = await openSession({
			refuses: ({ attempt }) => (attempt <= 2 ? WAIT_S : undefined),
			settings: TOTAL,
			chains: {},
		});
		expectWaited(await run.turn("Answer after the shed"), WAIT_MS);

		expect(run.modelsOf(1)).toEqual([FIRST, FIRST]);
		expect(run.retryDelays).toEqual([WAIT_MS]);
		expect(run.earlyResends()).toEqual([]);
		// The refused request's warm-up is stopped, so no refresh sends it again before the wait is over.
		expect(run.warmingAtRetry).toEqual(["inactive"]);
		const last = run.last();
		expect(last).toMatchObject({ stopReason: "error", errorStatus: 429 });
		expect(run.retryEnds.at(-1)?.finalError).toContain(
			`Provider requested ${WAIT_MS}ms wait, exceeds the ${LEFT_MS}ms left of retry.rateLimitMaxTotalDelayMs (${LIMIT_MS}ms). Original error: 429`,
		);
		const end = run.session.rateLimitEnd;
		expect(end?.message).toBe(last);
		const refusedUntil = run.refusedUntil(1) ?? Number.NaN;
		expect(end?.retryAtMs).toBeGreaterThanOrEqual(refusedUntil);
		expect(end?.retryAtMs).toBeLessThan(refusedUntil + 5_000);
	});

	it("counts the waits on the model the fallback chain moved the turn to", async () => {
		mockSchedulerWaitWithClock();
		// Unset, the last model of the chain is asked again after each stated wait until the attempts are spent.
		const run = await openSession({ refuses: () => WAIT_S, settings: { ...TOTAL, "retry.maxRetries": 5 } });
		expectWaited(await run.turn("Answer after the shed"), WAIT_MS);

		expect(run.modelsOf(1)).toEqual([FIRST, SECOND, THIRD, THIRD]);
		expect(run.retryDelays).toEqual([0, 0, WAIT_MS]);
		expect(run.earlyResends()).toEqual([]);
		expect(run.last()).toMatchObject({ stopReason: "error", errorStatus: 429, model: THIRD });
		expect(run.retryEnds.at(-1)?.finalError).toContain(
			`exceeds the ${LEFT_MS}ms left of retry.rateLimitMaxTotalDelayMs (${LIMIT_MS}ms)`,
		);
	});

	it("starts the count again at an answer within the turn", async () => {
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

	it("gives each turn a total of its own", async () => {
		mockSchedulerWaitWithClock();
		const run = await openSession({
			refuses: ({ prompt, attempt }) => (attempt === 1 || (prompt === 1 && attempt === 2) ? WAIT_S : undefined),
			settings: TOTAL,
			chains: {},
		});
		expectWaited(await run.turn("First"), WAIT_MS);
		expect(run.modelsOf(1)).toEqual([FIRST, FIRST]);
		expect(run.last()).toMatchObject({ stopReason: "error", errorStatus: 429 });

		expectWaited(await run.turn("Second"), WAIT_MS);
		expect(run.modelsOf(2)).toEqual([FIRST, FIRST]);
		expect(run.last()).toMatchObject({ stopReason: "stop", model: FIRST });
	});

	it("counts no wait after a server error", async () => {
		mockSchedulerWaitWithClock();
		// The backoff after a 500 is 75-100% of 8 s; with it counted, a stated 305 s would not fit the 310 s total.
		const serverWaitMs = 8_000;
		const statedS = 305;
		const run = await openSession({
			refuses: ({ attempt }) => (attempt === 1 ? "server-error" : attempt === 2 ? statedS : undefined),
			settings: { ...TOTAL, "retry.baseDelayMs": serverWaitMs },
			chains: {},
		});
		const turnMs = await run.turn("Answer after the outage");
		expect(turnMs).toBeGreaterThanOrEqual(serverWaitMs * 0.75 + statedS * 1000);
		expect(turnMs).toBeLessThan(serverWaitMs + statedS * 1000 + 5_000);

		expect(run.modelsOf(1)).toEqual([FIRST, FIRST, FIRST]);
		expect(run.last()).toMatchObject({ stopReason: "stop", model: FIRST });
	});
});
