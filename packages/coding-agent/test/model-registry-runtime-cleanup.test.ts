import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { type AssistantMessageEventStream, clearCustomApis, type FetchImpl, getCustomApi } from "@oh-my-pi/pi-ai";
import { getOAuthProvider } from "@oh-my-pi/pi-ai/oauth";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { resolveModelCacheProviderId, resolveOllamaModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { ModelRegistry, type ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

describe("ModelRegistry runtime source cleanup", () => {
	let authStorage: AuthStorage;

	const sourceId = "ext://runtime-cleanup";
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

	beforeEach(async () => {
		authStorage = await AuthStorage.create(":memory:");
	});

	afterEach(() => {
		vi.restoreAllMocks();
		clearCustomApis();
		authStorage.close();
	});

	test("clearSourceRegistrations removes runtime overlays and fallback auth for that source", () => {
		const registry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
		const config: ProviderConfigInput = {
			baseUrl: "https://runtime.example.com/v1",
			apiKey: "RUNTIME_KEY",
			api: "custom-runtime-cleanup-api",
			streamSimple,
			models: [baseModel],
		};

		registry.registerProvider("runtime-provider", config, sourceId);

		expect(registry.find("runtime-provider", "runtime-model")).toBeDefined();
		expect(registry.authStorage.keys.source("runtime-provider") !== undefined).toBe(true);
		expect(getCustomApi("custom-runtime-cleanup-api")).toBeDefined();

		registry.clearSourceRegistrations(sourceId);

		expect(registry.find("runtime-provider", "runtime-model")).toBeUndefined();
		expect(registry.authStorage.keys.source("runtime-provider") !== undefined).toBe(false);
		expect(getCustomApi("custom-runtime-cleanup-api")).toBeUndefined();
	});

	test("clearing several sources removes each one's providers and rebuilds the catalog once", () => {
		const registry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
		const sources = ["ext://batch-a", "ext://batch-b", "ext://batch-c"];
		sources.forEach((source, index) => {
			registry.registerProvider(
				`batch-provider-${index}`,
				{
					baseUrl: "https://batch.example.com/v1",
					apiKey: "BATCH_KEY",
					api: "openai-responses",
					models: [baseModel],
				},
				source,
			);
		});
		registry.registerProvider(
			"kept-provider",
			{ baseUrl: "https://kept.example.com/v1", apiKey: "KEPT_KEY", api: "openai-responses", models: [baseModel] },
			"ext://kept",
		);

		const clearConfig = vi.spyOn(registry.authStorage.keys, "clearConfig");
		registry.clearSourceRegistrations(sources);

		// Every catalog rebuild clears the config-sourced keys first.
		expect(clearConfig).toHaveBeenCalledTimes(1);
		for (let index = 0; index < sources.length; index++) {
			expect(registry.find(`batch-provider-${index}`, "runtime-model")).toBeUndefined();
		}
		expect(registry.find("kept-provider", "runtime-model")).toBeDefined();
	});

	test("extension rebinding preserves unrelated credential-scoped cached models", async () => {
		using tempDir = TempDir.createSync("@omp-model-registry-rebind-");
		const provider = "opencode-go";
		const apiKey = "opencode-go-test-key";
		const cachedModel = buildModel({
			id: "cached-credential-model",
			name: "Cached Credential Model",
			api: "openai-responses",
			provider,
			baseUrl: "https://opencode.ai/zen/go/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 16_384,
		});
		authStorage.keys.setRuntime(provider, apiKey);
		writeModelCache(
			resolveModelCacheProviderId(provider, { apiKey }),
			Date.now(),
			[cachedModel],
			true,
			"",
			tempDir.join("models.db"),
		);
		const registry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		await registry.hydrateCredentialScopedModelCaches();
		expect(registry.getAvailable().some(model => model.provider === provider && model.id === cachedModel.id)).toBe(
			true,
		);

		for (let cycle = 0; cycle < 2; cycle += 1) {
			registry.registerProvider(
				"runtime-provider",
				{
					baseUrl: "https://runtime.example.com/v1",
					apiKey: "RUNTIME_KEY",
					api: "openai-completions",
					models: [baseModel],
				},
				sourceId,
			);
			registry.clearSourceRegistrations(sourceId);

			expect(registry.getAvailable().some(model => model.provider === provider && model.id === cachedModel.id)).toBe(
				true,
			);
		}
	});

	test("unloading an override-only extension keeps a built-in provider's hydrated discoveries", async () => {
		using tempDir = TempDir.createSync("@omp-model-registry-override-only-");
		const provider = "opencode-go";
		const apiKey = "opencode-go-test-key";
		const cachedModel = buildModel({
			id: "cached-credential-model",
			name: "Cached Credential Model",
			api: "openai-responses",
			provider,
			baseUrl: "https://opencode.ai/zen/go/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 16_384,
		});
		authStorage.keys.setRuntime(provider, apiKey);
		writeModelCache(
			resolveModelCacheProviderId(provider, { apiKey }),
			Date.now(),
			[cachedModel],
			true,
			"",
			tempDir.join("models.db"),
		);
		const registry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		await registry.hydrateCredentialScopedModelCaches();
		expect(registry.getAvailable().some(model => model.provider === provider && model.id === cachedModel.id)).toBe(
			true,
		);

		// An extension registers only a transport override for the built-in
		// provider — no models, no fetchDynamicModels manager.
		registry.registerProvider(provider, { baseUrl: "https://gateway.example.com/v1" }, sourceId);
		expect(registry.find(provider, cachedModel.id)).toBeUndefined();
		registry.clearSourceRegistrations(sourceId);
		// The unload reads the account's list from the cache again, in the background.
		await registry.awaitBackgroundRefresh();

		expect(registry.getAvailable().some(model => model.provider === provider && model.id === cachedModel.id)).toBe(
			true,
		);
	});

	describe("a credential-scoped provider that an extension moves", () => {
		const provider = "opencode-go";
		const apiKey = "opencode-go-test-key";
		const gateway = "https://go-gateway.example/v1";
		const accountModel = (id: string, baseUrl = "https://opencode.ai/zen/go/v1") =>
			buildModel({
				id,
				name: id,
				api: "openai-responses",
				provider,
				baseUrl,
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 16_384,
			});

		for (const moved of [false, true]) {
			test(`a list fetch still running when it ${moved ? "moves lands nothing" : "stays lands its list"}`, async () => {
				using tempDir = TempDir.createSync("@omp-model-registry-move-race-");
				authStorage.keys.setRuntime(provider, apiKey);
				const reached = Promise.withResolvers<void>();
				const answer = Promise.withResolvers<void>();
				const fetch: FetchImpl = async input => {
					const url = new URL(String(input));
					if (url.host === "catalog.stencil.so") return Response.json({});
					if (url.host !== "opencode.ai") throw new Error(`Unexpected request: ${url}`);
					reached.resolve();
					await answer.promise;
					return Response.json({
						data: [{ id: "old-endpoint-model", object: "model", created: 0, owned_by: "x" }],
					});
				};
				const registry = new ModelRegistry(authStorage, tempDir.join("models.yml"), { fetch });
				await registry.hydrateCredentialScopedModelCaches();
				const pass = registry.refreshProvider(provider, "online");
				await reached.promise;
				if (moved) registry.registerProvider(provider, { baseUrl: gateway }, sourceId);
				answer.resolve();
				await pass;
				// Unmoved, the answer lands, so the moved case can tell the answer was dropped.
				expect(registry.find(provider, "old-endpoint-model") !== undefined).toBe(!moved);
			});
		}

		test("a pass that another provider holds open does not land its old list after the move", async () => {
			using tempDir = TempDir.createSync("@omp-model-registry-move-held-");
			const modelsPath = tempDir.join("models.json");
			const cachedModel = accountModel("cached-credential-model");
			authStorage.keys.setRuntime(provider, apiKey);
			writeModelCache(
				resolveModelCacheProviderId(provider, { apiKey }),
				Date.now(),
				[cachedModel],
				true,
				"",
				tempDir.join("models.db"),
			);
			const held = "https://held.example/v1";
			await fs.writeFile(
				modelsPath,
				JSON.stringify({ providers: { openai: { baseUrl: held, ["api" + "Key"]: "held-key" } } }),
			);
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const fetch: FetchImpl = async input => {
				if (String(input).startsWith(held)) {
					started.resolve();
					await release.promise;
					return Response.json({ data: [] });
				}
				return Response.json({});
			};
			try {
				const registry = new ModelRegistry(authStorage, modelsPath, { fetch });
				await registry.hydrateCredentialScopedModelCaches();
				expect(registry.find(provider, cachedModel.id)).toBeDefined();
				const pass = registry.refreshDiscoverableProviders([provider, "openai"], "online");
				await Promise.race([
					started.promise,
					pass.then(() => {
						throw new Error("the held discovery did not start");
					}),
				]);
				expect(registry.getProviderDiscoveryState(provider)?.source).toBe("cache");
				registry.registerProvider(provider, { baseUrl: gateway }, sourceId);
				expect(registry.find(provider, cachedModel.id)).toBeUndefined();
				release.resolve();
				await pass;
				expect(registry.find(provider, cachedModel.id)).toBeUndefined();
			} finally {
				release.resolve();
			}
		});

		const offline: FetchImpl = async input => {
			throw new Error(`Unexpected request: ${String(input)}`);
		};

		/** A registry that loaded the account roster cached for `apiKey`, holding `cachedModel`. */
		async function hydratedAccount(tempDir: TempDir, modelsPath = tempDir.join("models.yml")) {
			const cachedModel = accountModel("cached-credential-model");
			writeModelCache(
				resolveModelCacheProviderId(provider, { apiKey }),
				Date.now(),
				[cachedModel],
				true,
				"",
				tempDir.join("models.db"),
			);
			authStorage.keys.setRuntime(provider, apiKey);
			const registry = new ModelRegistry(authStorage, modelsPath, { fetch: offline });
			await registry.hydrateCredentialScopedModelCaches();
			expect(registry.find(provider, cachedModel.id)).toBeDefined();
			return { registry, cachedModel };
		}

		for (const change of ["a login to another account", "a logout", "no credential change"] as const) {
			test(`unloading reads the account roster of the credential in use, after ${change}`, async () => {
				using tempDir = TempDir.createSync("@omp-model-registry-move-account-");
				const { registry, cachedModel } = await hydratedAccount(tempDir);
				registry.registerProvider(provider, { baseUrl: gateway }, sourceId);
				if (change !== "no credential change") {
					authStorage.keys.setRuntime(provider, change === "a logout" ? "" : "opencode-go-other-key");
					// A login or a logout refreshes the provider.
					await registry.refreshProvider(provider, "offline");
				}
				registry.clearSourceRegistrations(sourceId);
				await registry.awaitBackgroundRefresh();
				expect(registry.find(provider, cachedModel.id) !== undefined).toBe(change === "no credential change");
			});
		}

		test("unloading after an unrelated models config edit gives the account roster back", async () => {
			using tempDir = TempDir.createSync("@omp-model-registry-move-edit-");
			const modelsPath = tempDir.join("models.json");
			const { registry, cachedModel } = await hydratedAccount(tempDir, modelsPath);
			registry.registerProvider(provider, { baseUrl: gateway }, sourceId);
			await fs.writeFile(modelsPath, JSON.stringify({ providers: { zai: { headers: { "x-team": "a" } } } }));
			registry.clearSourceRegistrations(sourceId);
			await registry.awaitBackgroundRefresh();
			expect(registry.find(provider, cachedModel.id)).toBeDefined();
		});

		test("a handoff to another extension at the same endpoint keeps the account roster hidden", async () => {
			using tempDir = TempDir.createSync("@omp-model-registry-move-handoff-");
			const { registry, cachedModel } = await hydratedAccount(tempDir);
			registry.registerProvider(provider, { baseUrl: gateway }, "ext://a");
			expect(registry.find(provider, cachedModel.id)).toBeUndefined();
			registry.registerProvider(provider, { baseUrl: gateway }, "ext://b");
			expect(registry.find(provider, cachedModel.id)).toBeUndefined();
			registry.clearSourceRegistrations("ext://a");
			await registry.awaitBackgroundRefresh();
			expect(registry.find(provider, cachedModel.id)).toBeUndefined();
			registry.clearSourceRegistrations("ext://b");
			await registry.awaitBackgroundRefresh();
			expect(registry.find(provider, cachedModel.id)).toBeDefined();
		});

		// opencode-go's own model-list URL: a registration there does not move it.
		const ownEndpoint = "https://opencode.ai/inference/go/v1";
		for (const { name, source, config } of [
			{
				name: "a handoff to an extension that registers headers only",
				source: "ext://b",
				config: { headers: { "x-team": "b" } },
			},
			{
				name: "a handoff to an extension that registers its own URL",
				source: "ext://b",
				config: { baseUrl: ownEndpoint },
			},
			{ name: "the same extension registering its own URL", source: "ext://a", config: { baseUrl: ownEndpoint } },
		]) {
			test(`after ${name}, the account roster is back while it is loaded and after it unloads`, async () => {
				using tempDir = TempDir.createSync("@omp-model-registry-move-return-");
				const { registry, cachedModel } = await hydratedAccount(tempDir);
				registry.registerProvider(provider, { baseUrl: gateway }, "ext://a");
				expect(registry.find(provider, cachedModel.id)).toBeUndefined();
				registry.registerProvider(provider, config, source);
				await registry.awaitBackgroundRefresh();
				const whileLoaded = registry.find(provider, cachedModel.id) !== undefined;
				registry.clearSourceRegistrations(source);
				await registry.awaitBackgroundRefresh();
				const afterUnload = registry.find(provider, cachedModel.id) !== undefined;
				expect({ whileLoaded, afterUnload }).toEqual({ whileLoaded: true, afterUnload: true });
			});
		}

		for (const { name, source, baseUrl, lands } of [
			{
				name: "a handoff to another extension at the same endpoint",
				source: "ext://b",
				baseUrl: gateway,
				lands: true,
			},
			{
				name: "the same extension registering again at that endpoint",
				source: "ext://a",
				baseUrl: gateway,
				lands: true,
			},
			{
				name: "a handoff to another extension at another endpoint",
				source: "ext://b",
				baseUrl: "https://other-go-gateway.example/v1",
				lands: false,
			},
		]) {
			test(`a list fetch still running at ${name} ${lands ? "lands its list" : "lands nothing"}`, async () => {
				using tempDir = TempDir.createSync("@omp-model-registry-handoff-fetch-");
				const modelsPath = tempDir.join("models.json");
				await fs.writeFile(modelsPath, JSON.stringify({ providers: { [provider]: { ["api" + "Key"]: apiKey } } }));
				const reached = Promise.withResolvers<void>();
				const answer = Promise.withResolvers<void>();
				const fetch: FetchImpl = async input => {
					if (new URL(String(input)).host === "catalog.stencil.so") return Response.json({});
					reached.resolve();
					await answer.promise;
					return Response.json({ data: [{ id: "gateway-listed-model" }] });
				};
				try {
					const registry = new ModelRegistry(authStorage, modelsPath, { fetch });
					await registry.hydrateCredentialScopedModelCaches();
					registry.registerProvider(provider, { baseUrl: gateway }, "ext://a");
					const pass = registry.refreshProvider(provider, "online");
					await Promise.race([
						reached.promise,
						pass.then(() => {
							throw new Error("the list fetch did not start");
						}),
					]);
					registry.registerProvider(provider, { baseUrl, headers: { "x-team": "b" } }, source);
					answer.resolve();
					await pass;
					expect(registry.find(provider, "gateway-listed-model") !== undefined).toBe(lands);
				} finally {
					answer.resolve();
				}
			});
		}

		const otherAccountKey = "opencode-go-other-key";
		const otherGateway = "https://other-go-gateway.example/v1";
		/**
		 * A registry on account one's own list, with each account's list cached at the provider's own endpoint, at
		 * `gateway` and at `otherGateway` (`account-<account>-endpoint-<endpoint>`), and an unscoped list at each.
		 */
		async function accountsAtEndpoints(tempDir: TempDir) {
			const endpoints = [ownEndpoint, gateway, otherGateway];
			for (const [account, key] of [apiKey, otherAccountKey].entries()) {
				for (const [index, baseUrl] of endpoints.entries()) {
					writeModelCache(
						resolveModelCacheProviderId(provider, { apiKey: key, baseUrl }),
						Date.now(),
						[accountModel(`account-${account}-endpoint-${index}`, baseUrl)],
						true,
						"",
						tempDir.join("models.db"),
					);
				}
			}
			for (const baseUrl of endpoints) {
				writeModelCache(
					resolveModelCacheProviderId(provider, { baseUrl }),
					Date.now(),
					[accountModel("unscoped", baseUrl)],
					true,
					"",
					tempDir.join("models.db"),
				);
			}
			authStorage.keys.setRuntime(provider, apiKey);
			const registry = new ModelRegistry(authStorage, tempDir.join("models.yml"), { fetch: offline });
			await registry.hydrateCredentialScopedModelCaches();
			const ids = () =>
				registry
					.getAll()
					.filter(
						model => model.provider === provider && (model.id.startsWith("account-") || model.id === "unscoped"),
					)
					.map(model => model.id)
					.sort();
			expect(ids()).toEqual(["account-0-endpoint-0"]);
			return { registry, ids };
		}

		for (const change of ["a login to another account", "a logout"] as const) {
			test(`a move to a gateway reads no list, and after ${change} there only the current account's list shows`, async () => {
				using tempDir = TempDir.createSync("@omp-model-registry-move-credential-");
				const { registry, ids } = await accountsAtEndpoints(tempDir);
				const login = change === "a login to another account";
				registry.registerProvider(provider, { baseUrl: gateway }, "ext://a");
				await registry.awaitBackgroundRefresh();
				const moved = ids();
				authStorage.keys.setRuntime(provider, login ? otherAccountKey : "");
				await registry.refreshProvider(provider, "offline");
				const changed = ids();
				registry.registerProvider(provider, { baseUrl: ownEndpoint }, "ext://b");
				await registry.awaitBackgroundRefresh();
				const returned = ids();
				registry.clearSourceRegistrations(["ext://a", "ext://b"]);
				await registry.awaitBackgroundRefresh();
				expect({ moved, changed, returned, unloaded: ids() }).toEqual({
					moved: [],
					changed: login ? ["account-1-endpoint-1"] : [],
					returned: login ? ["account-1-endpoint-0"] : [],
					unloaded: login ? ["account-1-endpoint-0"] : [],
				});
			});
		}

		for (const [listed, destination, where] of [
			[provider, ownEndpoint, "its own URL"],
			[provider, otherGateway, "another gateway"],
			["anthropic", otherGateway, "another gateway"],
		] as const) {
			test(`the same extension moving ${listed}, whose list its fetcher gives, to ${where} does not replay that list`, async () => {
				using tempDir = TempDir.createSync("@omp-model-registry-move-fetcher-");
				const { registry } = await accountsAtEndpoints(tempDir);
				const fetchDynamicModels: NonNullable<ProviderConfigInput["fetchDynamicModels"]> = async () => [
					{ ...baseModel, id: "extension-listed", name: "extension-listed" },
				];
				registry.registerProvider(
					listed,
					{ api: "openai-responses", baseUrl: gateway, fetchDynamicModels },
					"ext://a",
				);
				await registry.awaitBackgroundRefresh();
				await registry.refreshProvider(listed, "online");
				expect(registry.find(listed, "extension-listed")).toBeDefined();
				registry.registerProvider(listed, { baseUrl: destination }, "ext://a");
				const immediate = registry.find(listed, "extension-listed") !== undefined;
				await registry.awaitBackgroundRefresh();
				const settled = registry.find(listed, "extension-listed") !== undefined;
				// The extension's own refresh reads its fetcher's cache for the address it now has.
				await registry.refreshRuntimeProviders("offline");
				const ownRefresh = registry.find(listed, "extension-listed") !== undefined;
				expect({ immediate, settled, ownRefresh }).toEqual({ immediate: false, settled: false, ownRefresh: false });
			});
		}

		test("a move with an extension fetcher reads no list that the fetcher cached for another credential", async () => {
			using tempDir = TempDir.createSync("@omp-model-registry-move-runtime-cache-");
			const { registry } = await accountsAtEndpoints(tempDir);
			// The extension's own cache, named by its source, its address and its configured key (none).
			const runtimeCache = `${provider}:runtime-v3:${Bun.hash(`ext://a\0${gateway}\0`).toString(36)}`;
			writeModelCache(
				runtimeCache,
				Date.now(),
				[accountModel("extension-cached", gateway)],
				true,
				"",
				tempDir.join("models.db"),
			);
			authStorage.keys.setRuntime(provider, otherAccountKey);
			const fetchDynamicModels = async (): Promise<never> => {
				throw new Error("offline");
			};
			registry.registerProvider(
				provider,
				{ api: "openai-completions", baseUrl: gateway, fetchDynamicModels },
				"ext://a",
			);
			await registry.awaitBackgroundRefresh();
			expect(registry.find(provider, "extension-cached")).toBeUndefined();
		});

		for (const read of ["an unload", "a registration that returns it"] as const) {
			for (const change of ["a login to another account", "a logout"] as const) {
				test(`the account read that ${read} starts lands nothing when ${change} comes first`, async () => {
					using tempDir = TempDir.createSync("@omp-model-registry-held-read-");
					const { registry, ids } = await accountsAtEndpoints(tempDir);
					registry.registerProvider(provider, { baseUrl: gateway }, "ext://a");
					await registry.awaitBackgroundRefresh();
					// Hold the account read where it looks up account one's key.
					const reached = Promise.withResolvers<void>();
					const release = Promise.withResolvers<void>();
					const peek = authStorage.keys.peek.bind(authStorage.keys);
					let held = false;
					const spy = vi.spyOn(authStorage.keys, "peek").mockImplementation(async (id, options) => {
						const key = await peek(id, options);
						if (id === provider && key === apiKey && !held) {
							held = true;
							reached.resolve();
							await release.promise;
						}
						return key;
					});
					try {
						if (read === "an unload") registry.clearSourceRegistrations("ext://a");
						else registry.registerProvider(provider, { baseUrl: ownEndpoint }, "ext://b");
						await reached.promise;
						const login = change === "a login to another account";
						authStorage.keys.setRuntime(provider, login ? otherAccountKey : "");
						await registry.refreshProvider(provider, "offline");
						const before = ids();
						release.resolve();
						await registry.awaitBackgroundRefresh();
						const current = login ? ["account-1-endpoint-0"] : [];
						expect({ before, after: ids() }).toEqual({ before: current, after: current });
					} finally {
						release.resolve();
						spy.mockRestore();
					}
				});
			}
		}

		/** Extension A lists the provider at `gateway` with its own fetcher, and its list has landed. */
		async function fetcherRowsLanded(tempDir: TempDir) {
			const fixture = await accountsAtEndpoints(tempDir);
			const fetchDynamicModels: NonNullable<ProviderConfigInput["fetchDynamicModels"]> = async () => [
				{ ...baseModel, id: "extension-a-listed", name: "extension-a-listed" },
			];
			fixture.registry.registerProvider(
				provider,
				{ api: "openai-responses", baseUrl: gateway, fetchDynamicModels },
				"ext://a",
			);
			await fixture.registry.refreshRuntimeProviders("online");
			await fixture.registry.awaitBackgroundRefresh();
			expect(fixture.registry.find(provider, "extension-a-listed")).toBeDefined();
			return fixture;
		}

		test("a handoff at the same endpoint to an extension with no fetcher lists the account's list there", async () => {
			using tempDir = TempDir.createSync("@omp-model-registry-handoff-owner-");
			const { registry, ids } = await fetcherRowsLanded(tempDir);
			registry.registerProvider(provider, { baseUrl: gateway }, "ext://b");
			await registry.awaitBackgroundRefresh();
			const withB = { outgoing: registry.find(provider, "extension-a-listed") !== undefined, account: ids() };
			registry.clearSourceRegistrations("ext://b");
			await registry.awaitBackgroundRefresh();
			expect({ withB, afterUnload: ids() }).toEqual({
				withB: { outgoing: false, account: ["account-0-endpoint-1"] },
				afterUnload: ["account-0-endpoint-0"],
			});
		});

		test("a handoff at the same endpoint to another extension's fetcher drops the outgoing fetcher's list", async () => {
			using tempDir = TempDir.createSync("@omp-model-registry-handoff-owner-");
			const { registry, ids } = await fetcherRowsLanded(tempDir);
			const fetchDynamicModels: NonNullable<ProviderConfigInput["fetchDynamicModels"]> = async () => [
				{ ...baseModel, id: "extension-b-listed", name: "extension-b-listed" },
			];
			registry.registerProvider(
				provider,
				{ api: "openai-responses", baseUrl: gateway, fetchDynamicModels },
				"ext://b",
			);
			await registry.awaitBackgroundRefresh();
			expect({ outgoing: registry.find(provider, "extension-a-listed") !== undefined, account: ids() }).toEqual({
				outgoing: false,
				account: [],
			});
		});

		test("a fetch still running when the same extension registers headers only lands its list", async () => {
			using tempDir = TempDir.createSync("@omp-model-registry-handoff-owner-");
			const { registry } = await accountsAtEndpoints(tempDir);
			const reached = Promise.withResolvers<void>();
			const answer = Promise.withResolvers<void>();
			let call = 0;
			const fetchDynamicModels: NonNullable<ProviderConfigInput["fetchDynamicModels"]> = async () => {
				call++;
				if (call === 1) return [{ ...baseModel, id: "extension-a-listed", name: "extension-a-listed" }];
				reached.resolve();
				await answer.promise;
				return [{ ...baseModel, id: "extension-a-later", name: "extension-a-later" }];
			};
			registry.registerProvider(
				provider,
				{ api: "openai-responses", baseUrl: gateway, fetchDynamicModels },
				"ext://a",
			);
			await registry.refreshRuntimeProviders("online");
			await registry.awaitBackgroundRefresh();
			try {
				const pass = registry.refreshProvider(provider, "online");
				await Promise.race([
					reached.promise,
					pass.then(() => {
						throw new Error("the second fetch did not start");
					}),
				]);
				registry.registerProvider(provider, { headers: { "x-team": "a" } }, "ext://a");
				answer.resolve();
				await pass;
				await registry.awaitBackgroundRefresh();
				expect(registry.find(provider, "extension-a-later")).toBeDefined();
			} finally {
				answer.resolve();
			}
		});
	});

	test("extension rebinding discards discoveries removed from the model config", async () => {
		using tempDir = TempDir.createSync("@omp-model-registry-config-rebind-");
		const modelsPath = tempDir.join("models.json");
		const cacheDbPath = tempDir.join("models.db");
		const provider = "configured-ollama";
		const baseUrl = "http://127.0.0.1:11435";
		const discoveredModel = buildModel({
			id: "removed-config-model",
			name: "Removed Config Model",
			api: "openai-completions",
			provider,
			baseUrl,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 16_384,
		});
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					[provider]: {
						baseUrl,
						api: "openai-completions",
						auth: "none",
						discovery: { type: "ollama" },
					},
				},
			}),
		);
		const oldMtime = new Date("2020-01-01T00:00:00Z");
		await fs.utimes(modelsPath, oldMtime, oldMtime);
		writeModelCache(
			resolveOllamaModelCacheProviderId(provider, baseUrl),
			Date.now(),
			[discoveredModel],
			true,
			"",
			cacheDbPath,
		);
		const registry = new ModelRegistry(authStorage, modelsPath);
		await registry.refresh("offline");
		expect(registry.find(provider, discoveredModel.id)).toBeDefined();
		registry.registerProvider(
			"runtime-provider",
			{
				baseUrl: "https://runtime.example.com/v1",
				apiKey: "RUNTIME_KEY",
				api: "openai-completions",
				models: [baseModel],
			},
			sourceId,
		);

		await Bun.write(modelsPath, JSON.stringify({ providers: {} }));
		registry.clearSourceRegistrations(sourceId);

		expect(registry.find(provider, discoveredModel.id)).toBeUndefined();
	});

	test("extension rebinding discards discoveries whose model overrides changed", async () => {
		using tempDir = TempDir.createSync("@omp-model-registry-override-rebind-");
		const modelsPath = tempDir.join("models.json");
		const cacheDbPath = tempDir.join("models.db");
		const provider = "configured-ollama";
		const baseUrl = "http://127.0.0.1:11436";
		const modelId = "override-config-model";
		const discoveredModel = buildModel({
			id: modelId,
			name: "Override Config Model",
			api: "openai-completions",
			provider,
			baseUrl,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 16_384,
		});
		const writeConfig = (modelOverrides: Record<string, unknown> | undefined) =>
			Bun.write(
				modelsPath,
				JSON.stringify({
					providers: {
						[provider]: {
							baseUrl,
							api: "openai-completions",
							auth: "none",
							discovery: { type: "ollama" },
							...(modelOverrides ? { modelOverrides } : {}),
						},
					},
				}),
			);
		await writeConfig({ [modelId]: { headers: { "X-Override": "stale" } } });
		const oldMtime = new Date("2020-01-01T00:00:00Z");
		await fs.utimes(modelsPath, oldMtime, oldMtime);
		writeModelCache(
			resolveOllamaModelCacheProviderId(provider, baseUrl),
			Date.now(),
			[discoveredModel],
			true,
			"",
			cacheDbPath,
		);
		const registry = new ModelRegistry(authStorage, modelsPath);
		await registry.refresh("offline");
		const configured = registry.find(provider, modelId);
		expect(configured && (await registry.resolveModelHeaders(configured))?.["X-Override"]).toBe("stale");
		registry.registerProvider(
			"runtime-provider",
			{
				baseUrl: "https://runtime.example.com/v1",
				apiKey: "RUNTIME_KEY",
				api: "openai-completions",
				models: [baseModel],
			},
			sourceId,
		);

		// Remove the per-model override, keeping the discovery config identical.
		await writeConfig(undefined);
		registry.clearSourceRegistrations(sourceId);

		const restored = registry.find(provider, modelId);
		expect(restored && (await registry.resolveModelHeaders(restored))?.["X-Override"]).toBeUndefined();
	});

	test("unregisterProvider removes only the named provider and its login entry", () => {
		const registry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
		registry.registerProvider(
			"runtime-provider",
			{
				baseUrl: "https://runtime.example.com/v1",
				apiKey: "RUNTIME_KEY",
				api: "custom-runtime-cleanup-api",
				streamSimple,
				models: [baseModel],
				oauth: {
					name: "Runtime Provider",
					login: async () => "runtime-token",
				},
			},
			sourceId,
		);
		registry.registerProvider(
			"peer-provider",
			{
				baseUrl: "https://peer.example.com/v1",
				apiKey: "PEER_KEY",
				api: "openai-completions",
				models: [{ ...baseModel, id: "peer-model" }],
			},
			sourceId,
		);

		expect(getOAuthProvider("runtime-provider")).toBeDefined();
		registry.unregisterProvider("runtime-provider");

		expect(registry.find("runtime-provider", "runtime-model")).toBeUndefined();
		expect(registry.authStorage.keys.source("runtime-provider") !== undefined).toBe(false);
		expect(getOAuthProvider("runtime-provider")).toBeUndefined();
		expect(registry.find("peer-provider", "peer-model")).toBeDefined();
	});

	// Known limit, pinned so that any change to it shows here. After a credential change, an offline refresh that
	// does not reload the models config keeps the rows of the account the provider listed before
	// (`#committedSnapshotSteps` merges by id): a provider-scoped one, or a full one with the config unchanged. No
	// real caller makes one after a credential change: login and logout refresh the provider online, and the
	// full offline refreshes that run later (`reapplyModelPolicies`, `refreshIfStale`) reload the models config
	// first. A caller added on that path must fix the limit first.
	test("known limit: an offline refresh that does not reload the models config keeps the earlier account's list after a login in another process", async () => {
		using tempDir = TempDir.createSync("@omp-model-registry-offline-after-login-");
		const provider = "opencode-go";
		const keys = { a: "known-limit-account-a-key", b: "known-limit-account-b-key" };
		for (const [account, key] of Object.entries(keys)) {
			const model = buildModel({
				id: `known-limit-account-${account}`,
				name: `known-limit-account-${account}`,
				api: "openai-responses",
				provider,
				baseUrl: "https://opencode.ai/zen/go/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 16_384,
			});
			writeModelCache(
				resolveModelCacheProviderId(provider, { apiKey: key }),
				Date.now(),
				[model],
				true,
				"",
				tempDir.join("models.db"),
			);
		}
		const modelsPath = tempDir.join("models.json");
		await fs.writeFile(modelsPath, JSON.stringify({ providers: {} }));
		const offline: FetchImpl = async input => {
			throw new Error(`Unexpected request: ${String(input)}`);
		};
		const ids = (registry: ModelRegistry) =>
			registry
				.getAll()
				.filter(model => model.provider === provider && model.id.startsWith("known-limit-"))
				.map(model => model.id)
				.sort();
		/** Account A's list is committed; another process logs in to account B; then `refresh` runs. */
		const listedAfter = async (name: string, refresh: (registry: ModelRegistry) => Promise<void>) => {
			const authPath = tempDir.join(`${name}-agent.db`);
			const session = await AuthStorage.create(authPath);
			const otherProcess = await AuthStorage.create(authPath);
			try {
				await session.credentials.set(provider, { type: "api_key", key: keys.a, source: "login" });
				const registry = new ModelRegistry(session, modelsPath, { fetch: offline });
				await registry.hydrateCredentialScopedModelCaches();
				expect(ids(registry)).toEqual(["known-limit-account-a"]);
				await otherProcess.credentials.set(provider, { type: "api_key", key: keys.b, source: "login" });
				// The session adopts the other process's login.
				expect(await session.keys.peek(provider)).toBe(keys.b);
				await refresh(registry);
				return ids(registry);
			} finally {
				session.close();
				otherProcess.close();
			}
		};
		const providerScoped = await listedAfter("provider", registry => registry.refreshProvider(provider, "offline"));
		const fullWithoutReload = await listedAfter("full", registry => registry.refresh("offline"));
		// Control: the full offline refresh a real path runs reloads the models config and lists only account B.
		const policyReapply = await listedAfter("reapply", registry => registry.reapplyModelPolicies());
		expect({ providerScoped, fullWithoutReload, policyReapply }).toEqual({
			providerScoped: ["known-limit-account-a", "known-limit-account-b"],
			fullWithoutReload: ["known-limit-account-a", "known-limit-account-b"],
			policyReapply: ["known-limit-account-b"],
		});
	});
});
