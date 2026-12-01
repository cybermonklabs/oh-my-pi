/**
 * `handRateLimitsToCaller` on the path a session's request takes, `streamSimple`: the option
 * reaches the Chat Completions and Responses transports, which then return an HTTP 429, and a
 * Responses 429 streamed inside a 200 response, on the first request. Without it they wait the
 * 429 out and send the request again, and with it they still resend a retryable failure that is
 * no 429.
 */
import { describe, expect, it } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

const CONTEXT: Context = { messages: [{ role: "user", content: "ping", timestamp: Date.now() }] };

const COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const COMPLETIONS: Model<"openai-completions"> = buildModel({
	id: "gpt-hand-off-completions",
	name: "Hand-off Completions",
	api: "openai-completions",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
	input: ["text"],
	cost: COST,
	contextWindow: 100_000,
	maxTokens: 4_096,
});

const RESPONSES: Model<"openai-responses"> = buildModel({
	id: "gpt-hand-off-responses",
	name: "Hand-off Responses",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
	input: ["text"],
	cost: COST,
	contextWindow: 100_000,
	maxTokens: 4_096,
});

function sse(events: unknown[]): Response {
	const payload = `${events.map(e => `data: ${typeof e === "string" ? e : JSON.stringify(e)}`).join("\n\n")}\n\n`;
	return new Response(payload, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function completionsAnswer(): Response {
	return sse([
		{ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "ok" } }] },
		{ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
		"[DONE]",
	]);
}

function responsesAnswer(): Response {
	const item = { type: "message", id: "msg_1", role: "assistant" };
	return sse([
		{ type: "response.created", response: { id: "resp_1" } },
		{ type: "response.output_item.added", item: { ...item, status: "in_progress", content: [] } },
		{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
		{ type: "response.output_text.delta", delta: "ok" },
		{
			type: "response.output_item.done",
			item: { ...item, status: "completed", content: [{ type: "output_text", text: "ok" }] },
		},
		{
			type: "response.completed",
			response: {
				id: "resp_1",
				status: "completed",
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 } },
			},
		},
	]);
}

/** An HTTP 429 with a short stated wait and no `x-should-retry` verdict, which the wire would wait out. */
function http429(): Response {
	return new Response(JSON.stringify({ error: { message: "Rate limit reached", type: "rate_limit_error" } }), {
		status: 429,
		headers: { "content-type": "application/json", "retry-after-ms": "1" },
	});
}

/** A Responses stream that fails with `status` before any output. */
function streamedFailure(status: number, message: string): Response {
	return sse([{ type: "response.failed", response: { status, error: { message } } }]);
}

/** A fetch that answers request N with `responses[N]` (the last one again past the end), counting requests. */
function scripted(responses: Array<() => Response>): { fetch: FetchImpl; requests: () => number } {
	let requests = 0;
	const fetch: FetchImpl = async () => {
		requests++;
		return responses[Math.min(requests, responses.length) - 1]();
	};
	return { fetch, requests: () => requests };
}

async function send(model: Model, fetch: FetchImpl, handRateLimitsToCaller: boolean | undefined) {
	return streamSimple(model, CONTEXT, { apiKey: "test", fetch, handRateLimitsToCaller }).result();
}

describe("handRateLimitsToCaller through streamSimple", () => {
	for (const [name, model, answer] of [
		["Chat Completions", COMPLETIONS, completionsAnswer],
		["Responses", RESPONSES, responsesAnswer],
	] as const) {
		it(`${name}: an HTTP 429 goes back to the caller on the first request with it, and is waited out without it`, async () => {
			const handed = scripted([http429, answer]);
			const handedOn = await send(model, handed.fetch, true);
			expect(handed.requests()).toBe(1);
			expect(handedOn.stopReason).toBe("error");
			expect(handedOn.errorStatus).toBe(429);

			const waited = scripted([http429, answer]);
			const answered = await send(model, waited.fetch, undefined);
			expect(waited.requests()).toBe(2);
			expect(answered.stopReason).toBe("stop");
		});
	}

	it("Responses: a 429 streamed inside a 200 response goes back to the caller with it, and is sent again without it", async () => {
		const handed = scripted([() => streamedFailure(429, "slow down"), responsesAnswer]);
		const handedOn = await send(RESPONSES, handed.fetch, true);
		expect(handed.requests()).toBe(1);
		expect(handedOn.stopReason).toBe("error");
		expect(handedOn.errorStatus).toBe(429);

		const resent = scripted([() => streamedFailure(429, "slow down"), responsesAnswer]);
		const answered = await send(RESPONSES, resent.fetch, undefined);
		expect(resent.requests()).toBe(2);
		expect(answered.stopReason).toBe("stop");
	});

	it("Responses: a streamed 503 is still sent again with it", async () => {
		const resent = scripted([() => streamedFailure(503, "upstream unavailable"), responsesAnswer]);
		const answered = await send(RESPONSES, resent.fetch, true);
		expect(resent.requests()).toBe(2);
		expect(answered.stopReason).toBe("stop");
	});
});
