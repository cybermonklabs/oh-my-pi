import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getGroundedSearchProvider } from "@oh-my-pi/pi-coding-agent/web/search/provider";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import { searchOpenAIResponses } from "@oh-my-pi/pi-coding-agent/web/search/providers/openai";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const API_KEY = "selected-openai-api-key";
const storages: Array<{ close(): void }> = [];

afterEach(() => {
	for (const storage of storages.splice(0)) storage.close();
	resetSettingsForTest();
});

interface ModelOptions {
	provider?: string;
	requestModelId?: string;
	reasoningMode?: "pro";
	compat?: { supportsNamedToolChoice: boolean };
	baseUrl?: string;
}

/** Search params over a selected OpenAI Responses model, sent through the provider's own fetch. */
function selectedModelParams(modelOptions: ModelOptions = {}): SearchParams {
	const authStorage = createInMemoryAuthStorage();
	storages.push(authStorage);
	authStorage.keys.setRuntime(modelOptions.provider ?? "openai", API_KEY);
	const modelRegistry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
	const model = buildModel({
		id: "gpt-5.6-luna",
		name: "Selected OpenAI API model",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://openai-grounding.example.test/v1/",
		headers: { "X-Selected-Route": "catalog-model" },
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
		...modelOptions,
	});
	return {
		query: "Bun latest release",
		systemPrompt: "Use hosted web search and cite sources.",
		authStorage,
		modelRegistry,
		model,
	};
}

/** Search params over a selected OpenAI Responses model whose fetch answers `body` and records requests. */
function setup(body: unknown | (() => Response), modelOptions: ModelOptions = {}) {
	const seen: { url?: string; headers?: Headers; body?: Record<string, unknown> } = {};
	const fetch: FetchImpl = async (input, init) => {
		seen.url = String(input);
		seen.headers = new Headers(init?.headers);
		seen.body = JSON.parse(String(init?.body));
		return typeof body === "function" ? (body as () => Response)() : Response.json(body);
	};
	const params: SearchParams = { ...selectedModelParams(modelOptions), fetch };
	return { params, seen };
}

const searchCall = (action: Record<string, unknown>) => ({ type: "web_search_call", status: "completed", action });
const answer = (text: string, annotations?: unknown[]) => ({
	type: "message",
	content: [{ type: "output_text", text, annotations }],
});

describe("OpenAI API-billed Responses web search", () => {
	it("dispatches OpenAI grounding through the selected model and maps search sources, citations, and usage", async () => {
		const query = '"Responses web search" -legacy site:docs.openai.com after:2026-01-01';
		const docs = { url: "https://docs.openai.com/search", title: "OpenAI Search Docs" };
		const { params, seen } = setup({
			id: "resp-openai-search-1",
			model: "gpt-5.6-luna",
			output: [
				searchCall({ type: "search", query, sources: [{ type: "url", ...docs }] }),
				answer("Bun v1.2 launched.", [{ type: "url_citation", ...docs, start_index: 0, end_index: 18 }]),
			],
			usage: { input_tokens: 120, output_tokens: 35, total_tokens: 155 },
		});
		const provider = await getGroundedSearchProvider("openai");
		const result = await provider.search({
			...params,
			query: 'site:docs.openai.com "Responses web search" -legacy after:2026-01-01',
		});

		expect(seen.url).toBe("https://openai-grounding.example.test/v1/responses");
		expect(seen.headers?.get("authorization")).toBe(`Bearer ${API_KEY}`);
		expect(seen.headers?.get("x-selected-route")).toBe("catalog-model");
		expect(seen.body).toMatchObject({
			model: "gpt-5.6-luna",
			instructions: "Use hosted web search and cite sources.",
			input: query,
			tools: [{ type: "web_search", filters: { allowed_domains: ["docs.openai.com"] } }],
			tool_choice: { type: "web_search" },
			include: ["web_search_call.action.sources"],
			store: false,
		});
		expect(result).toMatchObject({
			provider: "openai",
			answer: "Bun v1.2 launched.",
			sources: [{ ...docs, snippet: "Bun v1.2 launched." }],
			citations: [{ ...docs, citedText: "Bun v1.2 launched." }],
			searchQueries: [query],
			usage: { inputTokens: 120, outputTokens: 35, totalTokens: 155, searchRequests: 1 },
			model: "gpt-5.6-luna",
			requestId: "resp-openai-search-1",
			authMode: "api_key",
		});
	});

	it("sends a string tool_choice to hosts that reject named tool choices", async () => {
		const source = { url: "https://search.example.test/string-only", title: "String-only result" };
		const { params, seen } = setup(
			{
				output: [
					searchCall({ type: "search", query: "lookup", sources: [{ type: "url", ...source }] }),
					answer("Found it."),
				],
			},
			{ compat: { supportsNamedToolChoice: false } },
		);
		const result = await searchOpenAIResponses(params);
		expect(seen.body).toMatchObject({ tools: [{ type: "web_search" }], tool_choice: "required" });
		expect(result).toMatchObject({ answer: "Found it.", sources: [source], usage: { searchRequests: 1 } });
	});

	it.each([
		{ live: true, tool: { type: "web_search" } },
		{ live: false, tool: { type: "web_search", external_web_access: false } },
	])("sends $tool for providers.openaiExternalWebAccess=$live", async ({ live, tool }) => {
		await Settings.init({ inMemory: true, overrides: { "providers.openaiExternalWebAccess": live } });
		const { params, seen } = setup({
			output: [searchCall({ type: "search", query: "lookup" }), answer("Found it.")],
		});
		await searchOpenAIResponses(params);
		expect(seen.body?.tools).toEqual([tool]);
	});

	it("labels a LiteLLM search with the conversation session header", async () => {
		const { params, seen } = setup(
			{ output: [searchCall({ type: "search", query: "Bun latest release" }), answer("Found it.")] },
			{ provider: "litellm" },
		);
		await searchOpenAIResponses({ ...params, sessionId: "session-1" });
		expect(seen.headers?.get("x-litellm-session-id")).toBe("session-1");
	});

	it("counts search actions without counting page actions", async () => {
		const url = "https://search.example.test/result";
		const { params } = setup({
			output: [
				searchCall({ type: "search", query: "mixed", sources: [{ type: "url", url, title: "Search result" }] }),
				searchCall({ type: "open_page", url }),
				searchCall({ type: "find_in_page", url, pattern: "result" }),
				answer("The page contains the result."),
			],
		});
		expect(await searchOpenAIResponses(params)).toMatchObject({
			answer: "The page contains the result.",
			sources: [{ url, title: "Search result" }],
			usage: { searchRequests: 1 },
		});
	});

	it("uses the upstream wire id and sends the role's reasoning effort alongside the Pro mode", async () => {
		const { params, seen } = setup(
			{
				output: [
					searchCall({ query: "grounded model", sources: [{ url: "https://source.test", title: "Source" }] }),
					answer("Alias answer."),
				],
			},
			{ requestModelId: "gpt-5.6-pro", reasoningMode: "pro" },
		);
		await searchOpenAIResponses({ ...params, thinkingLevel: ThinkingLevel.High });
		expect(seen.body).toMatchObject({
			model: "gpt-5.6-pro",
			reasoning: { effort: "high", mode: "pro" },
			store: false,
		});
	});

	it("hard-caps sources while keeping annotated answer URLs ahead of consulted sources", async () => {
		const cited = { url: "https://cited.example.test/11", title: "Answer citation" };
		const consulted = Array.from({ length: 10 }, (_, i) => ({
			url: `https://results.example.test/${i + 1}`,
			title: `Result ${i + 1}`,
		}));
		const { params } = setup({
			output: [
				{ type: "web_search_call", action: { query: "source cap", sources: consulted } },
				answer("The answer cites a source beyond the cap.", [{ type: "url_citation", ...cited }]),
			],
		});
		const result = await searchOpenAIResponses({ ...params, numSearchResults: 10 });
		expect(result.sources).toHaveLength(10);
		expect(result.sources[0]).toMatchObject(cited);
		expect(result.sources.some(source => source.url === "https://results.example.test/10")).toBe(false);
		expect(result.citations).toHaveLength(10);
		expect(result.citations).toContainEqual(cited);
	});

	it.each([
		{ output: [answer("An unsupported answer.")], message: "no web_search_call" },
		{ output: [{ type: "web_search_call", action: { query: "no results" } }], message: "no answer or sources" },
	])("rejects a response with $message", async ({ output, message }) => {
		const { params } = setup({ output });
		await expect(searchOpenAIResponses(params)).rejects.toMatchObject({
			provider: "openai",
			status: 502,
			message: expect.stringContaining(message),
		});
	});

	it.each([
		{
			status: 400,
			message: "OpenAI Responses API rejected the request (400)",
			body: `API key ${API_KEY} was rejected`,
		},
		{ status: 401, message: "OpenAI API key was rejected (401)", body: `API key ${API_KEY} was rejected` },
		{ status: 429, message: "OpenAI API rate limit reached (429)", body: `API key ${API_KEY} was rejected` },
		{
			status: 401,
			message: "OpenAI API key was rejected (401): type=invalid_request_error, code=invalid_api_key",
			body: JSON.stringify({
				error: {
					message: `Incorrect API key provided: ${API_KEY}`,
					type: "invalid_request_error",
					code: "invalid_api_key",
					param: null,
				},
			}),
		},
	])(
		"maps HTTP $status to a fallback error without the credential-bearing body",
		async ({ status, message, body }) => {
			const headers = body.startsWith("{") ? { "Content-Type": "application/json" } : undefined;
			const { params } = setup(() => new Response(body, { status, headers }));
			const error = await searchOpenAIResponses(params).catch((caught: unknown) => caught);
			expect(error).toMatchObject({ provider: "openai", status, message });
			expect(String((error as Error).message)).not.toContain(API_KEY);
		},
	);
});

/** A private CA that no trust store holds (valid 2020 to 2120). */
const PRIVATE_CA = `-----BEGIN CERTIFICATE-----
MIIBkzCCATmgAwIBAgIUJgHWJXy947/xfNg2reXm4Kz5b2YwCgYIKoZIzj0EAwIw
JTEjMCEGA1UEAwwaV2ViIFNlYXJjaCBUZXN0IFByaXZhdGUgQ0EwIBcNMjAwMTAx
MDAwMDAwWhgPMjEyMDAxMDEwMDAwMDBaMCUxIzAhBgNVBAMMGldlYiBTZWFyY2gg
VGVzdCBQcml2YXRlIENBMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEqI6tOPKr
bXW5i07Yongt6teqVBZkwtvEPkYxJFWyojxEKnioYVJC07k6utVrTkFQ29srEAqu
JjFJCqpJODyz0aNFMEMwEgYDVR0TAQH/BAgwBgEB/wIBADAOBgNVHQ8BAf8EBAMC
AQYwHQYDVR0OBBYEFMIh/1THPAGBxy06BQmQvgeNNPwBMAoGCCqGSM49BAMCA0gA
MEUCIQCbQzE2mP5QW7ABCSqAQlep62dQKn4+Az1+rtkmW1YuaAIgdI1ICkaJjXni
pINKXy6iwK7i9cER/Oj92cJVc7YRh5w=
-----END CERTIFICATE-----
`;
/** A certificate for 127.0.0.1 that {@link PRIVATE_CA} signs, and its key. */
const GATEWAY_CERT = `-----BEGIN CERTIFICATE-----
MIIBrzCCAVWgAwIBAgIUAUK1X7aVAwYZkccjDnhUAS1UXeowCgYIKoZIzj0EAwIw
JTEjMCEGA1UEAwwaV2ViIFNlYXJjaCBUZXN0IFByaXZhdGUgQ0EwIBcNMjAwMTAx
MDAwMDAwWhgPMjEyMDAxMDEwMDAwMDBaMBQxEjAQBgNVBAMMCTEyNy4wLjAuMTBZ
MBMGByqGSM49AgEGCCqGSM49AwEHA0IABBcqFZ63JRiixrjs7UOZAXxQ6NXJyiaR
CbFOyf9Vd/fzYnCWOlB3JWZv+sjjPTQUnDGB55wi+hnJi2OBYIUzASqjcjBwMAwG
A1UdEwEB/wQCMAAwDgYDVR0PAQH/BAQDAgeAMBMGA1UdJQQMMAoGCCsGAQUFBwMB
MBoGA1UdEQQTMBGHBH8AAAGCCWxvY2FsaG9zdDAfBgNVHSMEGDAWgBTCIf9UxzwB
gcctOgUJkL4HjTT8ATAKBggqhkjOPQQDAgNIADBFAiAgfULAHcvQ5TJHs+2bxMW1
JoqHffwEXbt1bFijms4EiQIhAMSIlHMR7ukcNKzeT6uSUAYtAUZmvO7BG7SMZxn6
ZR4s
-----END CERTIFICATE-----`;
const GATEWAY_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgh6sXziTcfMjhfFpt
upGDOH1T2IOuh2LNn58Z4sk+4xihRANCAAQXKhWetyUYosa47O1DmQF8UOjVycom
kQmxTsn/VXf382JwljpQdyVmb/rI4z00FJwxgeecIvoZyYtjgWCFMwEq
-----END PRIVATE KEY-----`;

describe("OpenAI web search through a gateway whose certificate a private CA signs", () => {
	const originalCa = Bun.env.NODE_EXTRA_CA_CERTS;
	const servers: Bun.Server<undefined>[] = [];
	const dirs: string[] = [];

	afterEach(async () => {
		// Restore first, so a cleanup failure below cannot leak this test's CA into later tests.
		if (originalCa === undefined) delete Bun.env.NODE_EXTRA_CA_CERTS;
		else Bun.env.NODE_EXTRA_CA_CERTS = originalCa;
		for (const server of servers.splice(0)) await server.stop(true);
		for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
	});

	/** Search params aimed at a fresh HTTPS gateway; `received` lists the requests it answered. */
	function gatewaySearch() {
		const received: string[] = [];
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			tls: { cert: GATEWAY_CERT, key: GATEWAY_KEY },
			fetch(request) {
				received.push(`${request.method} ${new URL(request.url).pathname}`);
				return Response.json({
					output: [searchCall({ type: "search", query: "lookup" }), answer("Answered over private TLS.")],
				});
			},
		});
		servers.push(server);
		return { params: selectedModelParams({ baseUrl: `https://127.0.0.1:${server.port}/v1` }), received };
	}

	it("rejects the gateway's certificate when no extra CA is configured", async () => {
		delete Bun.env.NODE_EXTRA_CA_CERTS;
		const { params, received } = gatewaySearch();
		await expect(searchOpenAIResponses(params)).rejects.toMatchObject({ code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" });
		expect(received).toEqual([]);
	});

	it.each([
		{ form: "an inline PEM", value: async () => PRIVATE_CA },
		{
			// The agent `.env` loader sets the value after startup, when Bun's fetch no longer reads it.
			form: "a file path set after startup",
			value: async () => {
				const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-search-ca-"));
				dirs.push(dir);
				const file = path.join(dir, "ca.pem");
				await Bun.write(file, PRIVATE_CA);
				return file;
			},
		},
	])("trusts NODE_EXTRA_CA_CERTS given as $form", async ({ value }) => {
		Bun.env.NODE_EXTRA_CA_CERTS = await value();
		const { params, received } = gatewaySearch();
		expect(await searchOpenAIResponses(params)).toMatchObject({
			provider: "openai",
			answer: "Answered over private TLS.",
		});
		expect(received).toEqual(["POST /v1/responses"]);
	});
});
