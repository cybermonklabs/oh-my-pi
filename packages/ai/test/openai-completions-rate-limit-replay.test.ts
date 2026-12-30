/**
 * A Chat Completions HTTP refusal the transport handed back reaches the caller
 * after one request.
 *
 * The model gateway answers a Chat request it cannot serve with a 429 that
 * carries the provider's wait (`retry-after`) and, for the teams that walk a
 * fallback chain, `x-should-retry: false`. The transport (`fetchWithRetry`)
 * hands such a refusal back after one send: the gateway asked it not to
 * retry, or the wait is longer than its 60 s cap. The provider's replay-safe
 * retry must not then send the request again after its own fixed 500 ms: the
 * wait belongs to session recovery, which reads `errorRetryAfterMs`, refuses
 * a wait above `retry.maxDelayMs` and reports each retry it makes. An error
 * inside a 200 stream, which the transport never saw, keeps its one replay.
 *
 * These tests use a local HTTP server, so a resend shows as a second request
 * and as the time between the two.
 */
import { scheduler } from "node:timers/promises";
import { afterEach, describe, expect, it } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { Context, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

// The body LiteLLM's OpenAI routes answer a provider's rate limit with.
const GATEWAY_429_BODY = JSON.stringify({
	error: {
		message:
			"litellm.RateLimitError: RateLimitError: OpenAIException - Rate limit reached for requests. Received Model Group=local-chat-test\nAvailable Model Group Fallbacks=None",
		type: "throttling_error",
		param: null,
		code: "429",
	},
});

function gateway429(headers: Record<string, string>): Response {
	return new Response(GATEWAY_429_BODY, {
		status: 429,
		headers: { "content-type": "application/json", "x-litellm-model-group": "local-chat-test", ...headers },
	});
}

function sse(frames: string[]): Response {
	return new Response(frames.map(frame => `data: ${frame}\n\n`).join(""), {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

function chunk(delta: Record<string, unknown>, finishReason: string | null): string {
	return JSON.stringify({
		id: "chatcmpl-local",
		object: "chat.completion.chunk",
		created: 1,
		model: "local-chat-test",
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	});
}

const RECOVERED_FRAMES = [chunk({ role: "assistant", content: "Recovered" }, null), chunk({}, "stop"), "[DONE]"];

function chatModel(baseUrl: string): Model<"openai-completions"> {
	return buildModel({
		api: "openai-completions",
		name: "Local Chat Test",
		id: "local-chat-test",
		provider: "custom",
		baseUrl,
		contextWindow: 200_000,
		maxTokens: 8192,
		input: ["text"],
		reasoning: false,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	} satisfies ModelSpec<"openai-completions">);
}

const CONTEXT: Context = { messages: [{ role: "user", content: "hi", timestamp: Date.now() }], tools: [] };

const stops: Array<() => void> = [];
afterEach(() => {
	for (const stop of stops.splice(0)) stop();
});

/** A local server that answers request N with `respond(N)`, and the time each request arrived. */
function serve(respond: (requestNumber: number) => Response) {
	const arrivals: number[] = [];
	const server = Bun.serve({
		port: 0,
		fetch: async request => {
			await request.text();
			arrivals.push(performance.now());
			return respond(arrivals.length);
		},
	});
	stops.push(() => server.stop(true));
	return { baseUrl: `${server.url.toString().replace(/\/$/, "")}/v1`, arrivals };
}

const CASES: Array<[label: string, first: () => Response, status: number, retryAfterMs: number | undefined]> = [
	[
		"a 311 s wait with the gateway's x-should-retry: false",
		() => gateway429({ "retry-after": "311", "x-should-retry": "false" }),
		429,
		311_000,
	],
	[
		"a 4 s wait with the gateway's x-should-retry: false",
		() => gateway429({ "retry-after": "4", "x-should-retry": "false" }),
		429,
		4_000,
	],
	["a 311 s wait above the transport's 60 s cap", () => gateway429({ "retry-after": "311" }), 429, 311_000],
	["a 61 s wait above the transport's 60 s cap", () => gateway429({ "retry-after": "61" }), 429, 61_000],
	// Not a rate limit: a 5xx the transport declined to retry, or whose wait was above its cap.
	[
		"a 503 with x-should-retry: false",
		() =>
			new Response(JSON.stringify({ error: { message: "upstream unavailable", type: "server_error" } }), {
				status: 503,
				headers: { "content-type": "application/json", "x-should-retry": "false" },
			}),
		503,
		undefined,
	],
	[
		"a 503 whose 311 s wait is above the transport's 60 s cap",
		() =>
			new Response(JSON.stringify({ error: { message: "upstream unavailable", type: "server_error" } }), {
				status: 503,
				headers: { "content-type": "application/json", "retry-after": "311" },
			}),
		503,
		311_000,
	],
];

describe("openai-completions HTTP refusal the transport handed back", () => {
	for (const [label, first, status, retryAfterMs] of CASES) {
		it(`returns ${label} after one request, with its wait`, async () => {
			const { baseUrl, arrivals } = serve(n => (n === 1 ? first() : sse(RECOVERED_FRAMES)));
			const replayWaits: number[] = [];

			const result = await streamOpenAICompletions(chatModel(baseUrl), CONTEXT, {
				apiKey: "local-test-key",
				// Only the provider's replay-safe retry calls this hook, so a wait recorded
				// here names that layer, not the transport's own retry. The hook still
				// sleeps on the real clock: the time between requests is what the gateway
				// measured, and only a resend (the failure) pays it.
				providerRetryWait: async (delayMs, signal) => {
					replayWaits.push(delayMs);
					await scheduler.wait(delayMs, { signal });
				},
			}).result();

			const gapsMs = arrivals.slice(1).map((at, index) => Math.round(at - arrivals[index]!));
			expect({ requests: arrivals.length, gapsMs, replayWaits }).toEqual({
				requests: 1,
				gapsMs: [],
				replayWaits: [],
			});
			expect(result.stopReason).toBe("error");
			expect(result.errorStatus).toBe(status);
			expect(result.errorRetryAfterMs).toBe(retryAfterMs);
		});
	}

	// Scope: the transport never saw an error inside a 200 stream, so it keeps its one replay.
	for (const [label, frame] of [
		["an overloaded error", JSON.stringify({ error: { type: "overloaded_error", message: "upstream overloaded" } })],
		["a 429", GATEWAY_429_BODY],
	] as const) {
		it(`still replays ${label} inside a 200 stream once`, async () => {
			const { baseUrl, arrivals } = serve(n => (n === 1 ? sse([frame]) : sse(RECOVERED_FRAMES)));
			const replayWaits: number[] = [];

			const result = await streamOpenAICompletions(chatModel(baseUrl), CONTEXT, {
				apiKey: "local-test-key",
				providerRetryWait: async delayMs => void replayWaits.push(delayMs),
			}).result();

			expect(arrivals.length).toBe(2);
			expect(replayWaits).toEqual([500]);
			expect(result.stopReason).toBe("stop");
		});
	}
});
