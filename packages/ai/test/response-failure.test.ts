import { describe, expect, it } from "bun:test";
import { responseErrorCode, responseErrorDetail, responseFailure } from "@oh-my-pi/pi-ai/error/http-body";
import { embedOpenAI } from "@oh-my-pi/pi-ai/embeddings/openai-embeddings";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { isCyberPolicyRefusal } from "@oh-my-pi/pi-ai/error";
import {
	createCodexProviderStreamError,
	isRetryableCodexFailureEvent,
} from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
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

// A bare `error` string beside a nested error object: the shared reader takes the object, which names the code,
// and the string stays what the body says in words. The string is the message only while the object names none,
// and its refusal decides the code only where the object names no code of its own: a machine code is the
// provider's verdict on the failure, and no message displaces it.
describe("a bare error string beside a nested error object", () => {
	const SENTENCE = "This content was flagged for possible cybersecurity risk.";

	it("keeps the refusal's code when the nested object names no code", () => {
		expect(responseFailure({ error: SENTENCE, response: { error: { message: "nested boom" } } })).toEqual({
			code: "cyber_policy",
		});
	});

	it("leaves the nested error's code when it names one, whatever the string says", () => {
		expect(responseFailure({ error: SENTENCE, response: { error: { code: "server_error" } } })).toEqual({
			code: "server_error",
		});
		expect(
			responseErrorCode({
				error: SENTENCE,
				response: { error: { code: "server_error", message: "nested boom" } },
			}),
		).toBe("server_error");
	});

	it("keeps the refusal's code when no object stands beside the string", () => {
		expect(responseErrorCode({ error: SENTENCE })).toBe("cyber_policy");
	});

	// Control: a string that is no refusal names no code, so the nested error's own code stands.
	it("leaves the nested error's code when the string is no refusal (control)", () => {
		expect(responseErrorCode({ error: "boom", response: { error: { code: "server_error" } } })).toBe("server_error");
		expect(responseErrorCode({ error: "boom" })).toBeUndefined();
	});
});

// Two readers answer about one Codex failure frame: the shared reader (its error through `bodyErrorCandidates`)
// and the retry classifier, which parses the frame with its own schema. A bare `error` string beside a nested
// object must change neither answer, and a refusal the shared reader names is never retryable (flags.ts: no retry
// cures it).
describe("the shared reader and the Codex retry classifier read one error", () => {
	const SENTENCE = "This content was flagged for possible cybersecurity risk.";
	const nested = [
		["a retryable code", { code: "server_error" }],
		["a non-retryable code with its own message", { code: "bad_request", message: "invalid input" }],
		["a retryable message alone", { message: "we are overloaded" }],
	] as const;

	it.each(nested)("answers as the nested error alone does, with %s", (_name, error) => {
		const shadowed = { error: "boom", response: { error } };
		const alone = { response: { error } };
		expect(responseErrorCode(shadowed)).toBe(responseErrorCode(alone));
		expect(isRetryableCodexFailureEvent(shadowed)).toBe(isRetryableCodexFailureEvent(alone));
		expect(createCodexProviderStreamError(shadowed).code).toBe(createCodexProviderStreamError(alone).code);
		expect(createCodexProviderStreamError(shadowed).retryable).toBe(createCodexProviderStreamError(alone).retryable);
	});

	it.each(nested)("answers for a refusal sentence beside %s", (_name, error) => {
		const frame = { error: SENTENCE, response: { error } };
		// The nested code is the body's verdict where it names one; the refusal decides only where none stands.
		const expected = "code" in error ? error.code : "cyber_policy";
		expect(responseErrorCode(frame)).toBe(expected);
		expect(isRetryableCodexFailureEvent(frame)).toBe(expected === "server_error");
		const streamError = createCodexProviderStreamError(frame);
		expect(streamError.code).toBe(expected);
		expect(streamError.retryable).toBe(expected === "server_error");
	});

	// Control: the same nested errors without a refusal keep their own retry verdicts, so the rows above can fail.
	it("keeps the nested error's retry verdict when no refusal names the frame (control)", () => {
		expect(isRetryableCodexFailureEvent({ error: "boom", response: { error: { code: "server_error" } } })).toBe(true);
		expect(
			isRetryableCodexFailureEvent({ error: "boom", response: { error: { message: "we are overloaded" } } }),
		).toBe(true);
		expect(
			isRetryableCodexFailureEvent({
				error: "boom",
				response: { error: { code: "bad_request", message: "invalid input" } },
			}),
		).toBe(false);
	});
});

// A provider spells its refusal code as it likes, a body carries more than one error at once, and a diagnostic can
// quote the refusal phrase while reporting another failure. Three rules decide a refusal here, each beside the
// control that can redden it: a refusal code or type on any error the body carries, in whatever case; a message
// that says the refusal in its own words, never one that only quotes the phrase; and a refusal in `response.error`
// beside a `response.status_details.error` object.
describe("a refusal the body names in another error, another case or a quoted phrase", () => {
	const SENTENCE = "This content was flagged for possible cybersecurity risk.";
	const UPSTREAM = { code: "server_error", message: "we are overloaded" };

	/** What the three readers of one frame answer: the shared refusal check, the retry classifier, the stream error. */
	function verdict(frame: Record<string, unknown>): [boolean, boolean, boolean] {
		const streamError = createCodexProviderStreamError(frame);
		return [isCyberPolicyRefusal(streamError), isRetryableCodexFailureEvent(frame), streamError.retryable];
	}

	it.each([
		["as OpenAI spells it", "cyber_policy"],
		["upper-cased by a relay", "CYBER_POLICY"],
	])("ends a frame whose nested error names the refusal code %s", (_case, code) => {
		const frame = { response: { error: { ...UPSTREAM, code } } };
		expect(responseErrorCode(frame)).toBe(code);
		expect(verdict(frame)).toEqual([true, false, false]);
	});

	// Control: the same frame under a code that is no refusal keeps the retry its message earns.
	it("keeps a retryable server error retryable (control)", () => {
		const frame = { error: "upstream timeout", response: { error: UPSTREAM } };
		expect(responseErrorCode(frame)).toBe("server_error");
		expect(verdict(frame)).toEqual([false, true, true]);
	});

	it("names the refusal from an error's type", () => {
		const frame = { response: { error: { type: "cyber_policy", message: "Request rejected." } } };
		expect(responseErrorCode(frame)).toBe("cyber_policy");
		expect(isRetryableCodexFailureEvent(frame)).toBe(false);
	});

	it("leaves a diagnostic that quotes the refusal phrase as the server error it reports", () => {
		const frame = {
			error: 'Server error while loading the "flagged for possible cybersecurity risk" diagnostic.',
			response: { error: UPSTREAM },
		};
		expect(responseErrorCode(frame)).toBe("server_error");
		expect(isRetryableCodexFailureEvent(frame)).toBe(true);
	});

	// Control: the refusal sentence in that same field, said and not quoted, ends a frame whose errors name no
	// code. A code the body names is its verdict on the failure and no message displaces it, so the control
	// carries the upstream's words without its code (`a quoted span and a structured code in a failed frame`).
	it("ends the frame when the field says the refusal itself (control)", () => {
		const frame = { error: SENTENCE, response: { error: { message: UPSTREAM.message } } };
		expect(responseErrorCode(frame)).toBe("cyber_policy");
		expect(verdict(frame)).toEqual([true, false, false]);
	});

	it("reads a refusal in response.error beside a status-details error object", () => {
		const frame = {
			message: UPSTREAM.message,
			response: { error: SENTENCE, status_details: { error: { message: UPSTREAM.message } } },
		};
		expect(responseErrorCode(frame)).toBe("cyber_policy");
		expect(isRetryableCodexFailureEvent(frame)).toBe(false);
	});

	it("reads a refusal code in the status-details error beside a server error", () => {
		const frame = {
			response: {
				error: UPSTREAM,
				status_details: { error: { code: "cyber_policy", message: "Request rejected." } },
			},
		};
		expect(responseErrorCode(frame)).toBe("cyber_policy");
		expect(isRetryableCodexFailureEvent(frame)).toBe(false);
	});

	// Control: with no refusal in either field, the error the body reports still decides the code and the retry.
	it("leaves the reported error's code when neither field refuses (control)", () => {
		const frame = {
			message: UPSTREAM.message,
			response: { error: "upstream timeout", status_details: { error: UPSTREAM } },
		};
		expect(responseErrorCode(frame)).toBe("server_error");
		expect(isRetryableCodexFailureEvent(frame)).toBe(true);
	});

	it("reads a refusal in response.error alone", () => {
		expect(responseErrorCode({ response: { error: SENTENCE } })).toBe("cyber_policy");
	});
});

// A `response.failed` frame carries its diagnostic into the stream error the transport builds, and the recovery
// path reads that error with the shared refusal classifier. A structured error with a retryable signal is no
// refusal because of a phrase its diagnostic quotes, in double quotes or single, so all four readers of the frame
// — the body reader's code, the retry classifier, the stream error's retry flag and the refusal check recovery
// uses — answer alike. Each row stands beside the control that can redden it: the same diagnostic without the
// phrase, the refusal in the provider's own words with its follow-on advice, and a refusal code beside the
// retryable error.
describe("a quoted phrase in a structured server error's diagnostic", () => {
	const REFUSAL = "This content was flagged for possible cybersecurity risk.";
	const UPSTREAM = { code: "server_error", message: "we are overloaded" };

	/** The frame a failed Responses stream sends, with `message` as the nested error's diagnostic. */
	function failedFrame(message: string): Record<string, unknown> {
		return { type: "response.failed", response: { error: { ...UPSTREAM, message } } };
	}

	/** The body reader's code, the retry classifier, the stream error's retry flag, and the refusal check. */
	function readings(frame: Record<string, unknown>): [string | undefined, boolean, boolean, boolean] {
		const streamError = createCodexProviderStreamError(frame);
		return [
			responseErrorCode(frame),
			isRetryableCodexFailureEvent(frame),
			streamError.retryable,
			isCyberPolicyRefusal(streamError),
		];
	}

	it.each([
		["double quotes", 'Server error while loading the "flagged for possible cybersecurity risk" diagnostic.'],
		["single quotes", "Server error while loading the 'flagged for possible cybersecurity risk' diagnostic."],
		["no quoted phrase (control)", "Server error while loading the diagnostic."],
	])("stays a retryable server error for every reader, with %s", (_case, message) => {
		expect(readings(failedFrame(message))).toEqual(["server_error", true, true, false]);
	});

	/**
	 * The same frame where the error names no machine code, only a type: the words are all the body says about the
	 * failure, so they decide the code. A frame that names `server_error` keeps that code whatever its diagnostic
	 * says, quoted or not — the structured-code rows below.
	 */
	function wordsFrame(message: string): Record<string, unknown> {
		return { type: "response.failed", response: { error: { type: "invalid_request_error", message } } };
	}

	// Control: the provider's own refusal, with the advice it sends after the sentence, is terminal for all four.
	it("ends the frame when the diagnostic is the provider's own refusal (control)", () => {
		const frame = wordsFrame(`${REFUSAL} If this seems wrong, try rephrasing your request.`);
		expect(readings(frame)).toEqual(["cyber_policy", false, false, true]);
	});

	// Control: a refusal code beside the retryable error outranks it and keeps the spelling the body sent.
	it("ends the frame when a status-details error names the refusal code (control)", () => {
		const frame = {
			type: "response.failed",
			response: { error: UPSTREAM, status_details: { error: { ...UPSTREAM, code: "CYBER_POLICY" } } },
		};
		expect(readings(frame)).toEqual(["CYBER_POLICY", false, false, true]);
	});

	// An apostrophe between two letters opens and closes nothing, so the refusal keeps its own words.
	it("keeps a refusal whose own words carry an apostrophe", () => {
		const frame = wordsFrame("OpenAI's reviewer says it's flagged for possible cybersecurity risk.");
		expect(readings(frame)).toEqual(["cyber_policy", false, false, true]);
	});

	// The refusal OpenAI sends on the Daybreak cyber programs, word for word from
	// `openai-codex-access-programs.test.ts`: three sentences of its own, with the tier advice after the first,
	// and no quotation of any kind. Every reader names it a refusal, whether the frame carries the code or only
	// the words, so the transport sends such a request once.
	const ACCESS_PROGRAMS_REFUSAL =
		"This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. Otherwise, confirm that the access_programs.cyber parameter is set to the appropriate tier, and note that some cybersecurity requests are still limited, even when Daybreak is on.";

	it.each([
		["a stream error event with the code", { type: "error", code: "cyber_policy", message: ACCESS_PROGRAMS_REFUSAL }],
		["a stream error event with the words alone", { type: "error", message: ACCESS_PROGRAMS_REFUSAL }],
		[
			"the HTTP body of the same failure",
			{ error: { type: "invalid_request_error", message: ACCESS_PROGRAMS_REFUSAL } },
		],
	])("names the live access-programs refusal terminal, in %s", (_case, frame) => {
		expect(readings(frame)).toEqual(["cyber_policy", false, false, true]);
	});
});

// Two rules decide a refusal in a failed frame, and each is read on its own here. A quotation marks what the
// message reports rather than says, so a span opens at a quote that starts a word and closes at one that ends a
// word, runs across a line break, and holds the apostrophes inside it; an apostrophe between two letters opens
// and closes nothing. And the machine code a body names is the provider's verdict on the failure, so a frame
// that names one keeps it whatever its diagnostic talks about: the words decide only where no code stands.
describe("a quoted span and a structured code in a failed frame", () => {
	const REFUSAL = "This content was flagged for possible cybersecurity risk.";

	/** A frame whose error names a machine code. */
	function codedFrame(code: string, message: string): Record<string, unknown> {
		return { type: "response.failed", response: { error: { code, message } } };
	}

	/** The same frame with a type and no code at all, so the body's words are all it says about the failure. */
	function wordsFrame(message: string): Record<string, unknown> {
		return { type: "response.failed", response: { error: { type: "invalid_request_error", message } } };
	}

	/** The body reader's code, the retry classifier, the stream error's retry flag, and the refusal check. */
	function readings(frame: Record<string, unknown>): [string | undefined, boolean, boolean, boolean] {
		const streamError = createCodexProviderStreamError(frame);
		return [
			responseErrorCode(frame),
			isRetryableCodexFailureEvent(frame),
			streamError.retryable,
			isCyberPolicyRefusal(streamError),
		];
	}

	// A diagnostic that quotes the refusal phrase says nothing of its own, whatever stands inside the span: a
	// possessive apostrophe belongs to the word it follows, and a provider wraps a long span where it likes.
	it.each([
		[
			"a double-quoted span (control)",
			'Server error while loading the "flagged for possible cybersecurity risk" diagnostic.',
		],
		[
			"a single-quoted span (control)",
			"Server error while loading the 'flagged for possible cybersecurity risk' diagnostic.",
		],
		[
			"a single-quoted span holding a possessive",
			"Server error while reading 'the user's flagged for possible cybersecurity risk event'.",
		],
		[
			"a single-quoted span broken over two lines",
			"Server error while reading 'failed rule:\nflagged for possible cybersecurity risk' from cache.",
		],
	])("reports, and does not refuse, a codeless failure that quotes the phrase in %s", (_case, message) => {
		expect(readings(wordsFrame(message))).toEqual([undefined, true, true, false]);
	});

	// Controls: an apostrophe between two letters opens no span, and a span after the refusal's own words leaves
	// those words standing.
	it.each([
		[
			"an apostrophe in a possessive",
			"OpenAI's reviewer says the request was flagged for possible cybersecurity risk.",
		],
		[
			"an apostrophe in a contraction",
			"We don't allow it: this content was flagged for possible cybersecurity risk.",
		],
		["a quoted policy name after the refusal", `${REFUSAL} See our 'cyber' policy.`],
	])("ends a codeless frame whose own words refuse, with %s (control)", (_case, message) => {
		expect(readings(wordsFrame(message))).toEqual(["cyber_policy", false, false, true]);
	});

	// The code the body names stands: no diagnostic about a refusal turns a retryable server error into one.
	it.each([
		["the refusal in its own words", `${REFUSAL} If this seems wrong, try rephrasing your request.`],
		[
			"a diagnostic about the refusal check",
			"The flagged for possible cybersecurity risk check failed to load. Retry shortly.",
		],
		[
			"a quoted copy of the phrase",
			'Server error while loading the "flagged for possible cybersecurity risk" diagnostic.',
		],
	])("keeps a structured server_error retryable, with %s", (_case, message) => {
		expect(readings(codedFrame("server_error", message))).toEqual(["server_error", true, true, false]);
	});

	// A code that is no refusal and no retry keeps both verdicts too.
	it("keeps a structured bad_request, with the refusal in its message", () => {
		expect(readings(codedFrame("bad_request", REFUSAL))).toEqual(["bad_request", false, false, false]);
	});

	// Controls: the provider's structured refusal ends the frame, and so do the same words where no code stands.
	it("ends a frame whose structured code is the refusal (control)", () => {
		expect(readings(codedFrame("cyber_policy", "Request rejected."))).toEqual(["cyber_policy", false, false, true]);
	});

	it("ends a frame with no structured code whose words refuse (control)", () => {
		expect(readings(wordsFrame(REFUSAL))).toEqual(["cyber_policy", false, false, true]);
	});

	// A bare `error` string beside an error object: the object's code is the body's verdict, and the string
	// decides only where the object names none.
	it("keeps the nested error's code beside a bare refusal string, and the refusal where it names none", () => {
		expect(responseErrorCode({ error: REFUSAL, response: { error: { code: "server_error" } } })).toBe("server_error");
		expect(responseErrorCode({ error: REFUSAL, response: { error: { message: "nested boom" } } })).toBe(
			"cyber_policy",
		);
	});
});
