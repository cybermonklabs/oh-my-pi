import { describe, expect, it } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-catalog/types";
import { generateGoogleImage } from "../src/images/google-generative-ai";
import { generateHostedImage } from "../src/images/openai-hosted";
import { generateOpenAIImage } from "../src/images/openai-images";

/**
 * OpenAI refuses content it flags for cybersecurity risk with the code `cyber_policy`, often with a message that
 * does not name it. Every image client turns the response into an error the shared classifier
 * (`isCyberPolicyRefusal`) recognizes, whatever path the refusal takes: an error status, a reply that failed at
 * HTTP 200, or a failed stream. Synthetic refusals only.
 */
const CODED = { error: { type: "invalid_request_error", code: "cyber_policy", message: "Request rejected." } };

function imageModel(provider: string, id: string, api: Api, baseUrl: string): Model<Api> {
	return buildModel({
		id,
		name: `${provider}/${id}`,
		provider,
		api,
		kind: "image",
		baseUrl,
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 4096,
	});
}

const hostedImage = imageModel("openai", "gpt-image-1", "openai-responses", "https://openai.test/v1");
const hostedCarrier = imageModel("openai", "gpt-5.6", "openai-responses", "https://openai.test/v1");
const codexCarrier = imageModel("openai-codex", "gpt-5.6", "openai-codex-responses", "https://codex.test");
const imagesApi = imageModel("openai", "gpt-image-1", "openai-images", "https://openai.test/v1");
const gemini = imageModel(
	"google",
	"gemini-3.1-flash-lite-image",
	"google-generative-ai",
	"https://google.test/v1beta",
);

const respond =
	(response: () => Response): FetchImpl =>
	async () =>
		response();

async function failure(run: () => Promise<unknown>): Promise<unknown> {
	return run().then(
		() => {
			throw new Error("the image request succeeded");
		},
		(error: unknown) => error,
	);
}

describe("an image request OpenAI refuses with cyber_policy", () => {
	it("is recognized on the hosted path at an error status", async () => {
		const error = await failure(() =>
			generateHostedImage(
				hostedImage,
				{ prompt: "draw it" },
				{ apiKey: "k", carrier: hostedCarrier, fetch: respond(() => Response.json(CODED, { status: 400 })) },
			),
		);
		expect(AIError.isCyberPolicyRefusal(error)).toBe(true);
	});

	it("is recognized on the hosted path in a reply that failed at HTTP 200", async () => {
		const error = await failure(() =>
			generateHostedImage(
				hostedImage,
				{ prompt: "draw it" },
				{
					apiKey: "k",
					carrier: hostedCarrier,
					fetch: respond(() => Response.json({ status: "failed", output: [], ...CODED }, { status: 200 })),
				},
			),
		);
		expect(AIError.isCyberPolicyRefusal(error)).toBe(true);
	});

	it("is recognized on the hosted path in a failed stream", async () => {
		const failed = { type: "response.failed", response: { status: "failed", ...CODED } };
		const error = await failure(() =>
			generateHostedImage(
				hostedImage,
				{ prompt: "draw it" },
				{
					apiKey: "k",
					carrier: codexCarrier,
					fetch: respond(
						() =>
							new Response(`data: ${JSON.stringify(failed)}\n\n`, {
								headers: { "content-type": "text/event-stream" },
							}),
					),
				},
			),
		);
		expect(AIError.isCyberPolicyRefusal(error)).toBe(true);
	});

	it("is recognized on the Images API path at an error status", async () => {
		const error = await failure(() =>
			generateOpenAIImage(
				imagesApi,
				{ prompt: "draw it" },
				{ apiKey: "k", fetch: respond(() => Response.json(CODED, { status: 400 })) },
			),
		);
		expect(AIError.isCyberPolicyRefusal(error)).toBe(true);
	});

	// Control: an ordinary rejection is no refusal, so the rows above can fail.
	it("does not read an ordinary rejection as a refusal (control)", async () => {
		const error = await failure(() =>
			generateGoogleImage(
				gemini,
				{ prompt: "draw it" },
				{
					apiKey: "k",
					fetch: respond(() =>
						Response.json(
							{ error: { code: 400, message: "Bad image size", status: "INVALID_ARGUMENT" } },
							{ status: 400 },
						),
					),
				},
			),
		);
		expect(error).toBeInstanceOf(Error);
		expect(AIError.isCyberPolicyRefusal(error)).toBe(false);
	});
});
