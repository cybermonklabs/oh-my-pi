/**
 * Contract: `ModelRegistry.getAvailable()` returns the same array until an input of
 * its filter changes, and composes no catalog to do so. Model resolution caches its
 * provider indexes on that array, so a new array on every call refilters the whole
 * catalog and rebuilds every index on every resolve (the session-pod main-thread
 * freezes of 2026-12-28). A changed input — credentials, `disabledProviders`, a
 * registered provider — must still give a fresh, correct array, a caller that
 * mutates the shared array must not poison later calls, and an unchanged read must
 * ask no worker-owned answer the filter itself does not ask.
 */
import { afterEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveModelOverride } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { createExtensionModelQuery } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/model-api";
import { cfgDisabledProviders } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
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
		vi.restoreAllMocks();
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

	test("an extension's model list is its own copy", async () => {
		const { registry, settings } = await setup();
		const query = createExtensionModelQuery(registry, settings, () => undefined, {} as never);
		const first = query.list();
		const count = first.length;
		query.list().splice(0);
		expect(first.length).toBe(count);
		expect(registry.getAvailable().length).toBe(count);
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

	// If this regresses, a replaced catalog (a parked subagent's replaced model with it) stays until the next read.
	test("keeps no snapshot of a replaced catalog", async () => {
		const { registry } = await setup();
		const replaced = (() => new WeakRef<object>(registry.getAvailable()))();
		registry.registerProvider("snapshot-b", {
			api: "openai-completions",
			baseUrl: "https://b.example.invalid/v1",
			apiKey: "key-b",
			models: [{ ...definition, id: "beta" }],
		});
		expect(await collected(replaced, COLLECT_DEADLINE_MS)).toBe(true);
		expect(ids(registry.getAvailable())).toEqual(["snapshot-a/alpha", "snapshot-b/beta"]);
	});

	test("an availability read composes no catalog, so a modifier registered later reprojects at login", async () => {
		const tempDir = TempDir.createSync("@model-registry-available-early-");
		tempDirs.push(tempDir);
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorages.push(authStorage);
		const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), {
			settings: Settings.isolated(),
		});
		const uncomposed = registry.catalogRevision;
		const early = registry.getAvailable();
		expect(registry.catalogRevision).toBe(uncomposed);
		expect(registry.getAvailable()).toBe(early);
		registry.registerProvider(
			"late-login-provider",
			{
				api: "openai-completions",
				baseUrl: "https://late-login.example.invalid/v1",
				apiKey: "fallback-key",
				models: [{ ...definition, id: "bootstrap" }],
				oauth: {
					name: "Late Login OAuth",
					login: async () => ({ access: "a", refresh: "r", expires: Date.now() + 60_000 }),
					refreshToken: async credentials => credentials,
					getApiKey: credentials => credentials.access,
					modifyModels: models =>
						models.map(model =>
							model.provider === "late-login-provider" ? { ...model, id: "after-login" } : model,
						),
				},
			},
			"ext://late-login",
		);
		const loginIds = () =>
			registry
				.getAvailable()
				.filter(model => model.provider === "late-login-provider")
				.map(model => model.id);
		expect(loginIds()).toEqual(["bootstrap"]);
		await authStorage.credentials.set("late-login-provider", {
			type: "oauth",
			access: "a",
			refresh: "r",
			expires: Date.now() + 60_000,
		});
		expect(loginIds()).toEqual(["after-login"]);
	});

	test("unchanged reads ask no runtime key for provider overrides that take no endpoint roster", async () => {
		const tempDir = TempDir.createSync("@model-registry-available-overrides-");
		tempDirs.push(tempDir);
		const modelsPath = path.join(tempDir.path(), "models.yml");
		await Bun.write(
			modelsPath,
			[
				"providers:",
				"  anthropic:",
				"    baseUrl: https://anthropic-proxy.example.invalid",
				"  openai:",
				"    baseUrl: https://openai-proxy.example.invalid/v1",
				"",
			].join("\n"),
		);
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorages.push(authStorage);
		authStorage.keys.setRuntime("anthropic", "key-anthropic");
		const registry = new ModelRegistry(authStorage, modelsPath, { settings: Settings.isolated() });
		registry.getAll();
		const first = registry.getAvailable();
		// Precondition: models config moves the provider (an override), and no endpoint has listed a roster.
		expect(first.find(model => model.provider === "anthropic")?.baseUrl).toBe(
			"https://anthropic-proxy.example.invalid",
		);
		// On a worker each answer is a synchronous call to the owner.
		const source = vi.spyOn(authStorage.keys, "currentSource");
		for (let i = 0; i < 10; i++) expect(registry.getAvailable()).toBe(first);
		expect(source).not.toHaveBeenCalled();
	});

	test("a disabled spelling of an available provider stays out of the lazy list", async () => {
		const tempDir = TempDir.createSync("@model-registry-available-case-");
		tempDirs.push(tempDir);
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorages.push(authStorage);
		const settings = Settings.isolated();
		cfgDisabledProviders.set(settings, ["CASE-FIXTURE"]);
		const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), { settings });
		for (const [provider, id] of [
			["case-fixture", "enabled-model"],
			["CASE-FIXTURE", "disabled-model"],
		]) {
			registry.registerProvider(provider, {
				api: "openai-completions",
				baseUrl: "https://case.example.invalid/v1",
				apiKey: `key-${id}`,
				models: [{ ...definition, id }],
			});
		}
		const caseIds = (models: readonly { provider: string; id: string }[]) =>
			models.filter(model => model.provider.toLowerCase() === "case-fixture").map(model => model.id);
		expect(caseIds(registry.getAvailableForProviders(new Set(["case-fixture", "CASE-FIXTURE"]), "all"))).toEqual([
			"enabled-model",
		]);
		expect(caseIds(registry.getAvailable("all"))).toEqual(["enabled-model"]);
		expect(registry.find("CASE-FIXTURE", "disabled-model")).toBeUndefined();
	});

	test("a mixed-case provider registered again replaces its models in the lazy list", async () => {
		const tempDir = TempDir.createSync("@model-registry-available-reregister-");
		tempDirs.push(tempDir);
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorages.push(authStorage);
		const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), {
			settings: Settings.isolated(),
		});
		const register = (id: string) =>
			registry.registerProvider("Upper-fixture", {
				api: "openai-completions",
				baseUrl: "https://upper.example.invalid/v1",
				apiKey: "key-upper",
				models: [{ ...definition, id }],
			});
		const upperIds = () =>
			registry
				.getAvailable("all")
				.filter(model => model.provider === "Upper-fixture")
				.map(model => model.id);
		register("old-model");
		expect(registry.getAvailableForProviders(new Set(["Upper-fixture"]), "all").map(model => model.id)).toEqual([
			"old-model",
		]);
		expect(upperIds()).toEqual(["old-model"]);
		register("new-model");
		expect(registry.getAvailableForProviders(new Set(["Upper-fixture"]), "all").map(model => model.id)).toEqual([
			"new-model",
		]);
		expect(upperIds()).toEqual(["new-model"]);
	});

	test("a runtime key removed while the filter runs does not leave its roster cached", async () => {
		const tempDir = TempDir.createSync("@model-registry-available-roster-race-");
		tempDirs.push(tempDir);
		const modelsPath = path.join(tempDir.path(), "models.yml");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: { openai: { baseUrl: "https://roster.example.invalid/v1", apiKey: "key-config" } },
			}),
		);
		const fetch = (async (input: string | URL | Request) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			return url.pathname.endsWith("/models")
				? Response.json({ object: "list", data: [{ id: "gpt-4o" }] })
				: new Response("", { status: 404 });
		}) as FetchImpl;
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorages.push(authStorage);
		const registry = new ModelRegistry(authStorage, modelsPath, {
			fetch,
			settings: Settings.isolated(),
			cacheDbPath: path.join(tempDir.path(), "models.db"),
		});
		await registry.refreshProvider("openai", "online");
		registry.getAll();
		const openai = (models: readonly { provider: string }[]) =>
			models.filter(model => model.provider === "openai").length;
		const uncached = () => openai(registry.getAvailableForProviders(new Set(["openai"]), "all"));
		// Precondition: the configured key's roster lists one model; a runtime key offers the catalog.
		expect(uncached()).toBe(1);
		authStorage.keys.setRuntime("openai", "key-runtime");
		expect(uncached()).toBeGreaterThan(1);
		// The runtime key goes away at the first credential-source answer of the next read.
		const source = authStorage.keys.currentSource.bind(authStorage.keys);
		let remove = true;
		vi.spyOn(authStorage.keys, "currentSource").mockImplementation((provider, options) => {
			const answer = source(provider, options);
			if (provider === "openai" && remove) {
				remove = false;
				authStorage.keys.removeRuntime(provider);
			}
			return answer;
		});
		registry.getAvailable("all");
		expect(remove).toBe(false);
		expect(openai(registry.getAvailable("all"))).toBe(uncached());
		expect(uncached()).toBe(1);
	});
});
