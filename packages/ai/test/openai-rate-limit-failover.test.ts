import { afterEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { clearGitLabDuoDirectAccessCache, getGitLabDuoModels } from "@oh-my-pi/pi-ai/providers/gitlab-duo";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { extractProviderRetryHint } from "@oh-my-pi/pi-ai/utils/retry-after";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

const context: Context = {
	messages: [{ role: "user", content: "Say hi", timestamp: Date.now() }],
};

/** GitLab Duo refuses a call without an access token; the stubbed fetch answers whatever token it is given. */
const GITLAB_PLACEHOLDER = "gitlab-test";

const RATE_LIMIT_BODY = JSON.stringify({
	error: {
		type: "rate_limit_error",
		code: "rate_limit_exceeded",
		message: "Rate limit reached for requests per minute. Please try again in 2s.",
	},
});

function rateLimitedFetch(retryAfter = "2"): { calls: { count: number }; fetch: FetchImpl } {
	const calls = { count: 0 };
	const fetch: FetchImpl = async () => {
		calls.count += 1;
		return new Response(RATE_LIMIT_BODY, {
			status: 429,
			headers: { "content-type": "application/json", "retry-after": retryAfter },
		});
	};
	return { calls, fetch };
}

afterEach(() => {
	vi.restoreAllMocks();
});

// Each row is a distinct provider path over the shared OpenAI HTTP transport;
// the chat-completions and Azure paths also replay a failed attempt above it.
describe.each<{ api: Api; provider: string; baseUrl: string }>([
	{ api: "openai-completions", provider: "openai", baseUrl: "https://api.openai.com/v1" },
	{ api: "openai-responses", provider: "openai", baseUrl: "https://api.openai.com/v1" },
	{
		api: "azure-openai-responses",
		provider: "azure-openai-responses",
		baseUrl: "https://fixture.openai.azure.com/openai/v1",
	},
])("$api rate limit under a caller that can send the request elsewhere", ({ api, provider, baseUrl }) => {
	const model: Model<Api> = buildModel({
		id: "gpt-fixture",
		name: "GPT fixture",
		api,
		provider,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4_096,
	});

	it("returns a 429 after one request, with its retry-after, when retryRateLimits is false", async () => {
		const waits = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const { calls, fetch } = rateLimitedFetch();

		const result = await streamSimple(model, context, {
			apiKey: "sk-test",
			fetch,
			retryRateLimits: false,
		}).result();

		expect(calls.count).toBe(1);
		expect(waits).not.toHaveBeenCalled();
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(429);
		expect(extractProviderRetryHint(provider, result.errorMessage)).toBe(2_000);
	});

	it("returns a 429 that asks for a longer wait than maxRetryDelayMs without that wait", async () => {
		const waits = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const { fetch } = rateLimitedFetch();

		const result = await streamSimple(model, context, { apiKey: "sk-test", fetch, maxRetryDelayMs: 1_999 }).result();

		// Azure replays the failed attempt once, after half a second.
		expect(waits.mock.calls.map(([ms]) => ms)).toEqual(api === "azure-openai-responses" ? [500] : []);
		expect(result.errorStatus).toBe(429);
		expect(extractProviderRetryHint(provider, result.errorMessage)).toBe(2_000);
	});

	it("keeps resending a 429 for a caller that does not set retryRateLimits", async () => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const { calls, fetch } = rateLimitedFetch();

		const result = await streamSimple(model, context, { apiKey: "sk-test", fetch }).result();

		expect(calls.count).toBeGreaterThan(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(429);
	});
});

// Kimi Code (and Synthetic) reach chat completions or Anthropic Messages through a shim
// that rebuilds the inner call's options by hand.
describe.each(["openai", "anthropic"] as const)("kimi-code %s-format rate limit", format => {
	const model: Model<"openai-completions"> = buildModel({
		id: "kimi-fixture",
		name: "Kimi fixture",
		api: "openai-completions",
		provider: "kimi-code",
		baseUrl: "https://api.kimi.com/coding/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4_096,
	});

	it("returns a 429 after one request when retryRateLimits is false", async () => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const { calls, fetch } = rateLimitedFetch();

		const result = await streamSimple(model, context, {
			apiKey: "sk-test",
			fetch,
			kimiApiFormat: format,
			retryRateLimits: false,
			providerRetryWait: async () => {},
		}).result();

		expect(calls.count).toBe(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(429);
	});

	it("returns a 429 that asks for a longer wait than maxRetryDelayMs without that wait", async () => {
		const waits = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const { calls, fetch } = rateLimitedFetch();

		const result = await streamSimple(model, context, {
			apiKey: "sk-test",
			fetch,
			kimiApiFormat: format,
			maxRetryDelayMs: 1_999,
		}).result();

		expect(calls.count).toBe(1);
		expect(waits).not.toHaveBeenCalled();
		expect(result.errorStatus).toBe(429);
	});

	// The default of `retry.maxDelayMs`, and a limit that is switched off: the client's own minute stays.
	it.each([300_000, -1])(
		"leaves a wait of over a minute to the caller when maxRetryDelayMs is %d",
		async maxRetryDelayMs => {
			const waits = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
			const { calls, fetch } = rateLimitedFetch("62");

			const result = await streamSimple(model, context, {
				apiKey: "sk-test",
				fetch,
				kimiApiFormat: format,
				maxRetryDelayMs,
			}).result();

			expect(calls.count).toBe(1);
			expect(waits).not.toHaveBeenCalled();
			expect(result.errorStatus).toBe(429);
		},
	);
});

// A rate limit the Responses stream reports after a 200 is retried inside the attempt, not by the transport.
describe.each<{ name: string; events: Array<{ type: string } & Record<string, unknown>> }>([
	{
		name: "an error event",
		events: [
			{
				type: "error",
				code: "rate_limit_exceeded",
				message: "Rate limit reached for requests per minute. Please try again in 2s.",
				param: null,
				sequence_number: 0,
			},
		],
	},
	{
		name: "response.failed",
		events: [
			{
				type: "response.created",
				response: { id: "resp_1", status: "in_progress", output: [] },
				sequence_number: 0,
			},
			{
				type: "response.failed",
				response: {
					id: "resp_1",
					status: "failed",
					output: [],
					error: {
						code: "rate_limit_exceeded",
						message: "Rate limit reached for requests per minute. Please try again in 2s.",
					},
				},
				sequence_number: 1,
			},
		],
	},
])("openai-responses rate limit in $name", ({ events }) => {
	const model: Model<"openai-responses"> = buildModel({
		id: "gpt-fixture",
		name: "GPT fixture",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4_096,
	});

	function streamedRateLimit(): { calls: { count: number }; fetch: FetchImpl } {
		const calls = { count: 0 };
		const fetch: FetchImpl = async () => {
			calls.count += 1;
			return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		};
		return { calls, fetch };
	}

	it("ends after one request when retryRateLimits is false", async () => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const { calls, fetch } = streamedRateLimit();

		const result = await streamSimple(model, context, { apiKey: "sk-test", fetch, retryRateLimits: false }).result();

		expect(calls.count).toBe(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(429);
	});

	it("is retried for a caller that does not set retryRateLimits", async () => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const { calls, fetch } = streamedRateLimit();

		const result = await streamSimple(model, context, { apiKey: "sk-test", fetch }).result();

		expect(calls.count).toBeGreaterThan(1);
		expect(result.stopReason).toBe("error");
	});
});

// GitLab Duo routes each model to Anthropic Messages, OpenAI Responses or chat
// completions behind its own proxy, rebuilding the inner call's options by hand.
describe("gitlab-duo rate limit", () => {
	afterEach(() => {
		clearGitLabDuoDirectAccessCache();
	});

	it.each(["duo-chat-sonnet-4-5", "duo-chat-gpt-5-1", "duo-chat-gpt-5-codex"])(
		"%s returns a 429 after one request when retryRateLimits is false",
		async id => {
			vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
			const model = getGitLabDuoModels().find(candidate => candidate.id === id);
			if (!model) throw new Error(`Expected the GitLab Duo catalog to list ${id}`);
			let sends = 0;
			const fetch: FetchImpl = async input => {
				if (String(input).includes("/direct_access")) return Response.json({ token: "direct-test", headers: {} });
				sends += 1;
				return new Response(RATE_LIMIT_BODY, {
					status: 429,
					headers: { "content-type": "application/json", "retry-after": "2" },
				});
			};

			const result = await streamSimple(model, context, {
				apiKey: GITLAB_PLACEHOLDER,
				fetch,
				retryRateLimits: false,
				providerRetryWait: async () => {},
			}).result();

			expect(sends).toBe(1);
			expect(result.errorStatus).toBe(429);
		},
	);
});
