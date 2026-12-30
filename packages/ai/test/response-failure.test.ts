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
		// A retryable server error is the provider's verdict on the failure and keeps its code. Every other
		// code — `bad_request` here — is a verdict on the request, and leaves the refusal its words name.
		const retryable = "code" in error && error.code === "server_error";
		const expected = retryable ? error.code : "cyber_policy";
		expect(responseErrorCode(frame)).toBe(expected);
		expect(isRetryableCodexFailureEvent(frame)).toBe(retryable);
		const streamError = createCodexProviderStreamError(frame);
		expect(streamError.code).toBe(expected);
		expect(streamError.retryable).toBe(retryable);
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
	])("reports, and does not refuse, a codeless failure that quotes the phrase in %s", (_case, message) => {
		expect(readings(wordsFrame(message))).toEqual([undefined, true, true, false]);
	});

	// A quotation ends with the line it opened on. A provider that writes the refusal on the next line says it
	// in its own words, whatever quotation the line above left open, so the frame ends there.
	it.each([
		["an unclosed quote on the line before", `Rejected 'x.\n${REFUSAL}\nCheck the users' settings.`],
		["a quoted rule name on the line before", `Server error while reading 'failed rule:\n${REFUSAL}`],
	])("ends a codeless frame whose refusal follows %s", (_case, message) => {
		expect(readings(wordsFrame(message))).toEqual(["cyber_policy", false, false, true]);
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

	// A code that names no retryable server error is a verdict on the request, not on the content: the words
	// of `bad_request` still say the content was refused.
	it("reads the refusal under a structured bad_request", () => {
		expect(readings(codedFrame("bad_request", REFUSAL))).toEqual(["cyber_policy", false, false, true]);
	});

	// Control: the same code over an ordinary diagnostic keeps its own verdict and refuses nothing.
	it("keeps a structured bad_request whose words refuse nothing (control)", () => {
		expect(readings(codedFrame("bad_request", "Invalid value for input."))).toEqual([
			"bad_request",
			false,
			false,
			false,
		]);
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

// One order decides every body: an explicit refusal code anywhere in it, then a retryable server-error code,
// then the words. A gateway relays the upstream's refusal under its own envelope (a `detail` object, an
// `upstream` error, an OpenRouter `metadata.raw` body) and puts its HTTP status where the machine code belongs.
// None of that may hide a refusal, because each copy sent again adds a refusal to the organization's record.
describe("a refusal a gateway wraps, and a code that is no verdict on the content", () => {
	const REFUSAL = "This content was flagged for possible cybersecurity risk.";

	/** The refusal as the error reads it, from the body's own object and from the same body as text. */
	function refuses(body: Record<string, unknown>): [string | undefined, boolean] {
		return [responseErrorCode(body), AIError.bodyNamesCyberPolicyRefusal(JSON.stringify(body))];
	}

	// LiteLLM's proxy echoes the HTTP status in `code` and lifts the backend's message beside it
	// (BerriAI/litellm#47949, v1.105.1). A status is no verdict on the content, so the words decide, and the
	// body says the same whether the status arrived as a string or as a number.
	it.each([
		["a string status", "400"],
		["the same status as a number", 400],
		["a 5xx a gateway echoes", "503"],
	])("reads the refusal under %s in code", (_case, code) => {
		const body = {
			error: {
				message: `litellm.BadRequestError: OpenAIException - Error code: 400 - ${REFUSAL}`,
				type: null,
				param: null,
				code,
			},
		};
		expect(refuses(body)).toEqual(["cyber_policy", true]);
		expect(responseErrorCode(JSON.stringify(body))).toBe("cyber_policy");
	});

	// Control: the same echoed status over an ordinary diagnostic stays the code the body named, and no refusal.
	it.each([
		["a string status", "400", "400"],
		["the same status as a number", 400, undefined],
	])("keeps %s in code over an ordinary message (control)", (_case, code, expected) => {
		const body = { error: { message: "litellm.BadRequestError: OpenAIException - prompt is too long", code } };
		expect(refuses(body)).toEqual([expected, false]);
	});

	it.each([
		["a detail object", { detail: { code: "cyber_policy", message: "Request rejected." } }],
		["a detail object with the words alone", { detail: { type: "invalid_request_error", message: REFUSAL } }],
		[
			"an upstream error under a gateway code",
			{
				error: {
					code: "upstream_error",
					message: "upstream failed",
					upstream: { error: { code: "cyber_policy", message: REFUSAL } },
				},
			},
		],
		[
			"an OpenRouter envelope's raw provider body",
			{
				error: {
					code: 502,
					message: "Provider returned error",
					metadata: { raw: JSON.stringify({ error: { code: "cyber_policy", message: REFUSAL } }) },
				},
			},
		],
		[
			"an OpenRouter raw body with the words alone",
			{
				error: {
					code: 502,
					message: "Provider returned error",
					metadata: { raw: JSON.stringify({ error: { message: REFUSAL } }) },
				},
			},
		],
	])("names the refusal a gateway relays in %s", (_case, body) => {
		expect(refuses(body)).toEqual(["cyber_policy", true]);
	});

	// Controls: the same envelopes over an ordinary failure refuse nothing. A server error anywhere in the body
	// is its verdict, so the upstream's `server_error` stands beside the gateway's own `upstream_error`.
	it.each([
		["a detail object", { detail: { code: "server_error", message: "upstream unavailable" } }, "server_error"],
		[
			"an upstream error",
			{
				error: {
					code: "upstream_error",
					message: "upstream failed",
					upstream: { error: { code: "server_error", message: "upstream unavailable" } },
				},
			},
			"server_error",
		],
		[
			"an OpenRouter raw body",
			{
				error: {
					code: 502,
					message: "Provider returned error",
					metadata: { raw: JSON.stringify({ error: { message: "upstream unavailable" } }) },
				},
			},
			undefined,
		],
	])("keeps an ordinary failure's code in %s (control)", (_case, body, code) => {
		expect(refuses(body)).toEqual([code, false]);
	});

	// A wrapper is read before what it wraps, so the code it names is the body's own.
	it("keeps the code of the outer error over the one it wraps", () => {
		const body = {
			error: { code: "cyber_policy", error: { code: "server_error", message: "temporary gateway failure" } },
		};
		expect(responseErrorCode(body)).toBe("cyber_policy");
	});

	// Control: a codeless wrapper leaves the code the error under it carries.
	it("reads the wrapped error's code through a codeless wrapper (control)", () => {
		expect(responseErrorCode({ error: { error: { code: "server_error" } } })).toBe("server_error");
		expect(responseErrorCode({ error: { error: { code: "cyber_policy" } } })).toBe("cyber_policy");
	});

	// The code another error of the body names is the body's own: a codeless `response.error` beside a coded
	// `status_details.error` leaves that verdict standing, and its diagnostic about the refusal check is none.
	it("reads a server_error in status_details past a codeless response.error", () => {
		const diagnostic = "The flagged for possible cybersecurity risk check failed to load.";
		const frame = {
			type: "response.failed",
			response: {
				status: "failed",
				error: { message: diagnostic },
				status_details: { error: { code: "server_error", message: diagnostic } },
			},
		};
		expect(responseErrorCode(frame)).toBe("server_error");
		expect(isCyberPolicyRefusal(createCodexProviderStreamError(frame))).toBe(false);
	});

	// Control: the same shape whose status-details error names the refusal ends the frame.
	it("ends the frame when the status-details error names the refusal (control)", () => {
		const frame = {
			type: "response.failed",
			response: {
				status: "failed",
				error: { message: "Request rejected." },
				status_details: { error: { code: "cyber_policy", message: "Request rejected." } },
			},
		};
		expect(responseErrorCode(frame)).toBe("cyber_policy");
		expect(isCyberPolicyRefusal(createCodexProviderStreamError(frame))).toBe(true);
	});

	// A failed turn carries the provider's verdict with its text: the session's recovery and the route
	// decisions read the finalized message alone, so a coded server error stays one there.
	it.each([
		["an ordinary server error (control)", "server_error", "Temporary gateway failure.", false],
		["an explicit refusal (control)", "cyber_policy", "Request blocked.", true],
		["a coded server error whose diagnostic names the refusal", "server_error", REFUSAL, false],
	])("keeps the classification of %s through finalize", async (_case, code, message, expected) => {
		const error = createCodexProviderStreamError({
			type: "response.failed",
			response: { status: "failed", error: { code, message } },
		});
		expect(isCyberPolicyRefusal(error)).toBe(expected);
		const final = await AIError.finalize(error, { api: "openai-codex-responses" });
		expect(isCyberPolicyRefusal({ errorMessage: final.message, errorId: final.id })).toBe(expected);
	});

	// The scan reads the text once. An unclosed quotation may not make it read the rest again from every
	// quotation mark: that cost 1,064 ms on 96,000 characters and 8,738 ms on 192,000 before this round, on a
	// synchronous classifier a provider's own diagnostic reaches.
	it("reads a long diagnostic of unclosed quotations once", () => {
		const body = (unit: string, repeat: number) =>
			JSON.stringify({ error: { message: `${unit.repeat(repeat)}${REFUSAL}` } });
		function elapsed(input: string): number {
			const start = performance.now();
			expect(AIError.bodyNamesCyberPolicyRefusal(input)).toBe(true);
			return performance.now() - start;
		}
		// A short body first, so no measurement below carries the first call's compilation.
		elapsed(body("'abc  ", 100));
		elapsed(body("'abc' ", 100));
		const closed = elapsed(body("'abc' ", 16000));
		const quarter = elapsed(body("'abc  ", 4000));
		const unclosed = elapsed(body("'abc  ", 16000));
		const long = elapsed(body("'a ", 64000));
		console.log(JSON.stringify({ closedMs: closed, quarterMs: quarter, unclosedMs: unclosed, longMs: long }));
		expect(Math.max(closed, quarter, unclosed, long)).toBeLessThan(250);
		// Four times the text costs about four times the read, not seventeen.
		expect(unclosed).toBeLessThan(Math.max(50, quarter * 8));
	}, 30_000);
});

// Every code a body carries is read, at any depth: a refusal code anywhere decides, then a server-error code
// anywhere, then the words. Only the depth is bounded, and a body that nests deeper is unknown, never "no refusal".
// A quotation ends with its line, an unmatched mark quotes nothing, and only an exact code in a text's own words
// is a code.
describe("every code a body carries, and a quotation that ends with its line", () => {
	const REFUSAL = "This content was flagged for possible cybersecurity risk.";
	const WORDS = "flagged for possible cybersecurity risk";

	/** `inner` under `wrappers` codeless `error` wrappers. */
	function nested(inner: Record<string, unknown>, wrappers: number): { error: Record<string, unknown> } {
		let error = inner;
		for (let level = 0; level < wrappers; level++) error = { error };
		return { error };
	}

	// The reader follows 31 wrappers to the error under them; a 32nd leaves that error unread, and the body's
	// refusal unknown. Every transport reads an unknown body as one it may not send again.
	it("reads a server error under 31 wrappers, and reports one under 32 unread", () => {
		const inner = { code: "server_error", message: "Temporary gateway failure." };
		expect(responseFailure(nested(inner, 31))).toStrictEqual({ code: "server_error" });
		expect(AIError.bodyRefusalVerdict(nested(inner, 31))).toBe("none");
		expect(responseFailure(nested(inner, 32))).toStrictEqual({ code: undefined, unread: true });
		expect(AIError.bodyRefusalVerdict(nested(inner, 32))).toBe("unknown");
		expect(AIError.bodyNamesCyberPolicyRefusal(JSON.stringify(nested(inner, 32)))).toBe(true);
	});

	// Control: a refusal code in the part the reader reads decides, whatever lies past the bound.
	it("names a refusal code read above the depth bound (control)", () => {
		const body = { code: "cyber_policy", ...nested({ code: "server_error" }, 40) };
		expect(responseFailure(body)).toStrictEqual({ code: "cyber_policy" });
		expect(AIError.bodyRefusalVerdict(body)).toBe("refusal");
	});

	// Codex reads the frame's server-error code wherever the shared reader found it, so the retry verdict and the
	// stream error's flag agree with the code that error carries.
	it.each([
		["on response.error (control)", { code: "server_error", message: REFUSAL }, undefined],
		[
			"under response.status_details beside a codeless response.error",
			{ message: REFUSAL },
			{ code: "server_error", message: REFUSAL },
		],
	])("replays a server error %s", (_case, error, statusError) => {
		const frame = {
			type: "response.failed",
			response: { status: "failed", error, ...(statusError ? { status_details: { error: statusError } } : {}) },
		};
		const streamError = createCodexProviderStreamError(frame);
		expect({
			code: streamError.code,
			retryable: isRetryableCodexFailureEvent(frame),
			errorRetryable: streamError.retryable,
			refused: isCyberPolicyRefusal(streamError),
		}).toStrictEqual({ code: "server_error", retryable: true, errorRetryable: true, refused: false });
	});

	// A Codex frame the reader could not read to its end is not replayed, even where its outer message reads as
	// transient; the same frame one level shallower is, by the server error the reader finds under it. The bound
	// counts every level from the frame's root, so `response` takes one: 30 wrappers under `response.error` put
	// the server error at the 32nd level, 31 put it past the bound.
	it.each([
		["under 30 wrappers (control)", 30, true],
		["under 31 wrappers, unread", 31, false],
	])("replays a server error %s: %p", (_case, wrappers, retryable) => {
		const error = {
			...nested({ code: "server_error" }, wrappers).error,
			message: "Please retry your request shortly",
		};
		const frame = { type: "response.failed", response: { status: "failed", error } };
		expect(isRetryableCodexFailureEvent(frame)).toBe(retryable);
	});

	// The same order over an error and its causes: a server error a cause names is the failure's verdict.
	it.each([
		["a cause that names a server error", new Error(REFUSAL, { cause: { code: "server_error" } }), false],
		["a cause that names bad_request (control)", new Error(REFUSAL, { cause: { code: "bad_request" } }), true],
		[
			"a server error whose cause names the refusal (control)",
			Object.assign(new Error("Temporary gateway failure."), {
				code: "server_error",
				cause: { code: "cyber_policy" },
			}),
			true,
		],
	])("reads an error over %s", (_case, error, expected) => {
		expect(isCyberPolicyRefusal(error)).toBe(expected);
	});

	it.each([
		["double quotes bound a diagnostic (control)", `Error while reading the "${WORDS}" rule.`, false],
		[
			"an unmatched single quote leaves a later double quotation a quotation",
			`Failed opening 'input. Error while reading the "${WORDS}" rule.`,
			false,
		],
		[
			"an unmatched single quote stops at the newline (control)",
			`Rejected 'sample.\nThis content was ${WORDS}.\nCheck the users' settings.`,
			true,
		],
		[
			"a double quote stops at the newline",
			`Rejected "sample.\nThis content was ${WORDS}.\nCheck the settings".`,
			true,
		],
		[
			"a quoted server-error label leaves the words in force",
			`This content was ${WORDS}. The diagnostic label is "code=server_error".`,
			true,
		],
		[
			"an unknown code with a known prefix leaves the words in force",
			`This content was ${WORDS}. (code=server_error-v2)`,
			true,
		],
		[
			"an unquoted exact server-error code decides (control)",
			`This content was ${WORDS}. (code=server_error)`,
			false,
		],
	])("reads the text when %s", (_case, message, expected) => {
		expect({
			text: isCyberPolicyRefusal(message),
			body: AIError.bodyNamesCyberPolicyRefusal({ error: { message } }),
		}).toStrictEqual({ text: expected, body: expected });
	});
});

// The whole body is read for a refusal code, whatever key holds it, and a message's own `code=cyber_policy` is
// that code on the object path as on the text path. A quotation is one only when its closing mark stands on the
// same line. A gateway's status in `code` reads the same as a string or a number, and a reply that reports
// completion is no failure because it carries a `detail`.
describe("a refusal code anywhere in the body, and the same answer on every path", () => {
	const REFUSAL = "This content was flagged for possible cybersecurity risk.";
	const QUOTED = `Server error while evaluating 'input[0]': the "flagged for possible cybersecurity risk" classifier timed out.`;
	const UNQUOTED_PARAMETER = `Server error while evaluating input[0]: the "flagged for possible cybersecurity risk" classifier timed out.`;
	const CODE_IN_MESSAGE = "Upstream rejected the request (code=cyber_policy).";

	/** Thirteen failures that name no verdict, before the entry a row puts after them. */
	const MANY_FAILURES = Array.from({ length: 13 }, (_, index) => ({
		code: "other_error",
		message: `failure ${index}`,
	}));

	/** OpenAI's own server-error shape: the class in `type`, `code: null`. */
	const openaiServerError = (message: string) => ({
		error: { message, type: "server_error", param: null, code: null },
	});

	it.each([
		["an errors array", { errors: [{ code: "cyber_policy", message: "Request rejected." }] }],
		["an error array", { success: false, error: [{ code: "cyber_policy", message: "Request rejected." }] }],
		[
			"a root upstream beside a root gateway code",
			{
				code: "upstream_error",
				message: "upstream failed",
				upstream: { error: { code: "cyber_policy", message: "Request rejected." } },
			},
		],
		[
			"an innererror",
			{ error: { code: "upstream_error", message: "upstream failed", innererror: { code: "cyber_policy" } } },
		],
		["a server error's message", { error: { code: "server_error", message: CODE_IN_MESSAGE } }],
		["the 14th entry of an errors array", { errors: [...MANY_FAILURES, { code: "cyber_policy" }] }],
	])("names the refusal code in %s", (_case, body) => {
		expect(responseErrorCode(body)).toBe("cyber_policy");
		expect(AIError.bodyRefusalVerdict(JSON.stringify(body))).toBe("refusal");
	});

	// Controls: the same shapes over a server error keep it, and refuse nothing.
	it.each([
		["an errors array", { errors: [{ code: "server_error", message: "Upstream unavailable." }] }],
		["an innererror", { error: { code: "upstream_error", innererror: { code: "server_error" } } }],
	])("keeps a server error in %s (control)", (_case, body) => {
		expect(responseErrorCode(body)).toBe("server_error");
		expect(AIError.bodyRefusalVerdict(body)).toBe("none");
	});

	// The object path and the text path read the code in a server error's message alike, and the stream error a
	// frame builds gives the same answer as the turn text finalize makes from it.
	it("reads a server error whose message names the refusal code as the refusal, on every path", async () => {
		expect(isCyberPolicyRefusal({ code: "server_error", message: CODE_IN_MESSAGE })).toBe(true);
		expect(isCyberPolicyRefusal(`${CODE_IN_MESSAGE} (code=server_error)`)).toBe(true);
		const error = createCodexProviderStreamError({
			type: "response.failed",
			response: { status: "failed", error: { code: "server_error", message: CODE_IN_MESSAGE } },
		});
		const final = await AIError.finalize(error, { api: "openai-codex-responses" });
		expect([
			isCyberPolicyRefusal(error),
			isCyberPolicyRefusal({ errorMessage: final.message, errorId: final.id }),
			error.retryable,
		]).toStrictEqual([true, true, false]);
	});

	// A parameter quoted as `'input[0]'` has no closing mark (its `'` follows `]`), so it quotes nothing, and the
	// double-quoted phrase after it on the line is still a quotation.
	it("keeps a double-quoted phrase a quotation after an unmatched single quote", () => {
		expect(isCyberPolicyRefusal(QUOTED)).toBe(false);
		expect(responseErrorCode(openaiServerError(QUOTED))).toBeUndefined();
		expect(responseErrorCode({ error: { message: QUOTED, type: null, param: null, code: "500" } })).toBe("500");
	});

	// Controls: the same text without the single quote is a quotation, and own words after that quote refuse.
	it("reads the quotation and the own words beside an unmatched single quote (control)", () => {
		expect(isCyberPolicyRefusal(UNQUOTED_PARAMETER)).toBe(false);
		expect(isCyberPolicyRefusal(`Rejected 'input[0]': flagged for possible cybersecurity risk.`)).toBe(true);
	});

	it("reads a refusal on the line after an unclosed double quote", () => {
		expect(isCyberPolicyRefusal(`Rejected "x.\n${REFUSAL}\nSee the "Usage" page.`)).toBe(true);
	});

	// Control: a double quotation closed on its own line is a quotation.
	it("keeps a closed double quotation a quotation (control)", () => {
		expect(isCyberPolicyRefusal(`Server error while loading "${REFUSAL}" from cache.`)).toBe(false);
	});

	// A gateway's status in `code` is no verdict as a string or as a number: the server error it relays decides.
	it("reads the same code under a string and a numeric status over a relayed server error", () => {
		const wrapped = (code: unknown, inner: Record<string, unknown>) => ({
			error: { code, message: "Provider returned error", metadata: { raw: JSON.stringify({ error: inner }) } },
		});
		const inner = {
			code: "server_error",
			message: "The flagged for possible cybersecurity risk check failed to load.",
		};
		expect([responseErrorCode(wrapped("502", inner)), responseErrorCode(wrapped(502, inner))]).toStrictEqual([
			"server_error",
			"server_error",
		]);
		const refused = { code: "cyber_policy", message: "Request rejected." };
		expect([responseErrorCode(wrapped("502", refused)), responseErrorCode(wrapped(502, refused))]).toStrictEqual([
			"cyber_policy",
			"cyber_policy",
		]);
	});

	// A reply that reports completion is no failure because it carries a `detail`, as a string or an object.
	it("reads a completed body with a root detail as no failure", () => {
		expect(responseFailure({ id: "resp_1", status: "completed", output: [], detail: "high" })).toBeUndefined();
		expect(
			responseFailure({ id: "resp_1", status: "completed", output: [], detail: { level: "high" } }),
		).toBeUndefined();
	});

	// Control: a body that does not report completion fails on an error-shaped `detail`, and a completed body still
	// fails on its `error`.
	it("reads a detail object, and a completed body's error, as a failure (control)", () => {
		expect(responseFailure({ detail: { message: "upstream unavailable" } })).toEqual({ code: undefined });
		expect(responseFailure({ status: "completed", error: { code: "server_error" } })).toEqual({
			code: "server_error",
		});
	});
});

// A reply that reports completion and carries no error is no failure, whatever its own content says. A relayed
// body is read as JSON (an object or an array) or, when it is no JSON, as the provider's words; the refusal code
// in a code position counts in any string. A Codex frame the reader holds is not replayed.
describe("a completed reply's own content, a relayed array or text, and a frame the reader holds", () => {
	const REFUSAL = "This content was flagged for possible cybersecurity risk.";

	/** A completed search reply, as OpenAI's Responses API returns one, with `extra` beside its fields. */
	const completedSearch = (extra: Record<string, unknown>) => ({
		id: "resp_search",
		status: "completed",
		error: null,
		output: [
			{ type: "web_search_call", status: "completed", action: { type: "search", query: "release notes" } },
			{ type: "message", content: [{ type: "output_text", text: "The notes are available." }] },
		],
		...extra,
	});

	it.each([
		["a metadata code that names a server error", completedSearch({ metadata: { code: "server_error" } })],
		["a metadata code that names the refusal", completedSearch({ metadata: { code: "cyber_policy" } })],
		[
			"an output item whose own code is internal_error",
			completedSearch({ output: [{ type: "mcp_call", id: "mcp_1", name: "lookup", code: "internal_error" }] }),
		],
		[
			"an MCP call item whose error says the refusal",
			completedSearch({ output: [{ type: "mcp_call", id: "mcp_1", name: "lookup", output: null, error: REFUSAL }] }),
		],
	])("reads a completed reply with %s as no failure", (_case, body) => {
		expect(responseFailure(body)).toBeUndefined();
		expect(AIError.bodyRefusalVerdict(JSON.stringify(body))).toBe("none");
	});

	// Controls: a completed reply with an error, and a failed reply, are failures with their codes.
	it("reads a completed reply with an error, and a failed reply, as failures (control)", () => {
		expect(responseFailure(completedSearch({ error: { code: "server_error", message: "x" } }))).toEqual({
			code: "server_error",
		});
		expect(responseFailure(completedSearch({ status: "failed", error: { code: "cyber_policy" } }))).toEqual({
			code: "cyber_policy",
		});
	});

	/** An OpenRouter envelope with the gateway's own `code` that relays `raw` in its metadata. */
	const relayed = (raw: string, code: unknown = "server_error") => ({
		error: { code, message: "Provider returned error", metadata: { raw, provider_name: "OpenAI" } },
	});

	it.each([
		["a relayed JSON array that names the refusal", relayed(JSON.stringify([{ code: "cyber_policy" }]))],
		["a relayed JSON array that says the refusal", relayed(JSON.stringify([{ message: REFUSAL }]), 502)],
		["a relayed text that names the refusal code", relayed("upstream answered: code=cyber_policy", 502)],
		["a relayed text that says the refusal", relayed(REFUSAL, 502)],
		[
			"a string outside the message keys that names the refusal code",
			{ error: { code: "upstream_error", message: "Upstream rejected.", reason: "Rejected (code=cyber_policy)." } },
		],
	])("names the refusal in %s", (_case, body) => {
		expect(responseErrorCode(body)).toBe("cyber_policy");
		expect(AIError.bodyRefusalVerdict(JSON.stringify(body))).toBe("refusal");
	});

	// Controls: the same shapes with no refusal keep their codes and refuse nothing.
	it.each([
		["a relayed JSON array of server errors", relayed(JSON.stringify([{ code: "server_error" }])), "server_error"],
		["a relayed text with no refusal", relayed("upstream timed out", 502), undefined],
		[
			"a string outside the message keys with no refusal",
			{ error: { code: "upstream_error", message: "Upstream failed.", reason: "Upstream timed out." } },
			"upstream_error",
		],
	])("keeps %s (control)", (_case, body, code) => {
		expect(responseErrorCode(body)).toBe(code);
		expect(AIError.bodyRefusalVerdict(body)).toBe("none");
	});

	/** A failed Codex frame whose `response.error` is `error`, with a diagnostic under `wrappers` relays. */
	function codexFrame(wrappers: number, error: unknown) {
		let diagnostic: object = { diagnostic: "Additional provider information." };
		for (let level = 0; level < wrappers; level++) diagnostic = { relay: diagnostic };
		return {
			type: "response.failed",
			message: "Temporary failure while processing your request.",
			response: { status: "failed", error, diagnostic },
		};
	}

	// The transports hold a frame the reader could not read to its end, so Codex does not replay it either, with
	// or without an error object; the same frame one level shallower is read in full and replays.
	it.each([
		["read in full (control)", 30, null, false, true],
		["past the bound, with an error object (control)", 31, {}, true, false],
		["past the bound, with no error object", 31, null, true, false],
	])("agrees with the body reader on a codeless failed frame %s", (_case, wrappers, error, held, retryable) => {
		const frame = codexFrame(wrappers, error);
		expect({
			held: AIError.bodyNamesCyberPolicyRefusal(frame),
			retryable: isRetryableCodexFailureEvent(frame),
			streamErrorRetryable: createCodexProviderStreamError(frame).retryable,
		}).toStrictEqual({ held, retryable, streamErrorRetryable: retryable });
	});
});

// A completed reply's envelope can still list a failure; an `error` or `response.failed` frame fails whatever its
// `response` snapshot says; only the exact refusal code counts; a server-error code a diagnostic names in its own
// words decides over the refusal's words in another string; and the words count under any key of the failure.
describe("the failures a completion lists, the exact code, a code in a diagnostic, and words under any key", () => {
	const REFUSAL = "This content was flagged for possible cybersecurity risk.";
	const GENERIC = "Temporary failure while processing your request.";

	/** An OpenRouter envelope with a server-error code that relays `raw` in its metadata. */
	const relayed = (raw: string) => ({
		error: { code: "server_error", message: GENERIC, metadata: { raw, provider_name: "OpenAI" } },
	});

	it.each([
		[
			"a completion whose errors list names the refusal",
			{ status: "completed", error: null, errors: [[{ code: "cyber_policy" }]] },
		],
		[
			"a relayed JSON string with an escaped equals sign",
			relayed(String.raw`"upstream answered: code\u003dcyber_policy"`),
		],
		["a relayed JSON string with a literal equals sign (control)", relayed('"upstream answered: code=cyber_policy"')],
		[
			"the exact code in a server error's diagnostic (control)",
			{ error: { code: "server_error", message: "Rejected (code=cyber_policy)." } },
		],
		["a capitalised Message", { Message: REFUSAL }],
		[
			"a reason beside a gateway code",
			{ error: { code: "upstream_error", message: "Upstream failed.", reason: REFUSAL } },
		],
		[
			"words beside a server-error code that a diagnostic only quotes (control)",
			{ error: { message: REFUSAL }, diagnostics: [{ message: 'Saw "code=server_error" earlier.' }] },
		],
	])("names the refusal in %s", (_case, body) => {
		expect(responseErrorCode(body)).toBe("cyber_policy");
		expect(AIError.bodyRefusalVerdict(JSON.stringify(body))).toBe("refusal");
	});

	it.each([
		["an unknown code that starts with the refusal code", "Temporary provider failure (code=cyber_policy-v2)."],
		["a dotted variant of the refusal code", "Temporary provider failure (code=cyber_policy.v2)."],
	])("keeps the server error over %s", (_case, message) => {
		const body = { error: { code: "server_error", message } };
		expect(responseErrorCode(body)).toBe("server_error");
		expect(AIError.bodyRefusalVerdict(body)).toBe("none");
	});

	it("reads a server-error code one diagnostic names over the refusal's words in another", () => {
		const body = {
			error: { message: REFUSAL },
			diagnostics: [{ message: "Temporary failure (code=server_error)." }],
		};
		expect(responseErrorCode(body)).toBe("server_error");
		expect(AIError.bodyRefusalVerdict(body)).toBe("none");
	});

	// Controls: a completion whose errors list is empty, or names no failure, is no failure whatever its content
	// says; one whose errors list names a server error is that failure; words with no refusal refuse nothing.
	it("reads a completion by its errors list alone (control)", () => {
		const output = [{ type: "mcp_call", id: "mcp_1", name: "lookup", code: "cyber_policy", error: REFUSAL }];
		expect(responseFailure({ status: "completed", error: null, errors: [], output })).toBeUndefined();
		const informational = { status: "completed", error: null, errors: [{ code: "deprecated_param" }] };
		expect(responseFailure(informational)).toBeUndefined();
		expect(responseFailure({ status: "completed", error: null, errors: [{ code: "server_error" }] })).toEqual({
			code: "server_error",
		});
		expect(responseFailure({ Message: "Upstream timed out." })).toBeUndefined();
	});

	// A failed frame whose `response` is a stale completion snapshot is still the failure it reports.
	it.each([
		["a stale completion snapshot", "completed"],
		["a failed snapshot (control)", "failed"],
	])("keeps a refused Codex frame terminal under %s", (_case, status) => {
		const frame = {
			type: "response.failed",
			code: "cyber_policy",
			message: GENERIC,
			response: { status, error: null },
		};
		expect({
			verdict: AIError.bodyRefusalVerdict(frame),
			retryable: isRetryableCodexFailureEvent(frame),
			streamErrorRetryable: createCodexProviderStreamError(frame).retryable,
		}).toStrictEqual({ verdict: "refusal", retryable: false, streamErrorRetryable: false });
	});
});

// A failed reply that repeats content (a frame's partial output, a tool call's arguments, a completions chunk, a
// gateway's copy of the request) names no code and says no refusal there; a failed root outranks a completed
// `response` snapshot; a relay encoded twice is decoded again; an empty `error` is none; and a Responses event
// completes by its `response.status`.
describe("content a failed reply repeats, a failed root, a twice-encoded relay, and an empty error", () => {
	const REFUSAL = "This content was flagged for possible cybersecurity risk.";
	const GENERIC = "Temporary failure while processing your request.";
	const SERVER_ERROR = { code: "server_error", message: "An error occurred while processing your request." };

	/** A failed Responses frame with a server error, and `output` as its partial output. */
	const failedFrame = (output: unknown[]) => ({
		type: "response.failed",
		response: { id: "resp_1", status: "failed", error: SERVER_ERROR, output },
	});

	it.each([
		[
			"partial output text",
			{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Set code=cyber_policy." }] },
		],
		[
			"a partial tool call's arguments",
			{ type: "function_call", name: "edit", call_id: "call_1", arguments: '{"code":"cyber_policy"}' },
		],
		["plain partial output (control)", { type: "message", content: [{ type: "output_text", text: "Done." }] }],
	])("keeps a failed Codex frame with %s a retryable server error", (_case, item) => {
		const frame = failedFrame([item]);
		const error = createCodexProviderStreamError(frame);
		expect([isRetryableCodexFailureEvent(frame), error.retryable, error.code]).toEqual([true, true, "server_error"]);
		expect(AIError.bodyRefusalVerdict(frame)).toBe("none");
	});

	it.each([
		[
			"a completions chunk's text",
			{ choices: [{ index: 0, delta: { content: "if (code=cyber_policy) {" } }], error: SERVER_ERROR },
		],
		["a gateway's copy of the request", { error: SERVER_ERROR, request: { input: "Explain code=cyber_policy" } }],
	])("keeps the server error over code=cyber_policy in %s", (_case, body) => {
		expect(responseErrorCode(body)).toBe("server_error");
		expect(AIError.bodyRefusalVerdict(body)).toBe("none");
	});

	it.each([
		[
			"a failed frame's partial MCP item",
			{
				type: "response.failed",
				message: GENERIC,
				response: { status: "failed", error: null, output: [{ type: "mcp_call", id: "mcp_1", error: REFUSAL }] },
			},
		],
		[
			"a gateway's copy of the request",
			{ error: { code: "upstream_error", message: GENERIC }, messages: [{ role: "user", content: REFUSAL }] },
		],
		[
			"a completions chunk's text",
			{ choices: [{ index: 0, delta: { content: REFUSAL } }], error: { code: "upstream_error", message: GENERIC } },
		],
	])("reads no refusal in the refusal's words in %s", (_case, body) => {
		expect(AIError.bodyRefusalVerdict(body)).toBe("none");
		expect(responseErrorCode(body)).not.toBe("cyber_policy");
	});

	// Control: the failure's own message still says the refusal beside the content it repeats.
	it("reads the refusal in the failure's own message beside a copy of the request (control)", () => {
		const body = { error: { code: "upstream_error", message: REFUSAL }, messages: [{ role: "user", content: "Hi" }] };
		expect(responseErrorCode(body)).toBe("cyber_policy");
		expect(AIError.bodyRefusalVerdict(body)).toBe("refusal");
	});

	it.each([
		["a completed response snapshot", { status: "completed" }],
		["no response (control)", undefined],
	])("reads a failed root with a refusal code beside %s as the refusal", (_case, response) => {
		const body = { status: "failed", code: "cyber_policy", response };
		expect(responseErrorCode(body)).toBe("cyber_policy");
		expect(AIError.bodyRefusalVerdict(body)).toBe("refusal");
	});

	/** `body` relayed in `metadata.raw` as JSON text encoded `times` times, under a server-error wrapper. */
	function encoded(body: object, times: number) {
		let raw = JSON.stringify(body);
		for (let time = 1; time < times; time++) raw = JSON.stringify(raw);
		return { error: { code: "server_error", message: GENERIC, metadata: { raw, provider_name: "OpenAI" } } };
	}

	it.each([
		["twice", 2],
		["four times", 4],
	])("reads a refusal relayed as JSON encoded %s as the refusal", (_case, times) => {
		const body = encoded({ error: { code: "cyber_policy", message: "Request rejected." } }, times);
		expect(responseErrorCode(body)).toBe("cyber_policy");
		expect(AIError.bodyRefusalVerdict(body)).toBe("refusal");
	});

	it("holds a relay encoded past the decode bound as unread", () => {
		const body = encoded({ error: { code: "cyber_policy", message: "Request rejected." } }, 5);
		expect(responseFailure(body)).toStrictEqual({ code: "server_error", unread: true });
		expect(AIError.bodyRefusalVerdict(body)).toBe("unknown");
	});

	it("keeps a server error relayed as JSON encoded twice (control)", () => {
		const body = encoded({ error: { code: "server_error", message: "Upstream unavailable." } }, 2);
		expect(responseErrorCode(body)).toBe("server_error");
		expect(AIError.bodyRefusalVerdict(body)).toBe("none");
	});

	it.each([
		["false", false],
		["an empty string", ""],
		["0", 0],
	])("reads a completed reply whose error is %s as no failure", (_case, error) => {
		expect(responseFailure({ id: "resp_1", status: "completed", output: [], error })).toBeUndefined();
	});

	it("reads a completed reply whose error is a message as a failure (control)", () => {
		expect(responseFailure({ id: "resp_1", status: "completed", output: [], error: "boom" })).toEqual({
			code: undefined,
		});
	});

	// A Responses event has no root `status`: it completes by its `response.status`, and its content then fails
	// nothing, whatever code its metadata names.
	it.each([
		["a metadata server code", { metadata: { code: "server_error" } }],
		["a metadata refusal code", { metadata: { code: "cyber_policy" } }],
		[
			"an MCP call item whose error says the refusal",
			{ output: [{ type: "mcp_call", id: "mcp_1", error: REFUSAL }] },
		],
	])("reads a completed Responses event with %s as no failure", (_case, content) => {
		const event = { type: "response.completed", response: { id: "r", status: "completed", error: null, ...content } };
		expect(responseFailure(event)).toBeUndefined();
		expect(AIError.bodyRefusalVerdict(event)).toBe("none");
	});

	it("reads a completed Responses event whose response.error is set as that failure (control)", () => {
		const event = { type: "response.completed", response: { status: "completed", error: { code: "cyber_policy" } } };
		expect(responseFailure(event)).toEqual({ code: "cyber_policy" });
	});
});

// A relay that is JSON is read decoded and nowhere else: a code that a request copy inside it names decides
// nothing, and a relay still encoded past the decode bound is unknown, never a refusal.
describe("a relay read decoded and nowhere else", () => {
	const SERVER_ERROR = { code: "server_error", message: "Service unavailable." };

	/** `value` relayed in `metadata.raw` as JSON text encoded `times` times, under a server-error wrapper. */
	function relay(value: object, times: number) {
		let raw = JSON.stringify(value);
		for (let time = 1; time < times; time++) raw = JSON.stringify(raw);
		return { error: { ...SERVER_ERROR, metadata: { raw } } };
	}

	const echoes: [string, object][] = [
		["an object", { error: { request: { code: "cyber_policy" } } }],
		["a code token in its text", { error: { request: { text: "diagnostic sample code=cyber_policy ." } } }],
	];

	it.each(echoes)("keeps the server error over a relayed request copy that holds %s", (_case, value) => {
		const body = relay(value, 1);
		expect(responseFailure(body)).toEqual({ code: "server_error" });
		expect(AIError.bodyRefusalVerdict(body)).toBe("none");
	});

	it("reads a request copy relayed past the decode bound as unknown, never a refusal", () => {
		const body = relay({ error: { request: { text: "sample code=cyber_policy ." } } }, 5);
		expect(responseFailure(body)).toStrictEqual({ code: "server_error", unread: true });
		expect(AIError.bodyRefusalVerdict(body)).toBe("unknown");
	});

	// Controls: the provider's own refusal in the relay is still read, encoded once or four times.
	const encodings: [string, number][] = [
		["once", 1],
		["four times", 4],
	];

	it.each(encodings)("reads the provider's own refusal relayed %s (control)", (_case, times) => {
		const body = relay({ error: { code: "cyber_policy", message: "Request rejected." } }, times);
		expect(responseFailure(body)).toEqual({ code: "cyber_policy" });
		expect(AIError.bodyRefusalVerdict(body)).toBe("refusal");
	});
});
