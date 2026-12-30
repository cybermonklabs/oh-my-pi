import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { addModelCallGuard, type JudgmentRequest, ModelCallRefusedError, NativeJudge } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { imageResponseError } from "@oh-my-pi/pi-ai/images/shared";
import { retryTransientCompletion } from "@oh-my-pi/pi-ai/oneshot-retry";
import * as attestation from "@oh-my-pi/pi-ai/providers/openai-codex-attestation";
import { CodexApiError, parseCodexError } from "@oh-my-pi/pi-ai/providers/openai-codex/response-handler";
import {
	createCodexProviderStreamError,
	streamOpenAICodexResponses,
} from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { postSpeechRequest } from "@oh-my-pi/pi-ai/speech/transport";
import type { AssistantMessage, Context, FetchImpl, ProviderSessionState, StopReason } from "@oh-my-pi/pi-ai/types";
import { withReplaySafeStreamRetry } from "@oh-my-pi/pi-ai/utils/empty-completion-retry";
import { postOpenAIStream } from "@oh-my-pi/pi-ai/utils/openai-http";
import { resetRequestCompressionForTesting } from "@oh-my-pi/pi-ai/utils/request-compression";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as piUtils from "@oh-my-pi/pi-utils";
import { createCodexModel } from "./helpers";
import { mockFetch } from "./helpers/fetch-mock";

/**
 * OpenAI refuses content it flags for cybersecurity risk with the code `cyber_policy`. Each copy sent
 * again adds a refusal to the organization's record, so no transport path may send it a second time,
 * whatever status or wording the refusal arrives with. Synthetic error bodies only.
 */
const SENTENCE = "This content was flagged for possible cybersecurity risk.";
/** The model a transport request is for: `postOpenAIStream` reads the model-call guards before each resend. */
const MODEL = createMockModel({ id: "gpt-5.5", handler: { content: [] } });
/** The reason a test guard gives when it refuses a call. */
const HELD = "held: the route is cooling";

beforeEach(() => {
	vi.spyOn(piUtils, "getInstallId").mockReturnValue("00000000-0000-4000-8000-000000000001");
});

afterEach(() => {
	resetRequestCompressionForTesting();
	vi.restoreAllMocks();
});

function codexToken(accountId: string): string {
	const payload = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
		"utf8",
	).toBase64();
	return `aaa.${payload}.bbb`;
}

const context: Context = {
	systemPrompt: ["You are a helpful assistant."],
	messages: [{ role: "user", content: "Review this change", timestamp: Date.now() }],
};

const COMPLETED_SSE = `${[
	{ type: "response.output_text.delta", delta: "Hello" },
	{
		type: "response.completed",
		response: {
			status: "completed",
			usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } },
		},
	},
]
	.map(event => `data: ${JSON.stringify(event)}`)
	.join("\n\n")}\n\n`;

/** Codex fetch answering the first `/responses` call with `first()` and any later call with a completed stream. */
function codexFetch(first: () => Response): { requests: () => number; fetch: FetchImpl } {
	let requests = 0;
	const fetch = (async (input: string | URL) => {
		const url = typeof input === "string" ? input : input.toString();
		if (!url.endsWith("/responses")) return new Response("not found", { status: 404 });
		requests++;
		return requests === 1
			? first()
			: new Response(COMPLETED_SSE, { status: 200, headers: { "content-type": "text/event-stream" } });
	}) as FetchImpl;
	return { requests: () => requests, fetch };
}

describe("a cyber_policy refusal on the OpenAI transports", () => {
	const model = createCodexModel("gpt-6-sol", { preferWebsockets: false });

	it("sends a Codex JSON 400 refusal once, and its code reaches the message", async () => {
		const { requests, fetch } = codexFetch(
			() =>
				new Response(JSON.stringify({ error: { code: "cyber_policy", message: "Request rejected." } }), {
					status: 400,
					headers: { "content-type": "application/json" },
				}),
		);

		const result = await streamOpenAICodexResponses(model, context, {
			apiKey: codexToken("acct-cyber-400"),
			fetch,
		}).result();

		expect(requests()).toBe(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("cyber_policy");
	});

	it("sends a refusal a gateway relays as a 5xx to Codex once", async () => {
		const { requests, fetch } = codexFetch(
			() =>
				new Response(JSON.stringify({ error: { code: "cyber_policy", message: SENTENCE } }), {
					status: 500,
					headers: { "content-type": "application/json", "retry-after-ms": "1" },
				}),
		);

		const result = await streamOpenAICodexResponses(model, context, {
			apiKey: codexToken("acct-cyber-500"),
			fetch,
		}).result();

		expect(requests()).toBe(1);
		expect(result.stopReason).toBe("error");
	});

	// A gateway relays the refusal with the sentence alone, in the error's `message` and with no code of its own.
	// The body is read as the provider's envelope, not as one text: a JSON message stands between quotation
	// marks, and a reader of the whole text takes the refusal for a phrase the body quotes and sends it again.
	// The control beside it is the same 503 whose error names `server_error`, which the transport does resend.
	const gatewayRows: [string, { type?: string; code?: string }, number, StopReason][] = [
		["sends a refusal a gateway relays with its words alone once", { type: "invalid_request_error" }, 1, "error"],
		["still resends an ordinary 503, as before (control)", { code: "server_error" }, 2, "stop"],
	];
	it.each(gatewayRows)("%s", async (_label, failure, calls, stopReason) => {
		const message = failure.code === "server_error" ? "upstream unavailable" : SENTENCE;
		const { requests, fetch } = codexFetch(
			() =>
				new Response(JSON.stringify({ error: { ...failure, message } }), {
					status: 503,
					headers: { "content-type": "application/json", "retry-after-ms": "1" },
				}),
		);

		const result = await streamOpenAICodexResponses(model, context, {
			apiKey: codexToken(`acct-gateway-${stopReason}`),
			fetch,
		}).result();

		expect({ requests: requests(), stopReason: result.stopReason }).toEqual({ requests: calls, stopReason });
	});

	it("does not replay a Codex refusal event whose wording reads as transient", async () => {
		const event = {
			type: "error",
			code: "cyber_policy",
			message: `${SENTENCE} The service is temporarily refusing it.`,
		};
		const { requests, fetch } = codexFetch(
			() =>
				new Response(`data: ${JSON.stringify(event)}\n\n`, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				}),
		);

		const result = await streamOpenAICodexResponses(model, context, {
			apiKey: codexToken("acct-cyber-event"),
			fetch,
		}).result();

		expect(requests()).toBe(1);
		expect(result.stopReason).toBe("error");
	});

	it("still replays a transient Codex server event, as before", async () => {
		const event = { type: "error", code: "server_error", message: "The server is temporarily unavailable." };
		const { requests, fetch } = codexFetch(
			() =>
				new Response(`data: ${JSON.stringify(event)}\n\n`, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				}),
		);

		const result = await streamOpenAICodexResponses(model, context, {
			apiKey: codexToken("acct-server-event"),
			fetch,
		}).result();

		expect(requests()).toBe(2);
		expect(result.stopReason).toBe("stop");
	});

	it.each([
		["a refusal relayed as a 5xx", { error: { code: "cyber_policy", message: SENTENCE } }, 1],
		[
			"a refusal relayed as a 5xx with its words alone",
			{ error: { type: "invalid_request_error", message: SENTENCE } },
			1,
		],
		["an ordinary 5xx", { error: { type: "server_error", message: "upstream unavailable" } }, 3],
		// The provider's own code is its verdict on the failure: a 5xx that names `server_error` is a server
		// error whatever its message talks about, and the request it carries was never judged.
		["a server_error 5xx whose message names the refusal", { error: { code: "server_error", message: SENTENCE } }, 3],
	])("the OpenAI wire sends %s %i time(s)", async (_label, body, expected) => {
		let attempts = 0;
		const fetch = mockFetch(() => {
			attempts++;
			return new Response(JSON.stringify(body), {
				status: 500,
				headers: { "content-type": "application/json", "retry-after-ms": "1" },
			});
		});

		const error = await postOpenAIStream({
			url: "https://gateway.local/v1/responses",
			model: MODEL,
			headers: {},
			body: {},
			signal: new AbortController().signal,
			fetch,
			maxAttempts: 3,
		}).then(
			() => undefined,
			(err: unknown) => err,
		);

		expect(attempts).toBe(expected);
		expect(error).toBeInstanceOf(AIError.ProviderHttpError);
	});

	// The model-call guards are read again before each transport resend: a guard that starts refusing while the
	// first attempt was out (here, during its 503) holds the resend, and its error leaves unretried and unwrapped.
	it.each([
		["holds the resend of an ordinary 503 when a guard starts refusing meanwhile", true, 1],
		["resends an ordinary 503 when no guard refuses (control)", false, 3],
	])("%s", async (_label, holdDuringAttempt, expected) => {
		let attempts = 0;
		let held = false;
		const removeGuard = addModelCallGuard({ refuse: () => (held ? HELD : undefined) });
		const fetch = mockFetch(() => {
			attempts++;
			held = holdDuringAttempt;
			return new Response(JSON.stringify({ error: { type: "server_error", message: "upstream unavailable" } }), {
				status: 503,
				headers: { "content-type": "application/json", "retry-after-ms": "1" },
			});
		});
		try {
			const error = await postOpenAIStream({
				url: "https://gateway.local/v1/responses",
				model: MODEL,
				headers: {},
				body: {},
				signal: new AbortController().signal,
				fetch,
				maxAttempts: 3,
			}).then(
				() => undefined,
				(err: unknown) => err,
			);

			expect(attempts).toBe(expected);
			if (holdDuringAttempt) expect(error).toBeInstanceOf(ModelCallRefusedError);
			else expect(error).toBeInstanceOf(AIError.ProviderHttpError);
		} finally {
			removeGuard();
		}
	});

	// A native judgment retries 408, 429 and 5xx inside one guarded call; a refusal a gateway relays as a 503
	// ends it at once, after one request.
	it.each([
		["a refusal relayed as a 503", { error: { code: "cyber_policy", message: SENTENCE } }, 1],
		["an ordinary 503", { error: { type: "server_error", message: "upstream unavailable" } }, 3],
	])("a native judgment sends %s %i time(s)", async (_label, body, expected) => {
		let attempts = 0;
		const judge = new NativeJudge({
			api: "typesafe",
			provider: "typesafe",
			model: "typesafe/jev-latest",
			baseUrl: "https://gateway.local",
			apiKey: "test",
			fetch: async () => {
				attempts++;
				return new Response(JSON.stringify(body), {
					status: 503,
					headers: { "content-type": "application/json", "retry-after-ms": "1" },
				});
			},
		});
		const request = { state: "s", questions: { q: { type: "noul", instructions: "Question?" } } };

		const error = await judge.judge(request as unknown as JudgmentRequest).then(
			() => undefined,
			(err: unknown) => err,
		);

		expect(attempts).toBe(expected);
		expect(error).toBeInstanceOf(Error);
	});

	// A Codex request retries a 429 after a backoff. A guard that starts refusing during the backoff (another
	// session cools the route) holds the retry.
	it.each([
		["holds the retry of a Codex 429 when a guard starts refusing during its backoff", true, 1],
		["retries a Codex 429 when no guard refuses (control)", false, 2],
	])("%s", async (_label, holdDuringBackoff, expected) => {
		let held = false;
		const removeGuard = addModelCallGuard({ refuse: () => (held ? HELD : undefined) });
		const { requests, fetch } = codexFetch(() => {
			held = holdDuringBackoff;
			return new Response(
				JSON.stringify({ error: { type: "rate_limit_exceeded", message: "Rate limit reached." } }),
				{
					status: 429,
					headers: { "content-type": "application/json", "retry-after-ms": "1" },
				},
			);
		});
		try {
			const result = await streamOpenAICodexResponses(model, context, {
				apiKey: codexToken("acct-codex-429"),
				fetch,
			}).result();

			expect(requests()).toBe(expected);
			expect(result.stopReason).toBe(holdDuringBackoff ? "error" : "stop");
		} finally {
			removeGuard();
		}
	});

	// A native judgment retries an ordinary 503 inside one guarded call; a guard that starts refusing while the
	// first attempt is out holds the retry. The ordinary 503 above, with no guard refusing, is sent three times.
	it("holds a native judgment's retry when a guard starts refusing during its backoff", async () => {
		let attempts = 0;
		let held = false;
		const removeGuard = addModelCallGuard({ refuse: () => (held ? HELD : undefined) });
		const judge = new NativeJudge({
			api: "typesafe",
			provider: "typesafe",
			model: "typesafe/jev-latest",
			baseUrl: "https://gateway.local",
			apiKey: "test",
			catalogModel: MODEL,
			fetch: async () => {
				attempts++;
				held = true;
				return new Response(JSON.stringify({ error: { type: "server_error", message: "upstream unavailable" } }), {
					status: 503,
					headers: { "content-type": "application/json", "retry-after-ms": "1" },
				});
			},
		});
		const request = { state: "s", questions: { q: { type: "noul", instructions: "Question?" } } };
		try {
			const error = await judge.judge(request as unknown as JudgmentRequest).then(
				() => undefined,
				(err: unknown) => err,
			);

			expect(attempts).toBe(1);
			expect(error).toBeInstanceOf(ModelCallRefusedError);
		} finally {
			removeGuard();
		}
	});

	// A replay-safe stream retry sends the whole request again after a wait (here, after an empty completion).
	// A guard that starts refusing during that wait holds the retry: one request, and the call ends on its error.
	describe("a replay-safe stream retry", () => {
		const MOCK_API_SOURCE = "test/cyber-policy-transport";
		beforeEach(() => registerMockApi(MOCK_API_SOURCE));
		afterEach(() => unregisterCustomApis(MOCK_API_SOURCE));

		it.each([
			["holds the retry of an empty completion when a guard starts refusing during its wait", true, 1],
			["retries an empty completion when no guard refuses (control)", false, 3],
		])("%s", async (_label, holdDuringWait, expected) => {
			const empty = createMockModel({ id: "gpt-5.5", handler: { content: [] } });
			let held = false;
			const removeGuard = addModelCallGuard({ refuse: () => (held ? HELD : undefined) });
			try {
				const result = await withReplaySafeStreamRetry(
					empty,
					context,
					{
						providerRetryWait: async () => {
							held = holdDuringWait;
						},
					},
					(attemptModel, attemptContext, attemptOptions) =>
						empty.stream(attemptModel, attemptContext, attemptOptions),
					{ retryEmptyCompletion: true },
				).result();

				expect(empty.calls).toHaveLength(expected);
				if (holdDuringWait) expect(result.errorMessage).toContain(HELD);
			} finally {
				removeGuard();
			}
		});
	});

	it("keeps a refusal's code in the message when the provider text omits it", async () => {
		const result = await AIError.finalize(
			new AIError.ProviderHttpError("Request rejected.", 400, { code: "cyber_policy" }),
			{
				api: "azure-openai-responses",
				provider: "azure",
			},
		);

		expect(result.message).toContain("cyber_policy");
		expect(AIError.is(result.id, AIError.Flag.ContentBlocked)).toBe(true);
		expect(AIError.is(result.id, AIError.Flag.AccountPolicy)).toBe(false);
	});
});

// A gateway relays the upstream's refusal under its own envelope, and puts its HTTP status where the machine
// code belongs. No such wrapping may make a transport, a native judgment or a credential rotation send the
// refusal a second time. Synthetic error bodies only.
describe("a cyber_policy refusal a gateway wraps", () => {
	const model = createCodexModel("gpt-6-sol", { preferWebsockets: false });
	const request = { state: "s", questions: { q: { type: "noul", instructions: "Question?" } } };

	/** LiteLLM's proxy shape: the HTTP status echoed in `code`, the backend's message lifted beside it. */
	const LITELLM = {
		error: {
			message: `litellm.BadRequestError: OpenAIException - Error code: 400 - ${SENTENCE}`,
			type: null,
			param: null,
			code: "503",
		},
	};
	/** A gateway that relays the upstream error under `detail`, with the refusal in words alone. */
	const DETAIL = { detail: { type: "invalid_request_error", message: SENTENCE } };
	/** A gateway that names its own code and relays the upstream's explicit refusal under `upstream`. */
	const UPSTREAM = {
		error: {
			code: "upstream_error",
			message: "upstream failed",
			upstream: { error: { code: "cyber_policy", message: SENTENCE } },
		},
	};
	/** OpenRouter's documented shape: a numeric code, and the provider's own body as text in `metadata.raw`. */
	const OPENROUTER = {
		error: {
			code: 502,
			message: "Provider returned error",
			metadata: { raw: JSON.stringify({ error: { code: "cyber_policy", message: SENTENCE } }) },
		},
	};
	const ORDINARY = { error: { code: "server_error", message: "upstream unavailable" } };
	const ORDINARY_DETAIL = { detail: { type: "server_error", message: "upstream unavailable" } };

	it.each([
		["a status echoed as its code", LITELLM, 1],
		["a detail object", DETAIL, 1],
		["an upstream error under a gateway code", UPSTREAM, 1],
		["an OpenRouter raw provider body", OPENROUTER, 1],
		["an ordinary coded 5xx (control)", ORDINARY, 2],
		["an ordinary detail object (control)", ORDINARY_DETAIL, 2],
	])("Codex sends a 503 that carries %s %i time(s)", async (label, body, expected) => {
		const { requests, fetch } = codexFetch(
			() =>
				new Response(JSON.stringify(body), {
					status: 503,
					headers: { "content-type": "application/json", "retry-after-ms": "1" },
				}),
		);

		const result = await streamOpenAICodexResponses(model, context, {
			apiKey: codexToken(`acct-${label.replaceAll(" ", "-")}`),
			fetch,
		}).result();

		expect({ requests: requests(), stopReason: result.stopReason }).toEqual({
			requests: expected,
			stopReason: expected === 1 ? "error" : "stop",
		});
	});

	it.each([
		["a status echoed as its code", LITELLM, 1],
		["a detail object", DETAIL, 1],
		["an upstream error under a gateway code", UPSTREAM, 1],
		["an OpenRouter raw provider body", OPENROUTER, 1],
		["an ordinary coded 5xx (control)", ORDINARY, 3],
	])("the OpenAI wire sends a 500 that carries %s %i time(s)", async (_label, body, expected) => {
		let attempts = 0;
		const fetch = mockFetch(() => {
			attempts++;
			return new Response(JSON.stringify(body), {
				status: 500,
				headers: { "content-type": "application/json", "retry-after-ms": "1" },
			});
		});

		const error = await postOpenAIStream({
			url: "https://gateway.local/v1/responses",
			model: MODEL,
			headers: {},
			body: {},
			signal: new AbortController().signal,
			fetch,
			maxAttempts: 3,
		}).then(
			() => undefined,
			(err: unknown) => err,
		);

		expect(attempts).toBe(expected);
		expect(error).toBeInstanceOf(AIError.ProviderHttpError);
	});

	// The error a native judgment reports carries the body's code, so its caller and the model-call guards
	// read the refusal a gateway relayed in words alone, not an ordinary failure.
	it.each([
		["a refusal in words alone", { error: { type: "invalid_request_error", message: SENTENCE } }, 1, true],
		["a refusal with its code (control)", { error: { code: "cyber_policy", message: SENTENCE } }, 1, true],
		["an ordinary 503 (control)", ORDINARY, 3, false],
	])("a native judgment reports %s after %i request(s)", async (_label, body, expected, refused) => {
		const outcomes: boolean[] = [];
		const removeGuard = addModelCallGuard({
			refuse: () => undefined,
			settled: (_model, outcome) => outcomes.push(AIError.isCyberPolicyRefusal(outcome)),
		});
		let attempts = 0;
		try {
			const judge = new NativeJudge({
				api: "typesafe",
				provider: "typesafe",
				model: "typesafe/jev-latest",
				baseUrl: "https://gateway.local",
				apiKey: "test",
				catalogModel: MODEL,
				fetch: async () => {
					attempts++;
					return new Response(JSON.stringify(body), {
						status: 503,
						headers: { "content-type": "application/json", "retry-after-ms": "1" },
					});
				},
			});

			const error = await judge.judge(request as unknown as JudgmentRequest).then(
				() => undefined,
				(err: unknown) => err,
			);

			expect(attempts).toBe(expected);
			expect(AIError.isCyberPolicyRefusal(error)).toBe(refused);
			expect(outcomes).toEqual([refused]);
		} finally {
			removeGuard();
		}
	});

	// A refusal a gateway relays as a 403 is no credential failure: the next key is not tried with it.
	it.each([
		["an ordinary 403 rotates to a sibling key (control)", { error: { message: "no access to this model" } }, false],
		[
			"a coded 403 refusal stops the rotation (control)",
			{ error: { code: "cyber_policy", message: SENTENCE } },
			true,
		],
		["a 403 refusal in words alone stops the same rotation", { error: { message: SENTENCE } }, true],
	])("%s", async (_label, body, refused) => {
		const sent: (string | null)[] = [];
		const outcomes: boolean[] = [];
		const removeGuard = addModelCallGuard({
			refuse: () => undefined,
			settled: (_model, outcome) => outcomes.push(AIError.isCyberPolicyRefusal(outcome)),
		});
		try {
			const judge = new NativeJudge({
				api: "typesafe",
				provider: "typesafe",
				model: "typesafe/jev-latest",
				baseUrl: "https://gateway.local",
				apiKey: ctx => (ctx.error === undefined ? "first" : ctx.previousKey === "first" ? "second" : undefined),
				catalogModel: MODEL,
				fetch: async (_url, init) => {
					sent.push(new Headers(init?.headers).get("authorization"));
					return Response.json(body, { status: 403 });
				},
			});

			const error = await judge.judge(request as unknown as JudgmentRequest).then(
				() => undefined,
				(err: unknown) => err,
			);

			expect(error).toBeInstanceOf(AIError.ProviderHttpError);
			expect({ sent, outcomes }).toEqual({
				sent: refused ? ["Bearer first"] : ["Bearer first", "Bearer second"],
				outcomes: [refused],
			});
		} finally {
			removeGuard();
		}
	});
});

// Every code a body carries is read: a refusal code on the body's root, on a relayed body's root or on any error
// at any depth ends the call, and a server-error code anywhere is the failure's verdict when no refusal code
// stands. Only the depth is bounded; a body that nests deeper is unknown and is not sent again.
describe("every code a refused body carries", () => {
	const UNAVAILABLE = "Temporary gateway failure.";
	const request = { state: "s", questions: { q: { type: "noul", instructions: "Question?" } } };

	/** OpenRouter's documented envelope, with `body` relayed as text in `metadata.raw`. */
	function routerBody(body: object) {
		return { error: { code: 502, message: "Provider returned error", metadata: { raw: JSON.stringify(body) } } };
	}

	/** `inner` under `wrappers` codeless `error` wrappers. */
	function nested(inner: object, wrappers: number) {
		let error = inner;
		for (let level = 0; level < wrappers; level++) error = { error };
		return { error };
	}

	it.each([
		[
			"a refusal code on the body's root over a nested server error",
			{ code: "cyber_policy", error: { code: "server_error", message: UNAVAILABLE } },
			"cyber_policy",
			1,
		],
		[
			"a nested refusal code over a server error on the root (control)",
			{ code: "server_error", error: { code: "cyber_policy", message: "Request blocked." } },
			"cyber_policy",
			1,
		],
		[
			"a refusal code on an OpenRouter relayed body's root over its inner error",
			routerBody({ code: "cyber_policy", error: { code: "server_error", message: UNAVAILABLE } }),
			"cyber_policy",
			1,
		],
		[
			"a refusal code on the relayed inner error (control)",
			routerBody({ code: "server_error", error: { code: "cyber_policy", message: "Request blocked." } }),
			"cyber_policy",
			1,
		],
		[
			"a nested server error under a gateway's own code, with a diagnostic about the refusal",
			{ error: { code: "upstream_error", upstream: { error: { code: "server_error", message: SENTENCE } } } },
			"server_error",
			2,
		],
		[
			"the same nested server error with no gateway code (control)",
			{ error: { upstream: { error: { code: "server_error", message: SENTENCE } } } },
			"server_error",
			2,
		],
		[
			"a nested bad_request under a gateway's own code, whose words refuse (control)",
			{ error: { code: "upstream_error", upstream: { error: { code: "bad_request", message: SENTENCE } } } },
			"cyber_policy",
			1,
		],
		[
			"a refusal code under 11 wrappers (control)",
			nested({ code: "cyber_policy", message: "Request blocked." }, 11),
			"cyber_policy",
			1,
		],
		[
			"a refusal code under 12 wrappers, the 13th error",
			nested({ code: "cyber_policy", message: "Request blocked." }, 12),
			"cyber_policy",
			1,
		],
		[
			"a refusal under a status echoed as a string code (control)",
			{ error: { code: "503", message: SENTENCE } },
			"cyber_policy",
			1,
		],
		["a refusal under a numeric code (control)", { error: { code: 503, message: SENTENCE } }, "cyber_policy", 1],
		[
			"a refusal under an unknown code (control)",
			{ error: { code: "gateway-rejected", message: SENTENCE } },
			"cyber_policy",
			1,
		],
		[
			"a server error under 31 wrappers (control)",
			nested({ code: "server_error", message: UNAVAILABLE }, 31),
			"server_error",
			2,
		],
		[
			"a server error under 32 wrappers, unread",
			nested({ code: "server_error", message: UNAVAILABLE }, 32),
			undefined,
			1,
		],
	])("the OpenAI wire reads %s", async (_label, body, code, sends) => {
		let attempts = 0;
		const error = await postOpenAIStream({
			url: "https://gateway.local/v1/responses",
			model: MODEL,
			headers: {},
			body: {},
			signal: new AbortController().signal,
			maxAttempts: 2,
			fetch: mockFetch(() => {
				attempts++;
				return new Response(JSON.stringify(body), {
					status: 503,
					headers: { "content-type": "application/json", "retry-after-ms": "1" },
				});
			}),
		}).then(
			() => undefined,
			(err: unknown) => err,
		);

		expect(error).toBeInstanceOf(AIError.ProviderHttpError);
		expect({ code: AIError.responseErrorCode(body), sends: attempts }).toStrictEqual({ code, sends });
	});

	// A native judgment does not send an unknown body again either; the same body one level shallower it does.
	it.each([
		["a server error under 31 wrappers (control)", 31, 3],
		["a server error under 32 wrappers, unread", 32, 1],
	])("a native judgment reads %s", async (_label, wrappers, expected) => {
		let attempts = 0;
		const judge = new NativeJudge({
			api: "typesafe",
			provider: "typesafe",
			model: "typesafe/jev-latest",
			baseUrl: "https://gateway.local",
			apiKey: "test",
			fetch: async () => {
				attempts++;
				return new Response(JSON.stringify(nested({ code: "server_error", message: UNAVAILABLE }, wrappers)), {
					status: 503,
					headers: { "content-type": "application/json", "retry-after-ms": "1" },
				});
			},
		});

		const error = await judge.judge(request as unknown as JudgmentRequest).then(
			() => undefined,
			(err: unknown) => err,
		);

		expect(attempts).toBe(expected);
		expect(error).toBeInstanceOf(Error);
	});
});

// The wire reads the whole body: a refusal code in any key is sent once, a server error's message that names the
// refusal code is the refusal, and a quotation ends with its line.
describe("the wire and a refusal anywhere in the body", () => {
	const QUOTED = `Server error while evaluating 'input[0]': the "flagged for possible cybersecurity risk" classifier timed out.`;
	/** Thirteen failures that name no verdict, before the entry a row puts after them. */
	const MANY_FAILURES = Array.from({ length: 13 }, (_, index) => ({
		code: "other_error",
		message: `failure ${index}`,
	}));

	/** How many requests `postOpenAIStream` sends for a body answered with a 500 every time. */
	async function sends(body: unknown): Promise<number> {
		let sent = 0;
		const fetch = mockFetch(() => {
			sent++;
			return new Response(JSON.stringify(body), {
				status: 500,
				headers: { "content-type": "application/json", "retry-after-ms": "1" },
			});
		});
		await postOpenAIStream({
			url: "https://gateway.local/v1/responses",
			model: MODEL,
			headers: {},
			body: {},
			signal: new AbortController().signal,
			fetch,
			maxAttempts: 3,
		}).then(
			() => undefined,
			(err: unknown) => err,
		);
		return sent;
	}

	/** An OpenRouter envelope with the gateway's own `code` that relays `raw` in its metadata. */
	const relayed = (raw: string, code: unknown = "server_error") => ({
		error: { code, message: "Provider returned error", metadata: { raw, provider_name: "OpenAI" } },
	});

	it.each([
		["an errors array", { errors: [{ code: "cyber_policy", message: "Request rejected." }] }, 1],
		["an error array", { success: false, error: [{ code: "cyber_policy", message: "Request rejected." }] }, 1],
		[
			"a refusal code in the 14th entry of an errors array",
			{ errors: [...MANY_FAILURES, { code: "cyber_policy" }] },
			1,
		],
		["13 failures that name no verdict (control)", { errors: MANY_FAILURES }, 3],
		[
			"a root upstream",
			{
				code: "upstream_error",
				message: "upstream failed",
				upstream: { error: { code: "cyber_policy", message: "Request rejected." } },
			},
			1,
		],
		[
			"an innererror",
			{ error: { code: "upstream_error", message: "upstream failed", innererror: { code: "cyber_policy" } } },
			1,
		],
		[
			"a server error whose message names the refusal code",
			{ error: { code: "server_error", message: "Upstream rejected the request (code=cyber_policy)." } },
			1,
		],
		[
			"a refusal on the line after an unclosed double quote",
			{
				error: {
					message: `Rejected "x.\n${SENTENCE}\nSee the "Usage" page.`,
					type: "invalid_request_error",
					code: null,
				},
			},
			1,
		],
		[
			"OpenAI's server-error shape quoting the phrase after an unmatched single quote",
			{ error: { message: QUOTED, type: "server_error", param: null, code: null } },
			3,
		],
		[
			"an errors array with a server error (control)",
			{ errors: [{ code: "server_error", message: "Upstream unavailable." }] },
			3,
		],
		["an ordinary server error (control)", { error: { code: "server_error", message: "Upstream unavailable." } }, 3],
		["a refusal relayed as a JSON array", relayed(JSON.stringify([{ code: "cyber_policy" }])), 1],
		["a relayed JSON array that says the refusal", relayed(JSON.stringify([{ message: SENTENCE }]), 502), 1],
		["a server error relayed as a JSON array (control)", relayed(JSON.stringify([{ code: "server_error" }])), 3],
		["a relayed text that names the refusal code", relayed("upstream answered: code=cyber_policy", 502), 1],
		["a relayed text that says the refusal", relayed(SENTENCE, 502), 1],
		["a relayed text with no refusal (control)", relayed("upstream timed out", 502), 3],
		[
			"a reason that names the refusal code",
			{ error: { code: "upstream_error", message: "Upstream rejected.", reason: "Rejected (code=cyber_policy)." } },
			1,
		],
		[
			"a reason with no refusal (control)",
			{ error: { code: "upstream_error", message: "Upstream failed.", reason: "Upstream timed out." } },
			3,
		],
		[
			"a completion whose errors list names the refusal",
			{ status: "completed", error: null, errors: [[{ code: "cyber_policy" }]] },
			1,
		],
		["a relayed JSON string with an escaped equals sign", relayed(String.raw`"code\u003dcyber_policy"`), 1],
		[
			"a server error whose diagnostic names cyber_policy-v2",
			{ error: { code: "server_error", message: "x (code=cyber_policy-v2)" } },
			3,
		],
		[
			"the refusal's words beside a diagnostic that names a server error",
			{ error: { message: SENTENCE }, diagnostics: [{ message: "Temporary failure (code=server_error)." }] },
			3,
		],
		[
			"the refusal's words beside a diagnostic that only quotes a server error (control)",
			{ error: { message: SENTENCE }, diagnostics: [{ message: 'Saw "code=server_error" earlier.' }] },
			1,
		],
		["a capitalised Message that says the refusal", { Message: SENTENCE }, 1],
		[
			"a reason that says the refusal",
			{ error: { code: "upstream_error", message: "Upstream failed.", reason: SENTENCE } },
			1,
		],
		["a capitalised Message with no refusal (control)", { Message: "Upstream timed out." }, 3],
		[
			"a server error beside a copy of the request that names the refusal code",
			{
				error: { code: "server_error", message: "Upstream unavailable." },
				request: { input: "Explain code=cyber_policy" },
			},
			3,
		],
		[
			"a gateway code beside a copy of the request that says the refusal",
			{
				error: { code: "upstream_error", message: "Upstream failed." },
				messages: [{ role: "user", content: SENTENCE }],
			},
			3,
		],
		[
			"a refusal code beside a copy of the request (control)",
			{ error: { code: "cyber_policy", message: "Request rejected." }, request: { input: "Explain the code" } },
			1,
		],
		[
			"a server error beside a completions chunk that names the refusal code",
			{
				choices: [{ index: 0, delta: { content: "if (code=cyber_policy) {" } }],
				error: { code: "server_error", message: "Upstream error." },
			},
			3,
		],
		[
			"a failed reply whose partial tool call's arguments name the refusal code",
			{
				status: "failed",
				error: { code: "server_error", message: "Upstream error." },
				output: [{ type: "function_call", name: "edit", call_id: "call_1", arguments: '{"code":"cyber_policy"}' }],
			},
			3,
		],
		[
			"a failed root with a refusal code beside a completed response snapshot",
			{ status: "failed", code: "cyber_policy", response: { status: "completed" } },
			1,
		],
		[
			"a refusal relayed as JSON encoded twice",
			relayed(JSON.stringify(JSON.stringify({ error: { code: "cyber_policy", message: "Request rejected." } }))),
			1,
		],
		[
			"a server error relayed as JSON encoded twice (control)",
			relayed(JSON.stringify(JSON.stringify({ error: { code: "server_error", message: "x" } }))),
			3,
		],
		[
			"a server error relaying a copy of the request that names the refusal code",
			relayed(JSON.stringify({ error: { request: { text: "sample code=cyber_policy ." } } })),
			3,
		],
	])("sends a 500 that carries %s %i time(s)", async (_label, body, expected) => {
		expect(await sends(body)).toBe(expected);
	});
});

// A Codex WebSocket failure that reports the connection limit after output reached the consumer surfaces, as an
// ordinary server error does: a replay over a new socket or over SSE would emit that output a second time. Before
// any output, the same failure reconnects and the answer arrives once.
describe("a connection-limit failure after output reached the consumer", () => {
	const PREFIX = "FIRST already shown";
	const LIMIT = "websocket_connection_limit_reached";
	const wsModel = createCodexModel("gpt-5.3-codex-spark", {
		baseUrl: "https://chatgpt.com/backend-api",
		preferWebsockets: true,
	});

	beforeEach(() => {
		vi.spyOn(attestation, "getCodexAttestationHeader").mockResolvedValue(undefined);
	});

	/** A message that streams PREFIX; with `done`, the message's end and the reply's completion follow. */
	function textFrames(id: string, done: boolean): object[] {
		const frames: object[] = [
			{
				type: "response.output_item.added",
				item: { type: "message", id, role: "assistant", status: "in_progress", content: [] },
			},
			{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
			{ type: "response.output_text.delta", delta: PREFIX },
		];
		if (!done) return frames;
		const content = [{ type: "output_text", text: PREFIX }];
		const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 };
		return [
			...frames,
			{
				type: "response.output_item.done",
				item: { type: "message", id, role: "assistant", status: "completed", content },
			},
			{ type: "response.completed", response: { status: "completed", usage } },
		];
	}

	/** What one request did: sockets opened, sends on each transport, the deltas read, and the final message. */
	interface Trial {
		sockets: number;
		wireSends: number;
		httpSends: number;
		deltas: string[];
		stopReason: StopReason;
		finalText: string;
		/** Whether the final message's text says `outcome unknown, not resent`. */
		noted: boolean;
	}

	/**
	 * One Codex request over a fake WebSocket whose first attempt fails with a `response.failed` frame of `code`:
	 * after a text delta the consumer has read when `withText`, with a partial-output echo when `withEcho`, and with
	 * `metadata` on the frame's error when given.
	 */
	async function trial(
		account: string,
		code: string,
		withEcho: boolean,
		withText: boolean,
		metadata?: object,
	): Promise<Trial> {
		const original = globalThis.WebSocket;
		const delivered = Promise.withResolvers<void>();
		const abort = new AbortController();
		let sockets = 0;
		let wireSends = 0;
		let httpSends = 0;
		const failed = {
			type: "response.failed",
			response: {
				status: "failed",
				error: { code, message: "Socket provider failed.", ...(metadata ? { metadata } : {}) },
				...(withEcho ? { output: [{ code: "cyber_policy" }] } : {}),
			},
		};
		class FakeWebSocket {
			static readonly OPEN = 1;
			static readonly CLOSED = 3;
			readyState = 0;
			onopen: ((event: Event) => void) | null = null;
			onmessage: ((event: MessageEvent) => void) | null = null;
			constructor() {
				sockets++;
				queueMicrotask(() => {
					this.readyState = FakeWebSocket.OPEN;
					this.onopen?.(new Event("open"));
				});
			}
			send() {
				wireSends++;
				if (wireSends > 1) {
					for (const frame of textFrames("msg_second", true)) this.emit(frame);
				} else if (withText) {
					for (const frame of textFrames("msg_first", false)) this.emit(frame);
					void delivered.promise.then(() => this.emit(failed));
				} else {
					this.emit(failed);
				}
			}
			close() {
				this.readyState = FakeWebSocket.CLOSED;
			}
			emit(frame: object) {
				this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(frame) }));
			}
		}
		globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
		try {
			const fetch: FetchImpl = async () => {
				httpSends++;
				const data = textFrames("msg_sse", true)
					.map(frame => `data: ${JSON.stringify(frame)}\n\n`)
					.join("");
				return new Response(data, { headers: { "content-type": "text/event-stream" } });
			};
			const stream = streamOpenAICodexResponses(wsModel, context, {
				apiKey: codexToken(account),
				fetch,
				signal: abort.signal,
				sessionId: account,
				providerSessionState: new Map<string, ProviderSessionState>(),
			});
			const deltas: string[] = [];
			for await (const event of stream) {
				if (event.type !== "text_delta") continue;
				deltas.push(event.delta);
				delivered.resolve();
			}
			const result = await stream.result();
			const finalText = result.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("");
			const noted = result.errorMessage?.includes(AIError.OUTCOME_UNKNOWN_NOTE) ?? false;
			return { sockets, wireSends, httpSends, deltas, stopReason: result.stopReason, finalText, noted };
		} finally {
			abort.abort();
			globalThis.WebSocket = original;
		}
	}

	/** One socket and one send: the text the consumer read is kept once, and the failure surfaces. */
	const KEPT: Trial = {
		sockets: 1,
		wireSends: 1,
		httpSends: 0,
		deltas: [PREFIX],
		stopReason: "error",
		finalText: PREFIX,
		noted: false,
	};
	const rows: [string, string, boolean][] = [
		["a connection-limit failure", LIMIT, false],
		["a connection-limit failure with a partial-output echo", LIMIT, true],
		["a server failure (control)", "server_error", false],
		["a server failure with a partial-output echo (control)", "server_error", true],
	];

	it.each(rows)("keeps the text the consumer read once after %s", async (label, code, withEcho) => {
		expect(await trial(`acct-ws-${label}`, code, withEcho, true)).toEqual(KEPT);
	});

	it("reconnects after a connection-limit failure before any text and sends the answer once (control)", async () => {
		const once: Trial = { ...KEPT, sockets: 2, wireSends: 2, stopReason: "stop" };
		expect(await trial("acct-ws-limit-empty", LIMIT, false, false)).toEqual(once);
	});

	// Before any text, a failure frame whose relay the reader could not decode may be OpenAI's refusal: it is sent once
	// and the turn ends with the note. The connection-limit reconnect reads the frame's code, never its body.
	const unreadRows: [string, string][] = [
		["a connection-limit failure", LIMIT],
		["a server failure (control)", "server_error"],
	];

	it.each(unreadRows)("ends after one send on %s before any text whose relay is unread", async (label, code) => {
		let raw = JSON.stringify({ error: { code: "upstream_error", message: "Provider failure" } });
		for (let time = 1; time < 5; time++) raw = JSON.stringify(raw);
		const ended: Trial = { ...KEPT, deltas: [], finalText: "", noted: true };
		expect(await trial(`acct-ws-unread-${label}`, code, false, false, { raw })).toEqual(ended);
	});
});

// A failure's text carries what the server's own error says, never a copy of the request or a partial output the
// body repeats: classifiers read that text, so an echo there would decide. A body the reader could not read to its
// end is unknown: it may already have been judged, so no layer sends it again, and its text tells the user so.
describe("a failure's own words and an unknown outcome", () => {
	const NOTE = AIError.OUTCOME_UNKNOWN_NOTE;
	const ECHO = { input: "Explain code=cyber_policy" };
	const NO_ECHO = { input: "Explain the code" };
	const SERVER = { code: "server_error", message: "Upstream unavailable." };
	const REFUSED = { code: "cyber_policy", message: "Request rejected." };
	const request = { state: "s", questions: { q: { type: "noul", instructions: "Question?" } } };

	/** `body` as JSON text encoded `times` times, relayed by an OpenRouter envelope (a server error by default). */
	function relayed(body: object, times: number, wrapper: { code?: unknown; message?: string } = {}) {
		let raw = JSON.stringify(body);
		for (let time = 1; time < times; time++) raw = JSON.stringify(raw);
		const { code = "server_error", message = "Provider returned error" } = wrapper;
		return { error: { code, message, metadata: { raw } } };
	}

	/** A server error under `wrappers` codeless `error` wrappers. */
	function nested(wrappers: number) {
		let error: object = SERVER;
		for (let level = 0; level < wrappers; level++) error = { error };
		return { error };
	}

	/** A server error whose body holds `metadata` under `levels` nested `detail` records. */
	function underDetails(metadata: object, levels: number): object {
		let node: object = { metadata };
		for (let level = 0; level < levels; level++) node = { detail: node };
		return { error: { code: "server_error" }, ...node };
	}

	/** An OpenRouter relay still JSON text after the reader's 4 decodings, as a body's `metadata`. */
	const UNREAD_RELAY = relayed({ error: SERVER }, 5).error.metadata;

	/** A Responses `response.failed` frame whose response carries `error`. */
	function failedFrame(error: object) {
		return { type: "response.failed", response: { id: "resp_1", status: "failed", error } };
	}

	interface WireFailure {
		sends: number;
		error: AIError.OpenAIHttpError;
	}

	/** `postOpenAIStream` against an endpoint that answers `body` with `status` every time (budget 3). */
	async function wire(body: unknown, status = 500): Promise<WireFailure> {
		let sends = 0;
		const error = await postOpenAIStream({
			url: "https://gateway.local/v1/responses",
			model: MODEL,
			headers: {},
			body: {},
			signal: new AbortController().signal,
			maxAttempts: 3,
			fetch: mockFetch(() => {
				sends++;
				return new Response(JSON.stringify(body), {
					status,
					headers: { "content-type": "application/json", "retry-after-ms": "1" },
				});
			}),
		}).then(
			() => undefined,
			(err: unknown) => err,
		);
		if (!(error instanceof AIError.OpenAIHttpError)) {
			throw new Error(`expected an OpenAIHttpError, got ${String(error)}`);
		}
		return { sends, error };
	}

	interface Reading {
		sends: number;
		refusal: boolean;
		noted: boolean;
		resent: boolean;
	}

	/**
	 * What the layers above the wire read from its error and from the turn the provider builds of it
	 * (`finalize`, which folds the captured body in): whether it is a refusal, whether both carry the note, and
	 * whether any of them would send it again.
	 */
	async function reading({ sends, error }: WireFailure): Promise<Reading> {
		const turn = await AIError.finalize(error, { capturedErrorResponse: error.captured });
		return {
			sends,
			refusal: AIError.isCyberPolicyRefusal(error) || AIError.isCyberPolicyRefusal(turn.message),
			noted: error.message.includes(NOTE) && turn.message.includes(NOTE),
			resent: AIError.isProviderRetryableError(error) || AIError.retriable(turn.id),
		};
	}

	const SENT_AGAIN: Reading = { sends: 3, refusal: false, noted: false, resent: true };
	const UNKNOWN: Reading = { sends: 1, refusal: false, noted: true, resent: false };
	const wireRows: [string, object, Reading][] = [
		[
			"a server error without a message beside a request copy that names the refusal code",
			{ error: { code: "server_error" }, request: ECHO },
			SENT_AGAIN,
		],
		[
			"a server error without a message beside a request copy (control)",
			{ error: { code: "server_error" }, request: NO_ECHO },
			SENT_AGAIN,
		],
		[
			"a relayed partial output with one quotation mark before the refusal's words",
			relayed(
				{
					error: { code: "upstream_error", message: "Upstream failed." },
					output: [{ type: "message", content: [{ type: "output_text", text: `He wrote " then: ${SENTENCE}` }] }],
				},
				1,
				{ code: 502 },
			),
			SENT_AGAIN,
		],
		[
			"a relayed partial output with no quotation mark (control)",
			relayed(
				{
					error: { code: "upstream_error", message: "Upstream failed." },
					output: [{ type: "message", content: [{ type: "output_text", text: `He wrote then: ${SENTENCE}` }] }],
				},
				1,
				{ code: 502 },
			),
			SENT_AGAIN,
		],
		["a refusal relayed past the decode bound", relayed({ error: REFUSED }, 5), UNKNOWN],
		[
			"a request copy that names the refusal code, relayed past the decode bound",
			relayed({ error: { request: { text: "sample code=cyber_policy ." } } }, 5),
			UNKNOWN,
		],
		["a server error relayed past the decode bound", relayed({ error: SERVER }, 5), UNKNOWN],
		["a server error nested past the depth bound", nested(32), UNKNOWN],
		[
			"a refusal relayed past the decode bound under a message longer than the text an error keeps",
			relayed({ error: REFUSED }, 5, { message: "Upstream unavailable. ".repeat(300) }),
			UNKNOWN,
		],
		[
			"a refusal relayed within the decode bound (control)",
			relayed({ error: REFUSED }, 4),
			{ sends: 1, refusal: true, noted: false, resent: false },
		],
		["a server error relayed within the decode bound (control)", relayed({ error: SERVER }, 4), SENT_AGAIN],
		["a server error nested within the depth bound (control)", nested(31), SENT_AGAIN],
		// The relay's `metadata` record sits at the depth bound's edge: at 32 the reader's copy of it is the unread mark
		// itself, where no relay text can be written.
		["an unread relay whose metadata is within the depth bound (control)", underDetails(UNREAD_RELAY, 31), UNKNOWN],
		["an unread relay whose metadata is at the depth bound", underDetails(UNREAD_RELAY, 32), UNKNOWN],
		["an unread relay whose metadata is past the depth bound", underDetails(UNREAD_RELAY, 33), UNKNOWN],
		["ordinary metadata within the depth bound (control)", underDetails({ diagnostic: "ordinary" }, 31), SENT_AGAIN],
		[
			"a body whose root is an array, with a request copy that names the refusal code",
			[{ error: { code: "server_error" }, request: ECHO }],
			SENT_AGAIN,
		],
		[
			"a body whose root is an array, with a request copy (control)",
			[{ error: { code: "server_error" }, request: NO_ECHO }],
			SENT_AGAIN,
		],
	];

	it.each(wireRows)("the OpenAI wire reads %s", async (_label, body, expected) => {
		expect(await reading(await wire(body))).toEqual(expected);
	});

	it("does not rotate a 403 whose body is unknown to a sibling credential", async () => {
		const unknown = await wire(relayed({ error: REFUSED }, 5), 403);
		const denied = await wire({ error: { code: "permission_denied", message: "Forbidden." } }, 403);
		expect({
			unknown: [unknown.error.message.includes(NOTE), AIError.isAuthRetryableError(unknown.error)],
			denied: [denied.error.message.includes(NOTE), AIError.isAuthRetryableError(denied.error)],
		}).toEqual({ unknown: [true, false], denied: [false, true] });
	});

	/**
	 * How many times the one-shot retry (titles, commit messages, chat judgments, memories) runs a request whose
	 * failure is the turn the OpenAI wire and `finalize` build for `body` at HTTP 503.
	 */
	async function oneshotRuns(body: object): Promise<number> {
		const { error } = await wire(body, 503);
		const turn = await AIError.finalize(error, { capturedErrorResponse: error.captured });
		const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
		const failed: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "openai-responses",
			provider: "openai",
			model: "gpt-5.5",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost },
			stopReason: "error",
			errorMessage: turn.message,
			errorId: turn.id,
			errorStatus: turn.status,
			timestamp: 0,
		};
		let runs = 0;
		const run = async (): Promise<AssistantMessage> => {
			runs++;
			return failed;
		};
		await retryTransientCompletion(run, { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 5 });
		return runs;
	}

	const oneshotRows: [string, object, number][] = [
		["a server error nested past the depth bound", nested(32), 1],
		["a server error nested within the depth bound (control)", nested(31), 3],
		["a refusal (control)", { error: REFUSED }, 1],
	];

	it.each(oneshotRows)("the one-shot retry runs a request the wire failed with %s", async (_label, body, runs) => {
		expect(await oneshotRuns(body)).toBe(runs);
	});

	/** A native judgment's sends against an endpoint that answers `body` with HTTP 503 every time, and its error. */
	async function judged(body: object): Promise<[number, boolean, boolean]> {
		let sends = 0;
		const judge = new NativeJudge({
			api: "typesafe",
			provider: "typesafe",
			model: "typesafe/jev-latest",
			baseUrl: "https://gateway.local",
			apiKey: "test",
			fetch: async () => {
				sends++;
				return new Response(JSON.stringify(body), {
					status: 503,
					headers: { "content-type": "application/json", "retry-after-ms": "1" },
				});
			},
		});
		const error = await judge.judge(request as unknown as JudgmentRequest).then(
			() => undefined,
			(err: unknown) => err,
		);
		const message = error instanceof Error ? error.message : String(error);
		return [sends, AIError.isCyberPolicyRefusal(error), message.includes(NOTE)];
	}

	const judgmentRows: [string, object, [number, boolean, boolean]][] = [
		[
			"a server error beside a request copy that names the refusal code",
			{ error: SERVER, request: ECHO },
			[3, false, false],
		],
		["a server error beside a request copy (control)", { error: SERVER, request: NO_ECHO }, [3, false, false]],
		["a refusal relayed past the decode bound", relayed({ error: REFUSED }, 5), [1, false, true]],
		["a refusal relayed within the decode bound (control)", relayed({ error: REFUSED }, 1), [1, true, false]],
	];

	it.each(judgmentRows)("a native judgment reads %s", async (_label, body, expected) => {
		expect(await judged(body)).toEqual(expected);
	});

	interface CodexReading {
		retryable: boolean;
		refusal: boolean;
		noted: boolean;
		resent: boolean;
	}

	/** What a caller reads from the error the Codex provider builds from a failure frame. */
	function codexReading(frame: Record<string, unknown>): CodexReading {
		const error = createCodexProviderStreamError(frame);
		return {
			retryable: error.retryable,
			refusal: AIError.isCyberPolicyRefusal(error),
			noted: error.message.includes(NOTE),
			resent: AIError.isProviderRetryableError(error) || AIError.retriable(AIError.classify(error)),
		};
	}

	const OUTPUT_ECHO = (text: string) => ({
		type: "response.failed",
		response: { id: "resp_1", output: [{ type: "message", content: [{ type: "output_text", text }] }] },
	});
	const codexRows: [string, Record<string, unknown>, CodexReading][] = [
		[
			"a refusal relayed past the decode bound",
			failedFrame(relayed({ error: REFUSED }, 5).error),
			{ retryable: false, refusal: false, noted: true, resent: false },
		],
		[
			"a server error relayed within the decode bound (control)",
			failedFrame(relayed({ error: SERVER }, 1).error),
			{ retryable: true, refusal: false, noted: false, resent: true },
		],
		[
			"a frame with no code, status or message whose partial output names the refusal code",
			OUTPUT_ECHO("Explain code=cyber_policy"),
			{ retryable: false, refusal: false, noted: false, resent: false },
		],
		[
			"a frame with no code, status or message whose partial output names none (control)",
			OUTPUT_ECHO("Explain the code"),
			{ retryable: false, refusal: false, noted: false, resent: false },
		],
	];

	it.each(codexRows)("the Codex provider's error for %s", (_label, frame, expected) => {
		expect(codexReading(frame)).toEqual(expected);
	});

	it("ends a Codex stream on a relay past the decode bound after one request, naming it unknown", async () => {
		const frame = failedFrame(relayed({ error: REFUSED }, 5).error);
		const body = `data: ${JSON.stringify(frame)}\n\n`;
		const headers = { "content-type": "text/event-stream" };
		const { requests, fetch } = codexFetch(() => new Response(body, { status: 200, headers }));
		const model = createCodexModel("gpt-6-sol", { preferWebsockets: false });
		const message = await streamOpenAICodexResponses(model, context, {
			apiKey: codexToken("acct-unknown-outcome"),
			fetch,
		}).result();
		expect([requests(), message.stopReason, message.errorMessage?.includes(NOTE)]).toEqual([1, "error", true]);
	});

	interface CodexHttpReading {
		requests: number;
		noted: boolean;
		refusal: boolean;
		echoed: boolean;
		retriable: boolean;
	}

	/** The Codex turn against an endpoint that answers every request with `body` at HTTP 503, and what it reads. */
	async function codexHttpTurn(account: string, body: object): Promise<CodexHttpReading> {
		let requests = 0;
		const fetch = (async (input: string | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			if (!url.endsWith("/responses")) return new Response("not found", { status: 404 });
			requests++;
			return new Response(JSON.stringify(body), {
				status: 503,
				headers: { "content-type": "application/json", "retry-after-ms": "1" },
			});
		}) as FetchImpl;
		const model = createCodexModel("gpt-6-sol", { preferWebsockets: false });
		const message = await streamOpenAICodexResponses(model, context, { apiKey: codexToken(account), fetch }).result();
		return {
			requests,
			noted: message.errorMessage?.includes(NOTE) ?? false,
			refusal: AIError.isCyberPolicyRefusal(message),
			echoed: message.errorMessage?.includes(ECHO.input) ?? false,
			retriable: AIError.retriable(AIError.classifyMessage(message)),
		};
	}

	/** The transport's own budget of sends, and a turn the session may send again. */
	const SENT_SIX: CodexHttpReading = { requests: 6, noted: false, refusal: false, echoed: false, retriable: true };
	const codexHttpRows: [string, object, CodexHttpReading][] = [
		[
			"a server error nested past the depth bound",
			nested(32),
			{ ...SENT_SIX, requests: 1, noted: true, retriable: false },
		],
		["a server error nested within the depth bound (control)", nested(31), SENT_SIX],
		[
			"a server error with no message beside a request copy that names the refusal code",
			{ error: { code: "server_error" }, request: ECHO },
			SENT_SIX,
		],
		[
			"a server error with no message beside a request copy (control)",
			{ error: { code: "server_error" }, request: NO_ECHO },
			SENT_SIX,
		],
	];

	it.each(codexHttpRows)("the Codex HTTP route answered at 503 with %s", async (label, body, expected) => {
		expect(await codexHttpTurn(`acct-http-${label}`, body)).toEqual(expected);
	});

	const codexErrorRows: [string, object][] = [
		["a request copy that names the refusal code", ECHO],
		["a request copy (control)", NO_ECHO],
	];

	it.each(codexErrorRows)("a Codex HTTP error for a server error with no message beside %s", async (_label, copy) => {
		const response = new Response(JSON.stringify({ error: { code: "server_error" }, request: copy }), {
			status: 503,
		});
		const error = new CodexApiError(await parseCodexError(response));
		expect([AIError.isCyberPolicyRefusal(error), error.message.includes(ECHO.input)]).toEqual([false, false]);
	});

	interface MediaReading {
		refusal: boolean;
		echoed: boolean;
		noted: boolean;
	}

	const speechModel = buildModel({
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

	/** The error an image or speech client raises for the body `text` at HTTP 503. */
	async function mediaError(surface: "image" | "speech", text: string): Promise<unknown> {
		if (surface === "image") {
			return imageResponseError("openai/gpt-image-1", new Response(null, { status: 503 }), text);
		}
		const headers = { "content-type": "application/json" };
		return postSpeechRequest(speechModel, "/audio/speech", { input: "say it" }, "mp3", {
			apiKey: "k",
			fetch: async () => new Response(text, { status: 503, headers }),
		}).catch((caught: unknown) => caught);
	}

	/** What a caller reads from the error an image or speech client raises for `body` at HTTP 503. */
	async function mediaReading(surface: "image" | "speech", body: object): Promise<MediaReading> {
		const error = await mediaError(surface, JSON.stringify(body));
		const message = error instanceof Error ? error.message : String(error);
		return {
			refusal: AIError.isCyberPolicyRefusal(error),
			echoed: message.includes(ECHO.input),
			noted: message.includes(NOTE),
		};
	}

	const CLEAN: MediaReading = { refusal: false, echoed: false, noted: false };
	const mediaRows: [string, "image" | "speech", object, MediaReading][] = [];
	for (const surface of ["image", "speech"] as const) {
		mediaRows.push(
			[
				`${surface}: a server error with no message beside a request copy that names the refusal code`,
				surface,
				{ error: { code: "server_error" }, request: ECHO },
				CLEAN,
			],
			[
				`${surface}: a server error with no message beside a request copy (control)`,
				surface,
				{ error: { code: "server_error" }, request: NO_ECHO },
				CLEAN,
			],
			[`${surface}: a server error nested past the depth bound`, surface, nested(32), { ...CLEAN, noted: true }],
			[`${surface}: a server error nested within the depth bound (control)`, surface, nested(31), CLEAN],
		);
	}

	it.each(mediaRows)("a media error reads %s", async (_label, surface, body, expected) => {
		expect(await mediaReading(surface, body)).toEqual(expected);
	});

	const inBandRows: [string, number, { noted: boolean; resent: boolean }][] = [
		["a server error relayed past the decode bound", 5, { noted: true, resent: false }],
		["a server error relayed within the decode bound (control)", 1, { noted: false, resent: true }],
	];

	it.each(inBandRows)("an in-band failure frame with %s", (_label, times, expected) => {
		const frame = { error: { ...relayed({ error: SERVER }, times).error, status: 503 } };
		const error = AIError.createInBandProviderError(frame);
		expect({
			noted: error?.message.includes(NOTE),
			resent: AIError.retriable(AIError.classify(error)),
		}).toEqual(expected);
	});
});
