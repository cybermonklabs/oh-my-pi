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

	// A `response.failed` event can name OpenAI's refusal in its own flat `code` while its `response.error` reads as a
	// transient outage. Only the handler of that event asks for the flat code to win; every other caller keeps the
	// default, where the first error object's code does.
	const flatRefusalBesideOutage = {
		type: "response.failed",
		code: "cyber_policy",
		response: {
			id: "resp_refused",
			status: "failed",
			error: { code: "server_error", message: "Service temporarily unavailable." },
		},
	};

	it("leaves the body's own refusal code to the first error object's, by default", () => {
		expect(responseFailure(flatRefusalBesideOutage)).toEqual({ code: "server_error" });
		expect(responseErrorCode(JSON.stringify(flatRefusalBesideOutage))).toBe("server_error");
	});

	it("reads the body's own cyber_policy code as a refusal for a caller that asks for it", () => {
		expect(responseFailure(flatRefusalBesideOutage, { flatRefusalCode: true })).toEqual({ code: "cyber_policy" });
		expect(responseErrorCode(JSON.stringify(flatRefusalBesideOutage), { flatRefusalCode: true })).toBe(
			"cyber_policy",
		);
	});

	it("matches the refusal code exactly, case aside, and trims it", () => {
		const withCode = (code: unknown) => ({ ...flatRefusalBesideOutage, code });
		expect(responseFailure(withCode("CYBER_POLICY"), { flatRefusalCode: true })).toEqual({ code: "cyber_policy" });
		expect(responseFailure(withCode("  cyber_policy  "), { flatRefusalCode: true })).toEqual({
			code: "cyber_policy",
		});
		// Not a refusal: a code that merely contains the token, or names something else.
		expect(responseFailure(withCode("cyber_policy_violation"), { flatRefusalCode: true })).toEqual({
			code: "server_error",
		});
		expect(responseFailure(withCode("rate_limit_error"), { flatRefusalCode: true })).toEqual({
			code: "server_error",
		});
	});

	it("leaves every other rule of the reader where it was, with the option on", () => {
		// The first error object still wins when the body names no refusal of its own.
		expect(
			responseFailure({ error: { code: "cyber_policy" }, code: "server_error" }, { flatRefusalCode: true }),
		).toEqual({ code: "cyber_policy" });
		// A refusal sentence still outranks a code, option or no option.
		expect(
			responseFailure(
				{ error: { code: "server_error", message: "This content was flagged for possible cybersecurity risk." } },
				{ flatRefusalCode: true },
			),
		).toEqual({ code: "cyber_policy" });
		// A body that is no failure stays none.
		expect(
			responseFailure({ id: "resp", status: "completed", output: [], error: null }, { flatRefusalCode: true }),
		).toBeUndefined();
	});

	// The default reads the body's own `code` only where it decides the answer, as it always did: a caller that
	// passes no options must cause no member read the reader did not cause before.
	// A recognized refusal is the whole answer, so no candidate code is read for it. A body whose `code` is a
	// getter that throws (a proxy over a wire record) still answers, exactly as the base's ternary did.
	it("reads no candidate code once a refusal sentence names the answer", () => {
		const sentence = "This content was flagged for possible cybersecurity risk.";
		const throwing = (extra: Record<string, unknown>) => {
			const body: Record<string, unknown> = { ...extra };
			Object.defineProperty(body, "code", {
				enumerable: true,
				get: () => {
					throw new Error("unexpected code read");
				},
			});
			return body;
		};

		expect(responseFailure({ error: throwing({ message: sentence }) })).toEqual({ code: "cyber_policy" });
		expect(responseFailure(throwing({ error: { message: sentence } }))).toEqual({ code: "cyber_policy" });
		expect(responseFailure(throwing({ error: { message: sentence } }), { flatRefusalCode: true })).toEqual({
			code: "cyber_policy",
		});
	});

	// The options are a second parameter with a default, so a caller that reflects on the reader (arity, wrappers)
	// still sees the one-parameter function it always was.
	it("keeps the reader's single required parameter", () => {
		expect(responseFailure.length).toBe(1);
		expect(responseErrorCode.length).toBe(1);
	});

	it("does not read the body's own code when the first error object names one", () => {
		let flatReads = 0;
		const body = {
			error: { code: "server_error", message: "Service temporarily unavailable." },
			get code() {
				flatReads++;
				return "cyber_policy";
			},
		};
		expect(responseFailure(body)).toEqual({ code: "server_error" });
		expect(flatReads).toBe(0);
		expect(responseFailure(body, { flatRefusalCode: true })).toEqual({ code: "cyber_policy" });
		expect(flatReads).toBe(1);
	});

	// `ignoreRefusals` answers what the body would have named without the refusal, for the in-band status reader:
	// a refusal names a judgement and no status, and it must not hide the status the other token implies.
	it("passes over a refusal, sentence or token, when the caller asks it to", () => {
		const sentence = "This content was flagged for possible cybersecurity risk.";
		expect(responseFailure({ error: { code: "rate_limit_error", message: sentence } })).toEqual({
			code: "cyber_policy",
		});
		expect(
			responseFailure({ error: { code: "rate_limit_error", message: sentence } }, { ignoreRefusals: true }),
		).toEqual({ code: "rate_limit_error" });
		// The flat code is passed over too: nothing else names this body a failure, so it reads as none at all.
		expect(responseFailure({ code: "cyber_policy", message: sentence }, { ignoreRefusals: true })).toBeUndefined();
		expect(responseFailure({ code: "cyber_policy", error: { message: sentence } }, { ignoreRefusals: true })).toEqual(
			{ code: undefined },
		);
		expect(
			responseFailure(
				{ code: "overloaded_error", error: sentence, response: { error: { code: "insufficient_quota" } } },
				{ ignoreRefusals: true },
			),
		).toEqual({ code: "insufficient_quota" });
		// It overrides the flat-refusal opt-in rather than competing with it.
		expect(
			responseFailure(
				{ code: "cyber_policy", error: { code: "server_error" } },
				{ flatRefusalCode: true, ignoreRefusals: true },
			),
		).toEqual({ code: "server_error" });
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
