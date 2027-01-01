import { afterEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { encodeKiroCredential } from "@oh-my-pi/pi-catalog/wire/kiro";
import { createCodexTestToken } from "./helpers/tai5";
import { testModel } from "./helpers/uai2";

// A caller that repeats failed requests itself asks for one attempt. A provider that repeats them anyway multiplies
// the two loops, and an outage then holds the caller for the product of both.

const CONTEXT: Context = { messages: [{ role: "user", content: "Say hello", timestamp: 0 }] };
const bedrock = testModel("bedrock-converse-stream", "amazon-bedrock", "anthropic.claude-sonnet-4-5-v1:0", {
	baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
});
const ROWS: Array<[name: string, model: Model<Api>, apiKey: string]> = [
	["anthropic-messages", testModel("anthropic-messages", "gateway", "m", { baseUrl: "https://a.test" }), "k"],
	["openai-completions", testModel("openai-completions", "gateway", "m", { baseUrl: "https://a.test/v1" }), "k"],
	["openai-responses", testModel("openai-responses", "gateway", "m", { baseUrl: "https://a.test/v1" }), "k"],
	["azure-openai-responses", testModel("azure-openai-responses", "azure", "m", { baseUrl: "https://a.test/v1" }), "k"],
	[
		"openai-codex-responses",
		testModel("openai-codex-responses", "openai-codex", "gpt-5.1-codex", { baseUrl: "https://a.test/codex" }),
		createCodexTestToken(),
	],
	["google-generative-ai", testModel("google-generative-ai", "google", "m", { baseUrl: "https://a.test/v1" }), "k"],
	[
		"google-interactions",
		testModel("google-interactions", "google-ai-ultra", "m", { baseUrl: "https://a.test" }),
		"k",
	],
	["ollama-chat", testModel("ollama-chat", "ollama", "m", { baseUrl: "https://a.test" }), "k"],
	["bedrock-converse-stream", bedrock, "k"],
	[
		"kiro-api",
		testModel("kiro-api", "kiro", "m", { baseUrl: "https://a.test/" }),
		encodeKiroCredential({ kind: "api_key", token: "ksk_kiro-token" }),
	],
];

describe("maxHttpAttempts", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	async function attempts(model: Model<Api>, apiKey: string, maxHttpAttempts: number | undefined): Promise<number> {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		let sent = 0;
		const fetch: FetchImpl = async () => {
			sent++;
			return Response.json(
				{ message: "busy", reason: "INSUFFICIENT_MODEL_CAPACITY" },
				{ status: 503, headers: { "x-amzn-errortype": "ThrottlingError" } },
			);
		};
		const result = await streamSimple(model, CONTEXT, {
			apiKey,
			fetch,
			maxHttpAttempts,
			preferWebsockets: false,
			providerRetryWait: async () => {},
		}).result();
		expect(result.stopReason).toBe("error");
		return sent;
	}

	it.each(ROWS)("sends a failing %s request once when the caller owns the retries", async (_name, model, apiKey) => {
		expect(await attempts(model, apiKey, undefined)).toBeGreaterThan(1);
		expect(await attempts(model, apiKey, 1)).toBe(1);
	});
});
