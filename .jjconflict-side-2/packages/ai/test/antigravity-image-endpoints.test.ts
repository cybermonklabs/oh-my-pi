/**
 * Antigravity image generation tries its configured endpoint before the vendor's. A blank or
 * whitespace configured endpoint is no endpoint, so it leaves the list instead of sending the
 * request to a relative URL.
 */
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { describe, expect, it } from "bun:test";
import { generateAntigravityImage } from "../src/images";
import type { FetchImpl } from "../src/types";

const PRIMARY = "https://daily-cloudcode-pa.googleapis.com";
const CREDENTIALS = JSON.stringify({ token: "ag-token", projectId: "project-1" });

function antigravityModel(baseUrl: string): Model {
	return buildModel({
		id: "gemini-3-pro-image-preview",
		name: "Gemini 3 Pro Image",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		baseUrl,
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 32000,
		maxTokens: 8192,
	});
}

/** Records every request; model discovery fails, and the generate call answers with one image. */
function capture(urls: string[]): FetchImpl {
	return async input => {
		const url = String(input instanceof Request ? input.url : input);
		urls.push(url);
		if (!url.startsWith("http")) throw new TypeError("fetch() URL is invalid");
		if (!url.includes("streamGenerateContent")) return Response.json({}, { status: 503 });
		const chunk = {
			response: {
				candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: "UklGRgAAAABXRUJQ" } }] } }],
			},
		};
		return new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
			headers: { "Content-Type": "text/event-stream" },
		});
	};
}

describe("an Antigravity image request skips a blank configured endpoint", () => {
	it.each(["   ", ""])("a %j configured endpoint sends to the vendor endpoint", async baseUrl => {
		const urls: string[] = [];
		const result = await generateAntigravityImage(
			antigravityModel(baseUrl),
			{ prompt: "a lighthouse" },
			{ apiKey: CREDENTIALS, fetch: capture(urls) },
		);
		expect({
			images: result.images.length,
			generate: urls.filter(url => url.includes("streamGenerateContent")),
		}).toEqual({
			images: 1,
			generate: [`${PRIMARY}/v1internal:streamGenerateContent?alt=sse`],
		});
	});

	it("a configured endpoint is still tried first", async () => {
		const urls: string[] = [];
		await generateAntigravityImage(
			antigravityModel("https://antigravity-proxy.example.invalid"),
			{ prompt: "a lighthouse" },
			{ apiKey: CREDENTIALS, fetch: capture(urls) },
		);
		expect(urls.filter(url => url.includes("streamGenerateContent"))).toEqual([
			"https://antigravity-proxy.example.invalid/v1internal:streamGenerateContent?alt=sse",
		]);
	});
});
