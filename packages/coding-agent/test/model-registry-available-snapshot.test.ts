/**
 * Contract: once the full catalog is composed, `ModelRegistry.getAvailable()` returns
 * the same array until an input of its filter changes. Model resolution caches its
 * provider indexes on that array, so a new array on every call refilters the whole
 * catalog and rebuilds every index on every resolve (the session-pod main-thread
 * freezes of 2026-12-28). A changed input — credentials, `disabledProviders`, a
 * registered provider, a process-wide catalog rule — must still give a fresh, correct array, a caller that
 * mutates the shared array must not poison later calls, and a replaced catalog
 * must not stay in memory with the arrays filtered from it.
 */
import { afterEach, describe, expect, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { setRuntimeProviderRule } from "@oh-my-pi/pi-catalog/compat/cascade";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { toPiNativeModelSpec } from "@oh-my-pi/pi-catalog/discovery/pi-native";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { ModelRegistry, type ModelRegistryMirrorBatch } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveModelOverride } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { cfgDisabledProviders } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createExtensionModelQuery } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/model-api";
import { judgeAnswersBoxes } from "@oh-my-pi/pi-coding-agent/judgment/index";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { COLLECT_DEADLINE_MS, collected } from "./helpers/gc";
import { testModel } from "./helpers/t-model-3";

const definition = {
	name: "Fixture",
	reasoning: false,
	input: ["text"] as ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 1024,
};

/**
 * The kinds of the sources a published roster plan names, in order. A layer from before typed plans published one scope
 * string per provider, led by its kind, so a row run against an older registry compares the same thing.
 */
function planKinds(plan: unknown): string[] | undefined {
	if (Array.isArray(plan)) return plan.map((source: { kind: string }) => source.kind);
	return typeof plan === "string" ? [plan.split(":", 1)[0]] : undefined;
}

describe("ModelRegistry.getAvailable snapshot", () => {
	const tempDirs: TempDir[] = [];
	const authStorages: AuthStorage[] = [];

	afterEach(async () => {
		for (const authStorage of authStorages.splice(0)) authStorage.close();
		await Promise.all(tempDirs.splice(0).map(tempDir => tempDir.remove().catch(() => {})));
	});

	async function setup() {
		const tempDir = TempDir.createSync("@model-registry-available-snapshot-");
		tempDirs.push(tempDir);
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorages.push(authStorage);
		const settings = Settings.isolated();
		const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), { settings });
		registry.registerProvider("snapshot-a", {
			api: "openai-completions",
			baseUrl: "https://a.example.invalid/v1",
			apiKey: "key-a",
			models: [{ ...definition, id: "alpha" }],
		});
		// The full catalog, as a running session has it once anything lists every model.
		registry.getAll();
		return { authStorage, settings, registry };
	}

	const ids = (models: readonly { provider: string; id: string }[]) =>
		models.filter(model => model.provider.startsWith("snapshot-")).map(model => `${model.provider}/${model.id}`);

	test("returns the same array while no input changes, so resolver indexes are reused", async () => {
		const { registry, settings } = await setup();
		const first = registry.getAvailable();
		expect(ids(first)).toEqual(["snapshot-a/alpha"]);
		expect(registry.getAvailable()).toBe(first);
		for (let i = 0; i < 3; i++) {
			expect(resolveModelOverride(["snapshot-a/alpha"], registry, settings).model?.id).toBe("alpha");
		}
		expect(registry.getAvailable()).toBe(first);
		// Each kind keeps its own snapshot.
		const all = registry.getAvailable("all");
		expect(registry.getAvailable("all")).toBe(all);
		expect(registry.getAvailable()).toBe(first);
	});

	test("a registry that never listed every model also returns the same array", async () => {
		const tempDir = TempDir.createSync("@model-registry-available-lazy-");
		tempDirs.push(tempDir);
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorages.push(authStorage);
		authStorage.keys.setRuntime("anthropic", "key-anthropic");
		const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), {
			settings: Settings.isolated(),
		});
		const first = registry.getAvailable();
		expect(first.some(model => model.provider === "anthropic")).toBe(true);
		expect(registry.getAvailable()).toBe(first);
		// The same models in the same order as the filtered full catalog.
		const providers = new Set(registry.getAll().map(model => model.provider));
		expect(registry.getAvailableForProviders(providers).map(model => `${model.provider}/${model.id}`)).toEqual(
			first.map(model => `${model.provider}/${model.id}`),
		);
	});

	test("a login reprojects an extension's credential-aware models in a registry not composed yet", async () => {
		const tempDir = TempDir.createSync("@model-registry-available-oauth-");
		tempDirs.push(tempDir);
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorages.push(authStorage);
		const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), {
			settings: Settings.isolated(),
		});
		registry.registerProvider(
			"login-provider",
			{
				api: "openai-completions",
				baseUrl: "https://login.example.invalid/v1",
				apiKey: "fallback-key",
				models: [{ ...definition, id: "bootstrap" }],
				oauth: {
					name: "Login OAuth",
					login: async () => ({ access: "a", refresh: "r", expires: Date.now() + 60_000 }),
					refreshToken: async credentials => credentials,
					getApiKey: credentials => credentials.access,
					modifyModels: models =>
						models.map(model => (model.provider === "login-provider" ? { ...model, id: "after-login" } : model)),
				},
			},
			"ext://login",
		);
		await registry.reapplyModelPolicies();
		const loginIds = () =>
			registry
				.getAvailable()
				.filter(model => model.provider === "login-provider")
				.map(model => model.id);
		expect(loginIds()).toEqual(["bootstrap"]);
		await authStorage.credentials.set("login-provider", {
			type: "oauth",
			access: "a",
			refresh: "r",
			expires: Date.now() + 60_000,
		});
		expect(loginIds()).toEqual(["after-login"]);
	});

	test("a provider disabled or enabled again gives a fresh, correct array", async () => {
		const { registry, settings } = await setup();
		const first = registry.getAvailable();
		cfgDisabledProviders.set(settings, ["snapshot-a"]);
		const disabled = registry.getAvailable();
		expect(disabled).not.toBe(first);
		expect(ids(disabled)).toEqual([]);
		cfgDisabledProviders.set(settings, []);
		expect(ids(registry.getAvailable())).toEqual(["snapshot-a/alpha"]);
	});

	test("a credential added or removed for a provider changes the list at once", async () => {
		const { registry, authStorage } = await setup();
		const hasCerebras = (models: readonly { provider: string }[]) =>
			models.some(model => model.provider === "cerebras");
		const before = registry.getAvailable();
		// Precondition: no Cerebras credential in this environment.
		expect(hasCerebras(before)).toBe(false);
		authStorage.keys.setRuntime("cerebras", "key-cerebras");
		const after = registry.getAvailable();
		expect(after).not.toBe(before);
		expect(hasCerebras(after)).toBe(true);
		expect(ids(after)).toEqual(["snapshot-a/alpha"]);
		authStorage.keys.removeRuntime("cerebras");
		expect(hasCerebras(registry.getAvailable())).toBe(false);
	});

	test("a login or a key change answers what the uncached filter answers", async () => {
		const { registry, authStorage } = await setup();
		const uncached = () =>
			ids(registry.getAvailableForProviders(new Set(registry.getAll().map(model => model.provider))));
		const hasCerebras = () => registry.getAvailable().some(model => model.provider === "cerebras");
		const before = registry.getAvailable();
		expect(hasCerebras()).toBe(false);
		// A login stores a credential, as `omp login` does.
		await authStorage.credentials.set("cerebras", { type: "api_key", key: "key-cerebras", source: "login" });
		expect(registry.getAvailable()).not.toBe(before);
		expect(hasCerebras()).toBe(true);
		// A key change keeps the provider available: the same models, by the uncached filter too.
		authStorage.keys.setRuntime("snapshot-a", "key-a-rotated");
		expect(ids(registry.getAvailable())).toEqual(uncached());
		authStorage.keys.removeRuntime("snapshot-a");
		expect(ids(registry.getAvailable())).toEqual(uncached());
	});

	test("a provider registered again replaces its models", async () => {
		const { registry } = await setup();
		const first = registry.getAvailable();
		registry.registerProvider("snapshot-a", {
			api: "openai-completions",
			baseUrl: "https://a.example.invalid/v2",
			apiKey: "key-a",
			models: [{ ...definition, id: "alpha-2" }],
		});
		const second = registry.getAvailable();
		expect(second).not.toBe(first);
		expect(ids(second)).toEqual(["snapshot-a/alpha-2"]);
		expect(second.find(model => model.id === "alpha-2")?.baseUrl).toBe("https://a.example.invalid/v2");
	});

	test("a caller that mutates the shared array does not poison the next call", async () => {
		const { registry } = await setup();
		const first = registry.getAvailable();
		const count = first.length;
		first.length = 0;
		const next = registry.getAvailable();
		expect(next).not.toBe(first);
		expect(next.length).toBe(count);
		expect(ids(next)).toEqual(["snapshot-a/alpha"]);
		const reordered = registry.getAvailable();
		reordered.reverse();
		if (reordered.length > 1) expect(registry.getAvailable()).not.toBe(reordered);
	});

	// If this regresses, a parked subagent's replaced model stays alive with the arrays filtered from its catalog.
	test("keeps no array filtered from a replaced catalog", async () => {
		const { registry } = await setup();
		const replaced = (() => {
			const chat = registry.getAvailable();
			registry.getAvailable("all");
			return new WeakRef<object>(chat);
		})();
		registry.registerProvider("snapshot-a", {
			api: "openai-completions",
			baseUrl: "https://a.example.invalid/v2",
			apiKey: "key-a",
			models: [{ ...definition, id: "alpha-2" }],
		});
		expect(ids(registry.getAvailable())).toEqual(["snapshot-a/alpha-2"]);
		expect(await collected(replaced, COLLECT_DEADLINE_MS)).toBe(true);
	});

	// The judgment gate keeps the revision it read; it must not keep what was filtered at that revision.
	test("a held catalog revision keeps no array filtered from a replaced catalog", async () => {
		const { registry, settings } = await setup();
		const replaced = (() => {
			const all = registry.getAvailable("all");
			judgeAnswersBoxes(settings, registry);
			return new WeakRef<object>(all);
		})();
		const held = registry.availableCatalogRevision;
		expect(held).toBeDefined();
		registry.registerProvider("snapshot-a", {
			api: "openai-completions",
			baseUrl: "https://a.example.invalid/v2",
			apiKey: "key-a",
			models: [{ ...definition, id: "alpha-2" }],
		});
		expect(ids(registry.getAvailable("all"))).toEqual(["snapshot-a/alpha-2"]);
		expect(await collected(replaced, COLLECT_DEADLINE_MS)).toBe(true);
		expect(held).toBeDefined();
	});

	test("an extension's model list is its own copy", async () => {
		const { registry, settings } = await setup();
		const query = createExtensionModelQuery(
			registry,
			settings,
			() => undefined,
			() => {
				throw new Error("listing reads no router");
			},
		);
		const mine = query.list();
		mine.length = 0;
		expect(ids(query.list())).toEqual(["snapshot-a/alpha"]);
		expect(registry.getAvailable()).not.toBe(query.list());
		// The registry's own array stays stable for the resolver.
		expect(registry.getAvailable()).toBe(registry.getAvailable());
	});

	// An SDK host lists models, enables an extension provider, then signs in with `authStorage.oauth.login()`, which
	// stores the credential and refreshes nothing: the extension's model modifier must still see the login.
	test("a login the registry was not told of reaches an extension's model modifier", async () => {
		const { authStorage, registry } = await setup();
		const provider = "snapshot-late-oauth";
		const credential = () => ({ access: "access", refresh: "refresh", expires: Date.now() + 60_000 });
		registry.registerProvider(
			provider,
			{
				api: "openai-completions",
				baseUrl: "https://late-oauth.example.invalid/v1",
				apiKey: "key-late",
				models: [{ ...definition, id: "bootstrap" }],
				oauth: {
					name: "Late OAuth fixture",
					login: async () => credential(),
					refreshToken: async credentials => credentials,
					getApiKey: credentials => credentials.access,
					modifyModels: models =>
						models.map(model => (model.provider === provider ? { ...model, id: "after-login" } : model)),
				},
			},
			"ext://snapshot-late-oauth",
		);
		const late = () => ids(registry.getAvailable()).filter(id => id.startsWith(`${provider}/`));
		expect(late()).toEqual([`${provider}/bootstrap`]);
		await authStorage.credentials.set(provider, { type: "oauth", ...credential() });
		expect(late()).toEqual([`${provider}/after-login`]);
		// Control: with nothing changed since, the recomposed array is kept.
		expect(registry.getAvailable()).toBe(registry.getAvailable());
	});

	// The same login, read first by a lookup. "a model listing": getAvailable ran before the provider registered, as a
	// session lists models; at 0aa790cc that used lazy provider-scoped composition, so the lookup composed with the live
	// credential. "the same lookup": the lookup answered before the login, and getAll had composed the catalog or the
	// lookup memoized the provider's rows. If this regresses, the lookup answers the rows the modifier made before the
	// login until something calls getAvailable.
	describe("a login the registry was not told of, read first by a lookup", () => {
		const provider = "snapshot-late-lookup";
		const credential = () => ({ access: "access", refresh: "refresh", expires: Date.now() + 60_000 });
		const reads = {
			find: (registry: ModelRegistry) => [
				registry.find(provider, "bootstrap")?.id,
				registry.find(provider, "after-login")?.id,
			],
			getAvailableForProviders: (registry: ModelRegistry) =>
				ids(registry.getAvailableForProviders(new Set([provider]))),
			getProviderModels: (registry: ModelRegistry) => registry.getProviderModels(provider).map(model => model.id),
			getAll: (registry: ModelRegistry) => ids(registry.getAll()).filter(id => id.startsWith(`${provider}/`)),
		};
		async function inputs() {
			const tempDir = TempDir.createSync("@model-registry-available-late-lookup-");
			tempDirs.push(tempDir);
			const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
			authStorages.push(authStorage);
			const build = (listFirst: boolean) => {
				const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), {
					settings: Settings.isolated(),
				});
				if (listFirst) registry.getAvailable();
				registry.registerProvider(
					provider,
					{
						api: "openai-completions",
						baseUrl: "https://late-lookup.example.invalid/v1",
						apiKey: "key-late",
						models: [{ ...definition, id: "bootstrap" }],
						oauth: {
							name: "Late lookup OAuth fixture",
							login: async () => credential(),
							refreshToken: async credentials => credentials,
							getApiKey: credentials => credentials.access,
							modifyModels: models =>
								models.map(model => (model.provider === provider ? { ...model, id: "after-login" } : model)),
						},
					},
					"ext://snapshot-late-lookup",
				);
				return registry;
			};
			const login = () => authStorage.credentials.set(provider, { type: "oauth", ...credential() });
			return { build, login };
		}
		test.each([
			["find", "a model listing"],
			["getAvailableForProviders", "a model listing"],
			["getProviderModels", "a model listing"],
			["find", "the same lookup"],
			["getProviderModels", "the same lookup"],
			["getAll", "the same lookup"],
		] as const)("%s, after %s before the login, answers what a fresh registry answers", async (read, before) => {
			const { build, login } = await inputs();
			const registry = build(before === "a model listing");
			if (before === "the same lookup") expect(JSON.stringify(reads[read](registry))).toContain("bootstrap");
			await login();
			const changed = reads[read](registry);
			// Oracle: a registry built after the login.
			const expected = reads[read](build(false));
			expect(JSON.stringify(expected)).toContain("after-login");
			expect(changed).toEqual(expected);
		});

		// If this regresses, a lookup that follows the login leaves the registry without its composed catalog, and
		// getAvailable composes a new array on every call.
		test("after a lookup follows the login, getAvailable keeps one array", async () => {
			const { build, login } = await inputs();
			const registry = build(true);
			await login();
			expect(registry.find(provider, "after-login")?.id).toBe("after-login");
			expect(registry.getAvailable()).toBe(registry.getAvailable());
		});
	});

	// A registration can change which rows the filter keeps without replacing the catalog or changing any provider's
	// availability: a provider that registers its own fetcher stops taking its roster from its endpoint, so the rows
	// that roster hid are offered again. If this regresses, the gateway's roster keeps hiding them until a rebuild.
	test("a fetcher registered for a redirected provider offers the rows its endpoint roster hid", async () => {
		const tempDir = TempDir.createSync("@model-registry-available-roster-");
		tempDirs.push(tempDir);
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorages.push(authStorage);
		const gateway = "https://roster-gateway.example.invalid/v1";
		const provider = "anthropic";
		const source = "ext://model-registry-available-roster";
		const listed = "claude-sonnet-4-5";
		const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), {
			settings: Settings.isolated(),
			cacheDbPath: path.join(tempDir.path(), "models.db"),
			fetch: async input =>
				String(input).startsWith(`${gateway}/models`)
					? Response.json({ data: [{ id: listed }], has_more: false })
					: new Response("", { status: 404 }),
		});
		try {
			const rows = () =>
				registry
					.getAvailable()
					.filter(model => model.provider === provider)
					.map(model => model.id);
			registry.registerProvider(provider, { api: "anthropic-messages", baseUrl: gateway, apiKey: "key" }, source);
			await registry.refreshProvider(provider, "online");
			// The gateway lists one model, so its roster hides the rest of the provider's catalog.
			expect(registry.followsEndpointList(provider)).toBe(true);
			expect(rows()).toEqual([listed]);
			expect(registry.getAll("all").some(model => model.provider === provider && model.id !== listed)).toBe(true);

			registry.registerProvider(provider, { api: "anthropic-messages", fetchDynamicModels: async () => [] }, source);
			expect(registry.followsEndpointList(provider)).toBe(false);
			expect(rows()).toEqual(
				registry
					.getAvailableForProviders(new Set([provider]))
					.filter(model => model.provider === provider)
					.map(model => model.id),
			);
			expect(rows().length).toBeGreaterThan(1);
			// Control: with nothing changed since, the array is kept.
			expect(registry.getAvailable()).toBe(registry.getAvailable());
		} finally {
			registry.dispose();
		}
	});

	// A process-wide `endpoint-hosts` rule can make the gateway the provider's own endpoint with no registration, no
	// new catalog array and no change in any provider's availability. At its own endpoint a provider takes no roster
	// from the gateway and offers its catalog and its own stored list, as a registry built after the rule does. If this
	// regresses, the registry keeps the gateway's roster and hides the rows it hid, `find` included, or getAvailable
	// keeps the array it filtered while that roster still applied.
	describe("after an endpoint-hosts rule makes the gateway the provider's own endpoint", () => {
		const gateway = "https://roster-gateway.example.invalid/v1";
		const provider = "anthropic";
		const listed = "claude-sonnet-4-5";
		const unlisted = "claude-opus-4-5";
		// A row in the provider's own stored list: a registry that reads that list at the provider's own endpoint offers
		// it; while the gateway's roster applies, nothing offers it.
		const stored = "claude-stored-own-endpoint";
		const ofProvider = (models: readonly { provider: string; id: string }[]) =>
			models.filter(model => model.provider === provider).map(model => model.id);

		// Each row names how the provider reaches the gateway (a registration, or the models config), whether its
		// catalog was composed before the rule, and what happened after it. A row composed before the rule reads a
		// list first (getAll, then getAvailable); a row composed only after it reads a lookup first
		// (getAvailableForProviders and find, on a registry not composed yet).
		test.each([
			["composed before the rule", "registered", true, undefined],
			["composed only after the rule", "registered", false, undefined],
			["registered again after the rule", "registered", true, "register"],
			// A forced static reload that keeps the runtime discovery and runs none for this provider.
			["another provider refreshed after the rule", "registered", true, "reload"],
			["configured in the models config, composed before the rule", "configured", true, undefined],
		] as const)("%s, every answer equals a fresh registry's", async (_title, setup, composedBefore, after) => {
			const tempDir = TempDir.createSync("@model-registry-available-endpoint-hosts-");
			tempDirs.push(tempDir);
			const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
			authStorages.push(authStorage);
			const cacheDbPath = path.join(tempDir.path(), "models.db");
			const modelsPath = path.join(tempDir.path(), "models.json");
			const bundled = getBundledModel(provider, listed);
			writeModelCache(
				resolveModelCacheProviderId(provider),
				Date.now(),
				[{ ...bundled, id: stored, name: "Stored row" }],
				false,
				"",
				cacheDbPath,
			);
			const config = { api: "anthropic-messages", baseUrl: gateway, apiKey: "key" } as const;
			if (setup === "configured") {
				await Bun.write(
					modelsPath,
					JSON.stringify({ providers: { [provider]: { baseUrl: gateway, apiKey: "key" } } }),
				);
			}
			const registries: ModelRegistry[] = [];
			/** A registry of the same inputs (the provider at the gateway and the stored lists). */
			const build = () => {
				const registry = new ModelRegistry(authStorage, modelsPath, {
					settings: Settings.isolated(),
					cacheDbPath,
					fetch: async input =>
						String(input).startsWith(`${gateway}/models`)
							? Response.json({ data: [{ id: listed }], has_more: false })
							: new Response("", { status: 404 }),
				});
				registries.push(registry);
				if (setup === "registered") registry.registerProvider(provider, config);
				return registry;
			};
			const lists = (registry: ModelRegistry) => ({
				all: ofProvider(registry.getAll()),
				available: ofProvider(registry.getAvailable()),
			});
			const lookups = (registry: ModelRegistry) => ({
				direct: ofProvider(registry.getAvailableForProviders(new Set([provider]))),
				unlisted: registry.find(provider, unlisted)?.id,
				stored: registry.find(provider, stored)?.id,
			});
			const answers = (registry: ModelRegistry) =>
				composedBefore
					? { ...lists(registry), ...lookups(registry) }
					: { ...lookups(registry), ...lists(registry) };
			try {
				const registry = build();
				await registry.refreshProvider(provider, "online");
				// The gateway lists one model, so its roster hides the rest of the provider's catalog.
				expect(registry.followsEndpointList(provider)).toBe(true);
				if (composedBefore) expect(ofProvider(registry.getAvailable())).toEqual([listed]);
				const catalog = composedBefore ? registry.catalogRevision : undefined;
				const availability = composedBefore ? registry.availableCatalogRevision : undefined;
				const epoch = registry.compositionEpoch;

				setRuntimeProviderRule(provider, { "endpoint-hosts": [new URL(gateway).hostname] });
				// Nothing this registry tracks changed: no registration, the same catalog array, the same availability.
				expect(registry.compositionEpoch).toBe(epoch);
				if (composedBefore) {
					expect(registry.catalogRevision).toBe(catalog!);
					expect(registry.availableCatalogRevision).toBe(availability);
				}
				expect(registry.followsEndpointList(provider)).toBe(false);
				if (after === "register") registry.registerProvider(provider, config);
				if (after === "reload") {
					await registry.refreshProvider("openai", "offline", { refreshCommandCredentials: true });
				}
				const changed = answers(registry);
				// Oracle: a registry built after the rule from the same inputs.
				const expected = answers(build());
				expect(expected.direct).toEqual(expected.available);
				expect(expected.available).toEqual(expect.arrayContaining([listed, unlisted, stored]));
				expect(expected.all).toEqual(expect.arrayContaining(expected.available));
				expect(expected.unlisted).toBe(unlisted);
				expect(expected.stored).toBe(stored);
				expect(changed).toEqual(expected);
			} finally {
				setRuntimeProviderRule(provider, undefined);
				for (const registry of registries) registry.dispose();
			}
		});
	});

	// An extension's own fetcher answers for the provider's roster whatever an `endpoint-hosts` rule makes of its
	// endpoint: a registry built after the rule change with the same fetcher offers what the fetcher listed. If this
	// regresses, the rule change drops the fetcher's roster and the provider's whole catalog is offered again.
	test.each([
		["added", false],
		["removed", true],
	] as const)(
		"an endpoint-hosts rule %s keeps the roster of the extension fetcher that owns it",
		async (_change, ruleFirst) => {
			const tempDir = TempDir.createSync("@model-registry-available-fetcher-rule-");
			tempDirs.push(tempDir);
			const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
			authStorages.push(authStorage);
			const provider = "anthropic";
			const id = "claude-from-the-extension-fetcher";
			const gateway = "https://fetcher-gateway.example.invalid/v1";
			const rule = { "endpoint-hosts": [new URL(gateway).hostname] };
			const registries: ModelRegistry[] = [];
			let fetches = 0;
			const build = async () => {
				const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), {
					settings: Settings.isolated(),
					cacheDbPath: path.join(tempDir.path(), `models-${registries.length}.db`),
					fetch: async () => {
						throw new Error("the extension's fetcher lists this provider");
					},
				});
				registries.push(registry);
				registry.registerProvider(provider, {
					api: "anthropic-messages",
					baseUrl: gateway,
					apiKey: "key",
					fetchDynamicModels: async () => {
						fetches++;
						return [{ ...definition, id }];
					},
				});
				await registry.refreshRuntimeProviders("online");
				return registry;
			};
			const answers = (registry: ModelRegistry) => ({
				found: registry.find(provider, id)?.id,
				direct: registry
					.getAvailableForProviders(new Set([provider]))
					.filter(model => model.provider === provider)
					.map(model => model.id),
				available: registry
					.getAvailable()
					.filter(model => model.provider === provider)
					.map(model => model.id),
			});
			try {
				setRuntimeProviderRule(provider, ruleFirst ? rule : undefined);
				const registry = await build();
				expect(registry.followsEndpointList(provider)).toBe(false);
				expect(answers(registry)).toEqual({ found: id, direct: [id], available: [id] });
				setRuntimeProviderRule(provider, ruleFirst ? undefined : rule);
				const changed = answers(registry);
				// Oracle: a registry built after the rule change with the same fetcher.
				const expected = answers(await build());
				expect(expected).toEqual({ found: id, direct: [id], available: [id] });
				expect(changed).toEqual(expected);
				// The fetcher ran once for each registry: the rule change started no pass of its own.
				expect(fetches).toBe(2);
			} finally {
				setRuntimeProviderRule(provider, undefined);
				for (const registry of registries) registry.dispose();
			}
		},
	);

	// A refresh that starts after an `endpoint-hosts` rule change asks the provider's new roster owner. A read while it
	// runs must not move the owner under it: the pass lands, as it does in a registry built after the change. If this
	// regresses, the read aborts the pass and the endpoint's roster never lands.
	test.each([["refreshProvider"], ["refreshDiscoverableProviders"]] as const)(
		"a read during a %s that started under a new endpoint-hosts rule lets its roster land",
		async refresh => {
			const tempDir = TempDir.createSync("@model-registry-available-refresh-rule-");
			tempDirs.push(tempDir);
			const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
			authStorages.push(authStorage);
			const provider = "anthropic";
			const listed = "claude-sonnet-4-5";
			const gateway = "https://refresh-gateway.example.invalid/v1";
			const registries: ModelRegistry[] = [];
			type Gate = {
				request: PromiseWithResolvers<AbortSignal | null | undefined>;
				release: PromiseWithResolvers<void>;
			};
			const build = (gate?: Gate) => {
				const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), {
					settings: Settings.isolated(),
					cacheDbPath: path.join(tempDir.path(), `models-${registries.length}.db`),
					fetch: async (input, init) => {
						if (!String(input).startsWith(`${gateway}/models`)) return new Response("", { status: 404 });
						if (gate) {
							gate.request.resolve(init?.signal);
							await gate.release.promise;
						}
						return Response.json({ data: [{ id: listed }], has_more: false });
					},
				});
				registries.push(registry);
				registry.registerProvider(provider, { api: "anthropic-messages", baseUrl: gateway, apiKey: "key" });
				return registry;
			};
			const run = (registry: ModelRegistry) =>
				refresh === "refreshProvider"
					? registry.refreshProvider(provider, "online")
					: registry.refreshDiscoverableProviders([provider], "online");
			const offered = (registry: ModelRegistry) =>
				registry
					.getAvailableForProviders(new Set([provider]))
					.filter(model => model.provider === provider)
					.map(model => model.id);
			const gate: Gate = { request: Promise.withResolvers(), release: Promise.withResolvers() };
			let pass: Promise<void> | undefined;
			try {
				setRuntimeProviderRule(provider, { "endpoint-hosts": [new URL(gateway).hostname] });
				const registry = build(gate);
				// At its own endpoint the provider offers its catalog; the full catalog is composed.
				expect(registry.followsEndpointList(provider)).toBe(false);
				expect(offered(registry).length).toBeGreaterThan(1);
				registry.getAvailable();
				setRuntimeProviderRule(provider, undefined);
				expect(registry.followsEndpointList(provider)).toBe(true);
				pass = run(registry);
				const signal = await Promise.race([
					gate.request.promise,
					pass.then(() => {
						throw new Error("the gateway was never asked for its roster");
					}),
				]);
				offered(registry);
				const abortedByRead = signal?.aborted ?? false;
				gate.release.resolve();
				await pass;
				const changed = { abortedByRead, offered: offered(registry) };
				// Oracle: a registry built after the rule change, refreshed the same way.
				const fresh = build();
				await run(fresh);
				const expected = { abortedByRead: false, offered: offered(fresh) };
				expect(expected.offered).toEqual([listed]);
				expect(changed).toEqual(expected);
			} finally {
				gate.release.resolve();
				await pass?.catch(() => {});
				setRuntimeProviderRule(provider, undefined);
				for (const registry of registries) registry.dispose();
			}
		},
	);

	// A running registry asks each endpoint roster again one period after an online pass, so it follows the endpoint's
	// list without a restart; a pass that found no roster arms nothing. When an `endpoint-hosts` rule removed later
	// moves a provider onto the gateway's roster, a read that follows the change must arm that refresh, as a registry
	// built after the change does at its online pass. If this regresses, nothing asks the gateway again until a restart
	// or a manual refresh, and the provider never offers the gateway's list.
	test("an endpoint-hosts rule removed after an online pass arms the refresh of the gateway's roster", async () => {
		const tempDir = TempDir.createSync("@model-registry-available-resume-rule-");
		tempDirs.push(tempDir);
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorages.push(authStorage);
		const provider = "anthropic";
		const listed = "claude-sonnet-4-5";
		const gateway = "https://resume-gateway.example.invalid/v1";
		// The roster refresh period (ENDPOINT_ROSTER_CACHE_TTL_MS).
		const period = 30 * 60 * 1000;
		const registries: ModelRegistry[] = [];
		/** A registry and how many times it asked the gateway for its list. */
		type Counted = { registry: ModelRegistry; asked: () => number };
		const build = (): Counted => {
			let asked = 0;
			const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), {
				settings: Settings.isolated(),
				cacheDbPath: path.join(tempDir.path(), `models-${registries.length}.db`),
				fetch: async input => {
					if (!String(input).startsWith(`${gateway}/models`)) return new Response("", { status: 404 });
					asked++;
					return Response.json({ data: [{ id: listed }], has_more: false });
				},
			});
			registries.push(registry);
			registry.registerProvider(provider, { api: "anthropic-messages", baseUrl: gateway, apiKey: "key" });
			return { registry, asked: () => asked };
		};
		/** How many times the gateway is asked in the next period, and what the provider offers after it. */
		const nextPeriod = async ({ registry, asked }: Counted) => {
			const before = asked();
			vi.advanceTimersByTime(period);
			await registry.awaitBackgroundRefresh();
			return {
				asked: asked() - before,
				offered: registry
					.getAvailableForProviders(new Set([provider]))
					.filter(model => model.provider === provider)
					.map(model => model.id),
			};
		};
		vi.useFakeTimers();
		try {
			setRuntimeProviderRule(provider, { "endpoint-hosts": [new URL(gateway).hostname] });
			const running = build();
			// At its own endpoint the provider has no roster, so the online pass arms no refresh.
			await running.registry.refreshProvider(provider, "online");
			expect(running.registry.followsEndpointList(provider)).toBe(false);
			setRuntimeProviderRule(provider, undefined);
			expect(running.registry.followsEndpointList(provider)).toBe(true);
			running.registry.getAvailable();
			const changed = await nextPeriod(running);
			running.registry.dispose();
			// Oracle: a registry built after the rule change, with the same online pass.
			const fresh = build();
			await fresh.registry.refreshProvider(provider, "online");
			const expected = await nextPeriod(fresh);
			expect(expected).toEqual({ asked: 1, offered: [listed] });
			expect(changed).toEqual(expected);
		} finally {
			vi.useRealTimers();
			setRuntimeProviderRule(provider, undefined);
			for (const registry of registries) registry.dispose();
		}
	});

	// A mirror (a worker thread's replica) takes the provider's discovered roster from its owner's change batches. When
	// a read on the owner follows an `endpoint-hosts` rule change and drops the gateway's roster, the owner must publish
	// that change, so a subscribed mirror answers what the owner and a registry built after the rule answer. The mirror
	// reads a stored roster itself (a session started from an earlier run's stored list), so it must also forget the
	// gateway's stored list, which no stored list of the provider's own replaces when it has none. The provider's own
	// stored list that the mirror reads then must stay whichever batch of the owner's arrives after that read, and must
	// go when the owner's next pass replaces it. If this regresses, the mirror keeps the gateway's roster until a later
	// change of the owner's is published, keeps the gateway's stored rows, loses its own stored rows, or offers them
	// beside the next pass's roster.
	test.each([
		[
			"an online pass landed the gateway's roster; the provider has a stored list of its own",
			"online",
			true,
			"batch",
		],
		["the gateway's roster came from its stored list; the provider has none of its own", "stored", false, "batch"],
		["the mirror reads after its owner, before the owner's batch arrives", "online", true, "read before batch"],
		[
			"the mirror reads first, then the owner publishes a change that reads no catalog",
			"online",
			true,
			"mirror first",
		],
		["the owner's next online pass replaces the stored list the mirror read", "online", true, "next pass"],
	] as const)(
		"a subscribed mirror follows the roster its owner dropped after an endpoint-hosts rule: %s",
		async (_title, roster, ownList, order) => {
			const tempDir = TempDir.createSync("@model-registry-available-mirror-rule-");
			tempDirs.push(tempDir);
			const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
			authStorages.push(authStorage);
			const provider = "anthropic";
			const listed = "claude-sonnet-4-5";
			// A model only the gateway lists: offered while its roster applies, by no registry after the rule.
			const gatewayOnly = "claude-gateway-only-mirror";
			const unlisted = "claude-opus-4-5";
			// A row of the provider's own stored list, offered at its own endpoint.
			const stored = "claude-stored-own-endpoint";
			// A row of a newer list of the provider's own that another session stores in the shared cache.
			const newer = "claude-stored-newer";
			const gateway = "https://mirror-gateway.example.invalid/v1";
			const cacheDbPath = path.join(tempDir.path(), "models.db");
			const modelsPath = path.join(tempDir.path(), "models.json");
			/** Stores `id` as the provider's own list. */
			const storeOwnList = (id: string) =>
				writeModelCache(
					resolveModelCacheProviderId(provider),
					Date.now(),
					[{ ...getBundledModel(provider, listed), id, name: "Stored row" }],
					false,
					"",
					cacheDbPath,
				);
			if (ownList) storeOwnList(stored);
			const registries: ModelRegistry[] = [];
			/** A registry of the same inputs; a mirror of `owner` when one is given. */
			const make = (owner?: ModelRegistry) => {
				const registry = new ModelRegistry(authStorage, modelsPath, {
					settings: Settings.isolated(),
					cacheDbPath,
					owner,
					fetch: async input =>
						String(input).startsWith(`${gateway}/models`)
							? Response.json({ data: [{ id: listed }, { id: gatewayOnly }], has_more: false })
							: new Response("", { status: 404 }),
				});
				registries.push(registry);
				if (!owner)
					registry.registerProvider(provider, { api: "anthropic-messages", baseUrl: gateway, apiKey: "key" });
				return registry;
			};
			const ofProvider = (models: readonly { provider: string; id: string }[]) =>
				models.filter(model => model.provider === provider).map(model => model.id);
			const answers = (registry: ModelRegistry) => ({
				direct: ofProvider(registry.getAvailableForProviders(new Set([provider]))),
				unlisted: registry.find(provider, unlisted)?.id,
				gatewayOnly: registry.find(provider, gatewayOnly)?.id,
				stored: registry.find(provider, stored)?.id,
				available: ofProvider(registry.getAvailable()),
			});
			let unsubscribe: (() => void) | undefined;
			try {
				if (roster === "stored") {
					// An earlier run's online pass stored the gateway's roster; this session reads it and asks nothing.
					const earlier = make();
					await earlier.refreshProvider(provider, "online");
					earlier.dispose();
				}
				const owner = make();
				if (roster === "online") await owner.refreshProvider(provider, "online");
				const mirror = make(owner);
				let delivered = 0;
				const subscription = owner.subscribeMirror(batch => {
					delivered++;
					mirror.applyMirrorBatch(batch);
				});
				unsubscribe = subscription.unsubscribe;
				mirror.applyMirrorBatch(subscription.snapshot);
				// Before the rule the mirror offers the gateway's roster, as its owner does.
				expect(ofProvider(mirror.getAvailable()).sort()).toEqual([gatewayOnly, listed].sort());

				setRuntimeProviderRule(provider, { "endpoint-hosts": [new URL(gateway).hostname] });
				if (order === "mirror first") {
					// The mirror follows the rule and reads the provider's own stored list. An extension sync that clears
					// no source reads no catalog on the owner, so its batch still marks the gateway's pass as replacing
					// that list.
					answers(mirror);
					owner.syncExtensionSources([]);
					await Promise.resolve();
					expect(delivered).toBe(1);
				}
				const sent = delivered;
				let ownerAnswers = answers(owner);
				if (order === "read before batch") {
					expect(delivered).toBe(sent);
					answers(mirror);
				}
				// The owner queues its change batch as a microtask during that read; it runs before this continuation.
				await Promise.resolve();
				if (order !== "batch") expect(delivered).toBe(sent + 1);
				if (order === "next pass") {
					expect(answers(mirror).stored).toBe(stored);
					// Another session stores a newer list of the provider's own, which the owner's next pass reads and
					// replaces the stored list with.
					storeOwnList(newer);
					await owner.refreshProvider(provider, "online");
					ownerAnswers = answers(owner);
				}
				const mirrorAnswers = answers(mirror);
				// Oracle: a registry built from the same inputs after the rule (and the owner's next pass).
				const expected = answers(make());
				expect(expected.available).toEqual(
					expect.arrayContaining(order === "next pass" ? [listed, unlisted, newer] : [listed, unlisted]),
				);
				expect(expected.stored).toBe(ownList && order !== "next pass" ? stored : undefined);
				expect(expected.gatewayOnly).toBe(order === "next pass" ? gatewayOnly : undefined);
				expect({ owner: ownerAnswers, mirror: mirrorAnswers }).toEqual({ owner: expected, mirror: expected });
			} finally {
				unsubscribe?.();
				setRuntimeProviderRule(provider, undefined);
				for (const registry of registries) registry.dispose();
			}
		},
	);

	/** A step around an `endpoint-hosts` rule change between an owner and a subscribed mirror. */
	type RuleStep = "rule" | "owner read" | "mirror read" | "gateway batch" | "owner batch" | "next pass";

	/**
	 * Every order of the steps around a rule change: the rule change, a read on the owner (which follows it), a read on
	 * the mirror, the delivery of the batch the gateway's online pass queued before the rule, the delivery of the
	 * owner's later batches, and, in some orders, the owner's next online pass. The owner's read follows the rule, its
	 * later batches are delivered after that read and after the gateway's batch, and its next pass comes after the rule.
	 */
	function ruleStepOrders(): RuleStep[][] {
		const orders: RuleStep[][] = [];
		const place = (rest: readonly RuleStep[], order: RuleStep[]): void => {
			if (rest.length === 0) {
				const at = (step: RuleStep) => order.indexOf(step);
				if (
					at("rule") < at("owner read") &&
					at("owner read") < at("owner batch") &&
					at("gateway batch") < at("owner batch") &&
					(!order.includes("next pass") || at("rule") < at("next pass"))
				) {
					orders.push(order);
				}
				return;
			}
			for (const step of rest) {
				const others = rest.filter(other => other !== step);
				place(others, [...order, step]);
			}
		};
		const steps: RuleStep[] = ["rule", "owner read", "mirror read", "gateway batch", "owner batch"];
		place(steps, []);
		place([...steps, "next pass"], []);
		return orders;
	}

	// A mirror's batches can arrive late, and its reads can come before or after them, in any order around a rule
	// change. In every order, once the owner has followed the rule and every batch has arrived, the mirror must answer
	// what the owner and a registry built from the same inputs then answer. If this regresses, some order leaves the
	// mirror without the provider's own stored rows, or with rows of a list that was replaced.
	test("a mirror answers as its owner and a fresh registry in each order of steps around a rule change", async () => {
		const orders = ruleStepOrders();
		// 15 orders without the owner's next pass and 66 with it: an enumeration that lost orders would check less.
		expect(orders.length).toBe(81);
		const provider = "anthropic";
		const listed = "claude-sonnet-4-5";
		// A model only the gateway lists.
		const gatewayOnly = "claude-gateway-only-order";
		// A row of the provider's own stored list, and of a newer one another session stores before the next pass.
		const stored = "claude-stored-own-endpoint";
		const newer = "claude-stored-newer";
		const gateway = "https://order-gateway.example.invalid/v1";
		/** What a registry offers of the provider. */
		interface Answers {
			available: string[];
			stored: string | undefined;
			newer: string | undefined;
			gatewayOnly: string | undefined;
		}
		const answers = (registry: ModelRegistry): Answers => ({
			available: registry
				.getAvailable()
				.filter(model => model.provider === provider)
				.map(model => model.id),
			stored: registry.find(provider, stored)?.id,
			newer: registry.find(provider, newer)?.id,
			gatewayOnly: registry.find(provider, gatewayOnly)?.id,
		});
		/** How `actual` differs from `expected`, or undefined when it does not. */
		const difference = (actual: Answers, expected: Answers): string | undefined => {
			if (Bun.deepEquals(actual, expected)) return undefined;
			const missing = expected.available.filter(id => !actual.available.includes(id));
			const extra = actual.available.filter(id => !expected.available.includes(id));
			if (missing.length > 0 || extra.length > 0)
				return `lacks [${missing.join(", ")}], has extra [${extra.join(", ")}]`;
			if (!Bun.deepEquals(actual.available, expected.available)) return "offers the same rows in another order";
			const { stored: storedId, newer: newerId, gatewayOnly: gatewayOnlyId } = actual;
			return `finds ${JSON.stringify({ stored: storedId, newer: newerId, gatewayOnly: gatewayOnlyId })}`;
		};
		const failures: string[] = [];
		for (const order of orders) {
			const tempDir = TempDir.createSync("@model-registry-available-mirror-order-");
			tempDirs.push(tempDir);
			const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
			authStorages.push(authStorage);
			const cacheDbPath = path.join(tempDir.path(), "models.db");
			const modelsPath = path.join(tempDir.path(), "models.json");
			const storeOwnList = (id: string) =>
				writeModelCache(
					resolveModelCacheProviderId(provider),
					Date.now(),
					[{ ...getBundledModel(provider, listed), id, name: "Stored row" }],
					false,
					"",
					cacheDbPath,
				);
			storeOwnList(stored);
			const registries: ModelRegistry[] = [];
			/** A registry of the same inputs; a mirror of `owner` when one is given. */
			const make = (owner?: ModelRegistry) => {
				const registry = new ModelRegistry(authStorage, modelsPath, {
					settings: Settings.isolated(),
					cacheDbPath,
					owner,
					fetch: async input =>
						String(input).startsWith(`${gateway}/models`)
							? Response.json({ data: [{ id: listed }, { id: gatewayOnly }], has_more: false })
							: new Response("", { status: 404 }),
				});
				registries.push(registry);
				if (!owner)
					registry.registerProvider(provider, { api: "anthropic-messages", baseUrl: gateway, apiKey: "key" });
				return registry;
			};
			const pending: ModelRegistryMirrorBatch[] = [];
			let unsubscribe: (() => void) | undefined;
			try {
				const owner = make();
				const mirror = make(owner);
				const subscription = owner.subscribeMirror(batch => pending.push(batch));
				unsubscribe = subscription.unsubscribe;
				mirror.applyMirrorBatch(subscription.snapshot);
				const deliver = (count: number) => {
					for (const batch of pending.splice(0, count)) mirror.applyMirrorBatch(batch);
				};
				await owner.refreshProvider(provider, "online");
				await Promise.resolve();
				// The batches the gateway's online pass queued before the rule; without one no order delays it.
				const gatewayBatches = pending.length;
				expect(gatewayBatches).toBeGreaterThan(0);
				for (const step of order) {
					if (step === "rule") setRuntimeProviderRule(provider, { "endpoint-hosts": [new URL(gateway).hostname] });
					else if (step === "owner read") answers(owner);
					else if (step === "mirror read") answers(mirror);
					else if (step === "gateway batch") deliver(gatewayBatches);
					else if (step === "owner batch") deliver(pending.length);
					else {
						storeOwnList(newer);
						await owner.refreshProvider(provider, "online");
					}
					// A batch the step queued (a read that followed the rule, or a pass) is queued before the next step.
					await Promise.resolve();
				}
				const ownerAnswers = answers(owner);
				await Promise.resolve();
				deliver(pending.length);
				const mirrorAnswers = answers(mirror);
				// Oracle: a registry built from the same inputs after every step.
				const expected = answers(make());
				const nextPass = order.includes("next pass");
				expect(expected.stored).toBe(nextPass ? undefined : stored);
				expect(expected.newer).toBe(nextPass ? newer : undefined);
				expect(expected.gatewayOnly).toBe(nextPass ? gatewayOnly : undefined);
				const mirrorDiff = difference(mirrorAnswers, expected);
				const ownerDiff = difference(ownerAnswers, expected);
				if (mirrorDiff || ownerDiff) {
					failures.push(
						`${order.join(" > ")}: mirror ${mirrorDiff ?? "matches"}; owner ${ownerDiff ?? "matches"}`,
					);
				}
			} finally {
				unsubscribe?.();
				setRuntimeProviderRule(provider, undefined);
				for (const registry of registries) registry.dispose();
			}
		}
		expect(failures).toEqual([]);
	}, 120_000);

	/** What a registry offers of the rule rig's provider: its listings, in order, and a lookup of each id asked. */
	interface RuleAnswers {
		available: string[];
		direct: string[];
		found: (string | undefined)[];
	}

	/** Registries of one set of inputs: `anthropic` registered at a gateway whose list adds `gatewayOnly`. */
	interface RuleRig {
		readonly provider: string;
		readonly listed: string;
		readonly gateway: string;
		/** The rule that makes the gateway the provider's own endpoint. */
		readonly hostRule: Readonly<Record<string, unknown>>;
		/** Stores `id` as the provider's own list, which it reads at its own endpoint. */
		storeOwnList(id: string): void;
		/** Runs `hook` once, as the next request to the gateway's list arrives and before it is answered. */
		onNextGatewayFetch(hook: () => void): void;
		/** A registry registered at the gateway, with `rules` when given; a mirror of `owner` when one is given. */
		make(owner?: ModelRegistry, rules?: Readonly<Record<string, unknown>>): ModelRegistry;
		answers(registry: ModelRegistry, ids: readonly string[]): RuleAnswers;
		dispose(): void;
	}

	async function ruleRig(name: string, gatewayOnly: string, port?: number): Promise<RuleRig> {
		const tempDir = TempDir.createSync(`@model-registry-available-${name}-`);
		tempDirs.push(tempDir);
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorages.push(authStorage);
		const provider = "anthropic";
		const listed = "claude-sonnet-4-5";
		const gateway = `https://${name}.example.invalid${port === undefined ? "" : `:${port}`}/v1`;
		const cacheDbPath = path.join(tempDir.path(), "models.db");
		const modelsPath = path.join(tempDir.path(), "models.json");
		const registries: ModelRegistry[] = [];
		let nextFetchHook: (() => void) | undefined;
		const ofProvider = (models: readonly { provider: string; id: string }[]) =>
			models.filter(model => model.provider === provider).map(model => model.id);
		return {
			provider,
			listed,
			gateway,
			hostRule: { "endpoint-hosts": [new URL(gateway).hostname] },
			storeOwnList: id => {
				writeModelCache(
					resolveModelCacheProviderId(provider),
					Date.now(),
					[{ ...getBundledModel(provider, listed), id, name: "Stored row" }],
					false,
					"",
					cacheDbPath,
				);
			},
			onNextGatewayFetch: hook => {
				nextFetchHook = hook;
			},
			make: (owner, rules) => {
				const registry = new ModelRegistry(authStorage, modelsPath, {
					settings: Settings.isolated(),
					cacheDbPath,
					owner,
					fetch: async input => {
						if (!String(input).startsWith(`${gateway}/models`)) return new Response("", { status: 404 });
						const hook = nextFetchHook;
						nextFetchHook = undefined;
						hook?.();
						return Response.json({ data: [{ id: listed }, { id: gatewayOnly }], has_more: false });
					},
				});
				registries.push(registry);
				if (!owner) {
					registry.registerProvider(provider, {
						api: "anthropic-messages",
						baseUrl: gateway,
						apiKey: "key",
						...(rules ? { rules } : {}),
					});
				}
				return registry;
			},
			answers: (registry, ids) => ({
				available: ofProvider(registry.getAvailable()),
				direct: ofProvider(registry.getAvailableForProviders(new Set([provider]))),
				found: ids.map(id => registry.find(provider, id)?.id),
			}),
			dispose: () => {
				setRuntimeProviderRule(provider, undefined);
				for (const registry of registries) registry.dispose();
			},
		};
	}

	// The first batch the owner sends after the gateway's online pass can reach a mirror after an endpoint-hosts rule
	// that the mirror already follows. That batch's rows, authority, replacement mark and discovery state belong to the
	// gateway's roster, which no registry reads after the rule, so the provider's own stored row that the mirror read
	// must stay visible when the batch arrives and after the owner's later batch, and the provider's discovery state is
	// a fresh registry's, with or without a stored list of its own. A registration replayed with the held batch reloads
	// the mirror and installs the same layer again. In the control the batch arrives before the rule and the gateway's
	// roster and state apply until the mirror follows the rule. If this regresses, the held batch drops the provider's
	// own stored row, prunes its catalog, or gives the gateway's discovery state to a roster the gateway did not list.
	test.each([
		["the batch arrives after the mirror read under the rule", "held", true],
		[
			"the batch arrives after the mirror read under the rule, with no stored list of the provider's own",
			"held",
			false,
		],
		["a registration with rules replayed after the batch reloads the mirror", "replayed", true],
		["control: the batch arrives before the rule", "control", true],
		["control: the batch arrives before the rule, with no stored list of the provider's own", "control", false],
	] as const)(
		"a held first gateway batch leaves the provider's own roster to a mirror under the rule: %s",
		async (_title, delivery, ownList) => {
			const gatewayOnly = "claude-gateway-only-held";
			const stored = "claude-stored-own-endpoint";
			const rig = await ruleRig("held-gateway", gatewayOnly);
			if (ownList) rig.storeOwnList(stored);
			const ids = [rig.listed, gatewayOnly, stored];
			const replayed = "unit-held-replay";
			const pending: ModelRegistryMirrorBatch[] = [];
			let unsubscribe: (() => void) | undefined;
			try {
				const owner = rig.make();
				const mirror = rig.make(owner);
				const subscription = owner.subscribeMirror(batch => pending.push(batch));
				unsubscribe = subscription.unsubscribe;
				mirror.applyMirrorBatch(subscription.snapshot);
				const deliver = () => {
					for (const batch of pending.splice(0)) mirror.applyMirrorBatch(batch);
				};
				await owner.refreshProvider(rig.provider, "online");
				await Promise.resolve();
				expect(pending.length).toBeGreaterThan(0);
				if (delivery === "replayed") {
					// Rules make the registration reload the static catalog, on the owner and in the mirror's replay.
					owner.registerProvider(replayed, {
						api: "openai-completions",
						baseUrl: "https://held-replay.example.invalid/v1",
						apiKey: "key",
						models: [{ ...definition, id: "replay-model" }],
						rules: { "endpoint-hosts": ["held-replay.example.invalid"] },
					});
					await Promise.resolve();
				}
				if (delivery === "control") {
					deliver();
					// Before the rule the gateway's roster applies on the mirror as on its owner.
					expect(rig.answers(mirror, ids)).toEqual(rig.answers(owner, ids));
					expect(rig.answers(mirror, ids).found).toEqual([rig.listed, gatewayOnly, undefined]);
					expect(owner.getProviderDiscoveryState(rig.provider)).toBeDefined();
					expect(mirror.getProviderDiscoveryState(rig.provider)).toEqual(
						owner.getProviderDiscoveryState(rig.provider),
					);
				}
				setRuntimeProviderRule(rig.provider, rig.hostRule);
				// Oracle: a registry built from the same inputs after the rule, and its discovery state once it answered.
				const fresh = rig.make();
				const expected = rig.answers(fresh, ids);
				const expectedState = fresh.getProviderDiscoveryState(rig.provider);
				expect(expected.found).toEqual([rig.listed, undefined, ownList ? stored : undefined]);
				expect(rig.answers(mirror, ids)).toEqual(expected);
				deliver();
				// The gateway pass's state describes no roster the mirror reads: it shows neither as the batch lands nor
				// after a read, when the mirror's state is a fresh registry's.
				expect(mirror.getProviderDiscoveryState(rig.provider)?.models ?? []).not.toContain(gatewayOnly);
				expect(rig.answers(mirror, ids)).toEqual(expected);
				expect(mirror.getProviderDiscoveryState(rig.provider)).toEqual(expectedState);
				const ownerAnswers = rig.answers(owner, ids);
				await Promise.resolve();
				deliver();
				expect({ owner: ownerAnswers, mirror: rig.answers(mirror, ids) }).toEqual({
					owner: expected,
					mirror: expected,
				});
				expect({
					owner: owner.getProviderDiscoveryState(rig.provider),
					mirror: mirror.getProviderDiscoveryState(rig.provider),
				}).toEqual({ owner: expectedState, mirror: expectedState });
			} finally {
				unsubscribe?.();
				setRuntimeProviderRule(replayed, undefined);
				rig.dispose();
			}
		},
	);

	// At an address with a port, which is never the vendor's, an endpoint-hosts rule that names the host leaves the
	// provider on the endpoint's roster but moves the namespace its stored list is kept under. An owner and its mirror
	// must then offer what a registry built now offers: the list stored under the new namespace (here none, so the
	// provider's catalog), and the gateway's stored roster again once the rule is removed. If this regresses, they keep
	// the roster that the pass under the other namespace listed.
	test("a rule that moves the stored list's namespace at a gateway with a port moves the roster offered", async () => {
		const gatewayOnly = "claude-gateway-only-port";
		const rig = await ruleRig("port-gateway", gatewayOnly, 8443);
		const ids = [rig.listed, gatewayOnly];
		let unsubscribe: (() => void) | undefined;
		try {
			const owner = rig.make();
			const mirror = rig.make(owner);
			const subscription = owner.subscribeMirror(batch => mirror.applyMirrorBatch(batch));
			unsubscribe = subscription.unsubscribe;
			mirror.applyMirrorBatch(subscription.snapshot);
			await owner.refreshProvider(rig.provider, "online");
			await Promise.resolve();
			const gatewayRoster = rig.answers(owner, ids);
			expect(gatewayRoster.found).toEqual([rig.listed, gatewayOnly]);
			expect(rig.answers(mirror, ids)).toEqual(gatewayRoster);
			for (const rule of [rig.hostRule, undefined]) {
				setRuntimeProviderRule(rig.provider, rule);
				// Oracle: a registry built from the same inputs now, which takes its roster from the gateway either way.
				const fresh = rig.make();
				const expected = rig.answers(fresh, ids);
				expect(fresh.followsEndpointList(rig.provider)).toBe(true);
				expect(expected.found).toEqual([rig.listed, rule ? undefined : gatewayOnly]);
				const ownerAnswers = rig.answers(owner, ids);
				await Promise.resolve();
				expect({ owner: ownerAnswers, mirror: rig.answers(mirror, ids) }).toEqual({
					owner: expected,
					mirror: expected,
				});
			}
		} finally {
			unsubscribe?.();
			rig.dispose();
		}
	});

	// A rule can move the provider off the gateway's roster while the gateway's online pass is asking the gateway. The
	// pass must then land nothing for the provider: its rows and discovery state describe a roster that no registry
	// built after the rule reads. If this regresses, the owner reports the gateway's listing as the provider's
	// discovery state until a later read follows the rule.
	test("a pass whose provider a rule moves while it asks the gateway lands nothing for the provider", async () => {
		const gatewayOnly = "claude-gateway-only-land";
		const rig = await ruleRig("land-gateway", gatewayOnly);
		const ids = [rig.listed, gatewayOnly];
		try {
			const owner = rig.make();
			let ruled = false;
			rig.onNextGatewayFetch(() => {
				setRuntimeProviderRule(rig.provider, rig.hostRule);
				ruled = true;
			});
			await owner.refreshProvider(rig.provider, "online");
			expect(ruled).toBe(true);
			// Read before any lookup of the owner follows the rule.
			expect(owner.getProviderDiscoveryState(rig.provider)?.models ?? []).not.toContain(gatewayOnly);
			// Oracle: a registry built from the same inputs after the pass.
			const expected = rig.answers(rig.make(), ids);
			expect(expected.found).toEqual([rig.listed, undefined]);
			expect(rig.answers(owner, ids)).toEqual(expected);
		} finally {
			rig.dispose();
		}
	});

	/** When a mirror subscribes, or its owner reloads, around an endpoint-hosts rule and the owner's next pass. */
	type RuleEventTime = "before rule" | "after rule" | "after next pass";

	// A mirror can subscribe after the rule, before any read of its owner follows it, or after the owner's next pass
	// replaced the provider's stored list; the owner can reload (a provider leaves) before the rule, after it, or after
	// that pass, and the mirror replays the reload. A subscription must start from the state the owner follows, and a
	// replayed reload must read the stored list of the roster the mirror reads and apply only the owner's marks for it.
	// If this regresses, the mirror starts from the gateway's roster, or after a reload offers a stored list that the
	// owner's pass replaced, or loses one that no pass replaced.
	test.each([
		["the mirror subscribes after the rule, before any read of its owner", "subscribe", "after rule"],
		["the mirror subscribes after the owner's next pass", "subscribe", "after next pass"],
		["the owner reloads before the rule", "reload", "before rule"],
		["the owner reloads after the rule, before any read of it", "reload", "after rule"],
		["the owner reloads after its next pass", "reload", "after next pass"],
	] as const)(
		"a mirror subscribed or reloaded around an endpoint-hosts rule answers as its owner and a fresh registry: %s",
		async (_title, event, when: RuleEventTime) => {
			const gatewayOnly = "claude-gateway-only-reload";
			const stored = "claude-stored-own-endpoint";
			const newer = "claude-stored-newer";
			const rig = await ruleRig("reload-gateway", gatewayOnly);
			rig.storeOwnList(stored);
			const ids = [rig.listed, gatewayOnly, stored, newer];
			const leaving = "unit-reload-leaving";
			let unsubscribe: (() => void) | undefined;
			try {
				const owner = rig.make();
				owner.registerProvider(leaving, {
					api: "openai-completions",
					baseUrl: "https://reload-leaving.example.invalid/v1",
					apiKey: "key",
					models: [{ ...definition, id: "leaving-model" }],
				});
				let mirror: ModelRegistry | undefined;
				const subscribe = () => {
					const subscribed = rig.make(owner);
					const subscription = owner.subscribeMirror(batch => subscribed.applyMirrorBatch(batch));
					unsubscribe = subscription.unsubscribe;
					subscribed.applyMirrorBatch(subscription.snapshot);
					mirror = subscribed;
				};
				if (event === "reload") subscribe();
				/** The row's event, when `now` is its time; the batch it queues reaches the mirror before this resolves. */
				const at = async (now: RuleEventTime) => {
					if (now !== when) return;
					// A provider leaving reloads the owner's static catalog, and the mirror's when it replays that.
					if (event === "subscribe") subscribe();
					else owner.unregisterProvider(leaving);
					await Promise.resolve();
				};
				await owner.refreshProvider(rig.provider, "online");
				await Promise.resolve();
				await at("before rule");
				setRuntimeProviderRule(rig.provider, rig.hostRule);
				await at("after rule");
				rig.answers(owner, ids);
				await Promise.resolve();
				if (when === "after next pass") {
					// Another session stores a newer list of the provider's own, which the owner's next pass reads and
					// replaces the stored list with.
					rig.storeOwnList(newer);
					await owner.refreshProvider(rig.provider, "online");
					await Promise.resolve();
					await at("after next pass");
				}
				const ownerAnswers = rig.answers(owner, ids);
				await Promise.resolve();
				const mirrorAnswers = mirror ? rig.answers(mirror, ids) : undefined;
				// Oracle: a registry built from the same inputs after every step.
				const expected = rig.answers(rig.make(), ids);
				expect(expected.found).toEqual(
					when === "after next pass"
						? [rig.listed, gatewayOnly, undefined, newer]
						: [rig.listed, undefined, stored, undefined],
				);
				expect({ owner: ownerAnswers, mirror: mirrorAnswers }).toEqual({ owner: expected, mirror: expected });
			} finally {
				unsubscribe?.();
				rig.dispose();
			}
		},
	);

	// A mirror in its owner's thread shares the process-wide catalog rules with its owner. Its replay of a registration
	// that reaches it after the owner changed the provider's rules again must leave the rules as the owner set them. A
	// registration from another source first drops what the previous source registered, the rule included. If this
	// regresses, a late batch sets a rule the owner dropped, or drops one it set, and the owner's own answers change.
	test.each([
		["the replayed registration set a rule the owner has since dropped", true],
		["the replayed registration dropped a rule the owner has since set", false],
	] as const)(
		"a late replay in a mirror of the same thread leaves its owner's rules: %s",
		async (_title, ruleFirst) => {
			const gatewayOnly = "claude-gateway-only-replay";
			const rig = await ruleRig("replay-gateway", gatewayOnly);
			const ids = [rig.listed, gatewayOnly];
			const pending: ModelRegistryMirrorBatch[] = [];
			let unsubscribe: (() => void) | undefined;
			try {
				const owner = rig.make();
				// The gateway's stored roster, which the provider offers while the gateway is not its own endpoint.
				await owner.refreshProvider(rig.provider, "online");
				const mirror = rig.make(owner);
				const subscription = owner.subscribeMirror(batch => pending.push(batch));
				unsubscribe = subscription.unsubscribe;
				mirror.applyMirrorBatch(subscription.snapshot);
				const register = (sourceId: string, rule: boolean) =>
					owner.registerProvider(
						rig.provider,
						{
							api: "anthropic-messages",
							baseUrl: rig.gateway,
							apiKey: "key",
							...(rule ? { rules: rig.hostRule } : {}),
						},
						sourceId,
					);
				const delivered = async () => {
					await Promise.resolve();
					for (const batch of pending.splice(0)) mirror.applyMirrorBatch(batch);
				};
				register("unit-replay-source-0", false);
				await delivered();
				register("unit-replay-source-a", ruleFirst);
				await Promise.resolve();
				const late = pending.splice(0);
				register("unit-replay-source-b", !ruleFirst);
				await Promise.resolve();
				const reads = (registry: ModelRegistry) => ({
					followsEndpoint: registry.followsEndpointList(rig.provider),
					answers: rig.answers(registry, ids),
				});
				const before = reads(owner);
				// Without the rule the gateway's roster applies; with it the provider's own catalog.
				expect(before.followsEndpoint).toBe(ruleFirst);
				expect(before.answers.found).toEqual([rig.listed, ruleFirst ? gatewayOnly : undefined]);
				for (const batch of late) mirror.applyMirrorBatch(batch);
				expect(reads(owner)).toEqual(before);
				await delivered();
				expect({ owner: reads(owner), mirror: reads(mirror) }).toEqual({ owner: before, mirror: before });
			} finally {
				unsubscribe?.();
				rig.dispose();
			}
		},
	);

	// Each path that moves a provider to another roster owner forgets the old roster and reads the stored list of the
	// new one (`#moveRoster`): a registration that moves it to another redirected endpoint, from the same source or from
	// another one, a models.json reload that does, and the removal of the registration that put it there (an
	// unregister, its source's registrations cleared, its source no longer active). The owner and its mirror must then
	// answer as a registry built with the new inputs does, with no list request. If this regresses, the provider keeps
	// the old endpoint's stored roster, or offers its bundled catalog where the new endpoint's stored roster applies.
	test.each([
		["a registration from the same source, to an endpoint with a stored roster", "register", true],
		["a registration from the same source, to an endpoint with none", "register", false],
		["a registration from another source, to an endpoint with a stored roster", "handoff", true],
		["a registration from another source, to an endpoint with none", "handoff", false],
		["a models.json reload, to an endpoint with a stored roster", "reload", true],
		["a models.json reload, to an endpoint with none", "reload", false],
		["an unregister", "unregisterProvider", false],
		["its source's registrations cleared", "clearSourceRegistrations", false],
		["its source no longer active", "syncExtensionSources", false],
	] as const)(
		"a provider moved off a redirected endpoint reads its new roster, in its owner and its mirror: %s",
		async (_title, move, secondStored) => {
			const tempDir = TempDir.createSync("@model-registry-available-move-");
			tempDirs.push(tempDir);
			const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
			authStorages.push(authStorage);
			const provider = "anthropic";
			const first = "https://move-first.example.invalid/v1";
			const second = "https://move-second.example.invalid/v1";
			const ids = ["claude-listed-at-first", "claude-listed-at-second"];
			const source = "ext://model-registry-available-move";
			const otherSource = "ext://model-registry-available-move-other";
			const modelsPath = path.join(tempDir.path(), "models.json");
			const viaConfig = move === "reload";
			const seen: string[] = [];
			const registries: ModelRegistry[] = [];
			const make = (owner?: ModelRegistry) => {
				const registry = new ModelRegistry(authStorage, modelsPath, {
					settings: Settings.isolated(),
					cacheDbPath: path.join(tempDir.path(), "models.db"),
					owner,
					fetch: async input => {
						const url = String(input);
						const id = url.startsWith(`${first}/models`)
							? ids[0]
							: url.startsWith(`${second}/models`)
								? ids[1]
								: undefined;
						if (!id) return new Response("", { status: 404 });
						seen.push(id);
						return Response.json({ data: [{ id }], has_more: false });
					},
				});
				registries.push(registry);
				return registry;
			};
			const register = (registry: ModelRegistry, baseUrl: string, sourceId = source) =>
				registry.registerProvider(provider, { api: "anthropic-messages", baseUrl, apiKey: "key" }, sourceId);
			let mtime = Math.floor(Date.now() / 1000);
			/** Points the provider at `baseUrl` in models.json, with a later mtime so a reload reads it. */
			const configure = (baseUrl: string) => {
				fs.writeFileSync(modelsPath, JSON.stringify({ providers: { [provider]: { baseUrl, apiKey: "key" } } }));
				mtime += 10;
				fs.utimesSync(modelsPath, mtime, mtime);
			};
			/** An earlier session's online pass at `baseUrl`, which stores the endpoint's roster. */
			const store = async (baseUrl: string) => {
				if (viaConfig) configure(baseUrl);
				const earlier = make();
				if (!viaConfig) register(earlier, baseUrl);
				await earlier.refreshProvider(provider, "online");
				earlier.dispose();
			};
			const answers = (registry: ModelRegistry) => {
				const ofProvider = (models: readonly { provider: string; id: string }[]) =>
					models.filter(model => model.provider === provider).map(model => model.id);
				return {
					available: ofProvider(registry.getAvailable()),
					direct: ofProvider(registry.getAvailableForProviders(new Set([provider]))),
					all: ofProvider(registry.getAll("all")).sort(),
					found: ids.map(id => registry.find(provider, id)?.id),
				};
			};
			let unsubscribe: (() => void) | undefined;
			try {
				if (secondStored) await store(second);
				await store(first);
				const owner = make();
				if (!viaConfig) register(owner, first);
				const mirror = make(owner);
				const subscription = owner.subscribeMirror(batch => mirror.applyMirrorBatch(batch));
				unsubscribe = subscription.unsubscribe;
				mirror.applyMirrorBatch(subscription.snapshot);
				// The first endpoint's stored roster, read with no list request.
				const before = answers(owner);
				expect(before.found).toEqual([ids[0], undefined]);
				expect(answers(mirror)).toEqual(before);
				const fetched = [...seen];
				expect(fetched).toEqual(secondStored ? [ids[1], ids[0]] : [ids[0]]);

				switch (move) {
					case "register":
						register(owner, second);
						break;
					case "handoff":
						register(owner, second, otherSource);
						break;
					case "reload":
						configure(second);
						await owner.refresh("offline");
						break;
					case "unregisterProvider":
						owner.unregisterProvider(provider);
						break;
					case "clearSourceRegistrations":
						owner.clearSourceRegistrations(source);
						break;
					case "syncExtensionSources":
						owner.syncExtensionSources([]);
						break;
				}
				// Oracle: a registry built with the new inputs.
				const fresh = make();
				if (move === "register") register(fresh, second);
				if (move === "handoff") register(fresh, second, otherSource);
				const expected = answers(fresh);
				const moved = move === "register" || move === "handoff" || viaConfig;
				expect(expected.found).toEqual([undefined, moved && secondStored ? ids[1] : undefined]);
				// Without a stored roster the provider offers its catalog.
				if (!(moved && secondStored)) expect(expected.all.length).toBeGreaterThan(1);
				await Promise.resolve();
				expect({ owner: answers(owner), mirror: answers(mirror) }).toEqual({ owner: expected, mirror: expected });
				expect(seen).toEqual(fetched);
			} finally {
				unsubscribe?.();
				for (const registry of registries) registry.dispose();
			}
		},
		120_000,
	);

	// A registration that gives a provider's roster a new name at the same redirected endpoint moves it as a new
	// endpoint does (`#moveRoster`): the roster's rows, authority and replacement mark are published under that name
	// (`rosterKey`). An extension's fetcher that takes over the endpoint's list moves it, as does a registration from
	// another source that gives the endpoint its list back, and the fetcher registered at another endpoint. The owner
	// and its mirror must then answer as a registry built with the same registrations does, with no list request, and
	// the owner must publish no row, authority or mark of the roster it left. The same registration again, or the same
	// fetcher again, keeps the roster and what the owner published and offered. If this regresses, the roster the
	// provider left stays offered under the new name, or a registration by the same owner drops its roster.
	test.each([
		["an extension's fetcher takes over the endpoint's list, from the same source", "gateway", "fetcher", "neither"],
		["the endpoint's registration again, from the same source", "gateway", "gateway", "gateway"],
		["the fetcher again, from the same source", "fetcher", "fetcher", "fetcher"],
		["the endpoint's list back from the fetcher, by another source", "fetcher", "handoff", "gateway"],
		["the fetcher registered at another endpoint, from the same source", "fetcher", "elsewhere", "neither"],
	] as const)(
		"a registration that renames a roster at the same endpoint moves it, in its owner and its mirror: %s",
		async (_title, start, step, reads) => {
			const tempDir = TempDir.createSync("@model-registry-available-same-endpoint-");
			tempDirs.push(tempDir);
			const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
			authStorages.push(authStorage);
			const provider = "anthropic";
			const gateway = "https://same-endpoint-gateway.example.invalid/v1";
			const elsewhere = "https://same-endpoint-elsewhere.example.invalid/v1";
			const gatewayOnly = "claude-gateway-only-same-endpoint";
			const fetcherOnly = "claude-fetcher-only-same-endpoint";
			const vendor = "claude-opus-4-5";
			const ids = [gatewayOnly, fetcherOnly, vendor];
			const source = "ext://model-registry-available-same-endpoint";
			const otherSource = "ext://model-registry-available-same-endpoint-other";
			let requests = 0;
			let fetches = 0;
			const registries: ModelRegistry[] = [];
			const make = (owner?: ModelRegistry) => {
				const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.json"), {
					settings: Settings.isolated(),
					cacheDbPath: path.join(tempDir.path(), "models.db"),
					owner,
					fetch: async input => {
						if (!String(input).startsWith(`${gateway}/models`)) return new Response("", { status: 404 });
						requests++;
						return Response.json({ data: [{ id: gatewayOnly }], has_more: false });
					},
				});
				registries.push(registry);
				return registry;
			};
			/** The provider at the gateway, whose list is then its roster. */
			const atGateway = (registry: ModelRegistry, sourceId = source) =>
				registry.registerProvider(
					provider,
					{ api: "anthropic-messages", baseUrl: gateway, apiKey: "key" },
					sourceId,
				);
			/** The extension's own fetcher from the first source, at the gateway unless `baseUrl` moves it. */
			const fetcher = (registry: ModelRegistry, baseUrl?: string) =>
				registry.registerProvider(
					provider,
					{
						api: "anthropic-messages",
						...(baseUrl ? { baseUrl } : {}),
						fetchDynamicModels: async () => {
							fetches++;
							return [{ ...definition, id: fetcherOnly }];
						},
					},
					source,
				);
			const starts = (registry: ModelRegistry) => {
				atGateway(registry);
				if (start === "fetcher") fetcher(registry);
			};
			const steps = (registry: ModelRegistry) => {
				if (step === "gateway") atGateway(registry);
				if (step === "fetcher") fetcher(registry);
				if (step === "handoff") atGateway(registry, otherSource);
				if (step === "elsewhere") fetcher(registry, elsewhere);
			};
			const answers = (registry: ModelRegistry) => {
				const ofProvider = (models: readonly { provider: string; id: string }[]) =>
					models.filter(model => model.provider === provider).map(model => model.id);
				return {
					available: ofProvider(registry.getAvailable()),
					direct: ofProvider(registry.getAvailableForProviders(new Set([provider]))),
					found: ids.map(id => registry.find(provider, id)?.id),
				};
			};
			/** The owner's full discovery layer, as a mirror subscribing now receives it. */
			const published = (owner: ModelRegistry) => {
				const inspection = owner.subscribeMirror(() => {});
				inspection.unsubscribe();
				const layer = inspection.snapshot.discovery;
				if (!layer || !("catalog" in layer)) throw new Error("expected the owner's full discovery layer");
				return {
					roster: planKinds(new Map(layer.rosters).get(provider))?.join("+"),
					rows: layer.catalog.models.filter(row => row.provider === provider).map(row => row.id),
					authoritative: layer.catalog.authoritativeProviders.includes(provider),
					replaced: layer.catalog.replacedCacheProviders.includes(provider),
				};
			};
			let unsubscribe: (() => void) | undefined;
			try {
				const owner = make();
				atGateway(owner);
				// An online pass stores the gateway's list, then the fetcher's pass lists its own.
				await owner.refreshProvider(provider, "online");
				if (start === "fetcher") {
					fetcher(owner);
					await owner.refreshRuntimeProviders("online");
				}
				const mirror = make(owner);
				const subscription = owner.subscribeMirror(batch => mirror.applyMirrorBatch(batch));
				unsubscribe = subscription.unsubscribe;
				mirror.applyMirrorBatch(subscription.snapshot);
				const before = answers(owner);
				expect(before.found.slice(0, 2)).toEqual(
					start === "gateway" ? [gatewayOnly, undefined] : [undefined, fetcherOnly],
				);
				expect(answers(mirror)).toEqual(before);
				const layerBefore = published(owner);
				expect(layerBefore.rows).toContain(start === "gateway" ? gatewayOnly : fetcherOnly);
				const listed = { requests, fetches };
				expect(listed).toEqual({ requests: 1, fetches: start === "fetcher" ? 1 : 0 });

				steps(owner);
				// Oracle: a registry built with the same registrations.
				const fresh = make();
				starts(fresh);
				steps(fresh);
				const expected = answers(fresh);
				expect(expected.found.slice(0, 2)).toEqual([
					reads === "gateway" ? gatewayOnly : undefined,
					reads === "fetcher" ? fetcherOnly : undefined,
				]);
				if (reads === "neither") expect(expected.available).toContain(vendor);
				// The same registration again keeps what the owner offered, as a registry built then offers it: the
				// fetcher's stored list is its whole roster, as its own pass's answer was (`#getCachedStandardModels`).
				if (step === start) expect(expected).toEqual(before);
				await Promise.resolve();
				expect({ owner: answers(owner), mirror: answers(mirror) }).toEqual({ owner: expected, mirror: expected });
				expect({ requests, fetches }).toEqual(listed);
				// The same registration again keeps the roster it published. A renamed one publishes what a registry built
				// with the same registrations publishes (a stored list it read is published for its workers), and none of
				// the roster it left.
				if (step === start) {
					expect(published(owner)).toEqual(layerBefore);
				} else {
					const moved = published(fresh);
					expect({
						roster: moved.roster,
						left: moved.rows.includes(start === "gateway" ? gatewayOnly : fetcherOnly),
					}).toEqual({ roster: step === "handoff" ? "endpoint" : "extension", left: false });
					expect(published(owner)).toEqual(moved);
				}
			} finally {
				unsubscribe?.();
				for (const registry of registries) registry.dispose();
			}
		},
		120_000,
	);

	// A provider with no endpoint of its own keeps its stored list under a namespace its address names: coreweave's
	// follows the address. A registration, a models.json reload or an unregister that gives it another address moves
	// its roster (`#moveRoster`), as an extension's fetcher over the discovery of a provider never registered does. A
	// pass still listing at the address the provider left lands nothing (`#supersedeMovedDiscovery`). The owner and its
	// mirror must then answer as a registry built with the new inputs does, and the owner must publish no row or
	// authority of the roster it left. If this regresses, the provider keeps offering, or lands, the list of an address
	// it left.
	test.each([
		["a registration from the same source, after the pass at the first address", "register", "landed"],
		["a registration from the same source, while the pass at the first address runs", "register", "running"],
		["a models.json reload, while the pass at the first address runs", "reload", "running"],
		["an unregister, while the pass at the registered address runs", "unregisterProvider", "running"],
		["an extension's fetcher over the discovery of a provider never registered", "fetcher", "landed"],
	] as const)(
		"a provider whose stored list moves to another namespace offers what a fresh registry offers: %s",
		async (_title, move, pass) => {
			const tempDir = TempDir.createSync("@model-registry-available-namespace-");
			tempDirs.push(tempDir);
			const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
			authStorages.push(authStorage);
			const provider = "coreweave";
			const first = "https://namespace-first.example.invalid/v1";
			const second = "https://namespace-second.example.invalid/v1";
			const ids = ["coreweave-listed-at-first", "coreweave-listed-at-second", "coreweave-fetcher-only"];
			const source = "ext://model-registry-available-namespace";
			const modelsPath = path.join(tempDir.path(), "models.json");
			const seen: string[] = [];
			const entered = Promise.withResolvers<void>();
			const held = Promise.withResolvers<void>();
			const registries: ModelRegistry[] = [];
			const make = (owner?: ModelRegistry) => {
				const registry = new ModelRegistry(authStorage, modelsPath, {
					settings: Settings.isolated(),
					cacheDbPath: path.join(tempDir.path(), "models.db"),
					owner,
					fetch: async input => {
						const url = String(input);
						const id = url.startsWith(`${first}/models`)
							? ids[0]
							: url.startsWith(`${second}/models`)
								? ids[1]
								: undefined;
						if (!id) return new Response("", { status: 404 });
						seen.push(id);
						entered.resolve();
						if (pass === "running") await held.promise;
						return Response.json({ data: [{ id }], has_more: false });
					},
				});
				registries.push(registry);
				return registry;
			};
			const register = (registry: ModelRegistry, baseUrl: string) =>
				registry.registerProvider(provider, { api: "openai-completions", baseUrl, apiKey: "key" }, source);
			const fetcher = (registry: ModelRegistry) =>
				registry.registerProvider(
					provider,
					{ api: "openai-completions", fetchDynamicModels: async () => [{ ...definition, id: ids[2] }] },
					source,
				);
			let mtime = Math.floor(Date.now() / 1000);
			/** Points the provider at `baseUrl` in models.json, with a later mtime so a reload reads it. */
			const configure = (baseUrl: string) => {
				fs.writeFileSync(modelsPath, JSON.stringify({ providers: { [provider]: { baseUrl, apiKey: "key" } } }));
				mtime += 10;
				fs.utimesSync(modelsPath, mtime, mtime);
			};
			const answers = (registry: ModelRegistry) => {
				const ofProvider = (models: readonly { provider: string; id: string }[]) =>
					models.filter(model => model.provider === provider).map(model => model.id);
				return {
					available: ofProvider(registry.getAvailable()),
					direct: ofProvider(registry.getAvailableForProviders(new Set([provider]))),
					found: ids.map(id => registry.find(provider, id)?.id),
				};
			};
			/** The provider's part of the owner's discovery layer, as a mirror subscribing now receives it. */
			const published = (owner: ModelRegistry) => {
				const inspection = owner.subscribeMirror(() => {});
				inspection.unsubscribe();
				const layer = inspection.snapshot.discovery;
				if (!layer || !("catalog" in layer)) throw new Error("expected the owner's full discovery layer");
				return {
					rows: layer.catalog.models.filter(row => row.provider === provider).map(row => row.id),
					authoritative: layer.catalog.authoritativeProviders.includes(provider),
				};
			};
			let unsubscribe: (() => void) | undefined;
			try {
				if (move === "reload" || move === "fetcher") configure(first);
				if (move === "unregisterProvider") configure(second);
				const owner = make();
				if (move === "register" || move === "unregisterProvider") register(owner, first);
				const mirror = make(owner);
				const subscription = owner.subscribeMirror(batch => mirror.applyMirrorBatch(batch));
				unsubscribe = subscription.unsubscribe;
				mirror.applyMirrorBatch(subscription.snapshot);
				const listing = owner.refreshDiscoverableProviders([provider], "online");
				await Promise.race([entered.promise, listing]);
				expect(seen).toEqual([ids[0]]);
				if (pass === "landed") {
					await listing;
					// The list at the first address is the provider's whole roster.
					expect(answers(owner).available).toEqual([ids[0]]);
				}
				let moving: Promise<void> | undefined;
				switch (move) {
					case "register":
						register(owner, second);
						break;
					case "reload":
						configure(second);
						moving = owner.refresh("offline");
						break;
					case "unregisterProvider":
						owner.unregisterProvider(provider);
						break;
					case "fetcher":
						fetcher(owner);
						break;
				}
				held.resolve();
				await listing;
				await moving;
				// Oracle: a registry built with the new inputs, which has no stored list for them.
				const fresh = make();
				if (move === "register") register(fresh, second);
				if (move === "fetcher") fetcher(fresh);
				const expected = answers(fresh);
				expect(expected.found).toEqual([undefined, undefined, undefined]);
				expect(expected.available.length).toBeGreaterThan(0);
				await Promise.resolve();
				expect({ owner: answers(owner), mirror: answers(mirror) }).toEqual({ owner: expected, mirror: expected });
				// The owner publishes no row or authority of the roster it left. The reload's own offline pass lands the
				// catalog, as no list is stored for the new address.
				const layer = published(owner);
				expect({ left: layer.rows.includes(ids[0]), authoritative: layer.authoritative }).toEqual({
					left: false,
					authoritative: false,
				});
				if (move !== "reload") expect(layer.rows).toEqual([]);
				expect(seen).toEqual([ids[0]]);
			} finally {
				held.resolve();
				unsubscribe?.();
				for (const registry of registries) registry.dispose();
			}
		},
		120_000,
	);

	// A list named by its credential is read only by its provider's manager (`#listNamedByCredential`), so the
	// namespace an address names never moves it (`#rosterPlan`). A registration that sets only the provider's own
	// address, spelled as its default, the removal of that registration and the same registration again each keep the
	// account's stored rows, in the owner and its mirror, as a registry built then and hydrated offers them. If this
	// regresses, a rebind drops the account's models until a full refresh.
	test("a list named by its credential keeps its rows through a rebind, in its owner and its mirror", async () => {
		const tempDir = TempDir.createSync("@model-registry-available-credential-");
		tempDirs.push(tempDir);
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorages.push(authStorage);
		const provider = "opencode-go";
		const baseUrl = "https://opencode.ai/inference/go/v1";
		const cached = "opencode-go-cached-through-rebind";
		const source = "ext://model-registry-available-credential";
		const apiKey = "opencode-go-rebind-key";
		const cacheDbPath = path.join(tempDir.path(), "models.db");
		authStorage.keys.setRuntime(provider, apiKey);
		writeModelCache(
			resolveModelCacheProviderId(provider, { apiKey }),
			Date.now(),
			[testModel({ id: cached, provider, api: "openai-responses", baseUrl })],
			true,
			"",
			cacheDbPath,
		);
		const registries: ModelRegistry[] = [];
		const make = (owner?: ModelRegistry) => {
			const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), {
				settings: Settings.isolated(),
				cacheDbPath,
				owner,
				fetch: async () => new Response("", { status: 404 }),
			});
			registries.push(registry);
			return registry;
		};
		const register = (registry: ModelRegistry) => registry.registerProvider(provider, { baseUrl }, source);
		const answers = (registry: ModelRegistry) => ({
			available: registry
				.getAvailable()
				.filter(model => model.provider === provider)
				.map(model => model.id),
			found: registry.find(provider, cached)?.id,
		});
		/** Each change in turn, and whether a registry built after it has the registration. */
		const steps: [string, (registry: ModelRegistry) => void, boolean][] = [
			["the registration", register, true],
			["its source's registrations cleared", registry => registry.clearSourceRegistrations(source), false],
			["the registration again", register, true],
		];
		let unsubscribe: (() => void) | undefined;
		try {
			const owner = make();
			await owner.hydrateCredentialScopedModelCaches();
			const mirror = make(owner);
			const subscription = owner.subscribeMirror(batch => mirror.applyMirrorBatch(batch));
			unsubscribe = subscription.unsubscribe;
			mirror.applyMirrorBatch(subscription.snapshot);
			expect(answers(owner).found).toBe(cached);
			for (const [title, change, registered] of steps) {
				change(owner);
				// Oracle: a registry built with the same registration, hydrated from the account's stored list.
				const fresh = make();
				if (registered) register(fresh);
				await fresh.hydrateCredentialScopedModelCaches();
				const expected = answers(fresh);
				expect({ title, found: expected.found }).toEqual({ title, found: cached });
				expect(expected.available).toContain(cached);
				await Promise.resolve();
				expect({ title, owner: answers(owner), mirror: answers(mirror) }).toEqual({
					title,
					owner: expected,
					mirror: expected,
				});
			}
		} finally {
			unsubscribe?.();
			for (const registry of registries) registry.dispose();
		}
	}, 120_000);

	// An extension's fetcher stores its list under a name its source, address and key give (`#rosterPlan`): a fetcher
	// that keeps its source but rotates its key at the vendor's address, or moves to another address of a provider
	// whose lists follow the address, reads another stored list. The rows of the list it left, read cold from the store,
	// landed by a pass, or still being listed, must go: the owner and its mirror answer as a registry built with the new
	// registration does, and the owner publishes no row, authority or mark of the roster it left. The same registration
	// again keeps the roster. If this regresses, the provider keeps offering the rows of a list it no longer reads.
	test.each([
		["the key rotated at the vendor's address, after a pass landed", "anthropic", "rotate", "landed"],
		["the key rotated at the vendor's address, with rows read cold from the store", "anthropic", "rotate", "stored"],
		["the key rotated at the vendor's address, while a pass runs", "anthropic", "rotate", "running"],
		["the fetcher moved to another address, after a pass landed", "coreweave", "move", "landed"],
		["the fetcher moved to another address, with rows read cold from the store", "coreweave", "move", "stored"],
		["the fetcher moved to another address, while a pass runs", "coreweave", "move", "running"],
	] as const)(
		"a fetcher that reads another stored list drops the roster it left, in its owner and its mirror: %s",
		async (_title, provider, change, start) => {
			const tempDir = TempDir.createSync("@model-registry-available-fetcher-list-");
			tempDirs.push(tempDir);
			const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
			authStorages.push(authStorage);
			const api = provider === "anthropic" ? "anthropic-messages" : "openai-completions";
			const first =
				provider === "anthropic" ? "https://api.anthropic.com" : "https://fetcher-list-first.example.invalid/v1";
			const second = change === "move" ? "https://fetcher-list-second.example.invalid/v1" : first;
			const firstKey = "fetcher-list-key-one";
			const secondKey = change === "rotate" ? "fetcher-list-key-two" : firstKey;
			const old = `${provider}-fetcher-list-old`;
			const source = "ext://model-registry-available-fetcher-list";
			const entered = Promise.withResolvers<void>();
			const held = Promise.withResolvers<void>();
			let fetches = 0;
			const registries: ModelRegistry[] = [];
			const make = (owner?: ModelRegistry) => {
				const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.json"), {
					settings: Settings.isolated(),
					cacheDbPath: path.join(tempDir.path(), "models.db"),
					owner,
					fetch: async () => new Response("", { status: 404 }),
				});
				registries.push(registry);
				return registry;
			};
			const register = (registry: ModelRegistry, baseUrl: string, apiKey: string) =>
				registry.registerProvider(
					provider,
					{
						api,
						baseUrl,
						apiKey,
						fetchDynamicModels: async () => {
							fetches++;
							entered.resolve();
							if (start === "running") await held.promise;
							return [{ ...definition, id: old, baseUrl: first }];
						},
					},
					source,
				);
			const answers = (registry: ModelRegistry) => ({
				available: registry
					.getAvailable()
					.filter(model => model.provider === provider)
					.map(model => model.id),
				found: registry.find(provider, old)?.id,
			});
			/** The provider's part of the owner's discovery layer, as a mirror subscribing now receives it. */
			const published = (owner: ModelRegistry) => {
				const inspection = owner.subscribeMirror(() => {});
				inspection.unsubscribe();
				const layer = inspection.snapshot.discovery;
				if (!layer || !("catalog" in layer)) throw new Error("expected the owner's full discovery layer");
				return {
					plan: planKinds(new Map(layer.rosters).get(provider)),
					rows: layer.catalog.models.filter(row => row.provider === provider).map(row => row.id),
					authoritative: layer.catalog.authoritativeProviders.includes(provider),
					replaced: layer.catalog.replacedCacheProviders.includes(provider),
				};
			};
			let unsubscribe: (() => void) | undefined;
			try {
				if (start === "stored") {
					// Another registry lists and stores the first list; the owner only reads it.
					const lister = make();
					register(lister, first, firstKey);
					await lister.refreshRuntimeProviders("online");
				}
				const owner = make();
				register(owner, first, firstKey);
				let listing: Promise<unknown> | undefined;
				if (start === "landed") await owner.refreshRuntimeProviders("online");
				if (start === "running") {
					listing = owner.refreshRuntimeProviders("online");
					await Promise.race([entered.promise, listing]);
				}
				const mirror = make(owner);
				const subscription = owner.subscribeMirror(batch => mirror.applyMirrorBatch(batch));
				unsubscribe = subscription.unsubscribe;
				mirror.applyMirrorBatch(subscription.snapshot);
				expect(fetches).toBe(1);
				if (start !== "running") {
					expect(answers(owner).found).toBe(old);
					// Control: the same registration again keeps the roster.
					register(owner, first, firstKey);
					await Promise.resolve();
					expect({ owner: answers(owner).found, mirror: answers(mirror).found }).toEqual({
						owner: old,
						mirror: old,
					});
					// Rows read cold from the store are each registry's own; the owner publishes those a pass landed.
					if (start === "landed") expect(published(owner).rows).toContain(old);
				}
				register(owner, second, secondKey);
				held.resolve();
				await listing;
				// Oracle: a registry built with the new registration, which has no stored list for it.
				const fresh = make();
				register(fresh, second, secondKey);
				const expected = answers(fresh);
				expect(expected.found).toBeUndefined();
				await Promise.resolve();
				expect({ owner: answers(owner), mirror: answers(mirror) }).toEqual({ owner: expected, mirror: expected });
				expect(published(owner)).toEqual({ plan: ["extension"], rows: [], authoritative: false, replaced: false });
				// No registry asked the fetcher again: the new list is read, not listed.
				expect(fetches).toBe(1);
			} finally {
				held.resolve();
				unsubscribe?.();
				for (const registry of registries) registry.dispose();
			}
		},
		120_000,
	);

	// A list named by its credential gives way to an extension's fetcher, whose list then is the provider's roster. When
	// the fetcher goes, the roster it listed goes with it, and the provider reads the credential's list again: what was
	// hydrated from it before the fetcher came back, as a registry built then and hydrated offers it. The slice of a
	// plan the provider no longer reads never survives a removal (`#landedRosters`). If this regresses, the fetcher's
	// models stay offered, authoritative, after its extension is gone.
	test.each([
		["an unregister", "unregister", "bundled"],
		["its source's registrations cleared", "clear", "bundled"],
		["an unregister, after the credential's stored list was hydrated", "unregister", "hydrated"],
	] as const)(
		"removing a credential-named provider's fetcher gives its owner the credential's list again: %s",
		async (_title, remove, before) => {
			const tempDir = TempDir.createSync("@model-registry-available-credential-fetcher-");
			tempDirs.push(tempDir);
			const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
			authStorages.push(authStorage);
			const provider = "opencode-go";
			const baseUrl = "https://opencode.ai/zen/go/v1";
			const apiKey = "opencode-go-fetcher-key";
			const extensionOnly = "opencode-go-extension-only";
			const cached = "opencode-go-cached-under-the-credential";
			const source = "ext://model-registry-available-credential-fetcher";
			const cacheDbPath = path.join(tempDir.path(), "models.db");
			authStorage.keys.setRuntime(provider, apiKey);
			if (before === "hydrated") {
				writeModelCache(
					resolveModelCacheProviderId(provider, { apiKey }),
					Date.now(),
					[testModel({ id: cached, provider, api: "openai-responses", baseUrl })],
					true,
					"",
					cacheDbPath,
				);
			}
			const registries: ModelRegistry[] = [];
			const make = (owner?: ModelRegistry) => {
				const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), {
					settings: Settings.isolated(),
					cacheDbPath,
					owner,
					fetch: async () => new Response("", { status: 404 }),
				});
				registries.push(registry);
				return registry;
			};
			const answers = (registry: ModelRegistry) => ({
				available: registry
					.getAvailable()
					.filter(model => model.provider === provider)
					.map(model => model.id),
				found: [extensionOnly, cached].map(id => registry.find(provider, id)?.id),
			});
			const published = (owner: ModelRegistry) => {
				const inspection = owner.subscribeMirror(() => {});
				inspection.unsubscribe();
				const layer = inspection.snapshot.discovery;
				if (!layer || !("catalog" in layer)) throw new Error("expected the owner's full discovery layer");
				return {
					plan: planKinds(new Map(layer.rosters).get(provider)),
					model: layer.catalog.models.find(row => row.provider === provider && row.id === extensionOnly)?.id,
					state: layer.states.find(row => row.provider === provider)?.models.includes(extensionOnly) ?? false,
					authoritative: layer.catalog.authoritativeProviders.includes(provider),
				};
			};
			let unsubscribe: (() => void) | undefined;
			try {
				const owner = make();
				await owner.hydrateCredentialScopedModelCaches();
				if (before === "hydrated") expect(answers(owner).found[1]).toBe(cached);
				owner.registerProvider(
					provider,
					{ api: "openai-responses", fetchDynamicModels: async () => [{ ...definition, id: extensionOnly }] },
					source,
				);
				await owner.refreshRuntimeProviders("online");
				const mirror = make(owner);
				const subscription = owner.subscribeMirror(batch => mirror.applyMirrorBatch(batch));
				unsubscribe = subscription.unsubscribe;
				mirror.applyMirrorBatch(subscription.snapshot);
				expect({ owner: answers(owner).found[0], mirror: answers(mirror).found[0] }).toEqual({
					owner: extensionOnly,
					mirror: extensionOnly,
				});
				const listed = published(owner);
				expect({ model: listed.model, state: listed.state, authoritative: listed.authoritative }).toEqual({
					model: extensionOnly,
					state: true,
					authoritative: true,
				});
				if (remove === "unregister") owner.unregisterProvider(provider);
				else owner.clearSourceRegistrations(source);
				// The owner reads the credential's list again by itself, as at launch.
				for (let turn = 0; turn < 1000 && before === "hydrated" && !owner.find(provider, cached); turn++) {
					await new Promise(resolve => setImmediate(resolve));
				}
				// Oracle: a registry built without the fetcher, hydrated from the credential's stored list.
				const fresh = make();
				await fresh.hydrateCredentialScopedModelCaches();
				const expected = answers(fresh);
				expect(expected.found).toEqual([undefined, before === "hydrated" ? cached : undefined]);
				expect(expected.available.length).toBeGreaterThan(0);
				await Promise.resolve();
				expect({ owner: answers(owner), mirror: answers(mirror) }).toEqual({ owner: expected, mirror: expected });
				const layer = published(owner);
				expect({ plan: layer.plan, model: layer.model, state: layer.state }).toEqual({
					plan: ["credential"],
					model: undefined,
					state: false,
				});
				if (before === "bundled") expect(layer.authoritative).toBe(false);
			} finally {
				unsubscribe?.();
				for (const registry of registries) registry.dispose();
			}
		},
		120_000,
	);

	// Some sources a pass asks name no stored list: the `discoverModels` an extension runs in place of the built-in
	// fetch, and the OAuth accounts a Codex pass lists. A change of them keeps the roster but moves the pass generation
	// (`#liveSources`): a pass held across it asks, writes and lands nothing from the old sources. The owner and its
	// mirror then answer as a registry built after the change does, with nothing stored. If this regresses, a pass that
	// started before an extension's hook came or went, or before another account signed in, lands and stores the rows
	// of sources the provider no longer asks.
	test.each([
		["an extension's discoverModels added", "anthropic", "add"],
		["an extension's discoverModels removed", "anthropic", "remove"],
		["another Codex account signed in", "openai-codex", "accounts"],
	] as const)(
		"a pass held across a change of the sources it asks lands nothing from the old ones: %s",
		async (_title, provider, change) => {
			const tempDir = TempDir.createSync("@model-registry-available-live-sources-");
			tempDirs.push(tempDir);
			const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
			authStorages.push(authStorage);
			const gateway = "https://live-sources-gateway.example.invalid/v1";
			const codexModels = "https://chatgpt.com/backend-api/codex/models";
			const listed = `${provider}-listed-by-the-old-sources`;
			const hookSource = "ext://model-registry-available-live-sources";
			const modelsPath = path.join(tempDir.path(), "models.json");
			const entered = Promise.withResolvers<void>();
			const held = Promise.withResolvers<void>();
			const account = (n: number) => ({
				type: "oauth" as const,
				access: `codex-live-sources-access-${n}`,
				refresh: `codex-live-sources-refresh-${n}`,
				expires: Date.now() + 3_600_000,
				accountId: `codex-live-sources-account-${n}`,
			});
			const registries: ModelRegistry[] = [];
			const make = (owner?: ModelRegistry) => {
				const registry = new ModelRegistry(authStorage, modelsPath, {
					settings: Settings.isolated(),
					cacheDbPath: path.join(tempDir.path(), "models.db"),
					owner,
					fetch: async input => {
						const url = String(input);
						if (provider === "anthropic" && url.startsWith(`${gateway}/models`)) {
							entered.resolve();
							await held.promise;
							return Response.json({ data: [{ id: listed }], has_more: false });
						}
						if (provider === "openai-codex" && url.startsWith(codexModels)) {
							entered.resolve();
							await held.promise;
							return Response.json({
								models: [
									{
										slug: listed,
										display_name: listed,
										context_window: 272_000,
										supported_in_api: true,
										input_modalities: ["text"],
									},
								],
							});
						}
						return new Response("", { status: 404 });
					},
				});
				registries.push(registry);
				return registry;
			};
			/** An extension's hook in place of the built-in fetch, from its own source. */
			const hook = (registry: ModelRegistry) =>
				registry.registerProvider(
					provider,
					{
						discoverModels: async () => {
							entered.resolve();
							await held.promise;
							return [testModel({ id: listed, provider, api: "anthropic-messages", baseUrl: gateway })];
						},
					},
					hookSource,
				);
			const answers = (registry: ModelRegistry) => ({
				available: registry
					.getAvailable()
					.filter(model => model.provider === provider)
					.map(model => model.id),
				found: registry.find(provider, listed)?.id,
			});
			let unsubscribe: (() => void) | undefined;
			try {
				if (provider === "anthropic") {
					fs.writeFileSync(
						modelsPath,
						JSON.stringify({ providers: { anthropic: { baseUrl: gateway, apiKey: "key" } } }),
					);
				} else {
					await authStorage.credentials.set(provider, account(1));
				}
				const owner = make();
				if (change === "remove") hook(owner);
				const mirror = make(owner);
				const subscription = owner.subscribeMirror(batch => mirror.applyMirrorBatch(batch));
				unsubscribe = subscription.unsubscribe;
				mirror.applyMirrorBatch(subscription.snapshot);
				const listing = owner.refreshProvider(provider, "online");
				await Promise.race([entered.promise, listing]);
				switch (change) {
					case "add":
						hook(owner);
						break;
					case "remove":
						owner.clearSourceRegistrations(hookSource);
						break;
					case "accounts":
						await authStorage.credentials.set(provider, account(2));
						break;
				}
				held.resolve();
				await listing;
				// Oracle: a registry built after the change, with nothing stored by the pass.
				const fresh = make();
				if (change === "add") hook(fresh);
				const expected = answers(fresh);
				expect(expected.found).toBeUndefined();
				expect(expected.available.length).toBeGreaterThan(0);
				await Promise.resolve();
				expect({ owner: answers(owner), mirror: answers(mirror) }).toEqual({ owner: expected, mirror: expected });
			} finally {
				held.resolve();
				unsubscribe?.();
				for (const registry of registries) registry.dispose();
			}
		},
		120_000,
	);

	// An extension's fetcher lists through the manager its registration builds, and the rows it lists take that
	// registration's api and compat. A registration again with the same fetcher function and another api builds another
	// manager: a pass the old one runs asks, writes and lands nothing (`#liveSources`), as its cache write does not (the
	// manager's `shouldWriteCache`). The owner and its mirror then answer as a registry built with the new registration
	// does after it reads what is stored, and the next pass lands and stores the new registration's rows. If this
	// regresses, the old registration's rows land after it was replaced, with the api it no longer has, and no registry
	// built then offers them.
	test("a pass held across a registration of the same fetcher again lands nothing from the old one", async () => {
		const tempDir = TempDir.createSync("@model-registry-available-same-fetcher-");
		tempDirs.push(tempDir);
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorages.push(authStorage);
		const provider = "same-fetcher-ext";
		const listed = "same-fetcher-listed";
		const baseUrl = "https://same-fetcher.example.invalid/v1";
		const source = "ext://model-registry-available-same-fetcher";
		const entered = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		let fetches = 0;
		const fetchDynamicModels = async () => {
			fetches++;
			entered.resolve();
			await held.promise;
			return [{ ...definition, id: listed, baseUrl }];
		};
		const registries: ModelRegistry[] = [];
		const make = (owner?: ModelRegistry) => {
			const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.json"), {
				settings: Settings.isolated(),
				cacheDbPath: path.join(tempDir.path(), "models.db"),
				owner,
				fetch: async () => new Response("", { status: 404 }),
			});
			registries.push(registry);
			return registry;
		};
		const register = (registry: ModelRegistry, api: "openai-completions" | "anthropic-messages") =>
			registry.registerProvider(provider, { api, baseUrl, apiKey: "same-fetcher-key", fetchDynamicModels }, source);
		const answer = (registry: ModelRegistry) => registry.find(provider, listed)?.api;
		let unsubscribe: (() => void) | undefined;
		try {
			const owner = make();
			register(owner, "openai-completions");
			const mirror = make(owner);
			const subscription = owner.subscribeMirror(batch => mirror.applyMirrorBatch(batch));
			unsubscribe = subscription.unsubscribe;
			mirror.applyMirrorBatch(subscription.snapshot);
			const listing = owner.refreshRuntimeProviders("online");
			await Promise.race([entered.promise, listing]);
			register(owner, "anthropic-messages");
			held.resolve();
			await listing;
			// Oracle: a registry built with the new registration, after an offline pass reads what is stored.
			const fresh = make();
			register(fresh, "anthropic-messages");
			await fresh.refreshRuntimeProviders("offline");
			expect(answer(fresh)).toBeUndefined();
			await Promise.resolve();
			expect({ fetches, owner: answer(owner), mirror: answer(mirror) }).toEqual({
				fetches: 1,
				owner: undefined,
				mirror: undefined,
			});
			// Control: the next pass lands and stores the new registration's rows.
			await owner.refreshRuntimeProviders("online");
			await Promise.resolve();
			const restarted = make();
			register(restarted, "anthropic-messages");
			await restarted.refreshRuntimeProviders("offline");
			expect({ fetches, owner: answer(owner), mirror: answer(mirror), restarted: answer(restarted) }).toEqual({
				fetches: 2,
				owner: "anthropic-messages",
				mirror: "anthropic-messages",
				restarted: "anthropic-messages",
			});
		} finally {
			held.resolve();
			unsubscribe?.();
			for (const registry of registries) registry.dispose();
		}
	}, 120_000);

	// A pi-native gateway's list is stored under a name its address and its configured key give
	// (`resolvePiNativeModelCacheProviderId`), so the plan names it (`#rosterPlan`). A registration that rotates only
	// the key at the same address reads another stored list: the rows the old key listed must go, in the owner and its
	// mirror, as a registry built with the new key offers none of them. The same registration again keeps them. If this
	// regresses, a gateway keeps offering the roster of a key it no longer sends.
	test("a pi-native gateway key rotation drops the old key's rows, in the owner and its mirror", async () => {
		const tempDir = TempDir.createSync("@model-registry-available-gateway-key-");
		tempDirs.push(tempDir);
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorages.push(authStorage);
		const provider = "openrouter";
		const gateway = "https://gateway-key.example.invalid";
		const listed = "openrouter-gateway-key-one-only";
		const source = "ext://model-registry-available-gateway-key";
		const keys: (string | null)[] = [];
		const registries: ModelRegistry[] = [];
		const make = (owner?: ModelRegistry) => {
			const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.json"), {
				settings: Settings.isolated(),
				cacheDbPath: path.join(tempDir.path(), "models.db"),
				owner,
				fetch: async (input, init) => {
					const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
					if (!request.url.startsWith(`${gateway}/v1/pi/models`)) return new Response("", { status: 404 });
					keys.push(request.headers.get("authorization"));
					const row = testModel({ id: listed, provider, api: "openai-completions", baseUrl: gateway });
					return Response.json({ models: [toPiNativeModelSpec(row)] });
				},
			});
			registries.push(registry);
			return registry;
		};
		const register = (registry: ModelRegistry, apiKey: string) =>
			registry.registerProvider(provider, { baseUrl: gateway, apiKey, transport: "pi-native" }, source);
		const answers = (registry: ModelRegistry) => ({
			available: registry
				.getAvailable()
				.filter(model => model.provider === provider)
				.map(model => model.id),
			found: registry.find(provider, listed)?.id,
		});
		const published = (owner: ModelRegistry) => {
			const inspection = owner.subscribeMirror(() => {});
			inspection.unsubscribe();
			const layer = inspection.snapshot.discovery;
			if (!layer || !("catalog" in layer)) throw new Error("expected the owner's full discovery layer");
			return {
				plan: planKinds(new Map(layer.rosters).get(provider)),
				rows: layer.catalog.models.filter(row => row.provider === provider && row.id === listed).length,
				authoritative: layer.catalog.authoritativeProviders.includes(provider),
			};
		};
		let unsubscribe: (() => void) | undefined;
		try {
			const owner = make();
			register(owner, "gateway-key-one");
			await owner.refreshProvider(provider, "online");
			expect(keys).toEqual(["Bearer gateway-key-one"]);
			const mirror = make(owner);
			const subscription = owner.subscribeMirror(batch => mirror.applyMirrorBatch(batch));
			unsubscribe = subscription.unsubscribe;
			mirror.applyMirrorBatch(subscription.snapshot);
			expect({ owner: answers(owner).found, mirror: answers(mirror).found }).toEqual({
				owner: listed,
				mirror: listed,
			});
			// Control: the same registration again keeps the roster.
			register(owner, "gateway-key-one");
			await Promise.resolve();
			expect({ owner: answers(owner).found, mirror: answers(mirror).found }).toEqual({
				owner: listed,
				mirror: listed,
			});
			expect(published(owner).rows).toBe(1);
			register(owner, "gateway-key-two");
			// Oracle: a registry built with the new key, which has no stored list for it.
			const fresh = make();
			register(fresh, "gateway-key-two");
			const expected = answers(fresh);
			expect(expected.found).toBeUndefined();
			await Promise.resolve();
			expect({ owner: answers(owner), mirror: answers(mirror) }).toEqual({ owner: expected, mirror: expected });
			expect(published(owner)).toEqual({ plan: ["gateway"], rows: 0, authoritative: false });
			expect(keys).toEqual(["Bearer gateway-key-one"]);
		} finally {
			unsubscribe?.();
			for (const registry of registries) registry.dispose();
		}
	}, 120_000);

	// A models.json entry with a vendor protocol and an address but no list of its own (an inferred entry) stores its
	// list under a name that also holds its key (`#configuredDiscoveryCacheProviderId`), so a key-only registration
	// gives it another plan. A pass asked under the old plan then answers for it alone: a refresh asked after the change
	// does not join it (`#discoverProviderModelsCoalesced`), and a result that returned before the change but lands
	// after it is left out (`#runtimeDiscoveryLanding`). The owner and its mirror answer as a registry built with the
	// new key does. If this regresses, the new key's refresh returns the old key's pass, or the old key's rows land
	// after the change.
	test.each([
		["a refresh asked after a key-only change, while the old key's pass runs", "joins"],
		["the old key's result, returned before a key-only change and landing after it", "lands"],
	] as const)(
		"a configured entry's pass answers only for the plan it was asked under: %s",
		async (_title, risk) => {
			const tempDir = TempDir.createSync("@model-registry-available-configured-key-");
			tempDirs.push(tempDir);
			const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
			authStorages.push(authStorage);
			const provider = "configured-key-vendor";
			const address = "https://configured-key.example.invalid/v1";
			const slow = "configured-key-slow";
			const slowAddress = "https://configured-key-slow.example.invalid/v1";
			const listedBy = (key: string | null) => `${provider}-listed-with-${key?.replace("Bearer ", "")}`;
			const source = "ext://model-registry-available-configured-key";
			const modelsPath = path.join(tempDir.path(), "models.json");
			const keys: (string | null)[] = [];
			const entered = Promise.withResolvers<void>();
			const held = Promise.withResolvers<void>();
			fs.writeFileSync(
				modelsPath,
				JSON.stringify({
					providers: {
						[provider]: { baseUrl: address, api: "openai-completions", apiKey: "configured-key-one" },
						[slow]: {
							baseUrl: slowAddress,
							api: "openai-completions",
							apiKey: "slow-key",
							discovery: { type: "openai-models-list" },
						},
					},
				}),
			);
			const registries: ModelRegistry[] = [];
			const make = (owner?: ModelRegistry) => {
				const registry = new ModelRegistry(authStorage, modelsPath, {
					settings: Settings.isolated(),
					cacheDbPath: path.join(tempDir.path(), "models.db"),
					owner,
					fetch: async (input, init) => {
						const request =
							input instanceof Request ? new Request(input, init) : new Request(String(input), init);
						if (request.url.startsWith(`${slowAddress}/models`)) {
							await held.promise;
							return Response.json({ data: [{ id: "slow-listed" }], has_more: false });
						}
						if (!request.url.startsWith(`${address}/models`)) return new Response("", { status: 404 });
						const key = request.headers.get("authorization");
						keys.push(key);
						entered.resolve();
						if (risk === "joins") await held.promise;
						return Response.json({ data: [{ id: listedBy(key) }], has_more: false });
					},
				});
				registries.push(registry);
				return registry;
			};
			const rotate = (registry: ModelRegistry) =>
				registry.registerProvider(provider, { apiKey: "configured-key-two" }, source);
			const ids = [listedBy("configured-key-one"), listedBy("configured-key-two")];
			const answers = (registry: ModelRegistry) => ({
				available: registry
					.getAvailable()
					.filter(model => model.provider === provider)
					.map(model => model.id),
				found: ids.map(id => registry.find(provider, id)?.id),
			});
			let unsubscribe: (() => void) | undefined;
			try {
				const owner = make();
				const mirror = make(owner);
				const subscription = owner.subscribeMirror(batch => mirror.applyMirrorBatch(batch));
				unsubscribe = subscription.unsubscribe;
				mirror.applyMirrorBatch(subscription.snapshot);
				const first = owner.refreshDiscoverableProviders(
					risk === "lands" ? [provider, slow] : [provider],
					"online",
				);
				await Promise.race([entered.promise, first]);
				if (risk === "lands") {
					// The old key's pass returns while the slow entry's pass holds the landing. The pass's state lands
					// only with its answer, so none of it is observable before the landing.
					for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve));
					expect(owner.getProviderDiscoveryState(provider)?.status).not.toBe("ok");
				}
				rotate(owner);
				const second = risk === "joins" ? owner.refreshDiscoverableProviders([provider], "online") : undefined;
				held.resolve();
				await first;
				await second;
				// The new key is asked for its own list when a refresh asks after the change.
				expect(keys).toEqual(
					risk === "joins"
						? ["Bearer configured-key-one", "Bearer configured-key-two"]
						: ["Bearer configured-key-one"],
				);
				// Oracle: a registry built with the new key, after the same refreshes asked after the change.
				const fresh = make();
				rotate(fresh);
				if (risk === "joins") await fresh.refreshDiscoverableProviders([provider], "offline");
				const expected = answers(fresh);
				expect(expected.found).toEqual([undefined, risk === "joins" ? ids[1] : undefined]);
				await Promise.resolve();
				expect({ owner: answers(owner), mirror: answers(mirror) }).toEqual({ owner: expected, mirror: expected });
			} finally {
				held.resolve();
				unsubscribe?.();
				for (const registry of registries) registry.dispose();
			}
		},
		120_000,
	);

	// A configured entry's pass asks and writes only while the entry keeps the plan it started under (its `onRoute`). A
	// models.json reload that changes only an inferred entry's headers gives its list another name, so the pass still
	// asking writes nothing, as for another address or key: a registry built with the old headers finds no row of it.
	// The entry sends its key in a header (`authHeader`), so a registry restores the headers of its stored rows and
	// reads them (the control). If this regresses, a pass the entry no longer follows still stores its answer, under
	// the old headers' name.
	test("a configured entry's pass writes nothing once a reload changes only the entry's headers", async () => {
		const tempDir = TempDir.createSync("@model-registry-available-configured-headers-");
		tempDirs.push(tempDir);
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorages.push(authStorage);
		const provider = "configured-headers-vendor";
		const address = "https://configured-headers.example.invalid/v1";
		const listed = "configured-headers-listed-for-route-one";
		const modelsPath = path.join(tempDir.path(), "models.json");
		const entered = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		// Each write moves the models config's mtime on, so a reload reads it, but keeps it before any list the pass
		// stores: a stored list older than the config is read by no registry.
		let mtime = Math.floor(Date.now() / 1000) - 1000;
		let asked = 0;
		/** The entry with `route` as its one header, with a later mtime so a reload reads it. */
		const configure = (route: string) => {
			const entry = {
				baseUrl: address,
				api: "openai-completions",
				apiKey: "headers-key",
				authHeader: true,
				headers: { "x-route": route },
			};
			fs.writeFileSync(modelsPath, JSON.stringify({ providers: { [provider]: entry } }));
			mtime += 10;
			fs.utimesSync(modelsPath, mtime, mtime);
		};
		const registries: ModelRegistry[] = [];
		const make = () => {
			const registry = new ModelRegistry(authStorage, modelsPath, {
				settings: Settings.isolated(),
				cacheDbPath: path.join(tempDir.path(), "models.db"),
				fetch: async input => {
					if (!String(input).startsWith(`${address}/models`)) return new Response("", { status: 404 });
					asked++;
					entered.resolve();
					await held.promise;
					return Response.json({ data: [{ id: listed }], has_more: false });
				},
			});
			registries.push(registry);
			return registry;
		};
		try {
			configure("one");
			const owner = make();
			const listing = owner.refreshDiscoverableProviders([provider], "online");
			await Promise.race([entered.promise, listing]);
			configure("two");
			const moving = owner.refresh("offline");
			held.resolve();
			await listing;
			await moving;
			expect(asked).toBe(1);
			expect(owner.find(provider, listed)).toBeUndefined();
			/** A registry built now, once an offline refresh read the entry's stored list. */
			const reader = async () => {
				const registry = make();
				await registry.refreshDiscoverableProviders([provider], "offline");
				return registry;
			};
			// Oracle: a registry built with the old headers reads what the pass stored under their name.
			configure("one");
			expect((await reader()).find(provider, listed)).toBeUndefined();
			expect(asked).toBe(1);
			// Control: a pass under those headers stores its list, and a registry built then reads it.
			await make().refreshDiscoverableProviders([provider], "online");
			expect(asked).toBe(2);
			expect((await reader()).find(provider, listed)?.id).toBe(listed);
		} finally {
			held.resolve();
			for (const registry of registries) registry.dispose();
		}
	}, 120_000);

	// A configured entry's pass that replaces its stored list marks the provider (`replacedCacheProviders`), so a
	// mirror, which read the stored list itself, drops the rows the pass replaced, as the owner does. If this regresses,
	// a mirror keeps offering a configured provider's old stored rows beside the ones its owner listed.
	test("a configured entry's pass that replaces its stored list replaces it in the mirror too", async () => {
		const tempDir = TempDir.createSync("@model-registry-available-configured-mark-");
		tempDirs.push(tempDir);
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorages.push(authStorage);
		const provider = "configured-mark";
		const address = "https://configured-mark.example.invalid/v1";
		const modelsPath = path.join(tempDir.path(), "models.json");
		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					// Keyless: a keyed entry of a provider without a full-key helper keeps no stored list (decision
					// D1(b)).
					[provider]: {
						baseUrl: address,
						api: "openai-completions",
						auth: "none",
						discovery: { type: "openai-models-list" },
					},
				},
			}),
		);
		let listing = "configured-mark-stored";
		const registries: ModelRegistry[] = [];
		const make = (owner?: ModelRegistry) => {
			const registry = new ModelRegistry(authStorage, modelsPath, {
				settings: Settings.isolated(),
				cacheDbPath: path.join(tempDir.path(), "models.db"),
				owner,
				fetch: async input =>
					String(input).startsWith(`${address}/models`)
						? Response.json({ data: [{ id: listing }], has_more: false })
						: new Response("", { status: 404 }),
			});
			registries.push(registry);
			return registry;
		};
		const answers = (registry: ModelRegistry) => ({
			available: registry
				.getAvailable()
				.filter(model => model.provider === provider)
				.map(model => model.id),
			found: ["configured-mark-stored", "configured-mark-listed"].map(id => registry.find(provider, id)?.id),
		});
		let unsubscribe: (() => void) | undefined;
		try {
			// Another registry lists and stores the first list; the owner and its mirror read it.
			await make().refreshDiscoverableProviders([provider], "online");
			listing = "configured-mark-listed";
			const owner = make();
			const mirror = make(owner);
			const subscription = owner.subscribeMirror(batch => mirror.applyMirrorBatch(batch));
			unsubscribe = subscription.unsubscribe;
			mirror.applyMirrorBatch(subscription.snapshot);
			expect({ owner: answers(owner).found, mirror: answers(mirror).found }).toEqual({
				owner: ["configured-mark-stored", undefined],
				mirror: ["configured-mark-stored", undefined],
			});
			await owner.refreshDiscoverableProviders([provider], "online");
			// Oracle: a registry built now, which reads the list the pass stored.
			const expected = answers(make());
			expect(expected.found).toEqual([undefined, "configured-mark-listed"]);
			await Promise.resolve();
			expect({ owner: answers(owner), mirror: answers(mirror) }).toEqual({ owner: expected, mirror: expected });
		} finally {
			unsubscribe?.();
			for (const registry of registries) registry.dispose();
		}
	}, 120_000);

	// Codex's special manager and an extension's fetcher land one composite (`#builtInDiscoverySources`), whose plan
	// holds both sources. A registration that rotates the fetcher's key gives the composite another plan: the rows the
	// composite listed go, in the owner and its mirror, as a registry built with the new key offers none of the
	// fetcher's. If this regresses, the composite keeps the fetcher's rows of a key it no longer sends.
	test("a Codex composite drops its rows when its fetcher's key rotates, in the owner and its mirror", async () => {
		const tempDir = TempDir.createSync("@model-registry-available-composite-");
		tempDirs.push(tempDir);
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorages.push(authStorage);
		const provider = "openai-codex";
		const special = "codex-composite-special-listed";
		const fetched = "codex-composite-fetcher-only";
		const source = "ext://model-registry-available-composite";
		await authStorage.credentials.set(provider, {
			type: "oauth",
			access: "codex-composite-access",
			refresh: "codex-composite-refresh",
			expires: Date.now() + 3_600_000,
			accountId: "codex-composite-account",
		});
		const registries: ModelRegistry[] = [];
		const make = (owner?: ModelRegistry) => {
			const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.json"), {
				settings: Settings.isolated(),
				cacheDbPath: path.join(tempDir.path(), "models.db"),
				owner,
				fetch: async input =>
					String(input).startsWith("https://chatgpt.com/backend-api/codex/models")
						? Response.json({
								models: [
									{
										slug: special,
										display_name: special,
										context_window: 272_000,
										supported_in_api: true,
										input_modalities: ["text"],
									},
								],
							})
						: new Response("", { status: 404 }),
			});
			registries.push(registry);
			return registry;
		};
		const register = (registry: ModelRegistry, apiKey: string) =>
			registry.registerProvider(
				provider,
				{
					api: "openai-codex-responses",
					apiKey,
					fetchDynamicModels: async () => [{ ...definition, id: fetched }],
				},
				source,
			);
		const answers = (registry: ModelRegistry) => ({
			available: registry
				.getAvailable()
				.filter(model => model.provider === provider)
				.map(model => model.id),
			found: [special, fetched].map(id => registry.find(provider, id)?.id),
		});
		const published = (owner: ModelRegistry) => {
			const inspection = owner.subscribeMirror(() => {});
			inspection.unsubscribe();
			const layer = inspection.snapshot.discovery;
			if (!layer || !("catalog" in layer)) throw new Error("expected the owner's full discovery layer");
			return {
				plan: planKinds(new Map(layer.rosters).get(provider)),
				fetched: layer.catalog.models.some(row => row.provider === provider && row.id === fetched),
			};
		};
		let unsubscribe: (() => void) | undefined;
		try {
			const owner = make();
			register(owner, "composite-key-one");
			await owner.refreshProvider(provider, "online");
			const mirror = make(owner);
			const subscription = owner.subscribeMirror(batch => mirror.applyMirrorBatch(batch));
			unsubscribe = subscription.unsubscribe;
			mirror.applyMirrorBatch(subscription.snapshot);
			expect({ owner: answers(owner).found, mirror: answers(mirror).found }).toEqual({
				owner: [special, fetched],
				mirror: [special, fetched],
			});
			expect(published(owner).fetched).toBe(true);
			register(owner, "composite-key-two");
			// Oracle: a registry built with the new key.
			const fresh = make();
			register(fresh, "composite-key-two");
			const expected = answers(fresh);
			expect(expected.found[1]).toBeUndefined();
			await Promise.resolve();
			expect({ owner: answers(owner), mirror: answers(mirror) }).toEqual({ owner: expected, mirror: expected });
			expect(published(owner)).toEqual({ plan: ["vendor", "extension"], fetched: false });
		} finally {
			unsubscribe?.();
			for (const registry of registries) registry.dispose();
		}
	}, 120_000);

	// A credential-named provider with an extension's fetcher reads the fetcher's stored list, as any provider's fetcher
	// does. The list is named by the key in force that the fetcher is sent (decision D1(a)); a runtime key's value is
	// known only to a pass, so the startup hydration (`refreshRuntimeProviders("offline")`, which `createAgentSession`
	// awaits before it resolves a model) names the list from that key and offers what the fetcher stored, in the owner
	// and its mirror, with no request, and a static reload keeps it. Another runtime key names another list, so it is
	// offered nothing. If this regresses, the provider offers none of its fetcher's models until a pass lists them
	// again, or offers one key's list under another key.
	test.each([
		["at the startup hydration", "hydrated"],
		["after a static reload that another extension's removal forces", "reloaded"],
		["not under another runtime key", "rekeyed"],
	] as const)(
		"a credential-named provider's fetcher offers its stored list at hydration, in its owner and its mirror: %s",
		async (_title, step) => {
			const tempDir = TempDir.createSync("@model-registry-available-credential-stored-");
			tempDirs.push(tempDir);
			const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
			authStorages.push(authStorage);
			const provider = "opencode-go";
			const fetched = "opencode-go-fetcher-stored";
			const source = "ext://model-registry-available-credential-stored";
			const forcer = "credential-stored-reload-forcer";
			authStorage.keys.setRuntime(provider, "opencode-go-stored-key");
			let fetches = 0;
			const registries: ModelRegistry[] = [];
			const make = (owner?: ModelRegistry) => {
				const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), {
					settings: Settings.isolated(),
					cacheDbPath: path.join(tempDir.path(), "models.db"),
					owner,
					fetch: async () => new Response("", { status: 404 }),
				});
				registries.push(registry);
				return registry;
			};
			const register = (registry: ModelRegistry) =>
				registry.registerProvider(
					provider,
					{
						api: "openai-responses",
						fetchDynamicModels: async () => {
							fetches++;
							return [{ ...definition, id: fetched }];
						},
					},
					source,
				);
			const answers = (owner: ModelRegistry, mirror: ModelRegistry) => ({
				owner: owner.find(provider, fetched)?.id,
				mirror: mirror.find(provider, fetched)?.id,
				available: owner.getAvailable().some(model => model.provider === provider && model.id === fetched),
			});
			let unsubscribe: (() => void) | undefined;
			try {
				// Another registry lists and stores the fetcher's list.
				const lister = make();
				register(lister);
				await lister.refreshRuntimeProviders("online");
				expect(fetches).toBe(1);
				const owner = make();
				const mirror = make(owner);
				const subscription = owner.subscribeMirror(batch => mirror.applyMirrorBatch(batch));
				unsubscribe = subscription.unsubscribe;
				mirror.applyMirrorBatch(subscription.snapshot);
				register(owner);
				if (step === "rekeyed") authStorage.keys.setRuntime(provider, "opencode-go-other-key");
				await owner.refreshRuntimeProviders("offline");
				if (step === "reloaded") {
					// Removing an extension's provider reloads the static catalog, in the owner and, by replay, its mirror.
					owner.registerProvider(
						forcer,
						{
							api: "openai-completions",
							baseUrl: "https://credential-stored-forcer.example.invalid/v1",
							apiKey: "forcer-key",
							models: [{ ...definition, id: `${forcer}-model` }],
						},
						"ext://model-registry-available-credential-stored-forcer",
					);
					owner.unregisterProvider(forcer);
					expect(owner.find(forcer, `${forcer}-model`)).toBeUndefined();
				}
				await Promise.resolve();
				expect(answers(owner, mirror)).toEqual(
					step === "rekeyed"
						? { owner: undefined, mirror: undefined, available: false }
						: { owner: fetched, mirror: fetched, available: true },
				);
				expect(fetches).toBe(1);
			} finally {
				unsubscribe?.();
				for (const registry of registries) registry.dispose();
			}
		},
		120_000,
	);

	// Control for the live sources (`#followLiveSources`): an account that signs in before a pass starts is one the pass
	// asks, so the pass lands what it lists. If this regresses, every pass after an account change is dropped as if
	// the change had come while it ran.
	test("a Codex pass that starts after another account signed in lands its list", async () => {
		const tempDir = TempDir.createSync("@model-registry-available-live-control-");
		tempDirs.push(tempDir);
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorages.push(authStorage);
		const provider = "openai-codex";
		const listed = "codex-live-control-listed";
		const account = (n: number) => ({
			type: "oauth" as const,
			access: `codex-live-control-access-${n}`,
			refresh: `codex-live-control-refresh-${n}`,
			expires: Date.now() + 3_600_000,
			accountId: `codex-live-control-account-${n}`,
		});
		await authStorage.credentials.set(provider, account(1));
		const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.json"), {
			settings: Settings.isolated(),
			cacheDbPath: path.join(tempDir.path(), "models.db"),
			fetch: async input =>
				String(input).startsWith("https://chatgpt.com/backend-api/codex/models")
					? Response.json({
							models: [
								{
									slug: listed,
									display_name: listed,
									context_window: 272_000,
									supported_in_api: true,
									input_modalities: ["text"],
								},
							],
						})
					: new Response("", { status: 404 }),
		});
		try {
			expect(registry.find(provider, listed)).toBeUndefined();
			await authStorage.credentials.set(provider, account(2));
			await registry.refreshProvider(provider, "online");
			expect(registry.find(provider, listed)?.id).toBe(listed);
		} finally {
			registry.dispose();
		}
	}, 120_000);

	// A templated Vertex row is offered only once the Vertex project and location are set, which an SDK host can do
	// after the registry was built and listed models. Each read first after they are set, or unset again, must answer
	// what a registry built then answers: after a model listing (getAvailable, which at 0aa790cc used lazy
	// provider-scoped composition) and after getAll composed the catalog. If this regresses, the registry keeps the row
	// hidden, or offered, until a reload.
	describe("after the Vertex project and location are set or unset", () => {
		const envNames = [
			"GOOGLE_CLOUD_PROJECT",
			"GCP_PROJECT",
			"GCLOUD_PROJECT",
			"GOOGLE_VERTEX_LOCATION",
			"GOOGLE_CLOUD_LOCATION",
			"VERTEX_LOCATION",
		] as const;
		const provider = "snapshot-vertex";
		const id = "claude-vertex-templated";
		const reads = {
			getAvailable: (registry: ModelRegistry) => ids(registry.getAvailable()),
			getAll: (registry: ModelRegistry) => ids(registry.getAll()),
			getAvailableForProviders: (registry: ModelRegistry) =>
				ids(registry.getAvailableForProviders(new Set([provider, "snapshot-a"]))),
			find: (registry: ModelRegistry) => registry.find(provider, id)?.id,
		};
		const unset = () => {
			for (const name of envNames) delete process.env[name];
		};
		const set = () => {
			process.env.GOOGLE_CLOUD_PROJECT = "snapshot-project";
			process.env.GOOGLE_VERTEX_LOCATION = "us-east5";
		};
		const build = async (listing: "getAvailable" | "getAll") => {
			const tempDir = TempDir.createSync("@model-registry-available-vertex-");
			tempDirs.push(tempDir);
			const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
			authStorages.push(authStorage);
			const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), {
				settings: Settings.isolated(),
			});
			registry.registerProvider("snapshot-a", {
				api: "openai-completions",
				baseUrl: "https://a.example.invalid/v1",
				apiKey: "key-a",
				models: [{ ...definition, id: "alpha" }],
			});
			registry.registerProvider(provider, {
				api: "anthropic-messages",
				apiKey: "key-vertex",
				baseUrl:
					"https://{location}-aiplatform.googleapis.com/v1/projects/{project}" +
					"/locations/{location}/publishers/anthropic",
				models: [{ ...definition, id }],
			});
			if (listing === "getAll") registry.getAll();
			return registry;
		};
		/** Lists the available models, as a session does, and answers whether the Vertex row is among them. */
		const offersRow = (registry: ModelRegistry) => ids(registry.getAvailable()).includes(`${provider}/${id}`);
		async function withVertexEnv(body: () => Promise<void>) {
			const saved = new Map(envNames.map(name => [name, process.env[name]]));
			try {
				unset();
				await body();
			} finally {
				for (const [name, value] of saved) {
					if (value === undefined) delete process.env[name];
					else process.env[name] = value;
				}
			}
		}
		test.each([
			["getAvailable", "set", "getAvailable"],
			["getAvailableForProviders", "set", "getAvailable"],
			["find", "set", "getAvailable"],
			["getAvailable", "unset", "getAvailable"],
			["getAvailable", "set", "getAll"],
			["getAll", "set", "getAll"],
			["find", "set", "getAll"],
			["getAll", "unset", "getAll"],
		] as const)(
			"%s, read first after they are %s, after %s, answers what a fresh registry answers",
			async (read, change, listing) =>
				withVertexEnv(async () => {
					if (change === "unset") set();
					const registry = await build(listing);
					expect(offersRow(registry)).toBe(change === "unset");
					if (change === "set") set();
					else unset();
					const changed = reads[read](registry);
					// Oracle: a registry built after the change.
					const fresh = await build(listing);
					const expected = reads[read](fresh);
					expect(offersRow(fresh)).toBe(change === "set");
					expect(changed).toEqual(expected);
				}),
		);

		// If this regresses, every read after the change composes the catalog again, and getAvailable gives a new array
		// on every call.
		test("after a read follows the Vertex values, getAvailable keeps one array", async () =>
			withVertexEnv(async () => {
				const registry = await build("getAvailable");
				expect(offersRow(registry)).toBe(false);
				set();
				expect(registry.find(provider, id)?.id).toBe(id);
				expect(registry.getAvailable()).toBe(registry.getAvailable());
			}));
	});

	// A registration can leave the available rows the same: a provider that only lists models through its own fetcher
	// adds none until it lists some. Then the array is kept with the new stamp, so the next call does not filter the
	// whole catalog again. If this regresses, every call after such a change refilters, as before the snapshot.
	test("a registration that keeps the same rows filters once, then keeps the array", async () => {
		const { registry } = await setup();
		const first = registry.getAvailable();
		const catalog = registry.catalogRevision;
		const epoch = registry.compositionEpoch;
		const filter = spyOn(registry, "getAvailableForProviders");
		try {
			expect(registry.getAvailable()).toBe(first);
			expect(filter).toHaveBeenCalledTimes(0);
			registry.registerProvider("snapshot-discovery-only", {
				api: "openai-completions",
				fetchDynamicModels: async () => [],
			});
			// Precondition: a new composition epoch over the same catalog array.
			expect(registry.compositionEpoch).not.toBe(epoch);
			expect(registry.catalogRevision).toBe(catalog);
			expect(registry.getAvailable()).toBe(first);
			expect(filter).toHaveBeenCalledTimes(1);
			expect(registry.getAvailable()).toBe(first);
			expect(filter).toHaveBeenCalledTimes(1);
		} finally {
			filter.mockRestore();
		}
	});
});
