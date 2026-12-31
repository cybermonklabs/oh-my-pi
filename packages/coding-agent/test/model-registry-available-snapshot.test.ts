/**
 * Contract: once the full catalog is composed, `ModelRegistry.getAvailable()` returns
 * the same array until an input of its filter changes. Model resolution caches its
 * provider indexes on that array, so a new array on every call refilters the whole
 * catalog and rebuilds every index on every resolve (the session-pod main-thread
 * freezes of 2026-12-28). A changed input — credentials, `disabledProviders`, a
 * registered provider — must still give a fresh, correct array, a caller that
 * mutates the shared array must not poison later calls, and a replaced catalog
 * must not stay in memory with the arrays filtered from it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveModelOverride } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { cfgDisabledProviders } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createExtensionModelQuery } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/model-api";
import { judgeAnswersBoxes } from "@oh-my-pi/pi-coding-agent/judgment/index";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { COLLECT_DEADLINE_MS, collected } from "./helpers/gc";

const definition = {
	name: "Fixture",
	reasoning: false,
	input: ["text"] as ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 1024,
};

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
});
