import { describe, expect, it } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Api, FetchImpl, Model, ModelKind } from "@oh-my-pi/pi-catalog/types";
import { generateGoogleImage } from "../src/images/google-generative-ai";
import { generateHostedImage } from "../src/images/openai-hosted";
import { generateOpenAIImage } from "../src/images/openai-images";
import { synthesizeSpeech } from "../src/speech";

/**
 * OpenAI refuses content it flags for cybersecurity risk with the code `cyber_policy`, often with a message that
 * does not name it. Every image client and the speech transport turn the response into an error the shared
 * classifier (`isCyberPolicyRefusal`) recognizes, whatever path the refusal takes: an error status, a reply that
 * failed at HTTP 200, or a failed stream. Synthetic refusals only.
 */
const CODED = { error: { type: "invalid_request_error", code: "cyber_policy", message: "Request rejected." } };

function mediaModel(provider: string, id: string, api: Api, baseUrl: string, kind: ModelKind = "image"): Model<Api> {
	return buildModel({
		id,
		name: `${provider}/${id}`,
		provider,
		api,
		kind,
		baseUrl,
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 4096,
	});
}

const hostedImage = mediaModel("openai", "gpt-image-1", "openai-responses", "https://openai.test/v1");
const hostedCarrier = mediaModel("openai", "gpt-5.6", "openai-responses", "https://openai.test/v1");
const codexCarrier = mediaModel("openai-codex", "gpt-5.6", "openai-codex-responses", "https://codex.test");
const imagesApi = mediaModel("openai", "gpt-image-1", "openai-images", "https://openai.test/v1");
const gemini = mediaModel(
	"google",
	"gemini-3.1-flash-lite-image",
	"google-generative-ai",
	"https://google.test/v1beta",
);
const speech = mediaModel("openai", "gpt-4o-mini-tts", "openai-speech", "https://openai.test/v1", "tts");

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

	it.each([
		["response.failed", { type: "response.failed", response: { status: "failed", ...CODED } }],
		["error", { type: "error", ...CODED }],
	] as const)("is recognized on the hosted path in a failed stream (%s)", async (_label, event) => {
		const body = `data: ${JSON.stringify(event)}\n\n`;
		const fetch = respond(() => new Response(body, { headers: { "content-type": "text/event-stream" } }));
		const error = await failure(() =>
			generateHostedImage(hostedImage, { prompt: "draw it" }, { apiKey: "k", carrier: codexCarrier, fetch }),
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

describe("a speech request OpenAI refuses with cyber_policy", () => {
	// The error's text keeps the first 300 characters of the body: here the code comes after them.
	const long = (code: string) => ({ error: { message: `Request rejected. ${"x".repeat(400)}`, code } });
	const speak = (fetch: FetchImpl) =>
		failure(() => synthesizeSpeech(speech, { text: "say it", format: "mp3" }, { apiKey: "k", fetch }));

	it("is recognized at an error status when the error's text cuts the code", async () => {
		const error = await speak(respond(() => Response.json(long("cyber_policy"), { status: 400 })));
		expect(AIError.isCyberPolicyRefusal(error)).toBe(true);
	});

	it("is recognized in a JSON error body at HTTP 200", async () => {
		const error = await speak(respond(() => Response.json(CODED, { status: 200 })));
		expect(AIError.isCyberPolicyRefusal(error)).toBe(true);
	});

	// Control: an ordinary rejection is no refusal, so the rows above can fail.
	it("does not read an ordinary rejection as a refusal (control)", async () => {
		const error = await speak(respond(() => Response.json(long("invalid_value"), { status: 400 })));
		expect(error).toBeInstanceOf(Error);
		expect(AIError.isCyberPolicyRefusal(error)).toBe(false);
	});
});
