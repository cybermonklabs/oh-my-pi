import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as http2 from "node:http2";
import * as os from "node:os";
import * as path from "node:path";
import type { ApiKeyResolver, Context, Model } from "@oh-my-pi/pi-ai";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { GetCliModelConfigsRequestSchema } from "@oh-my-pi/pi-catalog/discovery/devin-proto";
import { fetchGeminiModels } from "@oh-my-pi/pi-catalog/discovery/gemini";
import { bearerCredential, credentialHeaderValues } from "@oh-my-pi/pi-catalog/discovery/key-source";
import { fromBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { fetchCursorUsableModels } from "@oh-my-pi/pi-catalog/discovery/cursor";
import { PROVIDER_DESCRIPTORS } from "@oh-my-pi/pi-catalog/provider-models";
import * as catalogUtils from "@oh-my-pi/pi-catalog/utils";
import { embed, resetEmbeddingProviderForTests } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { ExtractionClient } from "@oh-my-pi/pi-mnemopi/core/extraction/client";
import { callRemoteLlm } from "@oh-my-pi/pi-mnemopi/core/local-llm";
import { withMnemopiRuntimeOptions } from "@oh-my-pi/pi-mnemopi/core/runtime-options";
import * as piUtils from "@oh-my-pi/pi-utils";
import {
	bindSendCredential,
	type CredentialPatchBuilder,
	createSendCredentialSource,
	isCredentialFailure,
	type SendCredentialSource,
} from "@oh-my-pi/pi-utils";
import { anthropicFileCredential } from "../src/blob-broker/provider-files-anthropic";
import { ProviderFileCache } from "../src/blob-broker/provider-file-types";
import { ProviderFileManager } from "../src/blob-broker/provider-files";
import { createGeminiProviderFileClient, geminiFileCredential } from "../src/blob-broker/provider-files-gemini";
import { createOpenAIFileClient, openAIFileCredential } from "../src/blob-broker/provider-files-openai";
import { ModelRegistry } from "../src/config/model-registry";
import { clearConfigValueCache } from "../src/config/resolve-config-value";
import { AuthStorage } from "../src/session/auth-storage";
import { searchGemini } from "../src/web/search/providers/gemini";
import { searchTinyFish } from "../src/web/search/providers/tinyfish";
import { searchZai } from "../src/web/search/providers/zai";
import {
	type FakeClocks,
	type KeySource,
	keySource,
	sentCredential,
	sentHeaders,
	useFakeClocks,
} from "./helpers/command-key";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const image: Context = {
	messages: [{ role: "user", content: [{ type: "image", mimeType: "image/png", data: PNG }], timestamp: 0 }],
};

describe("command keys at the final send step of search, provider files and discovery", () => {
	let dir: string;
	let clocks: FakeClocks;
	let storage: AuthStorage;
	let registry: ModelRegistry;
	let source: KeySource;
	let next: string;
	let armed: boolean;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-final-send-"));
		clocks = useFakeClocks();
		storage = await AuthStorage.create(":memory:");
		source = keySource(dir);
		next = source.token(2);
		armed = true;
	});

	afterEach(() => {
		vi.restoreAllMocks();
		clearConfigValueCache();
		storage.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	async function configure(
		provider: string,
		limited: boolean,
		extra: Record<string, unknown> = {},
		apiKey = `!${source.command}`,
	): Promise<void> {
		const modelsPath = path.join(dir, "models.json");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					[provider]: {
						api: "openai-completions",
						baseUrl: "https://provider.example/v1",
						apiKey,
						...(limited ? { apiKeyMaxAgeSeconds: 2 } : {}),
						models: [{ id: "fixture-model", name: "Fixture", input: ["text", "image"] }],
						...extra,
					},
				},
			}),
		);
		registry = new ModelRegistry(storage, modelsPath);
	}

	function expire(): void {
		source.emit(next);
		clocks.monotonicMs += 3_000;
		clocks.wallMs += 3_000;
	}

	async function currentKey(provider: string): Promise<string> {
		const current = await registry.getApiKeyWithCredentialForProvider(provider);
		if (!current) throw new Error(`Missing ${provider} credential`);
		return current.apiKey;
	}

	/**
	 * The C4 double sender: the first request through it is sent twice through
	 * the final step, the second time after the key aged 3 s and changed.
	 * It keeps the stamps of the fetch it wraps, so a binding over it only attaches.
	 */
	function sendFirstTwice(fetch: FetchImpl): FetchImpl {
		const twice: FetchImpl = async (input, init) => {
			if (!armed) return fetch(input, init);
			armed = false;
			await (await fetch(input, init)).arrayBuffer();
			expire();
			return fetch(input, init);
		};
		for (const stamp of Object.getOwnPropertySymbols(fetch)) {
			Object.defineProperty(twice, stamp, Object.getOwnPropertyDescriptor(fetch, stamp)!);
		}
		if (fetch.preconnect) twice.preconnect = fetch.preconnect;
		return twice;
	}

	function atPreparedFetch(): void {
		const original = piUtils.preparedFetch;
		vi.spyOn(piUtils, "preparedFetch").mockImplementation(fetch => sendFirstTwice(original(fetch)));
	}

	function atDiscoveryFetch(): void {
		const original = catalogUtils.discoveryFetch;
		vi.spyOn(catalogUtils, "discoveryFetch").mockImplementation(fetch => sendFirstTwice(original(fetch)));
	}

	function atFetchWithRetry(): void {
		const original = piUtils.fetchWithRetry;
		vi.spyOn(piUtils, "fetchWithRetry").mockImplementation((url, options = {}) =>
			original(url, { ...options, fetch: sendFirstTwice(options.fetch ?? fetch) }),
		);
	}

	function expectTwice(first: string, second: string, limited: boolean): void {
		expect([first, second]).toEqual([source.token(1), limited ? source.token(2) : source.token(1)]);
		expect(source.runs()).toBe(limited ? 2 : 1);
	}

	/**
	 * What a send carries besides the credential fields `owned` names: its path and
	 * query, its other headers and a text body.
	 */
	function uncredentialed(
		input: string | URL | Request,
		init: RequestInit | undefined,
		owned: readonly string[],
	): string {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const headers = [...sentHeaders(input, init)].filter(([name]) => !owned.includes(name));
		return JSON.stringify([url.pathname + url.search, headers, typeof init?.body === "string" ? init.body : null]);
	}

	for (const limited of [true, false]) {
		const label = limited ? "C4" : "C6 (no setting)";

		test(`${label} TinyFish: a page sent twice carries the as-built key, then the key read again; other fields stay`, async () => {
			await configure("tinyfish", limited);
			const model = registry.find("web", "tinyfish");
			if (!model) throw new Error("Expected TinyFish search model");
			atPreparedFetch();
			const sent: Array<{ key: string; accept: string | null; query: string }> = [];
			await searchTinyFish({
				query: "final step",
				limit: 1,
				authStorage: storage,
				model,
				modelRegistry: registry,
				systemPrompt: "",
				fetch: async (input, init) => {
					sent.push({
						key: sentCredential(input, init),
						accept: sentHeaders(input, init).get("accept"),
						query: new URL(String(input)).search,
					});
					return Response.json({ results: [{ title: "One", url: "https://example.com/one", snippet: "s" }] });
				},
			});
			expectTwice(sent[0].key, sent[1].key, limited);
			expect(sent[1].accept).toBe("application/json");
			expect(sent[1].query).toBe(sent[0].query);
		});

		test(`${label} Z.AI: an MCP post sent twice carries the as-built key, then the key read again`, async () => {
			await configure("zai", limited);
			atPreparedFetch();
			const keys: string[] = [];
			const rest: string[] = [];
			let calls = 0;
			await searchZai({
				query: "final step",
				authStorage: storage,
				num_results: 1,
				fetch: async (input, init) => {
					keys.push(sentCredential(input, init));
					rest.push(uncredentialed(input, init, ["authorization"]));
					calls += 1;
					const body = JSON.parse(String(init?.body)) as { method: string; id?: string };
					const headers = { "Mcp-Session-Id": "session", "content-type": "application/json" };
					if (body.method === "notifications/initialized") return new Response(null, { status: 202, headers });
					if (body.method === "initialize")
						return Response.json({ jsonrpc: "2.0", id: body.id, result: {} }, { headers });
					return Response.json(
						{
							jsonrpc: "2.0",
							id: body.id,
							result: {
								content: [
									{ type: "text", text: JSON.stringify([{ link: "https://example.com/zai", title: "Z" }]) },
								],
							},
						},
						{ headers },
					);
				},
			});
			expect(calls).toBeGreaterThan(2);
			expectTwice(keys[0], keys[1], limited);
			expect(rest[1]).toBe(rest[0]);
		});

		test(`${label} provider files (OpenAI): an upload sent twice carries the as-built key, then the key read again`, async () => {
			await configure("openai", limited, { api: "openai-responses", baseUrl: "https://api.openai.com/v1" });
			const model = registry.find("openai", "fixture-model");
			if (!model) throw new Error("Expected OpenAI model");
			atPreparedFetch();
			const keys: string[] = [];
			const manager = new ProviderFileManager(
				new ProviderFileCache(path.join(dir, "files.json")),
				async () => ({
					apiKey: await currentKey("openai"),
					rereadApiKey: async () => ({ apiKey: await currentKey("openai") }),
				}),
				undefined,
				async (input, init) => {
					keys.push(sentCredential(input, init));
					return Response.json({ id: `file-${keys.length}`, bytes: 1, status: "processed" });
				},
			);
			await manager.decorateContext(image, model);
			expectTwice(keys[0], keys[1], limited);
		});
	}

	for (const provider of ["anthropic", "google"] as const) {
		test(`C4 provider files (${provider}): an upload sent twice carries the as-built key, then the key read again`, async () => {
			const extra =
				provider === "anthropic"
					? { api: "anthropic-messages", baseUrl: "https://api.anthropic.com" }
					: { api: "google-generative-ai", baseUrl: "https://generativelanguage.googleapis.com/v1beta" };
			await configure(provider, true, extra);
			const model = registry.find(provider, "fixture-model");
			if (!model) throw new Error(`Expected ${provider} model`);
			atPreparedFetch();
			const keys: string[] = [];
			const finalize: Headers[] = [];
			const manager = new ProviderFileManager(
				new ProviderFileCache(path.join(dir, "files.json")),
				async () => ({
					apiKey: await currentKey(provider),
					rereadApiKey: async () => ({ apiKey: await currentKey(provider) }),
				}),
				undefined,
				async (input, init) => {
					const headers = sentHeaders(input, init);
					if (headers.get("x-goog-upload-command") === "upload, finalize") {
						finalize.push(headers);
						return Response.json({
							file: {
								name: "files/one",
								uri: "https://files.example/one",
								mimeType: "image/png",
								state: "ACTIVE",
							},
						});
					}
					keys.push(sentCredential(input, init));
					if (provider === "google")
						return new Response(null, { headers: { "X-Goog-Upload-URL": "https://upload.example/session" } });
					return Response.json({ id: `file-${keys.length}`, size_bytes: 1, mime_type: "image/png" });
				},
			);
			await manager.decorateContext(image, model);
			expectTwice(keys[0], keys[1], true);
			if (provider === "google") {
				expect(finalize).toHaveLength(1);
				expect(finalize[0].get("x-goog-api-key")).toBeNull();
			}
		});
	}

	test("C4 mnemopi extraction: a chat request sent twice carries the as-built key, then the key read again", async () => {
		await configure("extraction", true);
		const model = registry.find("extraction", "fixture-model");
		if (!model) throw new Error("Expected extraction model");
		atPreparedFetch();
		const keys: string[] = [];
		const client = new ExtractionClient({
			model: "fixture-model",
			apiKey: registry.resolver(model),
			baseUrl: "https://llm.example/v1",
			fetch: async (input, init) => {
				keys.push(sentCredential(input, init));
				return Response.json({ choices: [{ message: { content: "[]" } }] });
			},
		});
		expect(await client.chat([{ role: "user", content: "hi" }])).toBe("[]");
		expectTwice(keys[0], keys[1], true);
	});

	for (const limited of [true, false]) {
		const label = limited ? "C4" : "C6 (no setting)";

		test(`${label} mnemopi embeddings: a request sent twice under fetchWithRetry carries the old key, then the new one`, async () => {
			await configure("embeddings", limited);
			const model = registry.find("embeddings", "fixture-model");
			if (!model) throw new Error("Expected embeddings model");
			atFetchWithRetry();
			const sent: Array<{ key: string; type: string | null }> = [];
			const originalFetch = globalThis.fetch;
			vi.spyOn(globalThis, "fetch").mockImplementation(
				Object.assign(
					async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
						sent.push({ key: sentCredential(input, init), type: sentHeaders(input, init).get("content-type") });
						return Response.json({ data: [{ index: 0, embedding: [1, 0, 0] }] });
					},
					{ preconnect: originalFetch.preconnect },
				),
			);
			resetEmbeddingProviderForTests();
			const matrix = await withMnemopiRuntimeOptions(
				{
					embeddings: {
						model: "text-embedding-v4",
						apiUrl: "https://embed.example/v1",
						apiKey: registry.resolver(model),
					},
				},
				() => embed([`final step ${limited}`]),
			);
			expect(matrix).toHaveLength(1);
			expectTwice(sent[0].key, sent[1].key, limited);
			expect(sent[1].type).toBe("application/json");
		});

		test(`${label} mnemopi remote LLM: a request sent twice under fetchWithRetry carries the old key, then the new one`, async () => {
			await configure("remote-llm", limited);
			const model = registry.find("remote-llm", "fixture-model");
			if (!model) throw new Error("Expected remote LLM model");
			atFetchWithRetry();
			const sent: Array<{ key: string; type: string | null }> = [];
			const text = await withMnemopiRuntimeOptions(
				{ llm: { baseUrl: "https://llm.example/v1", apiKey: registry.resolver(model), model: "fixture-model" } },
				() =>
					callRemoteLlm("final step", 0.2, {
						fetch: async (input, init) => {
							sent.push({
								key: sentCredential(input, init),
								type: sentHeaders(input, init).get("content-type"),
							});
							return Response.json({ choices: [{ message: { content: "Remote summary." } }] });
						},
					}),
			);
			expect(text).toBe("Remote summary.");
			expectTwice(sent[0].key, sent[1].key, limited);
			expect(sent[1].type).toBe("application/json");
		});
	}

	test("C4 Gemini search (developer API): a request sent twice under fetchWithRetry carries the old key, then the new one", async () => {
		await configure("gemini-search", true, {
			api: "google-generative-ai",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
		});
		const model = registry.find("gemini-search", "fixture-model");
		if (!model) throw new Error("Expected Gemini search model");
		atFetchWithRetry();
		const keys: string[] = [];
		const rest: string[] = [];
		await searchGemini({
			query: "final step",
			authStorage: storage,
			model,
			modelRegistry: registry,
			fetch: async (input, init) => {
				keys.push(sentHeaders(input, init).get("x-goog-api-key") ?? "");
				rest.push(uncredentialed(input, init, ["x-goog-api-key"]));
				return new Response(
					`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] })}\n\n`,
					{ headers: { "content-type": "text/event-stream" } },
				);
			},
		});
		expectTwice(keys[0], keys[1], true);
		expect(rest[1]).toBe(rest[0]);
	});

	const discoveryRows: Array<{
		name: string;
		run: (config: { apiKey: string; rereadApiKey: () => Promise<string>; fetch: FetchImpl }) => Promise<unknown>;
		credential: (input: string | URL | Request, init?: RequestInit) => string;
		/** Header names the provider's builder sets from its key. */
		owned: string[];
	}> = [
		{
			name: "Groq (bearer)",
			run: config =>
				PROVIDER_DESCRIPTORS.find(row => row.providerId === "groq")!.createModelManagerOptions(config)
					.fetchDynamicModels!(),
			credential: sentCredential,
			owned: ["authorization"],
		},
		{
			name: "Gemini (x-goog-api-key)",
			run: config => fetchGeminiModels(config),
			// The key travels only in the header: a `key` query parameter would be a second copy of it.
			credential: (input, init) => {
				const queryKey = new URL(String(input)).searchParams.get("key");
				return queryKey === null ? (sentHeaders(input, init).get("x-goog-api-key") ?? "") : `query key ${queryKey}`;
			},
			owned: ["x-goog-api-key"],
		},
		{
			name: "Devin (protobuf body)",
			run: config =>
				PROVIDER_DESCRIPTORS.find(row => row.providerId === "devin")!.createModelManagerOptions(config)
					.fetchDynamicModels!(),
			credential: (_input, init) =>
				fromBinary(GetCliModelConfigsRequestSchema, init?.body as Uint8Array).metadata?.apiKey ?? "",
			owned: [],
		},
		{
			name: "Umans (x-api-key)",
			run: config =>
				PROVIDER_DESCRIPTORS.find(row => row.providerId === "umans")!.createModelManagerOptions(config)
					.fetchDynamicModels!(),
			credential: sentCredential,
			owned: ["x-api-key"],
		},
	];

	for (const limited of [true, false]) {
		for (const row of discoveryRows) {
			test(`${limited ? "C4" : "C6 (no setting)"} catalog discovery ${row.name}: a request sent twice through discoveryFetch`, async () => {
				await configure("discovery-source", limited);
				atDiscoveryFetch();
				const keys: string[] = [];
				const rest: string[] = [];
				await row.run({
					apiKey: await currentKey("discovery-source"),
					rereadApiKey: () => currentKey("discovery-source"),
					fetch: async (input, init) => {
						keys.push(row.credential(input, init));
						rest.push(uncredentialed(input, init, row.owned));
						return row.name.startsWith("Devin") ? new Response(new Uint8Array()) : Response.json({ data: [] });
					},
				});
				expectTwice(keys[0], keys[1], limited);
				if (!row.name.startsWith("Devin")) expect(rest[1]).toBe(rest[0]);
			});
		}
	}

	test("C4 catalog discovery Alibaba Token Plan (structured key): the second send moves to the new key's region", async () => {
		const encoded = (n: number) =>
			JSON.stringify({ token: `sk-${source.token(n)}`, baseUrl: `https://route-${n}.example/v1` });
		await configure("discovery-source", true);
		source.emit(encoded(1));
		next = encoded(2);
		atDiscoveryFetch();
		const sent: string[] = [];
		const rest: string[] = [];
		await PROVIDER_DESCRIPTORS.find(row => row.providerId === "alibaba-token-plan")!.createModelManagerOptions({
			apiKey: await currentKey("discovery-source"),
			rereadApiKey: () => currentKey("discovery-source"),
			fetch: async (input, init) => {
				sent.push(`${new URL(String(input)).host} ${sentCredential(input, init)}`);
				rest.push(uncredentialed(input, init, ["authorization"]));
				return Response.json({ data: [] });
			},
		}).fetchDynamicModels!();
		expect(sent).toEqual([`route-1.example sk-${source.token(1)}`, `route-2.example sk-${source.token(2)}`]);
		expect(rest[1]).toBe(rest[0]);
	});

	test("C4 Cursor catalog discovery: an RPC sent twice through preparedFetch carries the old key, then the new one", async () => {
		await configure("discovery-source", true);
		const originalFetch = globalThis.fetch;
		const sent: Array<[string, string, string]> = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
					sent.push([
						new URL(String(input)).pathname,
						sentCredential(input, init),
						uncredentialed(input, init, ["authorization"]),
					]);
					return new Response(new Uint8Array());
				},
				{ preconnect: originalFetch.preconnect },
			),
		);
		atPreparedFetch();
		await fetchCursorUsableModels({
			apiKey: await currentKey("discovery-source"),
			rereadApiKey: () => currentKey("discovery-source"),
		});
		const usable = sent.filter(([pathname]) => pathname.endsWith("/GetUsableModels"));
		expect(usable.map(([, key]) => key)).toEqual([source.token(1), source.token(2)]);
		expect(usable[1][2]).toBe(usable[0][2]);
	});

	test("C4 Cursor catalog HTTP/2 fallback: two connections 3 s apart carry the old key, then the new one", async () => {
		await configure("discovery-source", true);
		const h2: Array<[string, string]> = [];
		const server = http2.createServer();
		server.on("stream", (stream: http2.ServerHttp2Stream, headers) => {
			h2.push([String(headers[":path"]), String(headers.authorization).replace(/^Bearer /, "")]);
			stream.respond({ ":status": 200 });
			stream.end();
		});
		const listening = Promise.withResolvers<void>();
		server.listen(0, "127.0.0.1", listening.resolve);
		await listening.promise;
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Missing HTTP/2 listener");
		const originalFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async () => {
					throw new TypeError("HTTP/1 transport unavailable");
				},
				{ preconnect: originalFetch.preconnect },
			),
		);
		try {
			const options = {
				apiKey: await currentKey("discovery-source"),
				rereadApiKey: () => currentKey("discovery-source"),
				baseUrl: `http://127.0.0.1:${address.port}`,
				timeoutMs: 10_000,
			};
			await fetchCursorUsableModels(options);
			const first = h2.length;
			expire();
			await fetchCursorUsableModels(options);
			expect(h2.slice(0, first).map(([, key]) => key)).toEqual(h2.slice(0, first).map(() => source.token(1)));
			expect(h2.slice(first).map(([, key]) => key)).toEqual(h2.slice(first).map(() => source.token(2)));
			expect(h2.length).toBeGreaterThan(first);
		} finally {
			const closed = Promise.withResolvers<void>();
			server.close(() => closed.resolve());
			await closed.promise;
		}
	});

	const builderRows: Array<{ name: string; build: CredentialPatchBuilder }> = [
		{ name: "catalog bearer", build: bearerCredential },
		{ name: "OpenAI Files", build: openAIFileCredential },
		{ name: "Anthropic Files (API key)", build: anthropicFileCredential },
		{ name: "Gemini Files", build: geminiFileCredential },
		{
			name: "provenance-marked headers",
			build: key => ({
				headers: {
					set: credentialHeaderValues(
						[
							{ name: "Authorization", source: "authHeader" },
							{ name: "X-Source", source: "apiKeyCommand" },
						],
						key,
					),
				},
			}),
		},
	];
	for (const row of builderRows) {
		test(`C5 ${row.name}: a later send changes only the builder's fields; caller fields, casing and order stay`, async () => {
			atPreparedFetch();
			const sent: Array<Record<string, string>> = [];
			const observer: FetchImpl = async (_input, init) => {
				expect(init?.headers instanceof Headers).toBe(false);
				sent.push({ ...(init?.headers as Record<string, string>) });
				return new Response(null, { status: 204 });
			};
			const callSource = createSendCredentialSource({
				admitted: source.token(1),
				reread: async () => ({ apiKey: source.token(2) }),
			});
			const owned = (await row.build(source.token(1))).headers?.set ?? {};
			const headers = {
				"X-Caller-Key": source.token(1),
				accept: "application/json",
				...owned,
				"X-Trailing": "Mixed-Case",
			};
			await bindSendCredential(
				piUtils.preparedFetch(observer),
				callSource,
				row.build,
			)("https://example.test/v1/x", {
				method: "POST",
				headers,
				body: "{}",
			});
			const later = (await row.build(source.token(2))).headers?.set ?? {};
			expect(sent[0]).toEqual(headers);
			expect(Object.keys(sent[1])).toEqual(Object.keys(headers));
			expect(sent[1]).toEqual({ ...headers, ...later });
			expect(sent[1]["X-Caller-Key"]).toBe(source.token(1));
		});
	}

	for (const limited of [true, false]) {
		test(`${limited ? "C4" : "C6 (no setting)"} configured discovery: a probe sent twice rebuilds only the provider's credential names`, async () => {
			const sent: Array<[string | null, string | null, string | null]> = [];
			await configure("configured-list", limited, {
				discovery: { type: "openai-models-list" },
				baseUrl: "https://discovery.example/v1",
				headers: { "X-Source": `!${source.command}`, "X-Literal": source.token(1) },
				models: undefined,
			});
			const modelsPath = path.join(dir, "models.json");
			registry = new ModelRegistry(storage, modelsPath, {
				fetch: async (input, init) => {
					const headers = sentHeaders(input, init);
					sent.push([headers.get("authorization"), headers.get("x-source"), headers.get("x-literal")]);
					return Response.json({ data: [{ id: "listed-model" }] });
				},
			});
			atPreparedFetch();
			await registry.refreshProvider("configured-list", "online");
			const later = limited ? source.token(2) : source.token(1);
			expect(sent.slice(0, 2)).toEqual([
				[`Bearer ${source.token(1)}`, source.token(1), source.token(1)],
				[`Bearer ${later}`, later, source.token(1)],
			]);
		});
	}

	test("C4 runtime probe: a llama.cpp probe sent twice rebuilds the model's marked header from the key read again", async () => {
		const sent: Array<[string, string | null, string | null]> = [];
		const modelsPath = path.join(dir, "models.json");
		await configure("runtime-model", true, {
			discovery: { type: "llama.cpp" },
			baseUrl: "https://discovery.example/v1",
			headers: { "X-Source": `!${source.command}`, "X-Literal": source.token(1) },
		});
		registry = new ModelRegistry(storage, modelsPath, {
			fetch: async (input, init) => {
				const headers = sentHeaders(input, init);
				sent.push([new URL(String(input)).pathname, headers.get("x-source"), headers.get("x-literal")]);
				return Response.json({ data: [{ id: "fixture-model", meta: { n_ctx: 8192 } }] });
			},
		});
		const model = registry.find("runtime-model", "fixture-model");
		if (!model) throw new Error("Expected runtime model");
		atPreparedFetch();
		await registry.refreshSelectedModelMetadata(model);
		const doubled = sent.filter(([pathname]) => pathname === sent[0][0]);
		expect(doubled.map(([, sourceHeader, literal]) => [sourceHeader, literal])).toEqual([
			[source.token(1), source.token(1)],
			[source.token(2), source.token(1)],
		]);
	});

	/** A source whose reread fails, with its first-send claim taken by an earlier send of the call. */
	async function claimedFailingSource(): Promise<SendCredentialSource> {
		const failing = createSendCredentialSource({
			admitted: source.token(1),
			reread: async () => {
				throw new Error("key command timed out");
			},
		});
		if (!failing) throw new Error("Expected a source");
		await bindSendCredential(
			async () => new Response(null, { status: 204 }),
			failing,
			() => ({}),
		)("https://claim.example/");
		return failing;
	}

	const brokenFetch: FetchImpl = async () => {
		throw new TypeError("fetch failed");
	};
	const openAIModel = {
		provider: "openai",
		api: "openai-responses",
		baseUrl: "https://api.openai.com/v1",
	} as Model;
	const geminiModel = {
		provider: "google",
		api: "google-generative-ai",
		baseUrl: "https://generativelanguage.googleapis.com/v1beta",
	} as Model;
	const upload = { bytes: new Uint8Array([1]), mimeType: "image/png" };
	const fileRows = [
		{
			name: "OpenAI upload",
			run: (fetch: FetchImpl) => createOpenAIFileClient(openAIModel, source.token(1), fetch)!.upload(upload),
			build: openAIFileCredential,
			generic: "OpenAI Files API upload request failed",
		},
		{
			name: "OpenAI delete",
			run: (fetch: FetchImpl) =>
				createOpenAIFileClient(openAIModel, source.token(1), fetch)!.delete({
					provider: "openai",
					id: "file-1",
					mimeType: "image/png",
					bytes: 1,
					delete: { method: "DELETE", url: "https://api.openai.com/v1/files/file-1" },
				}),
			build: openAIFileCredential,
			generic: "OpenAI Files API delete request failed",
		},
		{
			name: "Gemini upload start",
			run: (fetch: FetchImpl) => createGeminiProviderFileClient(geminiModel, source.token(1), fetch)!.upload(upload),
			build: geminiFileCredential,
			generic: "Gemini Files API upload initialization request failed",
		},
		{
			name: "Gemini delete",
			run: (fetch: FetchImpl) =>
				createGeminiProviderFileClient(geminiModel, source.token(1), fetch)!.delete({
					provider: "google",
					id: "files/one",
					mimeType: "image/png",
					bytes: 1,
					delete: { method: "DELETE", url: "https://generativelanguage.googleapis.com/v1beta/files/one" },
				}),
			build: geminiFileCredential,
			generic: "Gemini Files API delete request failed",
		},
	];
	for (const row of fileRows) {
		test(`C9 provider files ${row.name}: a credential failure is rethrown unchanged; a transport rejection still becomes the generic error`, async () => {
			const marked = await row.run(bindSendCredential(brokenFetch, await claimedFailingSource(), row.build)).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(isCredentialFailure(marked)).toBe(true);
			expect((marked as Error).message).toBe("key command timed out");
			await expect(row.run(brokenFetch)).rejects.toThrow(row.generic);
		});
	}

	test("C9 mnemopi extraction: a credential failure takes no retry, no fallback model and no empty answer", async () => {
		let resolutions = 0;
		const resolver: ApiKeyResolver = async () => {
			if (resolutions++ > 0) throw new Error("key command timed out");
			return { apiKey: source.token(1), rereadable: true };
		};
		let requests = 0;
		const client = new ExtractionClient({
			model: "primary",
			apiKey: resolver,
			baseUrl: "https://llm.example/v1",
			fetch: async () => {
				requests += 1;
				return new Response("rate limited", { status: 429, statusText: "Too Many Requests" });
			},
		});
		const marked = await client.chat([{ role: "user", content: "hi" }]).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(isCredentialFailure(marked)).toBe(true);
		expect(requests).toBe(1);
		const unmarked = new ExtractionClient({
			model: "primary",
			apiKey: source.token(1),
			baseUrl: "https://llm.example/v1",
			fetch: async () => new Response("bad", { status: 400, statusText: "Bad Request" }),
		});
		expect(await unmarked.chat([{ role: "user", content: "hi" }])).toBe("");
	});
});
