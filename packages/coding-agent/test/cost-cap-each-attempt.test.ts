/**
 * pi-ai's `guardedRequestUrl` reads the model-call guards before every attempt of a `fetchWithRetry` loop, the first
 * and each retry after its backoff. Each caller that hands it straight to that loop has a table here: Ollama
 * `/api/chat`, Bedrock, Codex `/responses` over HTTP, Gemini CLI on Antigravity's two endpoints, the shared
 * OpenAI-compatible SSE post (`postOpenAIStream`), and Mnemopi's remote completion and embedding.
 *
 * Every request is answered 503 with an immediate retry. For each attempt n the call can make, the cost cap is crossed
 * while the answer to attempt n - 1 comes back (before the call, for n = 0): n requests went out, and the call ends
 * on the cap's refusal. Each table's control crosses no cap and counts the requests, so the table is exactly as wide
 * as the attempts the call makes.
 *
 * Web search on Gemini (`searchGemini`) hands `ticketedRequestUrl` to that loop: before each attempt it checks the
 * ticket and reads the guards through `guardedRequestUrl`, and the send point's fetch (`ticketedFetch`) reads them
 * again in the step that sends. Its tables, on Cloud Code Assist (OAuth) and on the developer API (an API key), also
 * read how the call ended: the refusal is held, it is read once (in a session, reported once), and no backoff retry
 * follows it.
 *
 * A redirect is a request too. Native fetch follows an HTTP 307 or 308 inside one call, replaying the POST with no read
 * of the guards, so `fetchWithRetry` follows a guarded URL's redirects itself and reads the URL again before each hop.
 * The redirect tables run every caller above against native fetch and a local server that answers the first request
 * with a 307 or 308: with the cap crossed while the redirect comes back, only that request went out and the call ends
 * on the cap's refusal; with no cap crossed, the redirect is followed with the same POST and the target answers.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { addModelCallGuard } from "@oh-my-pi/pi-ai/model-call-guard";
import { streamBedrock } from "@oh-my-pi/pi-ai/providers/amazon-bedrock";
import { streamGoogleGeminiCli } from "@oh-my-pi/pi-ai/providers/google-gemini-cli";
import { streamOllama } from "@oh-my-pi/pi-ai/providers/ollama";
import { streamOpenAICodexResponses } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { toProviderContext } from "@oh-my-pi/pi-ai/stream";
import type { Api, AssistantMessage, Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { postOpenAIStream } from "@oh-my-pi/pi-ai/utils/openai-http";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { searchGemini } from "@oh-my-pi/pi-coding-agent/web/search/providers/gemini";
import { embed } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { callRemoteLlm } from "@oh-my-pi/pi-mnemopi/core/local-llm";
import { Mnemopi } from "@oh-my-pi/pi-mnemopi/core/memory";
import { withMnemopiRuntimeOptions } from "@oh-my-pi/pi-mnemopi/core/runtime-options";
import * as piUtils from "@oh-my-pi/pi-utils";
import { logger, TempDir } from "@oh-my-pi/pi-utils";

const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 1 }] };

/** A 503 every caller retries at once. */
function unavailable(): Response {
	return new Response(JSON.stringify({ error: { message: "upstream unavailable" } }), {
		status: 503,
		headers: { "content-type": "application/json", "retry-after-ms": "1", "retry-after": "0" },
	});
}

function testModel(api: Api, provider: string, id: string, baseUrl: string, extra: Record<string, unknown> = {}) {
	return buildModel({
		id,
		name: id,
		api,
		provider,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8192,
		...extra,
	} as Parameters<typeof buildModel>[0]) as Model<Api>;
}

function codexToken(accountId: string): string {
	const payload = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
		"utf8",
	).toBase64();
	return `aaa.${payload}.bbb`;
}

/** How a call ended: the text of the failure that ended it, if any. */
type Ending = string | undefined;

function replyEnding(reply: AssistantMessage): Ending {
	return reply.stopReason === "error" ? reply.errorMessage : undefined;
}

function thrownEnding(error: unknown): Ending {
	return error instanceof Error ? error.message : String(error);
}

const tempDirs: TempDir[] = [];
const memories: Mnemopi[] = [];
const servers: Bun.Server<undefined>[] = [];

function memoryWith(options: ConstructorParameters<typeof Mnemopi>[0]): Mnemopi {
	const tempDir = TempDir.createSync("@pi-cost-cap-each-attempt-");
	tempDirs.push(tempDir);
	const memory = new Mnemopi({ ...options, dbPath: tempDir.join("mnemopi.db"), reconcile: false });
	memories.push(memory);
	return memory;
}

/**
 * A caller of `guardedRequestUrl`: `attempts` is how many requests the call makes when every one is answered 503, and
 * `run` makes the call with `fetch` as the wire, answering how it ended.
 */
interface Caller {
	name: string;
	attempts: number;
	run(fetch: FetchImpl): Promise<Ending>;
}

const GEMINI_DAILY = "https://daily-cloudcode-pa.googleapis.com";

const CALLERS: Caller[] = [
	{
		name: "Ollama /api/chat (streamOllama)",
		attempts: 5,
		run: fetch => {
			const model = testModel(
				"ollama-chat",
				"ollama-cloud",
				"gpt-oss:120b",
				"https://ollama.com",
			) as Model<"ollama-chat">;
			return streamOllama(model, toProviderContext(context, model), {
				apiKey: "not-a-secret",
				fetch,
				providerRetryWait: async () => {},
			})
				.result()
				.then(replyEnding);
		},
	},
	{
		name: "Bedrock (streamBedrock)",
		attempts: 5,
		run: fetch => {
			const model = testModel(
				"bedrock-converse-stream",
				"amazon-bedrock",
				"openai.gpt-oss-120b-1:0",
				"https://bedrock-runtime.us-east-1.amazonaws.com",
			) as Model<"bedrock-converse-stream">;
			return streamBedrock(model, toProviderContext(context, model), {
				bearerToken: "test-token",
				fetch,
				maxTokens: 16,
			})
				.result()
				.then(replyEnding);
		},
	},
	{
		name: "Codex /responses over HTTP (streamOpenAICodexResponses)",
		attempts: 6,
		run: fetch => {
			const model = testModel("openai-codex-responses", "openai-codex", "gpt-6-sol", "https://api.openai.com/v1", {
				reasoning: true,
				preferWebsockets: false,
			}) as Model<"openai-codex-responses">;
			return streamOpenAICodexResponses(model, toProviderContext(context, model), {
				apiKey: codexToken("acct-each-attempt"),
				fetch,
			})
				.result()
				.then(replyEnding);
		},
	},
	{
		name: "Gemini CLI on Antigravity's daily and sandbox endpoints (streamGoogleGeminiCli)",
		attempts: 5,
		run: fetch => {
			const model = testModel(
				"google-gemini-cli",
				"google-antigravity",
				"gpt-oss-120b-medium",
				GEMINI_DAILY,
			) as Model<"google-gemini-cli">;
			return streamGoogleGeminiCli(model, toProviderContext(context, model), {
				apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
				antigravityEndpointMode: "auto",
				fetch,
			})
				.result()
				.then(replyEnding);
		},
	},
	{
		name: "the shared OpenAI-compatible SSE post (postOpenAIStream)",
		attempts: 6,
		run: fetch =>
			postOpenAIStream({
				url: "https://gateway.local/v1/chat/completions",
				model: testModel("openai-completions", "openai", "gpt-each-attempt", "https://gateway.local/v1"),
				headers: {},
				body: {},
				signal: new AbortController().signal,
				fetch,
			}).then(() => undefined, thrownEnding),
	},
	{
		name: "Mnemopi's remote completion (callRemoteLlm)",
		attempts: 5,
		run: async fetch => {
			const memory = memoryWith({
				llm: { baseUrl: "http://remote.test/v1", apiKey: "sk-test", model: "openai/gpt-4o-mini" },
			});
			let ending: Ending;
			await withMnemopiRuntimeOptions(memory.runtimeOptions, () =>
				callRemoteLlm("summarize", 0.3, {
					fetch,
					onError: error => {
						ending = thrownEnding(error);
					},
				}),
			);
			return ending;
		},
	},
	{
		name: "Mnemopi's remote embedding (embed)",
		attempts: 3,
		run: async fetch => {
			// The embedding sends through the global fetch: a local server stands in for the endpoint. It forwards each
			// request as it came and hands a redirect back as it is, so the sender decides whether to follow it.
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch: async request =>
					fetch(request.url, {
						method: request.method,
						body: request.method === "GET" || request.method === "HEAD" ? undefined : await request.text(),
						redirect: "manual",
					}),
			});
			servers.push(server);
			const memory = memoryWith({
				embeddings: { model: "openai/text-embedding-3-small", apiUrl: server.url.href, apiKey: "sk-test" },
			});
			// A failure is logged as "request failed"; an HTTP rejection as "request rejected" with its body, at debug or
			// (with Mnemopi's debug log on) at warn.
			const failures: string[] = [];
			for (const level of ["debug", "warn"] as const) {
				const log = logger[level].bind(logger);
				vi.spyOn(logger, level).mockImplementation((message, fields) => {
					if (message === "mnemopi embedding request failed") failures.push(String(fields?.error));
					if (message === "mnemopi embedding request rejected") failures.push(String(fields?.body));
					return log(message, fields);
				});
			}
			await withMnemopiRuntimeOptions(memory.runtimeOptions, () => embed(["one memory"]));
			return failures.at(-1);
		},
	},
];

let removeGuard: (() => void) | undefined;
const savedVersion = process.env.PI_AI_ANTIGRAVITY_VERSION;

beforeEach(() => {
	vi.spyOn(piUtils, "getInstallId").mockReturnValue("00000000-0000-4000-8000-000000000001");
	// Endpoint failover only: the pinned client version keeps the manifest lookup off the injected fetch.
	process.env.PI_AI_ANTIGRAVITY_VERSION = "2.19.1";
});

afterEach(() => {
	removeGuard?.();
	removeGuard = undefined;
	vi.restoreAllMocks();
	if (savedVersion === undefined) delete process.env.PI_AI_ANTIGRAVITY_VERSION;
	else process.env.PI_AI_ANTIGRAVITY_VERSION = savedVersion;
	for (const memory of memories.splice(0)) memory.close();
	for (const server of servers.splice(0)) server.stop(true);
	for (const tempDir of tempDirs.splice(0)) tempDir.removeSync();
});

/**
 * Runs `caller` against a cost cap (`session.maxCost` 1) that its guard reads, every request answered 503; with
 * `crossAfter`, the cap is crossed while the answer to that many requests comes back. Answers how many requests went
 * out, whether the call ended on the cap's refusal, and that refusal's text.
 */
async function runCapped(caller: Caller, crossAfter: number | undefined) {
	const settings = Settings.isolated({ "session.maxCost": 1 });
	const gate = new CostGate(settings, 0, () => {});
	removeGuard = addModelCallGuard({ refuse: () => gate.check()?.message });
	let requests = 0;
	const fetch: FetchImpl = async () => {
		requests++;
		if (requests === crossAfter) gate.record(2);
		return unavailable();
	};
	if (crossAfter === 0) gate.record(2);
	const ending = await caller.run(fetch);
	const cap = gate.check()?.message;
	return { requests, refusedByCap: cap !== undefined && ending?.includes(cap) === true, ending };
}

describe.each(CALLERS.map(caller => [caller.name, caller] as const))("%s", (_name, caller) => {
	it(`control: with the cap never crossed, the call makes ${caller.attempts} requests`, async () => {
		const { requests, refusedByCap } = await runCapped(caller, undefined);
		expect({ requests, refusedByCap }).toEqual({ requests: caller.attempts, refusedByCap: false });
	});

	it.each(Array.from({ length: caller.attempts }, (_, attempt) => attempt))(
		"the cap crossed before attempt %i refuses that attempt: only the earlier requests went out",
		async attempt => {
			const { requests, refusedByCap, ending } = await runCapped(caller, attempt);
			expect({ requests, refusedByCap, ending }).toEqual({
				requests: attempt,
				refusedByCap: true,
				ending: expect.any(String),
			});
		},
	);
});

/** A web search on Gemini, with the credential its route reads. */
interface GeminiSearch {
	name: string;
	model: Model<Api>;
	authorize(storage: AuthStorage): void;
}

/** `MAX_RETRIES + 1` in `gemini.ts`: each table's control counts them. */
const GEMINI_SEARCH_ATTEMPTS = 4;

const GEMINI_SEARCHES: GeminiSearch[] = [
	{
		name: "Gemini web search on Cloud Code Assist (callGeminiSearch, OAuth)",
		model: testModel(
			"google-gemini-cli",
			"google-gemini-cli",
			"gemini-2.5-flash",
			"https://cloudcode-pa.googleapis.com",
		),
		authorize: storage => {
			vi.spyOn(storage.oauth, "access").mockResolvedValue({
				accessToken: "test-access-token",
				projectId: "test-project",
			});
			vi.spyOn(storage.credentials, "hasOAuth").mockReturnValue(true);
		},
	},
	{
		name: "Gemini web search on the developer API (callGeminiDeveloperSearch, API key)",
		model: testModel(
			"google-generative-ai",
			"google",
			"gemini-2.5-flash",
			"https://generativelanguage.googleapis.com/v1beta",
		),
		authorize: storage => storage.keys.setRuntime("google", "test-gemini-api-key"),
	},
];

/**
 * Runs `search` as {@link runCapped} runs a caller, every request answered 503. Answers how many requests went out,
 * whether the search ended on the cap's refusal, whether that refusal is held, and how many reads of the guards refused
 * (each one a report of the cap in a session).
 */
async function searchCapped(search: GeminiSearch, crossAfter: number | undefined) {
	const settings = Settings.isolated({ "session.maxCost": 1 });
	const gate = new CostGate(settings, 0, () => {});
	let refusals = 0;
	removeGuard = addModelCallGuard({
		refuse: () => {
			const reason = gate.check()?.message;
			if (reason !== undefined) refusals++;
			return reason;
		},
	});
	let requests = 0;
	const fetch: FetchImpl = async () => {
		requests++;
		if (requests === crossAfter) gate.record(2);
		return unavailable();
	};
	if (crossAfter === 0) gate.record(2);
	const authStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	search.authorize(authStorage);
	try {
		const failure = await searchGemini({
			query: "latest Bun version",
			authStorage,
			model: search.model,
			modelRegistry: new ModelRegistry(authStorage),
			fetch,
		}).then(
			() => undefined,
			(error: unknown) => error,
		);
		const cap = gate.check()?.message;
		return {
			requests,
			refusedByCap: cap !== undefined && failure instanceof Error && failure.message.includes(cap),
			held: AIError.isHeldModelCall(failure),
			refusals,
		};
	} finally {
		authStorage.close();
	}
}

describe.each(GEMINI_SEARCHES.map(search => [search.name, search] as const))("%s", (_name, search) => {
	it(`control: with the cap never crossed, the search makes ${GEMINI_SEARCH_ATTEMPTS} requests`, async () => {
		expect(await searchCapped(search, undefined)).toEqual({
			requests: GEMINI_SEARCH_ATTEMPTS,
			refusedByCap: false,
			held: false,
			refusals: 0,
		});
	});

	it.each(Array.from({ length: GEMINI_SEARCH_ATTEMPTS }, (_, attempt) => attempt))(
		"the cap crossed before attempt %i refuses that attempt once, held: only the earlier requests went out",
		async attempt => {
			expect(await searchCapped(search, attempt)).toEqual({
				requests: attempt,
				refusedByCap: true,
				held: true,
				refusals: 1,
			});
		},
	);
});

/** A Gemini web search as a {@link Caller}, with the credential its route reads. */
function geminiSearchCaller(search: GeminiSearch): Caller {
	return {
		name: search.name,
		attempts: GEMINI_SEARCH_ATTEMPTS,
		run: async fetch => {
			const authStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
			search.authorize(authStorage);
			try {
				return await searchGemini({
					query: "latest Bun version",
					authStorage,
					model: search.model,
					modelRegistry: new ModelRegistry(authStorage),
					fetch,
				}).then(() => undefined, thrownEnding);
			} finally {
				authStorage.close();
			}
		},
	};
}

/** What the redirect target answers: a call that followed the redirect ends on it. */
const REDIRECT_TARGET_ANSWER = "answer from the redirect target";

/**
 * Runs `caller` against a cost cap (`session.maxCost` 1) that its guard reads, with native fetch as the wire: a local
 * server answers the first request with an HTTP `status` redirect to `/redirected/inference`, and each later one with
 * a 400 that names {@link REDIRECT_TARGET_ANSWER}. With `crossCap`, the cap is crossed while the redirect comes back.
 * Answers the requests on the wire, whether the call ended on the cap's refusal, and whether it ended on the answer.
 */
async function runRedirected(caller: Caller, status: 307 | 308, crossCap: boolean) {
	const gate = new CostGate(Settings.isolated({ "session.maxCost": 1 }), 0, () => {});
	removeGuard = addModelCallGuard({ refuse: () => gate.check()?.message });
	const wire: Array<{ path: string; method: string; body: string }> = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			wire.push({ path: new URL(request.url).pathname, method: request.method, body: await request.text() });
			if (wire.length > 1) return Response.json({ error: { message: REDIRECT_TARGET_ANSWER } }, { status: 400 });
			if (crossCap) gate.record(2);
			return new Response(null, { status, headers: { location: "/redirected/inference" } });
		},
	});
	servers.push(server);
	// Each request goes to the server with its own path and init: native fetch follows a redirect unless the init
	// asks for another mode. Every caller sends a URL and an init; a `Request` would carry its own, so it fails here.
	const fetch: FetchImpl = (input, init) => {
		if (input instanceof Request) throw new Error("the redirect wire takes a URL and an init, not a Request");
		const url = new URL(String(input));
		return globalThis.fetch(new URL(`${url.pathname}${url.search}`, server.url), init);
	};
	const ending = await caller.run(fetch);
	const cap = gate.check()?.message;
	return {
		wire,
		refusedByCap: cap !== undefined && ending?.includes(cap) === true,
		answered: ending?.includes(REDIRECT_TARGET_ANSWER) === true,
	};
}

const REDIRECTED_CALLERS: Caller[] = [...CALLERS, ...GEMINI_SEARCHES.map(geminiSearchCaller)];

describe.each(REDIRECTED_CALLERS.map(caller => [caller.name, caller] as const))("%s, redirected", (_name, caller) => {
	it.each([307, 308] as const)(
		"control: with the cap never crossed, an HTTP %i is followed with the same POST and the target answers",
		async status => {
			const { wire, refusedByCap, answered } = await runRedirected(caller, status, false);
			expect({
				paths: wire.map(request => request.path),
				methods: wire.map(request => request.method),
				sameBody: wire.length === 2 && wire[0].body !== "" && wire[1].body === wire[0].body,
				refusedByCap,
				answered,
			}).toEqual({
				paths: [expect.any(String), "/redirected/inference"],
				methods: ["POST", "POST"],
				sameBody: true,
				refusedByCap: false,
				answered: true,
			});
		},
	);

	it.each([307, 308] as const)(
		"the cap crossed while an HTTP %i comes back refuses its hop: only the first request went out",
		async status => {
			const { wire, refusedByCap } = await runRedirected(caller, status, true);
			expect({ requests: wire.length, refusedByCap }).toEqual({ requests: 1, refusedByCap: true });
		},
	);
});
