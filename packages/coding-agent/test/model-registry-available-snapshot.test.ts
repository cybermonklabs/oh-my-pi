/**
 * Contract: once the full catalog is composed, `ModelRegistry.getAvailable()` returns
 * the same array until an input of its filter changes. Model resolution caches its
 * provider indexes on that array, so a new array on every call refilters the whole
 * catalog and rebuilds every index on every resolve (the session-pod main-thread
 * freezes of 2026-12-28). A changed input — credentials, `disabledProviders`, a
 * registered provider — must still give a fresh, correct array, and a caller that
 * mutates the shared array must not poison later calls.
 */
import { afterEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import * as catalogModels from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveModelOverride } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { cfgDisabledProviders } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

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
	test("an availability read composes no catalog: it reads the bundled models of available providers only", async () => {
		const tempDir = TempDir.createSync("@model-registry-available-early-");
		tempDirs.push(tempDir);
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorages.push(authStorage);
		authStorage.keys.setRuntime("anthropic", "key-anthropic");
		const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), {
			settings: Settings.isolated(),
		});
		const bundled = vi.spyOn(catalogModels, "getBundledModels");
		const early = registry.getAvailable();
		const available = new Set(early.map(model => model.provider));
		expect(available.has("anthropic")).toBe(true);
		const read = new Set(bundled.mock.calls.map(([provider]) => provider as string));
		// A full composition reads every bundled provider's models; the lazy one reads those of the available
		// providers and of the implicit keyless ones (local, web).
		const unavailable = [...read].filter(
			provider => !available.has(provider) && provider !== "local" && provider !== "web",
		);
		expect(unavailable).toEqual([]);
		expect(registry.getAvailable()).toBe(early);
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
});
