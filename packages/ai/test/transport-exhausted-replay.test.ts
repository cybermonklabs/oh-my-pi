// A transport decision about a transient HTTP status is final: `fetchWithRetry`
// either spent its whole budget on it, or declined to retry it at all
// (`x-should-retry: false`, a `Retry-After` past its cap). The replay in
// `withReplaySafeStreamRetry` rebuilds the failure from its message and status
// only, so it loses that decision and sends the request again (issue #19729).
// An error frame inside an HTTP 200 stream was never the transport's, so it
// keeps its one replay.
import { describe, expect, it } from "bun:test";
import { streamAzureOpenAIResponses } from "@oh-my-pi/pi-ai/providers/azure-openai-responses";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };

const completionsModel: Model<"openai-completions"> = {
	...(getBundledModel("openai", "gpt-4o-mini") as Model<"openai-completions">),
	api: "openai-completions",
	baseUrl: "https://gateway.invalid/v1",
};

const azureModel: Model<"azure-openai-responses"> = {
	...(getBundledModel("openai", "gpt-4o-mini") as unknown as Model<"azure-openai-responses">),
	api: "azure-openai-responses",
	provider: "azure",
	baseUrl: "https://azure.invalid/openai/v1",
};

/** Counts the POSTs a stream makes and answers each with `respond()`. */
function countingFetch(respond: () => Response): { posts: () => number; fetch: FetchImpl } {
	let posts = 0;
	const fetch = (async () => {
		posts += 1;
		return respond();
	}) as FetchImpl;
	return { posts: () => posts, fetch };
}

/** A gateway that already spent its own retries: a transient status it refuses to have replayed. */
const terminal503 = () =>
	new Response(JSON.stringify({ error: { message: "upstream unavailable", type: "server_error" } }), {
		status: 503,
		headers: { "content-type": "application/json", "x-should-retry": "false" },
	});

/** A 429 whose wait is past `fetchWithRetry`'s 60 s cap: the transport declines it and returns the response. */
const overCapRetryAfter = () =>
	new Response(JSON.stringify({ error: { message: "slow down", type: "rate_limit_error" } }), {
		status: 429,
		headers: { "content-type": "application/json", "retry-after": "3600" },
	});

/** A 500 the transport retries for its whole budget; `retry-after: 0` keeps its backoff sleeps out. */
const exhausted500 = () =>
	new Response(JSON.stringify({ error: { message: "boom", type: "server_error" } }), {
		status: 500,
		headers: { "content-type": "application/json", "retry-after": "0" },
	});

/** An error frame in an HTTP 200 stream: no transport attempt failed, so the replay owns it. */
const inBand429 = () =>
	new Response(`data: ${JSON.stringify({ error: { code: 429, message: "rate limited" } })}\n\n`, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});

const transportDecisions = [
	["a 503 the gateway marked x-should-retry: false", terminal503, 1],
	["a 429 whose Retry-After is past the transport's cap", overCapRetryAfter, 1],
	["a 500 the transport retried for its six attempts", exhausted500, 6],
] as const;

describe("a transport decision about a transient status is not replayed (#19729)", () => {
	it.each([...transportDecisions, ["an error frame inside an HTTP 200 stream", inBand429, 2] as const])(
		"openai-completions: %s",
		async (_name, respond, expected) => {
			const { posts, fetch } = countingFetch(respond);
			const result = await streamOpenAICompletions(completionsModel, context, {
				apiKey: "test-key",
				fetch,
				providerRetryWait: async () => {},
			}).result();

			expect({ posts: posts(), stopReason: result.stopReason }).toEqual({ posts: expected, stopReason: "error" });
		},
	);

	it.each(transportDecisions)("azure-openai-responses: %s", async (_name, respond, expected) => {
		const { posts, fetch } = countingFetch(respond);
		const result = await streamAzureOpenAIResponses(azureModel, context, {
			apiKey: "test-key",
			fetch,
			azureBaseUrl: "https://azure.invalid/openai/v1",
			providerRetryWait: async () => {},
		}).result();

		expect({ posts: posts(), stopReason: result.stopReason }).toEqual({ posts: expected, stopReason: "error" });
	});
});
