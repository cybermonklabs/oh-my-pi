/**
 * Contract: `StreamOptions.retryRateLimits` may be a function. Each provider check calls it only when an HTTP
 * 429 arrives: a `false` answer ends the request after one attempt, as a caller's explicit `false` does, and a
 * `true` answer keeps the resends a caller that sets nothing gets. A request that leaves the process carries
 * the answer, decided before the request is sent, since a function cannot cross the wire.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { startAuthGateway } from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { retryTransientCompletion } from "@oh-my-pi/pi-ai/oneshot-retry";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	FetchImpl,
	Model,
	ModelSpec,
	Usage,
} from "@oh-my-pi/pi-ai/types";
import { withReplaySafeStreamRetry } from "@oh-my-pi/pi-ai/utils/empty-completion-retry";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { postOpenAIStream } from "@oh-my-pi/pi-ai/utils/openai-http";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

const context: Context = {
	messages: [{ role: "user", content: "Say hi", timestamp: 0 }],
};

/** A `retryRateLimits` function answering `answer`; `at` holds the requests `sent()` counted at each call. */
function decider(answer: boolean, sent: () => number): { at: number[]; decide: () => boolean } {
	const at: number[] = [];
	return {
		at,
		decide: () => {
			at.push(sent());
			return answer;
		},
	};
}

function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function message(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "openai-completions",
		provider: "fixture",
		model: "fixture",
		usage: emptyUsage(),
		stopReason: "stop",
		timestamp: 0,
		...overrides,
	};
}

function rateLimitedMessage(): AssistantMessage {
	return message({ stopReason: "error", errorStatus: 429, errorMessage: "rate_limit_error: too many requests" });
}

function fixtureModel(api: Api, provider: string, baseUrl: string, spec: Partial<ModelSpec<Api>> = {}): Model<Api> {
	return buildModel({
		id: "fixture",
		name: "fixture",
		api,
		provider,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4_096,
		...spec,
	} as ModelSpec<Api>);
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("Anthropic Messages with a retryRateLimits function", () => {
	const model = fixtureModel(
		"anthropic-messages",
		"anthropic",
		"https://api.anthropic.com",
	) as Model<"anthropic-messages">;
	const rateLimitBody = JSON.stringify({
		type: "error",
		error: { type: "rate_limit_error", message: "This request would exceed your organization's rate limit." },
	});

	function rateLimited(): Response {
		return new Response(rateLimitBody, { status: 429, headers: { "retry-after": "2" } });
	}

	function served(): Response {
		const events = [
			{
				type: "message_start",
				message: {
					id: "msg_served",
					usage: { input_tokens: 1, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
				},
			},
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "served" } },
			{ type: "content_block_stop", index: 0 },
			{
				type: "message_delta",
				delta: { stop_reason: "end_turn" },
				usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
			},
			{ type: "message_stop" },
		];
		return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
	}

	function countingFetch(respond: (request: number) => Response): { calls: { count: number }; fetch: FetchImpl } {
		const calls = { count: 0 };
		const fetch: FetchImpl = async () => respond(++calls.count);
		return { calls, fetch };
	}

	// Through `streamSimple`, the in-process path a session's request takes to the provider.
	it("is not called for a served stream, and returns a 429 after one request when it answers false", async () => {
		const healthy = countingFetch(served);
		const servedDecider = decider(false, () => healthy.calls.count);
		const servedResult = await streamSimple(model, context, {
			apiKey: "sk-test",
			fetch: healthy.fetch,
			retryRateLimits: servedDecider.decide,
		}).result();
		expect(servedResult.stopReason).toBe("stop");
		expect(servedDecider.at).toEqual([]);

		const refusing = countingFetch(rateLimited);
		const refusedDecider = decider(false, () => refusing.calls.count);
		const providerRetryWait = vi.fn(async () => {});
		const result = await streamSimple(model, context, {
			apiKey: "sk-test",
			fetch: refusing.fetch,
			providerRetryWait,
			retryRateLimits: refusedDecider.decide,
		}).result();

		expect(refusing.calls.count).toBe(1);
		expect(refusedDecider.at).toEqual([1]);
		expect(providerRetryWait).not.toHaveBeenCalled();
		expect(result.errorStatus).toBe(429);
		expect(result.errorRetryAfterMs).toBe(2_000);
	});

	it("resends a 429 as today when it answers true, deciding at each 429", async () => {
		const { calls, fetch } = countingFetch(rateLimited);
		const { at, decide } = decider(true, () => calls.count);

		const result = await streamAnthropic(model, context, {
			fetch,
			providerRetryWait: async () => {},
			retryRateLimits: decide,
		}).result();

		// The same 11 requests as the "keeps resending a 429" case with the option unset.
		expect(calls.count).toBe(11);
		expect(at.length).toBeGreaterThan(0);
		expect(at.every((sent, index) => sent === index + 1)).toBe(true);
		expect(result.errorStatus).toBe(429);
	});

	it("still resends a 529 without calling it, then returns the 429 that follows after one request", async () => {
		const { calls, fetch } = countingFetch(request =>
			request === 1
				? new Response('{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', {
						status: 529,
						headers: { "retry-after": "1" },
					})
				: rateLimited(),
		);
		const { at, decide } = decider(false, () => calls.count);
		const providerRetryWait = vi.fn(async () => {});

		const result = await streamAnthropic(model, context, {
			fetch,
			providerRetryWait,
			retryRateLimits: decide,
		}).result();

		expect(calls.count).toBe(2);
		expect(at).toEqual([2]);
		expect(providerRetryWait).toHaveBeenCalledTimes(1);
		expect(providerRetryWait).toHaveBeenCalledWith(1_000, undefined);
		expect(result.errorStatus).toBe(429);
	});
});

describe("the OpenAI HTTP transport with a retryRateLimits function", () => {
	const model = fixtureModel("openai-completions", "openai", "https://api.openai.com/v1");

	async function post(answer: boolean): Promise<{ requests: number; at: number[]; status: number | undefined }> {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		let requests = 0;
		const fetch: FetchImpl = async () => {
			requests += 1;
			return new Response(JSON.stringify({ error: { type: "rate_limit_error", message: "Rate limit reached." } }), {
				status: 429,
				headers: { "content-type": "application/json", "retry-after": "2" },
			});
		};
		const { at, decide } = decider(answer, () => requests);
		const failure = await postOpenAIStream({
			url: "https://api.openai.com/v1/chat/completions",
			model,
			headers: {},
			body: {},
			signal: new AbortController().signal,
			fetch,
			maxAttempts: 3,
			retryRateLimits: decide,
		}).then(
			() => undefined,
			(error: unknown) => error as { status?: number },
		);
		return { requests, at, status: failure?.status };
	}

	it("ends a 429 after one attempt when it answers false", async () => {
		expect(await post(false)).toEqual({ requests: 1, at: [1], status: 429 });
	});

	it("resends a 429 within the attempt budget when it answers true, deciding at each resend", async () => {
		// The last attempt returns without asking whether to resend.
		expect(await post(true)).toEqual({ requests: 3, at: [1, 2], status: 429 });
	});
});

describe("the OpenAI Responses stream with a retryRateLimits function", () => {
	const model = fixtureModel("openai-responses", "openai", "https://api.openai.com/v1");
	// A rate limit reported after a 200: the transport saw no 429, the stream's own retry decides.
	const streamedRateLimit = `event: error\ndata: ${JSON.stringify({
		type: "error",
		code: "rate_limit_exceeded",
		message: "Rate limit reached for requests per minute. Please try again in 2s.",
		param: null,
		sequence_number: 0,
	})}\n\n`;

	async function stream(answer: boolean): Promise<{ requests: number; at: number[]; status: number | undefined }> {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		let requests = 0;
		const fetch: FetchImpl = async () => {
			requests += 1;
			return new Response(streamedRateLimit, { status: 200, headers: { "content-type": "text/event-stream" } });
		};
		const { at, decide } = decider(answer, () => requests);
		const result = await streamSimple(model, context, { apiKey: "sk-test", fetch, retryRateLimits: decide }).result();
		return { requests, at, status: result.errorStatus };
	}

	it("ends after one request when it answers false", async () => {
		expect(await stream(false)).toEqual({ requests: 1, at: [1], status: 429 });
	});

	it("retries as today when it answers true, deciding at each rate limit it retries", async () => {
		const { requests, at } = await stream(true);
		expect(requests).toBeGreaterThan(1);
		expect(at.length).toBeGreaterThan(0);
		expect(at.every((sent, index) => sent === index + 1)).toBe(true);
	});
});

describe("the replay-safe stream retry with a retryRateLimits function", () => {
	function failedAttempt(): AssistantMessageEventStream {
		const failed = rateLimitedMessage();
		const stream = new AssistantMessageEventStream();
		stream.push({ type: "start", partial: failed } as AssistantMessageEvent);
		stream.push({ type: "error", reason: "error", error: failed });
		return stream;
	}

	function servedAttempt(): AssistantMessageEventStream {
		const reply = message({ content: [{ type: "text", text: "served" }] });
		const stream = new AssistantMessageEventStream();
		stream.push({ type: "start", partial: reply } as AssistantMessageEvent);
		stream.push({ type: "text_start", contentIndex: 0, partial: reply } as AssistantMessageEvent);
		stream.push({ type: "text_delta", contentIndex: 0, delta: "served", partial: reply } as AssistantMessageEvent);
		stream.push({ type: "text_end", contentIndex: 0, content: "served", partial: reply } as AssistantMessageEvent);
		stream.push({ type: "done", reason: "stop", message: reply });
		return stream;
	}

	async function run(answer: boolean): Promise<{ attempts: number; at: number[]; stopReason: string }> {
		let attempts = 0;
		const { at, decide } = decider(answer, () => attempts);
		const stream = withReplaySafeStreamRetry(
			{} as Model<Api>,
			context,
			{ providerRetryWait: async () => {}, retryRateLimits: decide },
			() => {
				attempts += 1;
				return attempts === 1 ? failedAttempt() : servedAttempt();
			},
			{ retryProviderErrors: true, maxProviderErrorRetries: 1 },
		);
		const result = await stream.result();
		return { attempts, at, stopReason: result.stopReason };
	}

	it("does not replay a 429 when it answers false", async () => {
		expect(await run(false)).toEqual({ attempts: 1, at: [1], stopReason: "error" });
	});

	it("replays a 429 as today when it answers true", async () => {
		expect(await run(true)).toEqual({ attempts: 2, at: [1], stopReason: "stop" });
	});
});

describe("the one-shot retry with a retryRateLimits function", () => {
	async function run(answer: boolean): Promise<{ attempts: number; at: number[]; stopReason: string }> {
		let attempts = 0;
		const { at, decide } = decider(answer, () => attempts);
		const final = await retryTransientCompletion(
			() => {
				attempts += 1;
				return Promise.resolve(attempts === 1 ? rateLimitedMessage() : message());
			},
			{ baseDelayMs: 1, maxAttempts: 3, retryRateLimits: decide },
		);
		return { attempts, at, stopReason: final.stopReason };
	}

	it("returns a 429 after one attempt when it answers false", async () => {
		expect(await run(false)).toEqual({ attempts: 1, at: [1], stopReason: "error" });
	});

	it("re-issues a 429 as today when it answers true", async () => {
		expect(await run(true)).toEqual({ attempts: 2, at: [1], stopReason: "stop" });
	});
});

describe("a request that leaves the process with a retryRateLimits function", () => {
	function doneResponse(): Response {
		const done = {
			type: "done",
			reason: "stop",
			message: message({ api: "anthropic-messages", provider: "anthropic" }),
		};
		return new Response(`data: ${JSON.stringify(done)}\n\ndata: [DONE]\n\n`, {
			status: 200,
			headers: { "Content-Type": "text/event-stream" },
		});
	}

	it("sends the function's answer on the pi-native wire, decided before the request", async () => {
		const model = fixtureModel("anthropic-messages", "anthropic", "http://llm-gateway.internal:4000", {
			transport: "pi-native",
		});
		const bodies: Array<{ options: Record<string, unknown> }> = [];
		const fetch: FetchImpl = (async (_input, init) => {
			bodies.push(JSON.parse(init?.body as string));
			return doneResponse();
		}) as FetchImpl;

		const takes = decider(false, () => bodies.length);
		await streamSimple(model, context, { apiKey: "gw-bearer", fetch, retryRateLimits: takes.decide }).result();
		const keeps = decider(true, () => bodies.length);
		await streamSimple(model, context, { apiKey: "gw-bearer", fetch, retryRateLimits: keeps.decide }).result();
		// A caller's explicit false crosses as it does today.
		await streamSimple(model, context, { apiKey: "gw-bearer", fetch, retryRateLimits: false }).result();

		expect(bodies.map(body => body.options.retryRateLimits)).toEqual([false, true, false]);
		// Each answer was read before its own request went out.
		expect(takes.at).toEqual([0]);
		expect(keeps.at).toEqual([1]);
	});

	it("returns the gateway's upstream 429 after one request when the client's function answers false", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rate-limit-retry-function-"));
		const storage = await AuthStorage.create(path.join(dir, "auth.db"));
		storage.keys.setRuntime("openai", "test-key");
		const upstreamModel = fixtureModel("openai-completions", "openai", "https://api.openai.test/v1");
		let upstreamRequests = 0;
		const handle = startAuthGateway({
			bind: "127.0.0.1:0",
			bearerTokens: ["test-token"],
			storage,
			resolveModel: () => upstreamModel,
			version: "test",
			fetch: async () => {
				upstreamRequests += 1;
				return Response.json(
					{ error: { message: "rate limited", type: "rate_limit_error" } },
					{ status: 429, headers: { "retry-after": "0" } },
				);
			},
		});
		const clientModel = fixtureModel("openai-completions", "openai", handle.url, { transport: "pi-native" });
		const send = async (answer: boolean) => {
			const before = upstreamRequests;
			const { at, decide } = decider(answer, () => upstreamRequests - before);
			const result = await streamSimple(clientModel, context, {
				apiKey: "test-token",
				maxHttpAttempts: 3,
				retryRateLimits: decide,
			}).result();
			return { upstream: upstreamRequests - before, at, stopReason: result.stopReason };
		};

		try {
			expect(await send(false)).toEqual({ upstream: 1, at: [0], stopReason: "error" });
			// The control: with a true answer the gateway's provider resends within the budget, as today.
			expect(await send(true)).toEqual({ upstream: 3, at: [0], stopReason: "error" });
		} finally {
			await handle.close();
			storage.close();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});
