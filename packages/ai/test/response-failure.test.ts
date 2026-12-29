import { describe, expect, it } from "bun:test";
import { responseErrorCode, responseErrorDetail, responseFailure } from "@oh-my-pi/pi-ai/error/http-body";
import { embedOpenAI } from "@oh-my-pi/pi-ai/embeddings/openai-embeddings";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { isCyberPolicyRefusal } from "@oh-my-pi/pi-ai/error";
import { createCodexProviderStreamError } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { throwOpenAIResponsesEventError } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { postSpeechRequest } from "@oh-my-pi/pi-ai/speech/transport";
import type { AssistantMessage } from "@oh-my-pi/pi-ai/types";
import { captureOpenAIHttpError } from "@oh-my-pi/pi-ai/utils/openai-http";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

/**
 * One reader decides whether a provider response body is a failure and which machine code it carries, so no
 * caller parses the body its own way (`responseFailure`, with `responseErrorCode` for callers that need only
 * the code). Synthetic bodies only.
 */
describe("the shared reader of a provider response body", () => {
	it("falls back to a top-level code when error.code is not a usable string", () => {
		expect(responseErrorCode({ error: { code: null, message: "flagged" }, code: "cyber_policy" })).toBe(
			"cyber_policy",
		);
		expect(responseErrorCode({ error: { code: "   " }, code: "cyber_policy" })).toBe("cyber_policy");
	});

	it("reads the error's own code before the top-level one", () => {
		expect(responseErrorCode({ error: { code: "cyber_policy" }, code: "server_error" })).toBe("cyber_policy");
	});

	it("counts a failed reply as a failure when it carries no code", () => {
		expect(responseFailure({ id: "resp", status: "failed", error: { message: "flagged" } })).toEqual({
			code: undefined,
		});
		expect(responseFailure({ id: "resp", status: "failed", error: null })).toEqual({ code: undefined });
	});

	it("counts an error object as a failure, and a completed reply as none", () => {
		expect(responseFailure({ error: { message: "upstream unavailable" } })).toEqual({ code: undefined });
		expect(responseFailure({ id: "resp", status: "completed", output: [], error: null })).toBeUndefined();
	});

	it("reads a raw JSON body, and nothing from text that is not JSON", () => {
		expect(responseErrorCode('{"error":{"code":null},"code":"cyber_policy"}')).toBe("cyber_policy");
		expect(responseFailure("not json")).toBeUndefined();
	});

	// OpenAI can send its refusal with the sentence alone: the shared message classifier reads it, and the code
	// the body carries is `cyber_policy`, so no path has to carry the provider's message to recognize it.
	it("reads OpenAI's refusal sentence with no code as cyber_policy", () => {
		const error = {
			type: "invalid_request_error",
			message: "This content was flagged for possible cybersecurity risk.",
		};
		expect(responseFailure({ error })).toEqual({ code: "cyber_policy" });
		expect(responseFailure({ id: "resp", status: "failed", output: [], error })).toEqual({ code: "cyber_policy" });
		expect(responseErrorCode(JSON.stringify({ error }))).toBe("cyber_policy");
	});

	it("keeps an ordinary message's failure without a code", () => {
		expect(responseFailure({ error: { type: "server_error", message: "upstream unavailable" } })).toEqual({
			code: undefined,
		});
	});

	// A proxied stream frame can carry a bare `error` value beside the event's own `response.error` object (the
	// Codex shape `openai-codex-error.test.ts` pins). The bare value names no code, so the object's code is read.
	it("reads the code of a later error object when the first error is a bare value", () => {
		const body = { error: "boom", response: { error: { code: "server_error", message: "nested boom" } } };
		expect(responseErrorCode(body)).toBe("server_error");
		expect(
			responseErrorCode({ error: "boom", response: { status_details: { error: { code: "server_error" } } } }),
		).toBe("server_error");
		expect(responseErrorCode({ error: "boom", response: { error: { error: { code: "server_error" } } } })).toBe(
			"server_error",
		);
	});

	// The later object only fills a code nothing else names: the body's own code, OpenAI's refusal sentence in the
	// bare value, and a first error that is an object all keep the code they named before.
	it("keeps the code the bare value or the body names over a later error object", () => {
		const nested = { response: { error: { code: "server_error", message: "upstream temporarily unavailable" } } };
		expect(responseErrorCode({ ...nested, code: "cyber_policy", error: "upstream temporarily unavailable" })).toBe(
			"cyber_policy",
		);
		expect(responseErrorCode({ ...nested, error: "This content was flagged for possible cybersecurity risk." })).toBe(
			"cyber_policy",
		);
		expect(
			responseErrorCode({
				error: { code: "server_error", message: "upstream temporarily unavailable" },
				response: { error: "The trusted access for cyber service is temporarily unavailable." },
			}),
		).toBe("server_error");
	});

	it("keeps a bare error as the failure when no error object is present", () => {
		expect(responseFailure({ error: "upstream unavailable" })).toEqual({ code: undefined });
		expect(responseFailure({ error: "upstream unavailable", code: "server_error" })).toEqual({
			code: "server_error",
		});
		expect(responseFailure({ error: "boom", response: { error: "nested boom" } })).toEqual({ code: undefined });
	});
});

// The one-line reason and code a provider error built from a failed response body carries: the code through the
// shared reader, so every such error names OpenAI's refusal `cyber_policy`, also when only its sentence says so.
describe("the reason and code of a failed provider response body", () => {
	const SENTENCE = "This content was flagged for possible cybersecurity risk.";

	it("names OpenAI's refusal cyber_policy, from its code or its sentence alone", () => {
		expect(
			responseErrorDetail(JSON.stringify({ error: { code: "cyber_policy", message: "Request rejected." } })),
		).toEqual({
			detail: "Request rejected.",
			code: "cyber_policy",
		});
		expect(
			responseErrorDetail(JSON.stringify({ error: { type: "invalid_request_error", message: SENTENCE } })),
		).toEqual({
			detail: SENTENCE,
			code: "cyber_policy",
		});
	});

	it("keeps the error's code, else a numeric code, else its type, and the whole text when it is not JSON", () => {
		expect(responseErrorDetail('{"error":{"code":"insufficient_quota","message":"m"}}').code).toBe(
			"insufficient_quota",
		);
		expect(responseErrorDetail('{"error":{"code":402,"message":"m"}}').code).toBe("402");
		expect(responseErrorDetail('{"error":{"type":"server_error","message":"m"}}').code).toBe("server_error");
		expect(responseErrorDetail("Bad Gateway")).toEqual({ detail: "Bad Gateway", code: undefined });
		expect(responseErrorDetail('{"error":"Not found"}')).toEqual({ detail: "Not found", code: undefined });
	});

	it("gives an embeddings error OpenAI's refusal code when only the sentence names it", async () => {
		const model = buildModel({
			id: "text-embedding-3-small",
			name: "text-embedding-3-small",
			provider: "openai",
			api: "openai-embeddings",
			kind: "embedding",
			baseUrl: "https://openai.test/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: 0,
		});
		const error = await embedOpenAI(
			model,
			{ input: ["a question"], encodingFormat: "float" },
			{
				apiKey: "k",
				fetch: async () =>
					Response.json({ error: { type: "invalid_request_error", message: SENTENCE } }, { status: 400 }),
			},
		).catch((caught: unknown) => caught);
		expect((error as { code?: string }).code).toBe("cyber_policy");
	});

	// A speech error shows at most 300 characters of the body; the code travels on the error, so a refusal whose
	// code comes after a long message is still recognized.
	it("gives a speech error the body's code past the text it shows", async () => {
		const model = buildModel({
			id: "gpt-4o-mini-tts",
			name: "gpt-4o-mini-tts",
			provider: "openai",
			api: "openai-speech",
			kind: "tts",
			baseUrl: "https://openai.test/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 4096,
			maxTokens: 4096,
		});
		const body = { error: { message: "Request rejected. ".repeat(30), code: "cyber_policy" } };
		const error = await postSpeechRequest(model, "/audio/speech", { input: "say it" }, "mp3", {
			apiKey: "k",
			fetch: async () => Response.json(body, { status: 400 }),
		}).catch((caught: unknown) => caught);
		expect((error as Error).message).not.toContain("cyber_policy");
		expect(isCyberPolicyRefusal(error)).toBe(true);
	});
});

// A Responses stream that fails (`response.failed`, or an `error` event) names the code only as its text's leading
// word, which no classifier reads: the thrown error carries the code as its `code` field, so a refusal whose message
// is not OpenAI's sentence is still recognized.
describe("a Responses stream failure's code", () => {
	const failure = (event: unknown): unknown => {
		try {
			throwOpenAIResponsesEventError(
				event as Parameters<typeof throwOpenAIResponsesEventError>[0],
				{} as AssistantMessage,
				"openai",
			);
		} catch (error) {
			return error;
		}
		throw new Error("no error thrown");
	};

	it.each([
		[
			"a response.failed event",
			{ type: "response.failed", response: { error: { code: "cyber_policy", message: "Request rejected." } } },
		],
		["an error event", { type: "error", code: "cyber_policy", message: "Request rejected." }],
		[
			"a double-wrapped error event (an Azure-compatible gate)",
			{ type: "error", error: { error: { code: "cyber_policy", message: "Request rejected." } } },
		],
	])("is the thrown error's code for %s", (_name, event) => {
		const error = failure(event);
		expect((error as { code?: string }).code).toBe("cyber_policy");
		expect(isCyberPolicyRefusal(error)).toBe(true);
	});

	// A statusless failure whose detail reads as a throttle takes the in-band branch: the refusal keeps its code there
	// too, and the classified id says no retry (no retry cures a refusal). The same detail with another code stays a
	// retryable non-refusal.
	it.each([
		["cyber_policy", true],
		["server_error", false],
	])("is kept on the in-band branch for %s", (code, refusal) => {
		const error = failure({
			type: "response.failed",
			response: { error: { code, message: "Service temporarily unavailable." } },
		});
		expect(isCyberPolicyRefusal(error)).toBe(refusal);
		expect(AIError.retriable(AIError.classify(error))).toBe(!refusal);
	});

	// Control: another code is no refusal, in either wrapping.
	it("names another code too, which is no refusal (control)", () => {
		const error = failure({
			type: "response.failed",
			response: { error: { code: "server_error", message: "boom" } },
		});
		expect(isCyberPolicyRefusal(error)).toBe(false);
		const wrapped = failure({ type: "error", error: { error: { code: "other_error", message: "boom" } } });
		expect((wrapped as { code?: string }).code).toBe("other_error");
		expect(isCyberPolicyRefusal(wrapped)).toBe(false);
	});
});

// An HTTP error body whose wrapper carries its own message, with the code in the inner error (an Azure-compatible
// gate's double wrap): the captured error takes the code through the shared reader. Another inner code is no refusal.
describe("an OpenAI HTTP error's code under a wrapper with its own message", () => {
	const capture = (code: string) =>
		captureOpenAIHttpError(
			Response.json(
				{ error: { message: "Upstream request failed", error: { code, message: "Request rejected." } } },
				{ status: 400 },
			),
		);

	it("is the captured error's code", async () => {
		const error = await capture("cyber_policy");
		expect(error.code).toBe("cyber_policy");
		expect(isCyberPolicyRefusal(error)).toBe(true);
	});

	it("names another code, which is no refusal (control)", async () => {
		const error = await capture("other_error");
		expect(isCyberPolicyRefusal(error)).toBe(false);
	});
});

// A Codex failure event whose error sits under `response.status_details.error`: the stream error takes the code
// through the shared reader. Another code there is no refusal.
describe("a Codex failure event's code under response.status_details", () => {
	const failed = (code: string) =>
		createCodexProviderStreamError({
			type: "response.failed",
			response: { status: "failed", status_details: { error: { code, message: "Request rejected." } } },
		});

	it("is the stream error's code", () => {
		const error = failed("cyber_policy");
		expect((error as { code?: string }).code).toBe("cyber_policy");
		expect(isCyberPolicyRefusal(error)).toBe(true);
	});

	it("names another code, which is no refusal (control)", () => {
		expect(isCyberPolicyRefusal(failed("other_error"))).toBe(false);
	});
});
