import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import {
	type Api,
	type AssistantMessageEventStream,
	clearCustomApis,
	Effort,
	type FetchImpl,
	getCustomApi,
	type Model,
	stream,
} from "@oh-my-pi/pi-ai";
import { getOAuthProviders, unregisterOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import { generateImage } from "@oh-my-pi/pi-ai/images";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/oauth/types";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import { buildCustomModelOverlay, finalizeCustomModel } from "@oh-my-pi/pi-coding-agent/config/custom-models";
import { ModelRegistry, type ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { logger, removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

describe("ModelRegistry runtime provider registration", () => {
	let tempDir: string;
	let modelsJsonPath: string;
	let authStorage: AuthStorage;
	let registry: ModelRegistry;
	let fetchRequests: string[];

	const sourceIds = ["ext://atomic", "ext://runtime", "ext://oauth"];

	// Stub transport: reject every request so refresh("online") drives the full
	// online discovery path with deterministic, instant failures instead of real
	// network. Provider fetches (dynamic + stencil.so) are caught and swallowed,
	// leaving the registry with its bundled catalog plus runtime overlays.
	const offlineFetch: FetchImpl = input => {
		fetchRequests.push(String(input));
		return Promise.reject(new Error("network disabled in model-registry runtime test"));
	};

	beforeEach(async () => {
		fetchRequests = [];
		tempDir = path.join(os.tmpdir(), `pi-test-model-registry-runtime-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		modelsJsonPath = path.join(tempDir, "models.json");
		authStorage = await AuthStorage.create(":memory:");
		registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: offlineFetch });
	});

	afterEach(() => {
		vi.useRealTimers();
		clearCustomApis();
		for (const sourceId of sourceIds) {
			unregisterOAuthProviders(sourceId);
		}
		authStorage.close();
		if (tempDir && fs.existsSync(tempDir)) {
			removeSyncWithRetries(tempDir);
		}
	});

	const baseModel: NonNullable<ProviderConfigInput["models"]>[number] = {
		id: "runtime-model",
		name: "Runtime Model",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	};

	const streamSimple: NonNullable<ProviderConfigInput["streamSimple"]> = () =>
		({}) as unknown as AssistantMessageEventStream;

	function getProviderModels(registry: ModelRegistry, providerName: string) {
		return registry.getAll().filter(model => model.provider === providerName);
	}

	async function expectProviderHeader(
		registry: ModelRegistry,
		providerName: string,
		headerName: string,
		expectedValue: string | undefined,
	): Promise<void> {
		for (const model of getProviderModels(registry, providerName)) {
			expect((await registry.resolveModelHeaders(model))?.[headerName]).toBe(expectedValue);
		}
	}

	async function expectProviderHeaderAcrossRefresh(
		registry: ModelRegistry,
		providerName: string,
		headerName: string,
		expectedValue: string | undefined,
	): Promise<void> {
		await expectProviderHeader(registry, providerName, headerName, expectedValue);
		await registry.refresh("offline");
		await expectProviderHeader(registry, providerName, headerName, expectedValue);
		await registry.refreshProvider(providerName, "offline");
		await expectProviderHeader(registry, providerName, headerName, expectedValue);
	}

	async function drainMicrotasksUntil(predicate: () => boolean, errorMessage: string): Promise<void> {
		for (let i = 0; i < 1000; i++) {
			if (predicate()) return;
			await Promise.resolve();
		}
		throw new Error(errorMessage);
	}

	// `fetchWithRetry` (packages/utils/src/fetch-retry.ts) sends a 599 again after each of these waits:
	// an OpenAI-wire request goes out six times, a Bedrock request five.
	const openAIResendWaits = [500, 1_000, 2_000, 4_000, 8_000];
	const bedrockResendWaits = [500, 1_000, 2_000, 4_000];
	// openai-completions sends the whole request once more, 0.5 s after the first one fails (its
	// replay-safe retry of a provider error), and `fetchWithRetry` sends each one six times.
	const completionsResendWaits = [...openAIResendWaits, 500, ...openAIResendWaits];

	/**
	 * Runs `send` with each retry wait it asks for answered at once, and returns those waits in order.
	 * Both retry layers wait through `scheduler.wait`: `fetchWithRetry` before it sends a 599 again,
	 * and a provider's replay-safe retry before it sends the whole request again. Slept, those waits
	 * took a case 7.5 to 31.5 s, past a test's deadline. A case asserts the exact waits, so a wait
	 * that stops going through `scheduler.wait`, and would be slept, fails it.
	 */
	async function withoutRetryWaits(send: () => Promise<unknown>): Promise<number[]> {
		const waits: number[] = [];
		const wait = vi.spyOn(scheduler, "wait").mockImplementation(async (delayMs, options) => {
			options?.signal?.throwIfAborted();
			waits.push(delayMs);
		});
		try {
			await send();
		} finally {
			wait.mockRestore();
		}
		return waits;
	}

	async function expectModelTransportAcrossRefresh(
		registry: ModelRegistry,
		providerName: string,
		modelId: string,
		baseUrl: string,
		headerName: string,
		headerValue: string | undefined,
	): Promise<void> {
		const model = registry.find(providerName, modelId);
		expect(model?.baseUrl).toBe(baseUrl);
		expect(model && (await registry.resolveModelHeaders(model))?.[headerName]).toBe(headerValue);
		await registry.refresh("offline");
		const refreshed = registry.find(providerName, modelId);
		expect(refreshed?.baseUrl).toBe(baseUrl);
		expect(refreshed && (await registry.resolveModelHeaders(refreshed))?.[headerName]).toBe(headerValue);
		await registry.refreshProvider(providerName, "offline");
		const providerRefreshed = registry.find(providerName, modelId);
		expect(providerRefreshed?.baseUrl).toBe(baseUrl);
		expect(providerRefreshed && (await registry.resolveModelHeaders(providerRefreshed))?.[headerName]).toBe(
			headerValue,
		);
	}

	test("does not discover ClinePass without credentials", async () => {
		const peek = vi.spyOn(authStorage.keys, "peek").mockResolvedValue(undefined);
		try {
			await registry.refresh("online");
		} finally {
			peek.mockRestore();
		}

		expect(fetchRequests).not.toContain("https://api.cline.bot/api/v1/ai/cline/recommended-models");
		expect(registry.find("cline-pass", "kimi-k3")).toBeDefined();
	});

	test("validates provider config before mutating custom API state", () => {
		const beforeAnthropicCount = registry.getAll().filter(model => model.provider === "anthropic").length;

		const invalidConfig: ProviderConfigInput = {
			api: "custom-atomic-api",
			apiKey: "RUNTIME_KEY",
			streamSimple,
			models: [{ ...baseModel, id: "broken" }],
			// baseUrl intentionally missing to force validation failure
		};

		expect(() => registry.registerProvider("atomic-provider", invalidConfig, "ext://atomic")).toThrow(
			'Provider atomic-provider: "baseUrl" is required when defining custom models.',
		);
		expect(getCustomApi("custom-atomic-api")).toBeUndefined();

		const afterAnthropicCount = registry.getAll().filter(model => model.provider === "anthropic").length;
		expect(afterAnthropicCount).toBe(beforeAnthropicCount);
	});

	test("a whitespace registered baseUrl with models fails as an omitted one does", () => {
		const config: ProviderConfigInput = { api: "openai-completions", apiKey: "RUNTIME_KEY", models: [baseModel] };
		const omitted = 'Provider blank-url-runtime: "baseUrl" is required when defining custom models.';
		expect(() => registry.registerProvider("blank-url-runtime", config)).toThrow(omitted);
		expect(() => registry.registerProvider("blank-url-runtime", { ...config, baseUrl: "   " })).toThrow(omitted);
	});

	test.each(["   ", ""])(
		"a registered model's blank baseUrl %j takes the provider's, and a set one still wins",
		blank => {
			const providerRoot = "https://proxy.example.invalid/v1";
			const ownRoot = "https://own.example.invalid/v1";
			registry.registerProvider("blank-url-runtime", {
				baseUrl: providerRoot,
				apiKey: "RUNTIME_KEY",
				api: "openai-completions",
				models: [
					{ ...baseModel, id: "blank-url-model", baseUrl: blank },
					{ ...baseModel, id: "own-url-model", baseUrl: ownRoot },
				],
			});
			expect([
				registry.find("blank-url-runtime", "blank-url-model")?.baseUrl,
				registry.find("blank-url-runtime", "own-url-model")?.baseUrl,
			]).toEqual([providerRoot, ownRoot]);
		},
	);

	test.each([
		{ name: "no registration baseUrl", registration: {} },
		{ name: "a whitespace registration baseUrl", registration: { baseUrl: "   " } },
	])("a rootless row is offered, and its request refuses, under $name", async ({ registration }) => {
		// Whether a request has a root is known at request time, after the transport's own
		// resolution. The registry offers the row; `openai-completions`, which has no endpoint of
		// its own, refuses the request instead of sending it to a relative URL.
		const ownRoot = "https://own.example.invalid/v1";
		registry.registerProvider(
			"blank-url-runtime",
			{
				...registration,
				apiKey: "RUNTIME_KEY",
				api: "openai-completions",
				fetchDynamicModels: async () => [
					{ ...baseModel, id: "blank-url-model", baseUrl: "   " },
					{ ...baseModel, id: "no-url-model" },
					{ ...baseModel, id: "own-url-model", baseUrl: ownRoot },
					{ ...baseModel, id: "padded-url-model", baseUrl: ` ${ownRoot} ` },
				],
			},
			"ext://runtime",
		);
		await registry.refreshRuntimeProviders("online");
		const row = (id: string) => registry.find("blank-url-runtime", id);
		expect({
			blank: row("blank-url-model")?.baseUrl,
			none: row("no-url-model")?.baseUrl,
			own: row("own-url-model")?.baseUrl,
			padded: row("padded-url-model")?.baseUrl,
		}).toEqual({ blank: "", none: "", own: ownRoot, padded: ownRoot });

		const urls: string[] = [];
		const fetch = (async (input: string | URL | Request) => {
			urls.push(input instanceof Request ? input.url : String(input));
			return new Response("{}", { status: 599 });
		}) as typeof globalThis.fetch;
		const rootless = row("blank-url-model");
		if (!rootless) throw new Error("expected the rootless row to be offered");
		const result = await stream(
			rootless,
			{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
			{ apiKey: "RUNTIME_KEY", fetch },
		).result();
		expect({ urls, error: result.errorMessage }).toEqual({
			urls: [],
			error: "OpenAI request setup did not resolve a base URL",
		});
	});

	test.each([
		{
			name: "Moonshot's MOONSHOT_BASE_URL",
			provider: "moonshot",
			api: "openai-completions" as const,
			env: ["MOONSHOT_BASE_URL", "https://api.moonshot.cn/v1"] as const,
			url: "https://api.moonshot.cn/v1/chat/completions",
			waits: completionsResendWaits,
		},
		{
			name: "xAI's XAI_BASE_URL",
			provider: "xai",
			api: "openai-responses" as const,
			env: ["XAI_BASE_URL", "https://xai-proxy.example/v1"] as const,
			url: "https://xai-proxy.example/v1/responses",
			waits: openAIResendWaits,
		},
	])(
		"a rootless row under a provider whose root comes from $name reaches that root",
		async ({ provider, api, env, url, waits }) => {
			// These roots are resolved per provider in the request setup, so only the request knows them.
			const [name, value] = env;
			const previous = Bun.env[name];
			Bun.env[name] = value;
			try {
				registry.registerProvider(
					provider,
					{ api, apiKey: "RUNTIME_KEY", fetchDynamicModels: async () => [{ ...baseModel, id: "rootless-probe" }] },
					"ext://runtime",
				);
				await registry.refreshRuntimeProviders("online");
				const model = registry.find(provider, "rootless-probe");
				const urls: string[] = [];
				const fetch = (async (input: string | URL | Request) => {
					urls.push(input instanceof Request ? input.url : String(input));
					return new Response("{}", { status: 599 });
				}) as typeof globalThis.fetch;
				const asked = model
					? await withoutRetryWaits(() =>
							stream(
								model,
								{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
								{ apiKey: "RUNTIME_KEY", fetch },
							).result(),
						)
					: [];
				expect({ offered: model !== undefined, first: urls[0], waits: asked }).toEqual({
					offered: true,
					first: url,
					waits,
				});
			} finally {
				if (previous === undefined) delete Bun.env[name];
				else Bun.env[name] = previous;
			}
		},
	);

	test("a rootless hosted-image row is offered and generates through its carrier", async () => {
		// `images/openai-hosted.ts` builds the request on the carrier's root, not the image row's.
		registry.registerProvider(
			"image-root-probe",
			{
				api: "openai-responses",
				apiKey: "RUNTIME_KEY",
				fetchDynamicModels: async () => [
					{ ...baseModel, id: "gpt-6-luna", baseUrl: "https://api.openai.com/v1" },
					{ ...baseModel, id: "gpt-image-2", kind: "image" },
				],
			},
			"ext://runtime",
		);
		await registry.refreshRuntimeProviders("online");
		const image = registry.getAll("image").find(model => model.provider === "image-root-probe");
		const carrier = registry.find("image-root-probe", "gpt-6-luna");
		if (!image || !carrier) throw new Error("expected the image row and its carrier to be offered");
		const urls: string[] = [];
		const fetch = (async (input: string | URL | Request) => {
			urls.push(input instanceof Request ? input.url : String(input));
			return Response.json({ output: [{ type: "image_generation_call", result: "UklGRgAAAABXRUJQ" }] });
		}) as typeof globalThis.fetch;
		const result = await generateImage(image, { prompt: "probe" }, { apiKey: "RUNTIME_KEY", carrier, fetch });
		expect({ images: result.images.length, urls }).toEqual({
			images: 1,
			urls: ["https://api.openai.com/v1/responses"],
		});
	});

	test("a row from a second registration takes the URL the first one left", async () => {
		// An omitted field keeps the earlier registration's override, and projection applies that
		// URL; the row must not be judged against the second registration's absent one.
		const relay = "https://relay.example.invalid/v1";
		registry.registerProvider("split-registration", { baseUrl: relay, apiKey: "RUNTIME_KEY" }, "ext://runtime");
		registry.registerProvider(
			"split-registration",
			{ api: "openai-completions", fetchDynamicModels: async () => [{ ...baseModel, id: "relay-model" }] },
			"ext://runtime",
		);
		await registry.refreshRuntimeProviders("online");
		const model = registry.find("split-registration", "relay-model");
		const urls: string[] = [];
		const fetch = (async (input: string | URL | Request) => {
			urls.push(input instanceof Request ? input.url : String(input));
			return new Response("{}", { status: 599 });
		}) as typeof globalThis.fetch;
		const waits = model
			? await withoutRetryWaits(() =>
					stream(
						model,
						{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
						{ apiKey: "RUNTIME_KEY", fetch },
					).result(),
				)
			: [];
		expect({ root: model?.baseUrl, first: urls[0], waits }).toEqual({
			root: relay,
			first: `${relay}/chat/completions`,
			waits: completionsResendWaits,
		});
	});

	test.each([
		{ name: "a URL scoped to another API", scope: "anthropic-messages", host: "generativelanguage.googleapis.com" },
		{ name: "no configured URL", scope: undefined, host: "generativelanguage.googleapis.com" },
		{ name: "a URL scoped to the row's API", scope: "google-generative-ai", host: "scoped-proxy.example.invalid" },
	])(
		"a rootless row takes the configured URL only where its scope covers the row's API: $name",
		async ({ scope, host }) => {
			// models.yml's `api` scopes its `baseUrl` to that API (`resolveProviderBaseUrl`). A row that
			// omits its API uses the registration's; fetched and cache-restored rows follow one rule.
			const provider = "scoped-runtime";
			const source = "ext://scoped-runtime";
			const proxy = "https://scoped-proxy.example.invalid/v1beta";
			fs.writeFileSync(
				modelsJsonPath,
				JSON.stringify({
					providers:
						scope === undefined ? {} : { [provider]: { baseUrl: proxy, api: scope, apiKey: "CONFIG_KEY" } },
				}),
			);
			const sentTo = async (target: ModelRegistry) => {
				const model = target.find(provider, "gemini-probe");
				if (!model) return undefined;
				const urls: string[] = [];
				const fetch = (async (input: string | URL | Request) => {
					urls.push(input instanceof Request ? input.url : String(input));
					return new Response("{}", { status: 599 });
				}) as typeof globalThis.fetch;
				await stream(
					model,
					{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
					{ apiKey: "K", fetch },
				).result();
				return urls[0] && new URL(urls[0]).host;
			};
			const fetched = new ModelRegistry(authStorage, modelsJsonPath, { fetch: offlineFetch });
			fetched.registerProvider(
				provider,
				{
					api: "google-generative-ai",
					apiKey: "RUNTIME_KEY",
					fetchDynamicModels: async () => [{ ...baseModel, id: "gemini-probe" }],
				},
				source,
			);
			await fetched.refreshRuntimeProviders("online");
			const restored = new ModelRegistry(authStorage, modelsJsonPath, { fetch: offlineFetch });
			restored.registerProvider(
				provider,
				{
					api: "google-generative-ai",
					apiKey: "RUNTIME_KEY",
					fetchDynamicModels: async () => {
						throw new Error("extension endpoint down");
					},
				},
				source,
			);
			await restored.refreshRuntimeProviders("offline");
			expect({ fetched: await sentTo(fetched), restored: await sentTo(restored) }).toEqual({
				fetched: host,
				restored: host,
			});
		},
	);

	test.each(
		(
			[
				{
					name: "the scope moves to another API",
					later: { api: "anthropic-messages" },
					host: "generativelanguage.googleapis.com",
				},
				{ name: "the models.yml entry is removed", later: undefined, host: "generativelanguage.googleapis.com" },
				{
					name: "the scope is unchanged",
					later: { api: "google-generative-ai" },
					host: "scoped-proxy.example.invalid",
				},
			] as const
		).flatMap(entry => (["offline", "online-if-uncached"] as const).map(strategy => ({ ...entry, strategy }))),
	)(
		"a restored row takes the URL models.yml applies now, not the one its cache was written under: $name ($strategy)",
		async ({ later, host, strategy }) => {
			// The cache keeps a row's own root, so a row that had none takes the provider's effective
			// URL at each read. A URL the config has since scoped away or removed must not survive in
			// an extension's cached row for the cache's whole lifetime.
			const provider = "restored-scope-runtime";
			const source = "ext://restored-scope-runtime";
			const proxy = "https://scoped-proxy.example.invalid/v1beta";
			const config = (entry: { api: string } | undefined) =>
				fs.writeFileSync(
					modelsJsonPath,
					JSON.stringify({
						providers: entry ? { [provider]: { baseUrl: proxy, ...entry, apiKey: "CONFIG_KEY" } } : {},
					}),
				);
			const registration = (
				fetchDynamicModels: NonNullable<ProviderConfigInput["fetchDynamicModels"]>,
			): ProviderConfigInput => ({ api: "google-generative-ai", apiKey: "RUNTIME_KEY", fetchDynamicModels });

			config({ api: "google-generative-ai" });
			const fetched = new ModelRegistry(authStorage, modelsJsonPath, { fetch: offlineFetch });
			fetched.registerProvider(
				provider,
				registration(async () => [{ ...baseModel, id: "gemini-probe" }]),
				source,
			);
			await fetched.refreshRuntimeProviders("online");
			expect(fetched.find(provider, "gemini-probe")?.baseUrl).toBe(proxy);

			config(later);
			let extensionFetches = 0;
			const restored = new ModelRegistry(authStorage, modelsJsonPath, { fetch: offlineFetch });
			restored.registerProvider(
				provider,
				registration(async () => {
					extensionFetches += 1;
					throw new Error("extension endpoint down");
				}),
				source,
			);
			await restored.refreshRuntimeProviders(strategy);
			const model = restored.find(provider, "gemini-probe");
			const urls: string[] = [];
			const fetch = (async (input: string | URL | Request) => {
				urls.push(input instanceof Request ? input.url : String(input));
				return new Response("{}", { status: 599 });
			}) as typeof globalThis.fetch;
			if (model) {
				await stream(
					model,
					{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
					{ apiKey: "K", fetch },
				).result();
			}
			expect({ offered: model !== undefined, host: urls[0] && new URL(urls[0]).host, extensionFetches }).toEqual({
				offered: true,
				host,
				extensionFetches: 0,
			});
		},
	);

	test.each([
		{ name: "no registration baseUrl", registration: {} },
		{ name: "a whitespace registration baseUrl", registration: { baseUrl: "   " } },
	])("a rootless row whose transport has a default endpoint stays offered, under $name", async ({ registration }) => {
		// Google's and Bedrock's transports send a model with no baseUrl to their own default host,
		// so such a row worked before the blank-root rule and keeps working.
		registry.registerProvider(
			"blank-url-runtime",
			{
				...registration,
				apiKey: "RUNTIME_KEY",
				api: "openai-completions",
				fetchDynamicModels: async () => [
					{ ...baseModel, id: "gemini-probe", api: "google-generative-ai" },
					{ ...baseModel, id: "bedrock-probe", api: "bedrock-converse-stream", baseUrl: "   " },
				],
			},
			"ext://runtime",
		);
		await registry.refreshRuntimeProviders("online");
		const sentTo = async (id: string) => {
			const model = registry.find("blank-url-runtime", id);
			if (!model) return undefined;
			const urls: string[] = [];
			const fetch = (async (input: string | URL | Request) => {
				urls.push(input instanceof Request ? input.url : String(input));
				return new Response("{}", { status: 599 });
			}) as typeof globalThis.fetch;
			const options = { apiKey: "probe-key", fetch, region: "us-east-1" };
			const waits = await withoutRetryWaits(() =>
				stream(model, { messages: [{ role: "user", content: "hi", timestamp: 0 }] }, options).result(),
			);
			return { root: model.baseUrl, host: urls[0] && new URL(urls[0]).host, waits };
		};
		expect({ gemini: await sentTo("gemini-probe"), bedrock: await sentTo("bedrock-probe") }).toEqual({
			gemini: { root: "", host: "generativelanguage.googleapis.com", waits: [] },
			bedrock: { root: "", host: "bedrock-runtime.us-east-1.amazonaws.com", waits: bedrockResendWaits },
		});
	});

	test("a fetched row with a null baseUrl takes the registration's, and its siblings stay", async () => {
		const providerRoot = "https://proxy.example.invalid/v1";
		registry.registerProvider(
			"blank-url-runtime",
			{
				baseUrl: providerRoot,
				apiKey: "RUNTIME_KEY",
				api: "openai-completions",
				fetchDynamicModels: async () => [
					{ ...baseModel, id: "null-url-model", baseUrl: null as unknown as string },
					{ ...baseModel, id: "good-model" },
				],
			},
			"ext://runtime",
		);
		await registry.refreshRuntimeProviders("online");
		expect([
			registry.find("blank-url-runtime", "null-url-model")?.baseUrl,
			registry.find("blank-url-runtime", "good-model")?.baseUrl,
		]).toEqual([providerRoot, providerRoot]);
	});

	test("a null registered baseUrl with models fails as an omitted one does", () => {
		const config: ProviderConfigInput = {
			api: "openai-completions",
			apiKey: "RUNTIME_KEY",
			baseUrl: null as unknown as string,
			models: [baseModel],
		};
		expect(() => registry.registerProvider("blank-url-runtime", config)).toThrow(
			'Provider blank-url-runtime: "baseUrl" is required when defining custom models.',
		);
	});

	test.each(["offline", "online-if-uncached"] as const)(
		"extension rows cached with blank and padded roots are published by the same rule (%s)",
		async strategy => {
			// An earlier release cached each fetched row with the root it came with: blank, empty,
			// valid or padded. A restart restores those rows from the extension's cache, and they
			// must meet the rule a fresh fetch applies.
			const provider = "legacy-root-runtime";
			const source = "ext://runtime";
			const cacheDbPath = path.join(tempDir, "models.db");
			const registration = (fetchDynamicModels: ProviderConfigInput["fetchDynamicModels"]): ProviderConfigInput => ({
				apiKey: "RUNTIME_KEY",
				api: "openai-completions",
				fetchDynamicModels,
			});
			// The extension's cache is keyed by its source, address and key: let one successful
			// fetch name that key, then put an earlier release's rows under it.
			registry.registerProvider(
				provider,
				registration(async () => [{ ...baseModel, id: "key-probe", baseUrl: "https://own.example.invalid/v1" }]),
				source,
			);
			await registry.refreshRuntimeProviders("online");
			registry.clearSourceRegistrations(source);
			const db = new Database(cacheDbPath, { readonly: true });
			const cacheProviderId = db
				.query<{ provider_id: string }, [string]>("SELECT provider_id FROM model_cache WHERE provider_id LIKE ?")
				.all(`${provider}:%`)
				.map(row => row.provider_id);
			db.close();
			expect(cacheProviderId).toHaveLength(1);
			const rows = [
				{ id: "blank-url-model", baseUrl: "   " },
				{ id: "empty-url-model", baseUrl: "" },
				{ id: "own-url-model", baseUrl: "https://own.example.invalid/v1" },
				{ id: "padded-url-model", baseUrl: " https://own.example.invalid/v1 " },
			];
			await resolveProviderModels(
				{
					providerId: provider as Parameters<typeof resolveProviderModels>[0]["providerId"],
					cacheProviderId: cacheProviderId[0],
					staticModels: [],
					cacheDbPath,
					cacheTtlMs: 24 * 60 * 60 * 1000,
					dynamicModelsAuthoritative: true,
					fetchDynamicModels: async () =>
						rows.map(row => {
							const overlay = buildCustomModelOverlay(
								provider,
								row.baseUrl,
								"openai-completions",
								undefined,
								undefined,
								undefined,
								undefined,
								undefined,
								undefined,
								row,
							);
							if (!overlay) throw new Error(`fixture row ${row.id} did not build`);
							return toModelSpec(finalizeCustomModel(overlay, { useDefaults: true }));
						}),
				},
				"online",
			);

			try {
				registry.registerProvider(
					provider,
					registration(async () => {
						throw new Error("extension endpoint down");
					}),
					source,
				);
				await registry.refreshRuntimeProviders(strategy);
				const root = (id: string) => registry.find(provider, id)?.baseUrl;
				expect({
					blank: root("blank-url-model"),
					empty: root("empty-url-model"),
					own: root("own-url-model"),
					padded: root("padded-url-model"),
				}).toEqual({
					blank: "",
					empty: "",
					own: "https://own.example.invalid/v1",
					padded: "https://own.example.invalid/v1",
				});
			} finally {
				registry.clearSourceRegistrations("ext://runtime");
			}
		},
	);

	test("extension runner models keep their kind across refresh", async () => {
		registry.registerProvider(
			"my-gateway",
			{
				baseUrl: "https://gateway.example.com/v1",
				apiKey: "RUNTIME_KEY",
				api: "openai-completions",
				models: [{ ...baseModel, id: "gpt-image-2", api: "openai-images", kind: "image" }],
			},
			"ext://runtime",
		);
		const isGatewayImage = (model: Model<Api>) => model.provider === "my-gateway" && model.id === "gpt-image-2";

		expect(registry.getAvailable("image").some(isGatewayImage)).toBe(true);
		expect(registry.getAll().some(isGatewayImage)).toBe(false);
		await registry.refresh("offline");
		expect(registry.getAll("image").some(isGatewayImage)).toBe(true);
	});

	test("fetchDynamicModels drops a row whose api cannot serve its kind", async () => {
		registry.registerProvider(
			"my-gateway",
			{
				baseUrl: "https://gateway.example.com/v1",
				apiKey: "RUNTIME_KEY",
				api: "openai-completions",
				fetchDynamicModels: async () => [
					{ ...baseModel, id: "mismatched", api: "openai-images", kind: "chat" },
					{ ...baseModel, id: "gpt-image-2", api: "openai-images" },
				],
			},
			"ext://runtime",
		);
		await registry.refreshRuntimeProviders("online");

		expect(registry.find("my-gateway", "mismatched")).toBeUndefined();
		expect(registry.find("my-gateway", "gpt-image-2")).toMatchObject({ kind: "image" });
	});

	test("refreshRuntimeProviders refetches an extension catalog once it is past the TTL", async () => {
		const served = ["old-model"];
		registry.registerProvider(
			"ttl-gateway",
			{
				baseUrl: "https://ttl-gateway.example.com/v1",
				api: "openai-completions",
				fetchDynamicModels: async () => served.map(id => ({ ...baseModel, id })),
			},
			"ext://runtime",
		);
		const startedAt = Date.now();
		try {
			setSystemTime(new Date(startedAt));
			await registry.refreshRuntimeProviders();
			served.push("new-model");
			await registry.refreshRuntimeProviders();
			expect(registry.find("ttl-gateway", "new-model")).toBeUndefined();

			setSystemTime(new Date(startedAt + 3 * 60 * 60 * 1000));
			await registry.refreshRuntimeProviders();
			expect(registry.find("ttl-gateway", "new-model")).toBeDefined();
		} finally {
			setSystemTime();
		}
	});

	test("registerProvider rebuilds inferred computer capability after OpenAI runtime reroutes", async () => {
		const modelId = "gpt-5.4";
		const directModel = registry.find("openai", modelId);
		expect(directModel?.supportsComputerUse).toBe(true);

		registry.registerProvider("openai", { baseUrl: "https://runtime-proxy.example.com/v1" }, "ext://runtime");
		expect(registry.find("openai", modelId)?.supportsComputerUse).toBe(false);

		await registry.refresh("offline");
		expect(registry.find("openai", modelId)?.supportsComputerUse).toBe(false);
		await registry.refreshProvider("openai", "offline");
		expect(registry.find("openai", modelId)?.supportsComputerUse).toBe(false);

		registry.clearSourceRegistrations("ext://runtime");
		expect(registry.find("openai", modelId)?.supportsComputerUse).toBe(true);
	});

	test("config.models re-registration rebuilds inferred capability after a saved transport override", () => {
		const providerName = "openai";
		const modelId = "gpt-5.4";
		const proxyBaseUrl = "https://runtime-proxy.example.com/v1";

		registry.registerProvider(providerName, { baseUrl: proxyBaseUrl }, "ext://runtime");
		registry.registerProvider(
			providerName,
			{
				baseUrl: "https://api.openai.com/v1",
				api: "openai-responses",
				apiKey: "RUNTIME_KEY",
				models: [{ ...baseModel, id: modelId }],
			},
			"ext://runtime",
		);

		const model = registry.find(providerName, modelId);
		expect(model?.baseUrl).toBe(proxyBaseUrl);
		expect(model?.supportsComputerUse).toBe(false);
		expect(model?.supportsComputerUseConfig).toBeUndefined();
	});

	test("registerProvider applies headers-only overrides to existing provider models across refresh", async () => {
		const providerName = "anthropic";
		const runtimeHeader = "X-Runtime-Provider-Header";

		expect(getProviderModels(registry, providerName).length).toBeGreaterThan(1);
		registry.registerProvider(providerName, { headers: { [runtimeHeader]: "runtime-header" } }, "ext://runtime");
		await expectProviderHeaderAcrossRefresh(registry, providerName, runtimeHeader, "runtime-header");

		registry.clearSourceRegistrations("ext://runtime");
		await expectProviderHeader(registry, providerName, runtimeHeader, undefined);
	});

	test("registerProvider keeps runtime header objects live for request-time reads", async () => {
		const providerHeaders: Record<string, string> = { "X-Request-ID": "request-1" };
		const modelHeaders: Record<string, string> = { "X-Message-ID": "message-1" };

		registry.registerProvider(
			"runtime-provider",
			{
				baseUrl: "https://runtime.example.com/v1",
				apiKey: "RUNTIME_KEY",
				api: "openai-completions",
				headers: providerHeaders,
				models: [{ ...baseModel, headers: modelHeaders }],
			},
			"ext://runtime",
		);

		providerHeaders["X-Request-ID"] = "request-2";
		providerHeaders["X-Turn-ID"] = "turn-2";
		modelHeaders["X-Message-ID"] = "message-2";
		modelHeaders["X-Model-Turn-ID"] = "model-turn-2";

		const model = registry.find("runtime-provider", "runtime-model");
		if (!model) throw new Error("Expected runtime model");
		expect(await registry.resolveModelHeaders(model)).toEqual({
			"X-Request-ID": "request-2",
			"X-Turn-ID": "turn-2",
			"X-Message-ID": "message-2",
			"X-Model-Turn-ID": "model-turn-2",
		});
	});

	test("registerProvider applies authHeader overrides to existing provider models across refresh", async () => {
		const providerName = "anthropic";

		expect(getProviderModels(registry, providerName).length).toBeGreaterThan(1);
		registry.registerProvider(providerName, { apiKey: "RUNTIME_AUTH_KEY", authHeader: true }, "ext://runtime");
		await expectProviderHeaderAcrossRefresh(registry, providerName, "Authorization", "Bearer RUNTIME_AUTH_KEY");

		registry.clearSourceRegistrations("ext://runtime");
		await expectProviderHeader(registry, providerName, "Authorization", undefined);
	});

	test("registerProvider applies remoteCompaction-only overrides to existing provider models across refresh", async () => {
		const providerName = "anthropic";
		const overrideEndpoint = "https://runtime.example.com/v1/compact";

		expect(getProviderModels(registry, providerName).length).toBeGreaterThan(1);
		registry.registerProvider(
			providerName,
			{ remoteCompaction: { enabled: false, endpoint: overrideEndpoint } },
			"ext://runtime",
		);

		const expectCompaction = () => {
			for (const model of getProviderModels(registry, providerName)) {
				expect(model.remoteCompaction?.enabled).toBe(false);
				expect(model.remoteCompaction?.endpoint).toBe(overrideEndpoint);
			}
		};
		expectCompaction();
		await registry.refresh("offline");
		expectCompaction();
		await registry.refreshProvider(providerName, "offline");
		expectCompaction();

		registry.clearSourceRegistrations("ext://runtime");
		for (const model of getProviderModels(registry, providerName)) {
			expect(model.remoteCompaction?.endpoint).not.toBe(overrideEndpoint);
		}
	});

	test("refreshRuntimeProviders preserves model-level remoteCompaction over provider defaults", async () => {
		const providerName = "dynamic-compact-provider";
		const providerEndpoint = "https://runtime.example.com/v1/responses/provider-compact";
		const modelEndpoint = "https://runtime.example.com/v1/responses/model-compact";

		registry.registerProvider(
			providerName,
			{
				baseUrl: "https://runtime.example.com/v1",
				apiKey: "RUNTIME_KEY",
				api: "openai-responses",
				remoteCompaction: {
					enabled: true,
					api: "openai-responses",
					endpoint: providerEndpoint,
					model: "provider-compact",
				},
				fetchDynamicModels: async () => [
					{
						...baseModel,
						id: "dynamic-compact-model",
						remoteCompaction: {
							endpoint: modelEndpoint,
							model: "model-compact",
						},
					},
				],
			},
			"ext://runtime",
		);

		await registry.refreshRuntimeProviders("online");
		const model = registry.find(providerName, "dynamic-compact-model");
		expect(model?.remoteCompaction).toEqual({
			enabled: true,
			api: "openai-responses",
			endpoint: modelEndpoint,
			model: "model-compact",
		});
	});
	test("combines static fallback models with dynamic provider discovery", async () => {
		const providerName = "combined-runtime-provider";
		let dynamicFetches = 0;
		registry.registerProvider(
			providerName,
			{
				baseUrl: "https://runtime.example.com/v1",
				apiKey: "RUNTIME_KEY",
				api: "openai-completions",
				models: [{ ...baseModel, id: "fallback-model" }],
				fetchDynamicModels: async () => {
					dynamicFetches++;
					return [{ ...baseModel, id: "dynamic-model" }];
				},
			},
			"ext://runtime",
		);

		await registry.refreshRuntimeProviders("online");

		expect(dynamicFetches).toBe(1);
		expect(registry.find(providerName, "dynamic-model")).toBeDefined();
		expect(registry.find(providerName, "fallback-model")).toBeDefined();
	});

	test("configured discovery suppresses extension fetchDynamicModels for the same provider", async () => {
		const providerName = "runtime-configured-provider";
		fs.writeFileSync(
			modelsJsonPath,
			JSON.stringify({
				providers: {
					[providerName]: {
						baseUrl: "http://127.0.0.1:4893",
						api: "openai-completions",
						auth: "none",
						discovery: { type: "openai-models-list" },
					},
				},
			}),
		);
		const configuredFetch: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:4893/v1/models") {
				return Response.json({
					data: [{ id: "shared-runtime-model", context_length: 32_768 }],
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const configuredRegistry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: configuredFetch });
		let runtimeFetchCalls = 0;
		configuredRegistry.registerProvider(
			providerName,
			{
				baseUrl: "https://runtime.example.com/v1",
				apiKey: "RUNTIME_KEY",
				api: "openai-completions",
				fetchDynamicModels: async () => {
					runtimeFetchCalls++;
					return [{ ...baseModel, id: "shared-runtime-model", contextWindow: 999_999 }];
				},
			},
			"ext://runtime",
		);

		await configuredRegistry.refreshProvider(providerName, "online");

		expect(runtimeFetchCalls).toBe(0);
		expect(configuredRegistry.find(providerName, "shared-runtime-model")?.contextWindow).toBe(32_768);
	});

	test("runtime provider manager supersedes the built-in shared catalog manager", async () => {
		let catalogFetches = 0;
		const catalogFetch: FetchImpl = async input => {
			catalogFetches++;
			throw new Error(`Unexpected built-in catalog fetch: ${String(input)}`);
		};
		const overrideRegistry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: catalogFetch });
		let runtimeFetches = 0;
		overrideRegistry.registerProvider(
			"anthropic",
			{
				baseUrl: "https://runtime.example.com/v1",
				api: "anthropic-messages",
				fetchDynamicModels: async () => {
					runtimeFetches++;
					return [{ ...baseModel, id: "runtime-anthropic-model" }];
				},
			},
			"ext://runtime",
		);

		await overrideRegistry.refreshProvider("anthropic", "online");

		expect(runtimeFetches).toBe(1);
		expect(catalogFetches).toBe(0);
		expect(getProviderModels(overrideRegistry, "anthropic").map(model => model.id)).toEqual([
			"runtime-anthropic-model",
		]);
	});

	test("refreshProvider aborts and retries inherited shared-catalog fetches", async () => {
		vi.useFakeTimers();
		// Pin the keyless premise: a host ANTHROPIC_API_KEY (dev machines, agent
		// harnesses) gives the anthropic manager a fetchDynamicModels hook whose
		// endpoint fetch starts only after the catalog abort — its deadline timer
		// arms after the last advanceTimersByTime and the refresh hangs forever.
		const peekSpy = vi.spyOn(authStorage.keys, "peek").mockResolvedValue(undefined);
		let catalogFetches = 0;
		let abortedFetches = 0;
		const stalledFetch: FetchImpl = (_input, init) => {
			catalogFetches++;
			const { promise, reject } = Promise.withResolvers<Response>();
			const signal = init?.signal;
			if (!signal) {
				reject(new Error("catalog fetch did not receive an abort signal"));
				return promise;
			}
			const rejectAborted = () => {
				abortedFetches++;
				reject(signal.reason);
			};
			if (signal.aborted) {
				rejectAborted();
			} else {
				signal.addEventListener("abort", rejectAborted, { once: true });
			}
			return promise;
		};
		const stalledRegistry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: stalledFetch });

		const firstRefresh = stalledRegistry.refreshProvider("anthropic", "online");
		await drainMicrotasksUntil(() => catalogFetches === 1, "first shared-catalog fetch did not start");
		vi.advanceTimersByTime(9_999);
		await Promise.resolve();
		expect(abortedFetches).toBe(0);
		vi.advanceTimersByTime(1);
		await firstRefresh;
		expect(abortedFetches).toBe(1);

		const secondRefresh = stalledRegistry.refreshProvider("anthropic", "online");
		await drainMicrotasksUntil(() => catalogFetches === 2, "second shared-catalog fetch did not start");
		vi.advanceTimersByTime(10_000);
		await secondRefresh;
		expect(abortedFetches).toBe(2);
		expect(catalogFetches).toBe(2);
		peekSpy.mockRestore();
	});

	test("refreshRuntimeProviders times out extension fetchDynamicModels that never resolves", async () => {
		vi.useFakeTimers();
		const hangingFetch = Promise.withResolvers<readonly NonNullable<ProviderConfigInput["models"]>[number][]>();
		registry.registerProvider(
			"hanging-runtime-provider",
			{
				baseUrl: "https://runtime.example.com/v1",
				apiKey: "RUNTIME_KEY",
				api: "openai-completions",
				fetchDynamicModels: () => hangingFetch.promise,
			},
			"ext://runtime",
		);

		const baselineTimers = vi.getTimerCount();
		let outcome: "resolved" | "rejected" | undefined;
		const refresh = registry.refreshRuntimeProviders("online").then(
			() => {
				outcome = "resolved";
			},
			error => {
				outcome = "rejected";
				throw error;
			},
		);

		await drainMicrotasksUntil(
			() => vi.getTimerCount() > baselineTimers,
			"dynamic fetch timeout timer was not armed",
		);
		expect(outcome).toBeUndefined();
		vi.advanceTimersByTime(14_999);
		await Promise.resolve();
		expect(outcome).toBeUndefined();
		vi.advanceTimersByTime(1);
		await refresh;
		expect(outcome).toBe("resolved");
		expect(registry.find("hanging-runtime-provider", "any-model")).toBeUndefined();
	});

	test("registerProvider preserves explicit thinking and backfills wire facts", () => {
		const config: ProviderConfigInput = {
			baseUrl: "https://runtime.example.com/v1",
			apiKey: "RUNTIME_KEY",
			api: "anthropic-messages",
			models: [
				{
					...baseModel,
					id: "runtime-thinking-model",
					reasoning: true,
					thinking: {
						mode: "anthropic-adaptive",
						efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High],
					},
				},
			],
		};

		registry.registerProvider("runtime-provider", config, "ext://runtime");
		const model = registry.find("runtime-provider", "runtime-thinking-model");

		expect(model?.thinking).toEqual({
			mode: "anthropic-adaptive",
			efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High],
			// Adaptive ladders are wire-exact (no backfilled effortMap); only
			// requiresEffort is backfilled from identity.
			requiresEffort: true,
		});
	});

	test("registerProvider preserves a standalone Codex WebSocket opt-out across refresh", async () => {
		const config: ProviderConfigInput = {
			baseUrl: "https://chatgpt.com/backend-api/codex",
			apiKey: "RUNTIME_KEY",
			api: "openai-codex-responses",
			models: [{ ...baseModel, id: "gpt-5.6-sol", preferWebsockets: false }],
		};

		registry.registerProvider("runtime-codex", config, "ext://runtime");
		expect(registry.find("runtime-codex", "gpt-5.6-sol")?.preferWebsockets).toBe(false);

		await registry.refresh("offline");
		expect(registry.find("runtime-codex", "gpt-5.6-sol")?.preferWebsockets).toBe(false);
	});

	test("registerProvider lets an extension disable WebSockets on a bundled Codex model", () => {
		const config: ProviderConfigInput = {
			baseUrl: "https://chatgpt.com/backend-api/codex",
			apiKey: "RUNTIME_KEY",
			api: "openai-codex-responses",
			models: [{ ...baseModel, id: "gpt-5.4", preferWebsockets: false }],
		};

		registry.registerProvider("openai-codex", config, "ext://runtime");

		expect(registry.find("openai-codex", "gpt-5.4")?.preferWebsockets).toBe(false);
	});

	test("extension-registered models survive refresh('offline') cycle", async () => {
		const config: ProviderConfigInput = {
			baseUrl: "https://runtime.example.com/v1",
			apiKey: "RUNTIME_KEY",
			api: "openai-completions",
			models: [baseModel],
		};

		registry.registerProvider("runtime-provider", config, "ext://runtime");
		expect(registry.find("runtime-provider", "runtime-model")).toBeDefined();

		await registry.refresh("offline");

		const model = registry.find("runtime-provider", "runtime-model");
		expect(model?.baseUrl).toBe("https://runtime.example.com/v1");
		expect(model?.api).toBe("openai-completions");
	});

	test("extension-registered models survive refresh('online') cycle", async () => {
		// The shared registry uses a stub fetch that rejects every request, so
		// refresh("online") exercises the full online discovery path without real
		// network: each provider's fetch fails fast and is swallowed. The contract
		// under test is overlay survival across the online cycle, not discovery.
		const config: ProviderConfigInput = {
			baseUrl: "https://runtime.example.com/v1",
			apiKey: "RUNTIME_KEY",
			api: "openai-completions",
			models: [{ ...baseModel, id: "online-survivor" }],
		};

		registry.registerProvider("runtime-provider", config, "ext://runtime");
		expect(registry.find("runtime-provider", "online-survivor")).toBeDefined();

		await registry.refresh("online");

		const model = registry.find("runtime-provider", "online-survivor");
		expect(model?.api).toBe("openai-completions");
	});

	test("headers-only runtime override preserves existing baseUrl across refresh", async () => {
		const modelId = "runtime-headers-only-baseurl-survivor";
		const overrideBaseUrl = "https://runtime-baseurl.example.com/v1";
		const runtimeHeader = "X-Runtime-Headers-Only";

		registry.registerProvider(
			"runtime-provider",
			{
				baseUrl: "https://runtime.example.com/v1",
				apiKey: "RUNTIME_KEY",
				api: "openai-completions",
				models: [{ ...baseModel, id: modelId }],
			},
			"ext://runtime",
		);
		registry.registerProvider("runtime-provider", { baseUrl: overrideBaseUrl }, "ext://runtime");
		registry.registerProvider(
			"runtime-provider",
			{ headers: { [runtimeHeader]: "runtime-header" } },
			"ext://runtime",
		);

		await expectModelTransportAcrossRefresh(
			registry,
			"runtime-provider",
			modelId,
			overrideBaseUrl,
			runtimeHeader,
			"runtime-header",
		);
		registry.clearSourceRegistrations("ext://runtime");
		expect(registry.find("runtime-provider", modelId)).toBeUndefined();
	});

	test("runtime headers override modelOverrides headers across refresh cycles", async () => {
		const targetModel = registry.getAll().find(model => model.provider === "anthropic");
		if (!targetModel) throw new Error("Expected bundled anthropic model");

		const modelId = targetModel.id;
		const sharedHeader = "X-Shared-Provider-Model-Header";
		const configHeaderValue = "config-header";
		const runtimeHeaderValue = "runtime-header";

		fs.writeFileSync(
			modelsJsonPath,
			JSON.stringify({
				providers: {
					anthropic: { modelOverrides: { [modelId]: { headers: { [sharedHeader]: configHeaderValue } } } },
				},
			}),
		);

		const configuredRegistry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: offlineFetch });
		const configuredModel = configuredRegistry.find("anthropic", modelId);
		expect(configuredModel && (await configuredRegistry.resolveModelHeaders(configuredModel))?.[sharedHeader]).toBe(
			configHeaderValue,
		);

		configuredRegistry.registerProvider(
			"anthropic",
			{ headers: { [sharedHeader]: runtimeHeaderValue } },
			"ext://runtime",
		);
		await expectProviderHeaderAcrossRefresh(configuredRegistry, "anthropic", sharedHeader, runtimeHeaderValue);

		configuredRegistry.clearSourceRegistrations("ext://runtime");
		const restoredModel = configuredRegistry.find("anthropic", modelId);
		expect(restoredModel && (await configuredRegistry.resolveModelHeaders(restoredModel))?.[sharedHeader]).toBe(
			configHeaderValue,
		);
	});

	test("runtime-registered models inherit configured provider guardrails", () => {
		const providerName = "amazon-bedrock";
		const modelId = "runtime-bedrock-model";
		const guardrailIdentifier = "arn:aws:bedrock:eu-west-2:123456789012:guardrail/abcd1234";

		fs.writeFileSync(
			modelsJsonPath,
			JSON.stringify({
				providers: {
					[providerName]: {
						guardrailIdentifier,
						guardrailVersion: "1",
						guardrailTrace: "enabled",
					},
				},
			}),
		);
		const configuredRegistry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: offlineFetch });

		configuredRegistry.registerProvider(
			providerName,
			{
				baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
				apiKey: "RUNTIME_KEY",
				api: "bedrock-converse-stream",
				models: [{ ...baseModel, id: modelId }],
			},
			"ext://runtime",
		);

		const model = configuredRegistry.find(providerName, modelId);
		expect(model?.guardrailIdentifier).toBe(guardrailIdentifier);
		expect(model?.guardrailVersion).toBe("1");
		expect(model?.guardrailTrace).toBe("enabled");
	});

	test("extension-registered API keys survive refresh cycle for auth resolution", async () => {
		// Set up the env var that the apiKey config references
		process.env.TEST_RUNTIME_KEY = "test-value";

		const config: ProviderConfigInput = {
			baseUrl: "https://runtime.example.com/v1",
			apiKey: "TEST_RUNTIME_KEY",
			api: "openai-completions",
			models: [baseModel],
		};

		registry.registerProvider("runtime-provider", config, "ext://runtime");
		expect(registry.authStorage.keys.source("runtime-provider") !== undefined).toBe(true);

		await registry.refresh("offline");

		// The fallback resolver should still find the API key after refresh
		expect(registry.authStorage.keys.source("runtime-provider") !== undefined).toBe(true);

		delete process.env.TEST_RUNTIME_KEY;
	});

	test("extension-registered custom API handler survives model refresh", async () => {
		const config: ProviderConfigInput = {
			baseUrl: "https://runtime.example.com/v1",
			apiKey: "RUNTIME_KEY",
			api: "custom-runtime-api",
			streamSimple,
			models: [baseModel],
		};

		registry.registerProvider("runtime-provider", config, "ext://runtime");
		expect(getCustomApi("custom-runtime-api")).toBeDefined();

		// Custom API registry is separate from model registry — verify it persists
		// Note: refresh clears+re-registers source registrations via sdk.ts,
		// but the custom API registry itself is not cleared by refresh()
		await registry.refresh("offline");

		expect(getCustomApi("custom-runtime-api")).toBeDefined();
	});

	test("re-registering a provider replaces overlays and keeps transport overrides stable", async () => {
		const runtimeHeader = "X-ReRegister-Provider-Header";
		const overrideBaseUrl = "https://runtime-override.example.com/v1";
		const config1: ProviderConfigInput = {
			baseUrl: "https://runtime.example.com/v1",
			apiKey: "RUNTIME_KEY",
			api: "openai-completions",
			models: [{ ...baseModel, id: "model-v1", name: "Model V1" }],
		};
		const config2: ProviderConfigInput = {
			baseUrl: "https://runtime.example.com/v2",
			apiKey: "RUNTIME_KEY",
			api: "openai-completions",
			models: [{ ...baseModel, id: "model-v2", name: "Model V2" }],
		};

		registry.registerProvider("runtime-provider", config1, "ext://runtime");
		registry.registerProvider(
			"runtime-provider",
			{ baseUrl: overrideBaseUrl, headers: { [runtimeHeader]: "runtime-header" } },
			"ext://runtime",
		);
		registry.registerProvider("runtime-provider", config2, "ext://runtime");

		expect(registry.find("runtime-provider", "model-v1")).toBeUndefined();
		await expectModelTransportAcrossRefresh(
			registry,
			"runtime-provider",
			"model-v2",
			overrideBaseUrl,
			runtimeHeader,
			"runtime-header",
		);
	});

	test("provider source handoff does not retain previous source transport overrides", async () => {
		const providerName = "shared-runtime-provider";
		const leakedHeader = "X-Old-Source-Header";
		const sourceBBaseUrl = "https://source-b.example.com/v1";

		registry.registerProvider(
			providerName,
			{
				baseUrl: "https://source-a.example.com/v1",
				apiKey: "KEY_A",
				api: "openai-completions",
				models: [{ ...baseModel, id: "model-a" }],
			},
			"ext://a",
		);
		registry.registerProvider(
			providerName,
			{ baseUrl: "https://override-a.example.com/v1", headers: { [leakedHeader]: "from-source-a" } },
			"ext://a",
		);
		registry.registerProvider(
			providerName,
			{
				baseUrl: sourceBBaseUrl,
				apiKey: "KEY_B",
				api: "openai-completions",
				models: [{ ...baseModel, id: "model-b" }],
			},
			"ext://b",
		);

		expect(registry.find(providerName, "model-a")).toBeUndefined();
		await expectModelTransportAcrossRefresh(
			registry,
			providerName,
			"model-b",
			sourceBBaseUrl,
			leakedHeader,
			undefined,
		);
	});

	test("transport-only source handoff clears previous source headers immediately", async () => {
		const providerName = "anthropic";
		const sourceAHeader = "X-Source-A-Header";
		const sourceBHeader = "X-Source-B-Header";

		registry.registerProvider(providerName, { headers: { [sourceAHeader]: "from-source-a" } }, "ext://a");
		await expectProviderHeader(registry, providerName, sourceAHeader, "from-source-a");

		registry.registerProvider(providerName, { headers: { [sourceBHeader]: "from-source-b" } }, "ext://b");
		await expectProviderHeaderAcrossRefresh(registry, providerName, sourceAHeader, undefined);
		await expectProviderHeader(registry, providerName, sourceBHeader, "from-source-b");
	});

	test("multiple extension providers survive refresh independently", async () => {
		registry.registerProvider(
			"provider-a",
			{
				baseUrl: "https://a.example.com",
				apiKey: "KEY_A",
				api: "openai-completions",
				models: [{ ...baseModel, id: "model-a" }],
			},
			"ext://a",
		);
		registry.registerProvider(
			"provider-b",
			{
				baseUrl: "https://b.example.com",
				apiKey: "KEY_B",
				api: "openai-completions",
				models: [{ ...baseModel, id: "model-b" }],
			},
			"ext://b",
		);

		expect(registry.find("provider-a", "model-a")).toBeDefined();
		expect(registry.find("provider-b", "model-b")).toBeDefined();

		await registry.refresh("offline");

		expect(registry.find("provider-a", "model-a")).toBeDefined();
		expect(registry.find("provider-b", "model-b")).toBeDefined();
	});

	test("clearSourceRegistrations and syncExtensionSources remove source-scoped API and OAuth providers", () => {
		const oauthCredentials: OAuthCredentials = {
			access: "access-token",
			refresh: "refresh-token",
			expires: Date.now() + 60_000,
		};

		const config: ProviderConfigInput = {
			api: "custom-oauth-api",
			streamSimple,
			oauth: {
				name: "Custom OAuth",
				login: async () => oauthCredentials,
				refreshToken: async credentials => credentials,
				getApiKey: credentials => credentials.access,
			},
		};

		registry.registerProvider("oauth-provider", config, "ext://oauth");
		expect(getCustomApi("custom-oauth-api")).toBeDefined();
		expect(getOAuthProviders().some(provider => provider.id === "oauth-provider")).toBe(true);

		registry.clearSourceRegistrations("ext://oauth");
		expect(getCustomApi("custom-oauth-api")).toBeUndefined();
		expect(getOAuthProviders().some(provider => provider.id === "oauth-provider")).toBe(false);

		registry.registerProvider("oauth-provider", config, "ext://oauth");
		expect(getCustomApi("custom-oauth-api")).toBeDefined();
		expect(getOAuthProviders().some(provider => provider.id === "oauth-provider")).toBe(true);

		registry.syncExtensionSources([]);
		expect(getCustomApi("custom-oauth-api")).toBeUndefined();
		expect(getOAuthProviders().some(provider => provider.id === "oauth-provider")).toBe(false);
	});

	test("oauth.modifyModels projection survives refresh and refreshProvider", async () => {
		await authStorage.credentials.set("projecting-provider", {
			type: "oauth",
			access: "access-token",
			refresh: "refresh-token",
			expires: Date.now() + 60_000,
		});

		// Mirrors a credential-aware provider: the registered `models` array is a
		// pre-discovery bootstrap, and modifyModels swaps in the catalog the
		// account actually has.
		const providerHeaders = { "X-Parent": "parent", "X-Mode": "base" };
		const config: ProviderConfigInput = {
			api: "custom-projection-api",
			baseUrl: "https://example.invalid/",
			streamSimple,
			headers: providerHeaders,
			models: [baseModel],
			oauth: {
				name: "Projecting OAuth",
				login: async () => ({ access: "a", refresh: "r", expires: Date.now() + 60_000 }),
				refreshToken: async credentials => credentials,
				getApiKey: credentials => credentials.access,
				modifyModels: models => [
					...models.filter(model => model.provider !== "projecting-provider"),
					{
						...(models.find(model => model.provider === "projecting-provider") as Model<Api>),
						id: "projected-model",
						name: "Projected Model",
						headers: { "X-Mode": "projected" },
					},
				],
			},
		};

		registry.registerProvider("projecting-provider", config, "ext://oauth");

		const projectedIds = () => getProviderModels(registry, "projecting-provider").map(model => model.id);
		expect(projectedIds()).toEqual(["projected-model"]);
		await expectProviderHeader(registry, "projecting-provider", "X-Parent", "parent");
		await expectProviderHeader(registry, "projecting-provider", "X-Mode", "projected");
		providerHeaders["X-Parent"] = "rotated";

		// The model selector reloads the registry offline every time it opens; the
		// projection must not fall back to the bootstrap `models` array.
		await registry.refresh("offline");
		expect(projectedIds()).toEqual(["projected-model"]);
		await expectProviderHeader(registry, "projecting-provider", "X-Parent", "rotated");
		await expectProviderHeader(registry, "projecting-provider", "X-Mode", "projected");

		await registry.refreshProvider("projecting-provider", "offline");
		expect(projectedIds()).toEqual(["projected-model"]);
		await expectProviderHeader(registry, "projecting-provider", "X-Parent", "rotated");
		await expectProviderHeader(registry, "projecting-provider", "X-Mode", "projected");

		registry.clearSourceRegistrations("ext://oauth");
		expect(getProviderModels(registry, "projecting-provider")).toEqual([]);
	});

	test("oauth.modifyModels output is materialized through buildModel", async () => {
		await authStorage.credentials.set("materializing-provider", {
			type: "oauth",
			access: "access-token",
			refresh: "refresh-token",
			expires: Date.now() + 60_000,
		});

		// Extensions author specs, so a hook that builds its own catalog (rather
		// than deriving it from the models it was handed) returns records with no
		// resolved surface at all. The registry must still hand out built models:
		// consumers read `identity` unconditionally.
		const config: ProviderConfigInput = {
			api: "custom-materialize-api",
			baseUrl: "https://example.invalid/",
			streamSimple,
			models: [baseModel],
			oauth: {
				name: "Materializing OAuth",
				login: async () => ({ access: "a", refresh: "r", expires: Date.now() + 60_000 }),
				refreshToken: async credentials => credentials,
				getApiKey: credentials => credentials.access,
				modifyModels: models => [
					...models.filter(model => model.provider !== "materializing-provider"),
					{
						...baseModel,
						id: "claude-sonnet-4-5",
						name: "Synthesized Model",
						provider: "materializing-provider",
						api: "custom-materialize-api",
						baseUrl: "https://example.invalid/",
					} as unknown as Model<Api>,
				],
			},
		};

		registry.registerProvider("materializing-provider", config, "ext://oauth");

		const [projected, ...rest] = getProviderModels(registry, "materializing-provider");
		expect(rest).toEqual([]);
		expect(projected?.id).toBe("claude-sonnet-4-5");
		expect(projected?.identity).toEqual({ class: "anthropic", family: "sonnet", revision: "4.5.0" });
		expect(projected?.tokenizer).toBe("claude-v3");
	});

	test("a spec-shaped projected model keeps its sparse compat override", async () => {
		await authStorage.credentials.set("compat-provider", {
			type: "oauth",
			access: "access-token",
			refresh: "refresh-token",
			expires: Date.now() + 60_000,
		});

		// On a spec the sparse override lives in `compat`, not `compatConfig`, so
		// the row cannot be projected back to spec stage before it is built —
		// that reads the absent `compatConfig` and drops the override, and the
		// request handler stops sending the cache header the extension asked for.
		const config: ProviderConfigInput = {
			api: "openai-completions",
			baseUrl: "https://example.invalid/",
			models: [baseModel],
			oauth: {
				name: "Compat OAuth",
				login: async () => ({ access: "a", refresh: "r", expires: Date.now() + 60_000 }),
				refreshToken: async credentials => credentials,
				getApiKey: credentials => credentials.access,
				modifyModels: models => [
					...models.filter(model => model.provider !== "compat-provider"),
					{
						...baseModel,
						id: "synthesized-model",
						provider: "compat-provider",
						api: "openai-completions",
						baseUrl: "https://example.invalid/",
						compat: { promptCacheSessionHeader: "x-grok-conv-id" },
					} as unknown as Model<Api>,
				],
			},
		};

		registry.registerProvider("compat-provider", config, "ext://oauth");

		const [projected] = getProviderModels(registry, "compat-provider") as Model<"openai-completions">[];
		expect(projected?.id).toBe("synthesized-model");
		expect(projected?.compat?.promptCacheSessionHeader).toBe("x-grok-conv-id");
		expect(projected?.compatConfig).toEqual({ promptCacheSessionHeader: "x-grok-conv-id" });
	});

	test("a throwing modifyModels logs once per distinct failure", async () => {
		await authStorage.credentials.set("noisy-provider", {
			type: "oauth",
			access: "access-token",
			refresh: "refresh-token",
			expires: Date.now() + 60_000,
		});
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

		try {
			registry.registerProvider(
				"noisy-provider",
				{
					api: "custom-noisy-api",
					baseUrl: "https://example.invalid/",
					streamSimple,
					models: [baseModel],
					oauth: {
						name: "Noisy OAuth",
						login: async () => ({ access: "a", refresh: "r", expires: Date.now() + 60_000 }),
						refreshToken: async credentials => credentials,
						getApiKey: credentials => credentials.access,
						modifyModels: () => {
							throw new Error("boom");
						},
					},
				},
				"ext://oauth",
			);

			const modifierWarnings = () =>
				warn.mock.calls.filter(([message]) => String(message).includes("extension model projection failed"));
			expect(modifierWarnings()).toHaveLength(1);
			expect(modifierWarnings()[0]?.[1]).toMatchObject({ provider: "noisy-provider", error: "boom" });

			// Same failure on every later recomposition must not spam the log.
			await registry.refresh("offline");
			expect(modifierWarnings()).toHaveLength(1);
		} finally {
			warn.mockRestore();
		}
	});

	test("a non-idempotent modifyModels does not compound across refreshes", async () => {
		await authStorage.credentials.set("appending-provider", {
			type: "oauth",
			access: "access-token",
			refresh: "refresh-token",
			expires: Date.now() + 60_000,
		});

		// Deliberately append-only: the hook never strips its own prior output, so
		// feeding it an already-projected list would duplicate on every rebuild.
		let projectionCount = 0;
		registry.registerProvider(
			"appending-provider",
			{
				api: "custom-appending-api",
				baseUrl: "https://example.invalid/",
				streamSimple,
				models: [baseModel],
				oauth: {
					name: "Appending OAuth",
					login: async () => ({ access: "a", refresh: "r", expires: Date.now() + 60_000 }),
					refreshToken: async credentials => credentials,
					getApiKey: credentials => credentials.access,
					modifyModels: models => {
						projectionCount += 1;
						const seed = models.find(model => model.provider === "appending-provider") as Model<Api>;
						return [...models, { ...seed, id: `extra-${projectionCount}` }];
					},
				},
			},
			"ext://oauth",
		);

		const ids = () => getProviderModels(registry, "appending-provider").map(model => model.id);
		expect(ids()).toEqual(["runtime-model", "extra-1"]);

		await registry.refresh("offline");
		expect(ids()).toHaveLength(2);

		await registry.refresh("online");
		expect(ids()).toHaveLength(2);
	});

	test("a non-idempotent modifyModels does not compound when another provider registers", async () => {
		// The SDK and CLI loaders drain pending registrations one at a time, so an
		// earlier provider's projection is still in #models when the next arrives.
		const registerAppending = async (providerName: string, apiId: string) => {
			await authStorage.credentials.set(providerName, {
				type: "oauth",
				access: "access-token",
				refresh: "refresh-token",
				expires: Date.now() + 60_000,
			});
			let projectionCount = 0;
			registry.registerProvider(
				providerName,
				{
					api: apiId,
					baseUrl: "https://example.invalid/",
					streamSimple,
					models: [baseModel],
					oauth: {
						name: `${providerName} OAuth`,
						login: async () => ({ access: "a", refresh: "r", expires: Date.now() + 60_000 }),
						refreshToken: async credentials => credentials,
						getApiKey: credentials => credentials.access,
						modifyModels: models => {
							projectionCount += 1;
							const seed = models.find(model => model.provider === providerName) as Model<Api>;
							return [...models, { ...seed, id: `extra-${projectionCount}` }];
						},
					},
				},
				"ext://oauth",
			);
		};

		await registerAppending("appending-first", "custom-appending-first-api");
		expect(getProviderModels(registry, "appending-first").map(model => model.id)).toEqual([
			"runtime-model",
			"extra-1",
		]);

		await registerAppending("appending-second", "custom-appending-second-api");
		// Catalog changes rerun whole-catalog hooks, but each run must start from
		// the unprojected snapshot rather than accumulating prior output.
		expect(getProviderModels(registry, "appending-first")).toHaveLength(2);
		expect(getProviderModels(registry, "appending-second").map(model => model.id)).toEqual([
			"runtime-model",
			"extra-1",
		]);

		await registry.refresh("offline");
		expect(getProviderModels(registry, "appending-first")).toHaveLength(2);
		expect(getProviderModels(registry, "appending-second")).toHaveLength(2);
	});

	test("provider-scoped lookups preserve whole-catalog modifyModels projections", async () => {
		const hiddenModel = registry.getAll().find(model => model.provider === "anthropic");
		await authStorage.credentials.set("filtering-provider", {
			type: "oauth",
			access: "access-token",
			refresh: "refresh-token",
			expires: Date.now() + 60_000,
		});

		registry.registerProvider(
			"filtering-provider",
			{
				api: "custom-filtering-api",
				baseUrl: "https://example.invalid/",
				streamSimple,
				models: [baseModel],
				oauth: {
					name: "Filtering OAuth",
					login: async () => ({ access: "a", refresh: "r", expires: Date.now() + 60_000 }),
					refreshToken: async credentials => credentials,
					getApiKey: credentials => credentials.access,
					modifyModels: models =>
						models.filter(model => model.provider !== hiddenModel?.provider || model.id !== hiddenModel.id),
				},
			},
			"ext://oauth",
		);

		expect(registry.find(hiddenModel!.provider, hiddenModel!.id)).toBeUndefined();
		const refreshPromise = registry.refresh("offline");
		// While refresh is awaiting discovery, lookup takes the provider-scoped composition path.
		expect(registry.find(hiddenModel!.provider, hiddenModel!.id)).toBeUndefined();
		await refreshPromise;
		expect(
			registry.getAll().find(model => model.provider === hiddenModel!.provider && model.id === hiddenModel!.id),
		).toBeUndefined();
	});

	test("provider-scoped lookups do not intern other providers' transient projections", async () => {
		const anthropicId = registry.getAll().find(model => model.provider === "anthropic")?.id;
		await authStorage.credentials.set("changing-provider", {
			type: "oauth",
			access: "access-token",
			refresh: "refresh-token",
			expires: Date.now() + 60_000,
		});
		let projectionCount = 0;
		registry.registerProvider(
			"changing-provider",
			{
				api: "custom-changing-api",
				baseUrl: "https://example.invalid/",
				streamSimple,
				models: [baseModel],
				oauth: {
					name: "Changing OAuth",
					login: async () => ({ access: "a", refresh: "r", expires: Date.now() + 60_000 }),
					refreshToken: async credentials => credentials,
					getApiKey: credentials => credentials.access,
					modifyModels: models => {
						projectionCount += 1;
						return models.map(model =>
							model.provider === "changing-provider"
								? { ...model, name: `projection-${projectionCount}` }
								: model,
						);
					},
				},
			},
			"ext://oauth",
		);

		const refreshPromise = registry.refresh("offline");
		expect(registry.find("anthropic", anthropicId!)).toBeDefined();
		expect(registry.find("changing-provider", "runtime-model")?.name).toBe("projection-3");
		await refreshPromise;
	});

	test("registering another provider reapplies whole-catalog modifyModels projections", async () => {
		await authStorage.credentials.set("filtering-provider", {
			type: "oauth",
			access: "access-token",
			refresh: "refresh-token",
			expires: Date.now() + 60_000,
		});
		registry.registerProvider(
			"filtering-provider",
			{
				api: "custom-filtering-api",
				baseUrl: "https://example.invalid/",
				streamSimple,
				models: [baseModel],
				oauth: {
					name: "Filtering OAuth",
					login: async () => ({ access: "a", refresh: "r", expires: Date.now() + 60_000 }),
					refreshToken: async credentials => credentials,
					getApiKey: credentials => credentials.access,
					modifyModels: models => models.filter(model => model.provider !== "later-provider"),
				},
			},
			"ext://oauth",
		);

		registry.registerProvider(
			"later-provider",
			{
				api: "custom-later-api",
				baseUrl: "https://example.invalid/",
				streamSimple,
				apiKey: "RUNTIME_KEY",
				models: [baseModel],
			},
			"ext://runtime",
		);

		expect(getProviderModels(registry, "later-provider")).toEqual([]);
	});

	test("runtime transport overrides reapply whole-catalog modifyModels projections", async () => {
		const proxyBaseUrl = "https://proxy.example.invalid/v1";
		await authStorage.credentials.set("filtering-provider", {
			type: "oauth",
			access: "access-token",
			refresh: "refresh-token",
			expires: Date.now() + 60_000,
		});
		registry.registerProvider(
			"filtering-provider",
			{
				api: "custom-filtering-api",
				baseUrl: "https://example.invalid/",
				streamSimple,
				models: [baseModel],
				oauth: {
					name: "Filtering OAuth",
					login: async () => ({ access: "a", refresh: "r", expires: Date.now() + 60_000 }),
					refreshToken: async credentials => credentials,
					getApiKey: credentials => credentials.access,
					modifyModels: models =>
						models.filter(model => model.provider !== "anthropic" || model.baseUrl !== proxyBaseUrl),
				},
			},
			"ext://oauth",
		);
		expect(getProviderModels(registry, "anthropic").length).toBeGreaterThan(0);

		registry.registerProvider("anthropic", { baseUrl: proxyBaseUrl }, "ext://runtime");

		expect(getProviderModels(registry, "anthropic")).toEqual([]);
	});

	test("online discovery reapplies modifiers to an unprojected full catalog", async () => {
		const target = registry.getAll().find(model => model.provider === "anthropic");
		await authStorage.credentials.set("renaming-provider", {
			type: "oauth",
			access: "access-token",
			refresh: "refresh-token",
			expires: Date.now() + 60_000,
		});
		registry.registerProvider(
			"renaming-provider",
			{
				api: "custom-renaming-api",
				baseUrl: "https://example.invalid/",
				streamSimple,
				models: [baseModel],
				oauth: {
					name: "Renaming OAuth",
					login: async () => ({ access: "a", refresh: "r", expires: Date.now() + 60_000 }),
					refreshToken: async credentials => credentials,
					getApiKey: credentials => credentials.access,
					modifyModels: models =>
						models.map(model =>
							model.provider === target?.provider && model.id === target.id
								? { ...model, name: `${model.name} projected` }
								: model,
						),
				},
			},
			"ext://oauth",
		);
		registry.registerProvider(
			"dynamic-provider",
			{
				api: "custom-dynamic-api",
				baseUrl: "https://example.invalid/",
				apiKey: "RUNTIME_KEY",
				streamSimple,
				fetchDynamicModels: async () => [{ ...baseModel, id: "dynamic-model" }],
			},
			"ext://runtime",
		);

		expect(registry.find(target!.provider, target!.id)?.name).toBe(`${target!.name} projected`);
		await registry.refreshRuntimeProviders("online");
		expect(registry.find(target!.provider, target!.id)?.name).toBe(`${target!.name} projected`);
	});

	test("a modifyModels that mutates in place then throws cannot corrupt the catalog", async () => {
		await authStorage.credentials.set("mutating-provider", {
			type: "oauth",
			access: "access-token",
			refresh: "refresh-token",
			expires: Date.now() + 60_000,
		});
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

		try {
			const targetBefore = registry.getAll()[0];
			const targetSnapshot = structuredClone(targetBefore!);
			const anthropicBefore = registry.getAll().filter(model => model.provider === "anthropic").length;
			expect(anthropicBefore).toBeGreaterThan(0);

			registry.registerProvider(
				"mutating-provider",
				{
					api: "custom-mutating-api",
					baseUrl: "https://example.invalid/",
					streamSimple,
					models: [baseModel],
					oauth: {
						name: "Mutating OAuth",
						login: async () => ({ access: "a", refresh: "r", expires: Date.now() + 60_000 }),
						refreshToken: async credentials => credentials,
						getApiKey: credentials => credentials.access,
						// Corrupts a model record and its nested cost, wipes the array,
						// then fails. None of those mutations may reach the canonical
						// unprojected catalog used for fallback or later refreshes.
						modifyModels: models => {
							models[0]!.name = "Corrupted by failing hook";
							models[0]!.cost.input = -1;
							models.length = 0;
							throw new Error("mutated then failed");
						},
					},
				},
				"ext://oauth",
			);

			expect(registry.find(targetBefore!.provider, targetBefore!.id)).toEqual(targetSnapshot);
			expect(registry.getAll().filter(model => model.provider === "anthropic")).toHaveLength(anthropicBefore);
			expect(getProviderModels(registry, "mutating-provider").map(model => model.id)).toEqual(["runtime-model"]);

			await registry.refresh("offline");
			expect(registry.find(targetBefore!.provider, targetBefore!.id)).toEqual(targetSnapshot);
			expect(registry.getAll().filter(model => model.provider === "anthropic")).toHaveLength(anthropicBefore);
			expect(getProviderModels(registry, "mutating-provider").map(model => model.id)).toEqual(["runtime-model"]);
		} finally {
			warn.mockRestore();
		}
	});

	test("resolves a configured provider base URL before any model is discovered", () => {
		// `omp usage` constructs a registry and probes credentials immediately, so
		// a discovery-only provider (no bundled rows) has no model to read a URL
		// from yet. Deriving solely from discovered models returned `undefined`
		// here, and the usage probe then sent a proxy-scoped key to the
		// provider's canonical host.
		const providerName = "charm-hyper";
		fs.writeFileSync(
			modelsJsonPath,
			JSON.stringify({ providers: { [providerName]: { baseUrl: "https://gateway.internal" } } }),
		);
		const configured = new ModelRegistry(authStorage, modelsJsonPath, { fetch: offlineFetch });

		// Cache-cold by construction: this provider bundles no rows.
		expect(configured.getAll().some(model => model.provider === providerName)).toBe(false);
		expect(configured.getProviderBaseUrl(providerName)).toBe("https://gateway.internal");
	});

	test("prefers a configured provider base URL over a model-level one", () => {
		// The other half of the precedence contract, and the half a green suite
		// cannot prove: every other `getProviderBaseUrl` caller in these tests
		// stubs the method. `getProviderHeaders` is documented as provider-level
		// "without including per-model overrides", so a provider-scoped accessor
		// must not answer with some model's own baseUrl.
		const providerName = "charm-hyper";
		fs.writeFileSync(
			modelsJsonPath,
			JSON.stringify({
				providers: {
					[providerName]: {
						baseUrl: "https://gateway.internal",
						api: "openai-completions",
						auth: "none",
						models: [{ ...baseModel, id: "glm-5.3", baseUrl: "https://model-level.example/v1" }],
					},
				},
			}),
		);
		const configured = new ModelRegistry(authStorage, modelsJsonPath, { fetch: offlineFetch });

		// The model really does carry a different baseUrl, so this is a genuine
		// conflict rather than a vacuous assertion.
		expect(configured.find(providerName, "glm-5.3")?.baseUrl).toBe("https://model-level.example/v1");
		expect(configured.getProviderBaseUrl(providerName)).toBe("https://gateway.internal");
	});
});
