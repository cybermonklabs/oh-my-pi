import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { streamSimple } from "@oh-my-pi/pi-ai";
import type { ApiKeyResolver } from "@oh-my-pi/pi-ai/auth-retry";
import { type DiscoveryProviderConfig, discoverModelsByProviderType } from "../src/config/model-discovery";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { createModelManager } from "@oh-my-pi/pi-catalog/model-manager";
import { groqModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import * as compatAuth from "@oh-my-pi/pi-catalog/compat/auth";
import { ModelRegistry } from "../src/config/model-registry";
import { clearConfigValueCache, createConfigHeaderResolver } from "../src/config/resolve-config-value";
import { AuthStorage } from "../src/session/auth-storage";
import {
	type FakeClocks,
	type KeySource,
	keySource,
	okChatCompletionStream,
	sentHeaders,
	useFakeClocks,
} from "./helpers/command-key";

describe("command-key discovery", () => {
	let dir: string;
	let auth: AuthStorage;
	let source: KeySource;
	let clocks: FakeClocks;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-discovery-"));
		auth = await AuthStorage.create(":memory:");
		source = keySource(dir, "discovery");
		clocks = useFakeClocks();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		clearConfigValueCache();
		auth.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	function expire(): void {
		source.emit(source.token(2));
		clocks.monotonicMs += 3_000;
		clocks.wallMs += 3_000;
	}

	async function registry(
		provider: string,
		config: Record<string, unknown>,
		fetch: FetchImpl,
	): Promise<ModelRegistry> {
		const modelsPath = path.join(dir, "models.json");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					[provider]: {
						api: "openai-completions",
						baseUrl: "https://discovery.example/v1",
						apiKey: `!${source.command}`,
						apiKeyMaxAgeSeconds: 2,
						headers: { "X-Source": `!${source.command}`, "X-Literal": source.token(1) },
						...config,
					},
				},
			}),
		);
		return new ModelRegistry(auth, modelsPath, { fetch });
	}

	test("configured Ollama tags then show refreshes command headers without rewriting equal literals", async () => {
		const seen: Array<[string | null, string | null]> = [];
		const models = await registry("configured-ollama", { discovery: { type: "ollama" } }, async (input, init) => {
			const headers = sentHeaders(input, init);
			seen.push([headers.get("x-source"), headers.get("x-literal")]);
			if (String(input).endsWith("/api/tags")) {
				expire();
				return Response.json({ models: [{ name: "local-model" }] });
			}
			return Response.json({ capabilities: ["completion"] });
		});
		await models.refreshProvider("configured-ollama", "online");
		expect(seen).toEqual([
			[source.token(1), source.token(1)],
			[source.token(2), source.token(1)],
		]);
	});

	test("configured authentication retry refreshes source headers with the selected bearer", async () => {
		const seen: Array<[string | null, string | null]> = [];
		const models = await registry(
			"configured-list",
			{ discovery: { type: "openai-models-list" } },
			async (input, init) => {
				const headers = sentHeaders(input, init);
				seen.push([headers.get("authorization"), headers.get("x-source")]);
				if (seen.length === 1) {
					expire();
					return Response.json({ error: "rejected" }, { status: 401 });
				}
				return Response.json({ data: [{ id: "listed-model" }] });
			},
		);
		await models.refreshProvider("configured-list", "online");
		expect(seen).toEqual([
			[`Bearer ${source.token(1)}`, source.token(1)],
			[`Bearer ${source.token(2)}`, source.token(2)],
		]);
	});

	test("a reusable public manager reads its source on each online refresh", async () => {
		const seen: Array<string | null> = [];
		const models = await registry("groq", {}, async () => Response.json({ data: [] }));
		const selected = await models.getApiKeyWithCredentialForProvider("groq");
		if (!selected) throw new Error("Missing selected discovery credential");
		const config = {
			apiKey: selected.apiKey,
			rereadApiKey: async () => {
				const current = await models.getApiKeyWithCredentialForProvider("groq");
				if (!current) throw new Error("Missing current discovery credential");
				return current.apiKey;
			},
			fetch: (async (input, init) => {
				seen.push(sentHeaders(input, init).get("authorization"));
				return Response.json({ data: [{ id: "listed-model" }] });
			}) satisfies FetchImpl,
		};
		const manager = createModelManager({
			...groqModelManagerOptions(config),
			cacheDbPath: path.join(dir, "public.db"),
		});
		await manager.refresh("online");
		expire();
		await manager.refresh("online");
		expect(seen).toEqual([`Bearer ${source.token(1)}`, `Bearer ${source.token(2)}`]);
	});

	test("unset age leaves configured probe headers cached", async () => {
		const seen: Array<string | null> = [];
		const models = await registry(
			"unlimited-ollama",
			{ apiKeyMaxAgeSeconds: undefined, discovery: { type: "ollama" } },
			async (input, init) => {
				seen.push(sentHeaders(input, init).get("x-source"));
				if (String(input).endsWith("/api/tags")) {
					expire();
					return Response.json({ models: [{ name: "local-model" }] });
				}
				return Response.json({ capabilities: ["completion"] });
			},
		);
		await models.refreshProvider("unlimited-ollama", "online");
		expect(seen).toEqual([source.token(1), source.token(1)]);
		expect(source.runs()).toBe(1);
	});

	for (const type of ["llama.cpp", "lm-studio", "litellm", "proxy"] as const) {
		test(`configured ${type} resolves source headers at each probe`, async () => {
			const seen: Array<[string | null, string | null, string | null]> = [];
			const gate = Promise.withResolvers<void>();
			const fetch: FetchImpl = async (input, init) => {
				const headers = sentHeaders(input, init);
				seen.push([headers.get("authorization"), headers.get("x-source"), headers.get("x-literal")]);
				if (seen.length === 1) {
					expire();
					gate.resolve();
				}
				const url = new URL(String(input));
				if (url.pathname.endsWith("/props")) return Response.json({});
				if (type === "litellm" && !url.pathname.endsWith("/models")) return Response.json({}, { status: 404 });
				if (url.pathname.startsWith("/api/")) return Response.json({ data: [] });
				return Response.json({ data: [{ id: "fixture-model" }] });
			};
			const models = await registry("configured-probe", {}, fetch);
			const original = models.resolver("configured-probe");
			let reads = 0;
			const resolver: ApiKeyResolver = async context => {
				if (++reads > 2) await gate.promise;
				return original(context);
			};
			const config: DiscoveryProviderConfig = {
				provider: "configured-probe",
				api: "openai-completions",
				baseUrl: "https://discovery.example/v1",
				discovery: { type },
				headers: await models.getProviderHeaders("configured-probe"),
				credentialHeaders: createConfigHeaderResolver(
					[{ "X-Source": `!${source.command}`, "X-Literal": source.token(1) }],
					{ apiKeyConfig: `!${source.command}` },
				)?.credentialHeaders,
			};
			if (type === "proxy") {
				await discoverModelsByProviderType(config, { fetch, getBearerApiKeyResolver: async () => resolver });
				await discoverModelsByProviderType(config, { fetch, getBearerApiKeyResolver: async () => resolver });
			} else {
				await discoverModelsByProviderType(config, { fetch, getBearerApiKeyResolver: async () => resolver });
			}
			expect(seen[0]).toEqual([`Bearer ${source.token(1)}`, source.token(1), source.token(1)]);
			expect(seen.slice(1)).toEqual(
				seen.slice(1).map(() => [`Bearer ${source.token(2)}`, source.token(2), source.token(1)]),
			);
			expect(seen.length).toBeGreaterThan(1);
		});
	}

	for (const type of ["lm-studio", "llama.cpp"] as const) {
		test(`${type} runtime metadata native probes re-resolve model header sources`, async () => {
			const seen: Array<[string | null, string | null, string | null]> = [];
			const gate = Promise.withResolvers<void>();
			const models = await registry(
				"runtime-model",
				{
					discovery: { type },
					models: [{ id: "fixture-model" }],
					headers: {
						"X-Source": `!${source.command}`,
						"X-Literal": source.token(1),
						Authorization: `Bearer ${source.token(1)}`,
					},
				},
				async (input, init) => {
					const headers = sentHeaders(input, init);
					seen.push([headers.get("x-source"), headers.get("x-literal"), headers.get("authorization")]);
					if (seen.length === 1) {
						expire();
						gate.resolve();
					}
					return Response.json({
						data: [{ id: "fixture-model", meta: { n_ctx: 8192 }, max_context_length: 8192 }],
					});
				},
			);
			const model = models.find("runtime-model", "fixture-model");
			if (!model) throw new Error("Missing configured runtime model");
			const resolveHeaders = model.resolveHeaders;
			if (!resolveHeaders) throw new Error("Missing configured model header source");
			let reads = 0;
			model.resolveHeaders = async signal => {
				if (++reads > 2) await gate.promise;
				return resolveHeaders(signal);
			};
			await models.refreshSelectedModelMetadata(model);
			expect(seen).toEqual([
				[source.token(1), source.token(1), `Bearer ${source.token(1)}`],
				[source.token(2), source.token(1), `Bearer ${source.token(1)}`],
			]);
		});
	}

	test("a runtime override does not inherit configured command-source discovery policy", async () => {
		const seen: Array<[string | null, string | null]> = [];
		auth.keys.setRuntime("runtime-override", "override");
		const models = await registry("runtime-override", { discovery: { type: "ollama" } }, async (input, init) => {
			const headers = sentHeaders(input, init);
			seen.push([headers.get("x-source"), headers.get("x-literal")]);
			if (String(input).endsWith("/api/tags")) {
				expire();
				return Response.json({ models: [{ name: "fixture-model" }] });
			}
			return Response.json({ capabilities: ["completion"] });
		});
		await models.refreshProvider("runtime-override", "online");
		expect(seen).toEqual([
			[source.token(1), source.token(1)],
			[source.token(1), source.token(1)],
		]);
	});

	for (const provider of [
		"ollama-cloud",
		"openai-codex",
		"google",
		"google-gemini-cli",
		"google-antigravity",
	] as const) {
		test(`registry injects only the actual command source into ${provider} discovery`, async () => {
			if (provider === "google-antigravity")
				vi.spyOn(compatAuth, "providerDisabledReason").mockReturnValue(undefined);
			const seen: string[] = [];
			const models = await registry(provider, { baseUrl: undefined }, async (input, init) => {
				const url = new URL(String(input));
				const headers = sentHeaders(input, init);
				// Google's key travels only in its header: a `key` query parameter would be a second copy of it.
				const queryKey = url.searchParams.get("key");
				const credential =
					queryKey === null
						? (headers.get("x-goog-api-key") ?? headers.get("authorization")?.replace(/^Bearer /, ""))
						: `query key ${queryKey}`;
				if (!credential) return Response.json({});
				seen.push(credential);
				if (seen.length === 1) expire();
				if (provider === "ollama-cloud")
					return Response.json(
						url.pathname.endsWith("/tags")
							? { models: [{ name: "fixture-model" }] }
							: { capabilities: ["completion"] },
					);
				if (provider === "google")
					return Response.json({ models: [], ...(seen.length === 1 ? { nextPageToken: "next" } : {}) });
				if (provider === "openai-codex")
					return Response.json({ models: [] }, { status: seen.length === 1 ? 404 : 200 });
				if (url.pathname.endsWith(":fetchAvailableModels")) return Response.json({}, { status: 404 });
				if (url.pathname.endsWith(":loadCodeAssist")) return Response.json({ cloudaicompanionProject: "project" });
				return Response.json({ buckets: [] });
			});
			await models.refreshProvider(provider, "online");
			expect(seen[0]).toBe(source.token(1));
			expect(seen.slice(1)).toEqual(seen.slice(1).map(() => source.token(2)));
			expect(seen.length).toBeGreaterThan(1);
		});
	}

	test("configured LiteLLM pages refresh source headers after the first page response", async () => {
		const seen: Array<[string, string | null]> = [];
		const models = await registry("configured-pages", { discovery: { type: "litellm" } }, async (input, init) => {
			const url = new URL(String(input));
			seen.push([`${url.pathname}${url.search}`, sentHeaders(input, init).get("x-source")]);
			if (url.pathname === "/model_group/info") return Response.json({}, { status: 404 });
			if (!url.search) expire();
			return Response.json({
				current_page: url.search ? 2 : 1,
				total_pages: 2,
				data: [
					{
						model_name: url.search ? "second" : "first",
						model_info: { supports_vision: false, supports_reasoning: false },
					},
				],
			});
		});
		await models.refreshProvider("configured-pages", "online");
		expect(seen).toEqual([
			["/model_group/info", source.token(1)],
			["/v2/model/info", source.token(1)],
			["/v2/model/info?page=2", source.token(2)],
			["/model/info", source.token(2)],
			["/v1/model/info", source.token(2)],
		]);
	});

	test("discovered inference retains live source composition and caller literal overrides", async () => {
		const models = await registry(
			"inference-source",
			{
				discovery: { type: "openai-models-list" },
				headers: {
					"X-Source": `!${source.command}`,
					"X-Credential": `!${source.command}`,
					"X-Literal": source.token(1),
				},
			},
			async () => {
				expire();
				return Response.json({ data: [{ id: "fixture-model" }] });
			},
		);
		await models.refreshProvider("inference-source", "online");
		const model = models.find("inference-source", "fixture-model");
		if (!model) throw new Error("Missing discovered inference model");
		let headers: Headers | undefined;
		const result = await streamSimple(
			model,
			{ messages: [] },
			{
				apiKey: models.resolver(model),
				headers: { "X-Credential": source.token(1), "X-Literal": source.token(1), "X-Caller": source.token(1) },
				fetch: async (input, init) => {
					headers = sentHeaders(input, init);
					return okChatCompletionStream();
				},
			},
		).result();
		expect(result.stopReason).toBe("stop");
		expect(headers?.get("x-source")).toBe(source.token(2));
		expect(headers?.get("x-literal")).toBe(source.token(1));
		expect(headers?.get("x-caller")).toBe(source.token(1));
		expect(headers?.get("x-credential")).toBe(source.token(1));
	});

	test("built-in discovery does not transfer command policy onto a runtime override", async () => {
		const seen: Array<string | null> = [];
		auth.keys.setRuntime("ollama-cloud", "runtime-one");
		const models = await registry("ollama-cloud", {}, async (input, init) => {
			const authorization = sentHeaders(input, init).get("authorization");
			if (authorization) seen.push(authorization);
			if (String(input).endsWith("/api/tags")) {
				auth.keys.setRuntime("ollama-cloud", "runtime-two");
				expire();
				return Response.json({ models: [{ name: "fixture-model" }] });
			}
			return Response.json({ capabilities: ["completion"] });
		});
		await models.refreshProvider("ollama-cloud", "online");
		expect(seen).toEqual(["Bearer runtime-one", "Bearer runtime-one"]);
		expect(source.runs()).toBe(0);
	});
});
