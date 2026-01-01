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
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { addModelCallGuard } from "@oh-my-pi/pi-ai/model-call-guard";
import { streamBedrock } from "@oh-my-pi/pi-ai/providers/amazon-bedrock";
import { streamGoogleGeminiCli } from "@oh-my-pi/pi-ai/providers/google-gemini-cli";
import { streamOllama } from "@oh-my-pi/pi-ai/providers/ollama";
import { streamOpenAICodexResponses } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import type { Api, AssistantMessage, Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { postOpenAIStream } from "@oh-my-pi/pi-ai/utils/openai-http";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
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
		run: fetch =>
			streamOllama(
				testModel("ollama-chat", "ollama-cloud", "gpt-oss:120b", "https://ollama.com") as Model<"ollama-chat">,
				context,
				{ apiKey: "not-a-secret", fetch, providerRetryWait: async () => {} },
			)
				.result()
				.then(replyEnding),
	},
	{
		name: "Bedrock (streamBedrock)",
		attempts: 5,
		run: fetch =>
			streamBedrock(
				testModel(
					"bedrock-converse-stream",
					"amazon-bedrock",
					"openai.gpt-oss-120b-1:0",
					"https://bedrock-runtime.us-east-1.amazonaws.com",
				) as Model<"bedrock-converse-stream">,
				context,
				{ bearerToken: "test-token", fetch, maxTokens: 16 },
			)
				.result()
				.then(replyEnding),
	},
	{
		name: "Codex /responses over HTTP (streamOpenAICodexResponses)",
		attempts: 6,
		run: fetch =>
			streamOpenAICodexResponses(
				testModel("openai-codex-responses", "openai-codex", "gpt-6-sol", "https://api.openai.com/v1", {
					reasoning: true,
					preferWebsockets: false,
				}) as Model<"openai-codex-responses">,
				context,
				{ apiKey: codexToken("acct-each-attempt"), fetch },
			)
				.result()
				.then(replyEnding),
	},
	{
		name: "Gemini CLI on Antigravity's daily and sandbox endpoints (streamGoogleGeminiCli)",
		attempts: 5,
		run: fetch =>
			streamGoogleGeminiCli(
				testModel(
					"google-gemini-cli",
					"google-antigravity",
					"gpt-oss-120b-medium",
					GEMINI_DAILY,
				) as Model<"google-gemini-cli">,
				context,
				{
					apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
					antigravityEndpointMode: "auto",
					fetch,
				},
			)
				.result()
				.then(replyEnding),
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
			// The embedding sends through the global fetch: a local server stands in for the endpoint.
			const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => fetch(request.url, {}) });
			servers.push(server);
			const memory = memoryWith({
				embeddings: { model: "openai/text-embedding-3-small", apiUrl: server.url.href, apiKey: "sk-test" },
			});
			const failures: string[] = [];
			const debug = logger.debug.bind(logger);
			vi.spyOn(logger, "debug").mockImplementation((message, fields) => {
				if (message === "mnemopi embedding request failed") failures.push(String(fields?.error));
				return debug(message, fields);
			});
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
