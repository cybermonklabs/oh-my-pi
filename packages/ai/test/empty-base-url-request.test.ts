/**
 * A model whose `baseUrl` is empty reaches its transport: the registry no longer decides which
 * rows can resolve a root, because provider-specific resolution (an environment variable, a
 * credential's endpoint) happens here. A transport that still has no root after its own
 * resolution refuses before it sends, instead of building a request on a relative URL.
 */
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { describe, expect, it } from "bun:test";
import { NativeJudge, stream } from "@oh-my-pi/pi-ai";
import { ConfigurationError } from "@oh-my-pi/pi-ai/error";

const request = {
	state: "Decide the request.",
	questions: { urgent: { type: "noul", instructions: "Urgent?" } },
} as const;

function rootlessModel(api: Api, provider: string): Model<Api> {
	return buildModel({
		id: `${provider}-rootless`,
		name: `${provider} rootless`,
		api,
		provider,
		baseUrl: "",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	});
}

describe("a transport with no base URL of its own refuses before it sends", () => {
	it.each(["openai-completions", "openai-responses"] as const)("%s chat throws and sends nothing", async api => {
		const urls: string[] = [];
		const fetch = async (input: string | URL | Request) => {
			urls.push(input instanceof Request ? input.url : String(input));
			return new Response("{}", { status: 599 });
		};
		const result = await stream(
			rootlessModel(api, "rootless-probe"),
			{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
			{ apiKey: "probe-key", fetch },
		).result();
		expect({ urls, error: result.errorMessage }).toEqual({
			urls: [],
			error: "OpenAI request setup did not resolve a base URL",
		});
	});

	it.each([
		{ api: "typesafe", provider: "self-hosted", model: "jev-latest" },
		{ api: "openrouter-decisions", provider: "openrouter", model: "clef" },
		{ api: "workers-ai-systemone", provider: "cloudflare-workers-ai", model: "clef" },
		{ api: "openai-decisions", provider: "openai", model: "gpt-6-luna" },
	] as const)("$api judgment throws and sends nothing", async ({ api, provider, model }) => {
		const urls: string[] = [];
		const judge = new NativeJudge({
			api,
			provider,
			model,
			baseUrl: "",
			apiKey: api === "workers-ai-systemone" ? JSON.stringify({ token: "t", accountId: "a" }) : "probe-key",
			fetch: async url => {
				urls.push(String(url));
				return Response.json({});
			},
		});
		await expect(judge.judge(request)).rejects.toThrow(ConfigurationError);
		await expect(judge.judge(request)).rejects.toThrow("did not resolve a base URL");
		expect(urls).toEqual([]);
	});

	it("a judge with no configured base URL still uses the TypeSafe endpoint", async () => {
		const urls: string[] = [];
		const judge = new NativeJudge({
			apiKey: "ts-key",
			model: "jev-test",
			fetch: async url => {
				urls.push(String(url));
				return Response.json({
					model: "jev-test",
					answers: { urgent: { type: "noul", noul: 0.5 } },
					usage: { input_tokens: 1, output_tokens: 0 },
				});
			},
		});
		await judge.judge(request);
		expect(urls).toEqual(["https://api.typesafe.ai/v1/systemone"]);
	});
});
