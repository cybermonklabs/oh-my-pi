/**
 * The first-event bound a configured entry's `compat` sets. A models.yml entry
 * gives `streamFirstEventTimeoutMs` (and usually `streamIdleTimeoutMs`); the
 * provider must honour it as the floor of the first-event deadline, not fall
 * back to the built-in default. Each row reads the bound the provider computed
 * (the SDK request timeout, or the request's `X-Stainless-Timeout` header), or
 * runs a fake clock past it, so no row waits for a real deadline.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { AnthropicMessagesClient } from "@oh-my-pi/pi-ai/providers/anthropic-client";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { FetchImpl, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { getStreamFirstEventTimeoutMs } from "@oh-my-pi/pi-ai/utils/idle-iterator";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { MAX_TIMER_DELAY_MS } from "@oh-my-pi/pi-utils";
import { sayHiContext as context, fakeClient, anthropicSonnet as model, textEvents } from "./helpers/tai10-anthropic";

const ENV_KEYS = [
	"PI_STREAM_IDLE_TIMEOUT_MS",
	"PI_OPENAI_STREAM_IDLE_TIMEOUT_MS",
	"PI_STREAM_FIRST_EVENT_TIMEOUT_MS",
	"PI_OPENAI_STREAM_FIRST_EVENT_TIMEOUT_MS",
];

/** The built-in first-event default: the stream variables are unset in every row. */
function builtInFirstEventMs(): number {
	const bound = getStreamFirstEventTimeoutMs();
	if (bound === undefined) throw new Error("no built-in first-event default");
	return bound;
}

const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
	for (const key of ENV_KEYS) {
		savedEnv.set(key, Bun.env[key]);
		delete Bun.env[key];
	}
});

afterEach(() => {
	for (const [key, value] of savedEnv) {
		if (value === undefined) delete Bun.env[key];
		else Bun.env[key] = value;
	}
	vi.useRealTimers();
	vi.restoreAllMocks();
});

interface EntryCompat {
	streamFirstEventTimeoutMs?: number;
	streamIdleTimeoutMs?: number;
	replayUnsignedThinking?: boolean;
	supportsLongCacheRetention?: boolean;
}

/** An anthropic-messages entry whose models.yml `compat` block is `compat`, resolved by the catalog. */
const configuredAnthropic = (compat: EntryCompat): Model<"anthropic-messages"> =>
	buildModel({ ...model, compat: { ...model.compatConfig, ...compat } } as ModelSpec<"anthropic-messages">);

/** The first-event bound one Anthropic request ran with: the SDK request timeout derived from it. */
async function anthropicFirstEventBound(
	testModel: Model<"anthropic-messages">,
	options: { streamFirstEventTimeoutMs?: number } = {},
): Promise<number | undefined> {
	const { client, calls } = fakeClient(() => textEvents("bounded"));
	const result = await streamAnthropic(testModel, context, { client, ...options }).result();
	expect(result.stopReason).toBe("stop");
	expect(calls).toHaveLength(1);
	return calls[0]?.options?.timeout;
}

/**
 * Sends one request through the real client to a server that holds its response headers, runs the fake clock
 * `ms` forward, and returns whether anything ended that request by then. The caller's abort then ends the stream.
 */
async function heldRequestEndedWithin(testModel: Model<"anthropic-messages">, ms: number): Promise<boolean> {
	vi.useFakeTimers();
	const controller = new AbortController();
	const signals: AbortSignal[] = [];
	// The server never sends its headers: the request ends only when its signal aborts.
	const fetch: FetchImpl = (_input, init) => {
		const { promise, reject } = Promise.withResolvers<Response>();
		const signal = init?.signal;
		if (signal) {
			signals.push(signal);
			const abortError = new DOMException("The operation was aborted.", "AbortError");
			signal.addEventListener("abort", () => reject(abortError), { once: true });
		}
		return promise;
	};
	const client = new AnthropicMessagesClient({ apiKey: "sk-test", maxRetries: 0, fetch });
	const resultPromise = streamAnthropic(testModel, context, { client, signal: controller.signal }).result();
	for (let i = 0; i < 1000 && signals.length === 0; i++) await Promise.resolve();
	expect(signals).toHaveLength(1);

	vi.advanceTimersByTime(ms);
	for (let i = 0; i < 100; i++) await Promise.resolve();
	const ended = signals[0].aborted;

	controller.abort();
	await resultPromise;
	return ended;
}

describe("anthropic first-event bound from compat", () => {
	it("takes a 300 s bound from a gateway entry's 300 s first-event and idle compat", async () => {
		// A model-gateway provider entry's whole compat block, as its models.yml gives it.
		const gatewayEntryCompat = {
			replayUnsignedThinking: false,
			supportsLongCacheRetention: true,
			streamFirstEventTimeoutMs: 300_000,
			streamIdleTimeoutMs: 300_000,
		};
		expect(await anthropicFirstEventBound(configuredAnthropic(gatewayEntryCompat))).toBe(300_000);
	});

	it("takes the bound from the resolved model's compat", async () => {
		// 120 s is below both built-in defaults this line has had (300 s and 900 s), so only the compat value gives it.
		const resolved = {
			...model,
			compat: { ...model.compat, streamFirstEventTimeoutMs: 120_000, streamIdleTimeoutMs: 60_000 },
		} satisfies Model<"anthropic-messages">;
		expect(await anthropicFirstEventBound(resolved)).toBe(120_000);
	});

	it("keeps the idle timeout as the floor of a shorter compat first-event bound", async () => {
		const bound = await anthropicFirstEventBound(
			configuredAnthropic({ streamFirstEventTimeoutMs: 60_000, streamIdleTimeoutMs: 200_000 }),
		);
		expect(bound).toBe(200_000);
	});

	it("sends the longest timer as the request timeout when compat sets the first-event bound to 0", async () => {
		// Not undefined: the client would apply its own 600 s pre-response default.
		expect(await anthropicFirstEventBound(configuredAnthropic({ streamFirstEventTimeoutMs: 0 }))).toBe(
			MAX_TIMER_DELAY_MS,
		);
	});

	it("waits through the real client for a server that holds its headers when compat sets the bound to 0", async () => {
		// Past the client's 600 s default and the built-in first-event default: nothing may end the request.
		const ended = await heldRequestEndedWithin(configuredAnthropic({ streamFirstEventTimeoutMs: 0 }), 1_000_000);
		expect(ended).toBe(false);
	});

	it("ends a request whose server holds its headers at a 120 s compat bound, through the real client", async () => {
		const compat = { streamFirstEventTimeoutMs: 120_000, streamIdleTimeoutMs: 60_000 };
		expect(await heldRequestEndedWithin(configuredAnthropic(compat), 119_999)).toBe(false);
		expect(await heldRequestEndedWithin(configuredAnthropic(compat), 120_000)).toBe(true);
	});

	// Controls: these hold with or without the compat first-event read.
	it("keeps the built-in default for an entry without stream compat", async () => {
		expect(await anthropicFirstEventBound(configuredAnthropic({}))).toBe(builtInFirstEventMs());
	});

	it("ends a request whose server holds its headers at the built-in default, through the real client", async () => {
		const bound = builtInFirstEventMs();
		expect(await heldRequestEndedWithin(configuredAnthropic({}), bound - 1)).toBe(false);
		expect(await heldRequestEndedWithin(configuredAnthropic({}), bound)).toBe(true);
	});

	it("keeps the built-in default for an entry with only a 60 s idle compat", async () => {
		expect(await anthropicFirstEventBound(configuredAnthropic({ streamIdleTimeoutMs: 60_000 }))).toBe(
			builtInFirstEventMs(),
		);
	});

	it("lets an explicit streamFirstEventTimeoutMs option win over compat", async () => {
		const bound = await anthropicFirstEventBound(
			configuredAnthropic({ streamFirstEventTimeoutMs: 300_000, streamIdleTimeoutMs: 300_000 }),
			{ streamFirstEventTimeoutMs: 45_000 },
		);
		expect(bound).toBe(45_000);
	});

	it.each([
		["a 300 s compat bound", { streamFirstEventTimeoutMs: 300_000, streamIdleTimeoutMs: 300_000 }],
		["a compat bound of 0", { streamFirstEventTimeoutMs: 0 }],
	] as const)("lets PI_STREAM_FIRST_EVENT_TIMEOUT_MS win over %s", async (_case, compat) => {
		Bun.env.PI_STREAM_FIRST_EVENT_TIMEOUT_MS = "120000";
		expect(await anthropicFirstEventBound(configuredAnthropic(compat))).toBe(120_000);
	});
});

describe("openai-completions first-event bound from compat (control)", () => {
	it("keeps a 90 s compat first-event bound over a 20 s idle compat", async () => {
		const completionsModel: Model<"openai-completions"> = buildModel({
			id: "some-chat-model",
			name: "Some Chat Model",
			api: "openai-completions",
			provider: "custom",
			baseUrl: "https://example.com/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8_192,
			compat: { streamFirstEventTimeoutMs: 90_000, streamIdleTimeoutMs: 20_000 },
		});
		const chunk = (choice: object) => ({
			id: "chatcmpl-bounded",
			object: "chat.completion.chunk",
			created: 0,
			model: completionsModel.id,
			choices: [{ index: 0, ...choice }],
		});
		const body = [chunk({ delta: { content: "bounded" } }), chunk({ delta: {}, finish_reason: "stop" }), "[DONE]"]
			.map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`)
			.join("");
		const timeouts: (string | null)[] = [];
		const fetch: FetchImpl = async (input, init) => {
			const headers = init?.headers ?? (input instanceof Request ? input.headers : undefined);
			timeouts.push(new Headers(headers).get("X-Stainless-Timeout"));
			return new Response(body, { headers: { "content-type": "text/event-stream" } });
		};

		const result = await streamOpenAICompletions(completionsModel, context, { apiKey: "test-key", fetch }).result();

		expect(result.stopReason).toBe("stop");
		expect(completionsModel.compat.streamFirstEventTimeoutMs).toBe(90_000);
		expect(timeouts).toEqual(["90"]);
	});
});
