import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as http2 from "node:http2";
import { fetchCursorUsableModels } from "@oh-my-pi/pi-catalog/discovery/cursor";
import {
	discoverGitLabDuoWorkflowNamespace,
	discoverGitLabDuoWorkflowRuntimeNamespace,
} from "@oh-my-pi/pi-catalog/discovery/gitlab-duo-workflow";
import { GetCliModelConfigsRequestSchema } from "@oh-my-pi/pi-catalog/discovery/devin-proto";
import { fromBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { isCredentialFailure } from "@oh-my-pi/pi-utils";
import { fetchGeminiCliQuotaModels } from "@oh-my-pi/pi-catalog/discovery/gemini-cli";
import { fetchFactoryDroidModels } from "@oh-my-pi/pi-catalog/discovery/factory-droid";
import { fetchLiteLLMRichModels } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { ollamaCloudModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/ollama";
import { PROVIDER_DESCRIPTORS } from "@oh-my-pi/pi-catalog/provider-models";
import { ModelRegistry } from "../src/config/model-registry";
import { clearConfigValueCache } from "../src/config/resolve-config-value";
import { AuthStorage } from "../src/session/auth-storage";
import { type FakeClocks, type KeySource, keySource, sentCredential, useFakeClocks } from "./helpers/command-key";

describe("command-key catalog discovery", () => {
	let dir: string;
	let auth: AuthStorage;
	let source: KeySource;
	let clocks: FakeClocks;
	let registry: ModelRegistry;
	let firstKey: string;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-catalog-"));
		auth = await AuthStorage.create(":memory:");
		source = keySource(dir, "catalog");
		clocks = useFakeClocks();
		const modelsPath = path.join(dir, "models.json");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					"discovery-source": {
						api: "openai-completions",
						baseUrl: "https://catalog.example/v1",
						apiKey: `!${source.command}`,
						apiKeyMaxAgeSeconds: 2,
						models: [{ id: "fixture-model" }],
					},
				},
			}),
		);
		registry = new ModelRegistry(auth, modelsPath);
		firstKey = await rereadApiKey();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		clearConfigValueCache();
		auth.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	function expire(token = source.token(2)): void {
		source.emit(token);
		clocks.monotonicMs += 3_000;
		clocks.wallMs += 3_000;
	}

	async function rereadApiKey(): Promise<string> {
		const current = await registry.getApiKeyWithCredentialForProvider("discovery-source");
		if (!current) throw new Error("Missing discovery credential");
		return current.apiKey;
	}

	test("Ollama Cloud tags HTTP retry reads the current bearer", async () => {
		const sent: string[] = [];
		const options = {
			apiKey: firstKey,
			rereadApiKey,
			fetch: (async (input, init) => {
				sent.push(sentCredential(input, init));
				if (sent.length === 1) {
					expire();
					return Response.json({}, { status: 503, headers: { "retry-after": "0" } });
				}
				return Response.json({ models: [] });
			}) satisfies FetchImpl,
		};
		await ollamaCloudModelManagerOptions(options).fetchDynamicModels!();
		expect(sent).toEqual([source.token(1), source.token(2)]);
	});

	for (const branch of ["rich pages", "rich endpoint fallback"] as const) {
		test(`LiteLLM ${branch} refreshes bearer headers`, async () => {
			const sent: Array<[string, string]> = [];
			const options = {
				api: "openai-completions" as const,
				provider: "litellm",
				baseUrl: "https://catalog.example/v1",
				apiKey: firstKey,
				rereadApiKey,
				fetch: (async (input, init) => {
					const url = new URL(String(input));
					sent.push([`${url.pathname}${url.search}`, sentCredential(input, init)]);
					if (
						(branch === "rich endpoint fallback" && sent.length === 1) ||
						(branch === "rich pages" && url.pathname === "/v2/model/info" && !url.search)
					)
						expire();
					if (url.pathname === "/model_group/info") return Response.json({}, { status: 404 });
					if (url.pathname === "/v2/model/info") {
						if (branch === "rich endpoint fallback") return Response.json({}, { status: 404 });
						return Response.json({
							current_page: url.searchParams.has("page") ? 2 : 1,
							total_pages: 2,
							data: [
								{
									model_name: url.searchParams.has("page") ? "second" : "first",
									model_info: { mode: "chat", supports_vision: false, supports_reasoning: false },
								},
							],
						});
					}
					return Response.json({
						data: [
							{
								model_name: "last",
								model_info: { mode: "chat", supports_vision: false, supports_reasoning: false },
							},
						],
					});
				}) satisfies FetchImpl,
			};
			await fetchLiteLLMRichModels(options);
			expect(sent).toEqual(
				branch === "rich pages"
					? [
							["/model_group/info", source.token(1)],
							["/v2/model/info", source.token(1)],
							["/v2/model/info?page=2", source.token(2)],
						]
					: [
							["/model_group/info", source.token(1)],
							["/v2/model/info", source.token(2)],
							["/model/info", source.token(2)],
						],
			);
		});
	}

	test("LM Studio native and compatible probes refresh the selected key", async () => {
		const sent: Array<[string, string]> = [];
		const gate = Promise.withResolvers<void>();
		let reads = 0;
		const options = {
			apiKey: firstKey,
			baseUrl: "https://catalog.example/v1",
			rereadApiKey: async () => {
				if (reads++ > 0) await gate.promise;
				return rereadApiKey();
			},
			fetch: (async (input, init) => {
				sent.push([new URL(String(input)).pathname, sentCredential(input, init)]);
				if (sent.length === 1) {
					expire();
					gate.resolve();
				}
				return Response.json({ data: [] });
			}) satisfies FetchImpl,
		};
		await PROVIDER_DESCRIPTORS.find(row => row.providerId === "lm-studio")!.createModelManagerOptions(options)
			.fetchDynamicModels!();
		const expected: Array<[string, string]> = [
			["/api/v0/models", source.token(1)],
			["/api/v1/models", source.token(2)],
			["/v1/models", source.token(2)],
		];
		expect(sent.sort()).toEqual(expected.sort());
	});

	test("Gemini CLI project lookup then quota rebuilds bearer headers", async () => {
		const sent: string[] = [];
		const fetcher = Object.assign(
			async (input: string | URL | Request, init?: RequestInit) => {
				sent.push(sentCredential(input, init));
				if (sent.length === 1) {
					expire();
					return Response.json({ cloudaicompanionProject: "project" });
				}
				return Response.json({ buckets: [] });
			},
			{ preconnect: fetch.preconnect },
		);
		const options = { token: firstKey, rereadApiKey, fetcher };
		await fetchGeminiCliQuotaModels(options);
		expect(sent).toEqual([source.token(1), source.token(2)]);
	});

	for (const provider of ["openrouter", "factory-droid"] as const) {
		test(`${provider} fan-out resolves at each branch's send boundary`, async () => {
			const sent: Array<[string, string]> = [];
			const gate = Promise.withResolvers<void>();
			let reads = 0;
			const options = {
				apiKey: firstKey,
				rereadApiKey: async () => {
					if (reads++ > 0) await gate.promise;
					return rereadApiKey();
				},
				fetch: (async (input, init) => {
					const url = new URL(String(input));
					sent.push([`${url.pathname}${url.search}`, sentCredential(input, init)]);
					if (sent.length === 1) {
						expire();
						gate.resolve();
					}
					return Response.json(provider === "openrouter" ? { data: [] } : {});
				}) satisfies FetchImpl,
			};
			if (provider === "factory-droid") await fetchFactoryDroidModels(options);
			else
				await PROVIDER_DESCRIPTORS.find(row => row.providerId === provider)!.createModelManagerOptions(options)
					.fetchDynamicModels!();
			const expected: Array<[string, string]> =
				provider === "openrouter"
					? [
							["/api/v1/models", source.token(1)],
							["/api/v1/images/models", source.token(2)],
							["/api/v1/models?output_modalities=decisions", source.token(2)],
							["/api/v1/models?output_modalities=rerank", source.token(2)],
							["/api/v1/videos/models", source.token(2)],
							["/api/v1/embeddings/models", source.token(2)],
						]
					: [
							["/api/feature-flags", source.token(1)],
							["/api/organization/managed-settings", source.token(2)],
						];
			expect(sent.sort()).toEqual(expected.sort());
		});
	}

	for (const provider of [
		"umans",
		"sambanova",
		"deepinfra",
		"coralbricks",
		"siliconflow",
		"siliconflow-cn",
		"zhipu-coding-plan",
		"wafer-serverless",
		"opencode-zen",
		"opencode-go",
		"ollama",
		"zenmux",
		"kilo",
		"vercel-ai-gateway",
		"kimi-code",
		"synthetic",
		"sakana",
		"aiand",
		"abliteration",
		"xiaomi",
		"vllm",
		"nanogpt",
		"anthropic",
		"commandcode",
		"charm-hyper",
		"singularityapi-dev",
		"singularityapi-tech",
		"otari",
	]) {
		test(`${provider} reusable factory does not retain the initial source key`, async () => {
			const sent: string[] = [];
			const descriptor = PROVIDER_DESCRIPTORS.find(row => row.providerId === provider);
			if (!descriptor) throw new Error(`Missing descriptor: ${provider}`);
			const manager = descriptor.createModelManagerOptions({
				apiKey: firstKey,
				rereadApiKey,
				fetch: async (input, init) => {
					const key = sentCredential(input, init);
					if (key) sent.push(key);
					return Response.json({ data: [] });
				},
			});
			if (!manager.fetchDynamicModels) throw new Error(`Missing dynamic fetch: ${provider}`);
			await manager.fetchDynamicModels();
			expire();
			await manager.fetchDynamicModels();
			expect(sent).toEqual([source.token(1), source.token(2)]);
		});
	}

	for (const provider of ["fireworks", "litellm", "github-copilot", "xiaomi"] as const) {
		test(`${provider} operation-local sends resolve the current source`, async () => {
			const sent: string[] = [];
			const token = (n: number) => (provider === "xiaomi" ? `tp-${source.token(n)}` : source.token(n));
			source.emit(token(1));
			registry.invalidateCommandConfigs("discovery-source");
			firstKey = await rereadApiKey();
			const descriptor = PROVIDER_DESCRIPTORS.find(row => row.providerId === provider)!;
			const options = descriptor.createModelManagerOptions({
				apiKey: firstKey,
				rereadApiKey,
				fetch: async (input, init) => {
					const key = sentCredential(input, init).replace(/^token /, "");
					if (!key) return Response.json({});
					sent.push(key);
					if (sent.length === 1) expire(token(2));
					const url = new URL(String(input));
					if (provider === "fireworks")
						return Response.json({ models: [], ...(sent.length === 1 ? { nextPageToken: "next" } : {}) });
					if (provider === "github-copilot" && url.hostname === "api.github.com")
						return Response.json({ endpoints: { api: "https://api.githubcopilot.com" } });
					if (provider === "xiaomi" && sent.length === 1) return Response.json({}, { status: 404 });
					if (provider === "litellm" && url.pathname.endsWith("/models"))
						return Response.json({ data: [{ id: "fixture-model" }] });
					if (provider === "litellm") return Response.json({}, { status: 404 });
					return Response.json({ data: [] });
				},
			});
			await options.fetchDynamicModels!();
			expect(sent[0]).toBe(token(1));
			expect(sent.slice(1)).toEqual(sent.slice(1).map(() => token(2)));
			expect(sent.length).toBeGreaterThan(1);
		});
	}

	for (const branch of [
		"groups pages and validation",
		"project REST and GraphQL",
		"namespace override enrichment",
	] as const) {
		test(`GitLab ${branch} resolves before each credential-bearing send`, async () => {
			const sent: string[] = [];
			const options = {
				apiKey: firstKey,
				rereadApiKey,
				cwd: dir,
				...(branch === "project REST and GraphQL" ? { projectId: "group/project" } : {}),
				...(branch === "namespace override enrichment" ? { namespaceId: "10" } : {}),
				fetch: (async (input, init) => {
					sent.push(sentCredential(input, init));
					if (sent.length === 1) expire();
					const url = new URL(String(input));
					if (url.pathname.startsWith("/api/v4/projects/"))
						return Response.json({ id: 42, namespace: { id: "leaf" } });
					if (url.pathname.startsWith("/api/v4/groups/")) return Response.json({ id: 10, full_path: "group" });
					if (url.pathname === "/api/v4/groups")
						return Response.json([{ id: 10 }], {
							headers: { "x-next-page": url.searchParams.get("page") === "1" ? "2" : "" },
						});
					const body = JSON.parse(String(init?.body)) as { variables: { fullPath?: string } };
					if (body.variables.fullPath)
						return Response.json({ data: { project: { namespace: { rootAncestor: { id: "root" } } } } });
					return Response.json({
						data: {
							aiChatAvailableModels: {
								defaultModel: { ref: "fixture-model", name: "Fixture" },
								selectableModels: [],
								pinnedModel: null,
							},
						},
					});
				}) satisfies FetchImpl,
			};
			if (branch === "namespace override enrichment") {
				await discoverGitLabDuoWorkflowRuntimeNamespace(options);
				expire();
				await discoverGitLabDuoWorkflowRuntimeNamespace(options);
			} else {
				await discoverGitLabDuoWorkflowNamespace(options);
			}
			expect(sent[0]).toBe(source.token(1));
			expect(sent.slice(1)).toEqual(sent.slice(1).map(() => source.token(2)));
			expect(sent.length).toBeGreaterThan(1);
		});
	}

	test("Cursor RPC fan-out resolves each branch independently", async () => {
		const sent: Array<[string, string]> = [];
		const gate = Promise.withResolvers<void>();
		let reads = 0;
		const originalFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
					sent.push([new URL(String(input)).pathname, sentCredential(input, init)]);
					if (sent.length === 1) {
						expire();
						gate.resolve();
					}
					return new Response(new Uint8Array());
				},
				{ preconnect: originalFetch.preconnect },
			),
		);
		const options = {
			apiKey: firstKey,
			rereadApiKey: async () => {
				if (reads++ > 0) await gate.promise;
				return rereadApiKey();
			},
		};
		await fetchCursorUsableModels(options);
		const expected: Array<[string, string]> = [
			["/agent.v1.AgentService/GetUsableModels", source.token(1)],
			["/aiserver.v1.AiService/AvailableModels", source.token(2)],
			["/agent.v1.AgentService/GetDefaultModelForCli", source.token(2)],
		];
		expect(sent.sort()).toEqual(expected.sort());
	});

	test("Cursor HTTP2 fallback resolves again after the HTTP1 transport failure", async () => {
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
		if (!address || typeof address === "string") throw new Error("Missing HTTP2 listener address");
		let failed = false;
		const originalFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async () => {
					if (!failed) {
						failed = true;
						expire();
					}
					throw new TypeError("HTTP1 transport unavailable");
				},
				{ preconnect: originalFetch.preconnect },
			),
		);
		try {
			const options = {
				apiKey: firstKey,
				rereadApiKey,
				baseUrl: `http://127.0.0.1:${address.port}`,
				timeoutMs: 10_000,
			};
			await fetchCursorUsableModels(options);
			const expected: Array<[string, string]> = [
				["/agent.v1.AgentService/GetDefaultModelForCli", source.token(2)],
				["/agent.v1.AgentService/GetUsableModels", source.token(2)],
			];
			expect(h2.sort()).toEqual(expected.sort());
		} finally {
			const closed = Promise.withResolvers<void>();
			server.close(() => closed.resolve());
			await closed.promise;
		}
	});

	for (const provider of ["devin", "typesafe"] as const) {
		test(`${provider} single-send reusable manager resolves current source`, async () => {
			const sent: string[] = [];
			const manager = PROVIDER_DESCRIPTORS.find(row => row.providerId === provider)!.createModelManagerOptions({
				apiKey: firstKey,
				rereadApiKey,
				fetch: async (input, init) => {
					if (provider === "devin") {
						if (!(init?.body instanceof Uint8Array)) throw new Error("Missing protobuf request");
						sent.push(fromBinary(GetCliModelConfigsRequestSchema, init.body).metadata?.apiKey ?? "");
						return new Response(new Uint8Array());
					}
					sent.push(sentCredential(input, init));
					return Response.json({ data: [] });
				},
			});
			await manager.fetchDynamicModels!();
			expire();
			await manager.fetchDynamicModels!();
			expect(sent).toEqual([source.token(1), source.token(2)]);
		});
	}

	for (const provider of ["alibaba-token-plan", "github-copilot"] as const) {
		test(`${provider} reparses current structured credentials and routing`, async () => {
			const sent: Array<[string, string]> = [];
			const token = (n: number) => (provider === "alibaba-token-plan" ? `sk-${source.token(n)}` : source.token(n));
			const encoded = (n: number) =>
				JSON.stringify({
					token: token(n),
					[provider === "alibaba-token-plan" ? "baseUrl" : "apiEndpoint"]: `https://route-${n}.example/v1`,
				});
			source.emit(encoded(1));
			registry.invalidateCommandConfigs("discovery-source");
			firstKey = await rereadApiKey();
			const manager = PROVIDER_DESCRIPTORS.find(row => row.providerId === provider)!.createModelManagerOptions({
				apiKey: firstKey,
				rereadApiKey,
				fetch: async (input, init) => {
					sent.push([new URL(String(input)).hostname, sentCredential(input, init)]);
					return Response.json({ data: [{ id: "fixture-model" }] });
				},
			});
			await manager.fetchDynamicModels!();
			expire(encoded(2));
			const discovered = await manager.fetchDynamicModels!();
			if (provider === "github-copilot") {
				expect(discovered?.map(model => model.baseUrl)).toEqual(["https://route-2.example/v1"]);
			}
			expect(sent).toEqual([
				["route-1.example", token(1)],
				["route-2.example", token(2)],
			]);
			if (provider === "alibaba-token-plan") {
				expire("malformed");
				const malformed = manager.fetchDynamicModels!();
				await expect(malformed).rejects.toThrow("Alibaba Token Plan credential is malformed");
				expect(isCredentialFailure(await malformed.catch(error => error))).toBe(true);
				expect(sent).toHaveLength(2);
			}
		});
	}

	test("Copilot re-enters personal endpoint discovery when current structured routing selects it", async () => {
		const sent: Array<[string, string]> = [];
		source.emit(JSON.stringify({ token: source.token(1), apiEndpoint: "https://route-1.example" }));
		registry.invalidateCommandConfigs("discovery-source");
		firstKey = await rereadApiKey();
		const manager = PROVIDER_DESCRIPTORS.find(row => row.providerId === "github-copilot")!.createModelManagerOptions({
			apiKey: firstKey,
			rereadApiKey,
			fetch: async (input, init) => {
				const url = new URL(String(input));
				sent.push([url.hostname, sentCredential(input, init).replace(/^token /, "")]);
				if (sent.length === 1)
					expire(JSON.stringify({ token: source.token(2), apiEndpoint: "https://api.githubcopilot.com" }));
				return Response.json(
					url.hostname === "api.github.com" ? { endpoints: { api: "https://route-2.example" } } : { data: [] },
				);
			},
		});
		await manager.fetchDynamicModels!();
		await manager.fetchDynamicModels!();
		expect(sent).toEqual([
			["route-1.example", source.token(1)],
			["api.github.com", source.token(2)],
			["route-2.example", source.token(2)],
		]);
	});
});
