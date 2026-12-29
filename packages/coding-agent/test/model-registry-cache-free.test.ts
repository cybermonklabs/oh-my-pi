/**
 * Contract of the model registry's memos: no answer is cached; only pure functions of registry state are
 * memoized, keyed by a generation that every write of that state moves (a settings change and every run of
 * extension code included), and the catalog the registry publishes is deep-frozen, so a write into it
 * throws instead of leaving a memo or a resolver index stale.
 */
import { afterEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgDisabledProviders } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { cfgExtendedContext } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import type { RemoteObject } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import type { ModelRegistryProtocol } from "@oh-my-pi/pi-coding-agent/thread/services/auth-protocol";
import { RemoteModelRegistryOwner } from "@oh-my-pi/pi-coding-agent/thread/services/model-registry-mirror";
import { TempDir } from "@oh-my-pi/pi-utils";

const definition = {
	name: "Fixture",
	reasoning: false,
	input: ["text"] as ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 1024,
};

/** `openai-codex/gpt-6-astra`: 272,000 tokens with extended context off, 922,000 with it on. */
const ASTRA = { provider: "openai-codex", id: "gpt-6-astra" } as const;

const tempDirs: TempDir[] = [];
const authStorages: AuthStorage[] = [];
const cleanups: Array<() => void> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	for (const authStorage of authStorages.splice(0)) authStorage.close();
	await Promise.all(tempDirs.splice(0).map(tempDir => tempDir.remove().catch(() => {})));
});

async function setup(options: { settings?: Settings } = {}) {
	const tempDir = TempDir.createSync("@model-registry-cache-free-");
	tempDirs.push(tempDir);
	const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
	authStorages.push(authStorage);
	const settings = options.settings ?? Settings.isolated();
	const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), { settings });
	return { authStorage, settings, registry, tempDir };
}

/** A worker thread's mirror of `owner`, over its own Settings, linked synchronously (as `joinWorker` does). */
function mirrorOf(owner: ModelRegistry, settings: Settings): ModelRegistry {
	const dispatch = <K extends keyof ModelRegistryProtocol & string>(
		method: K,
		args: ModelRegistryProtocol[K]["args"],
	): ModelRegistryProtocol[K]["result"] =>
		Reflect.apply(Reflect.get(owner, method), owner, args) as ModelRegistryProtocol[K]["result"];
	const remote: RemoteObject<ModelRegistryProtocol> = {
		id: 1,
		call: <K extends keyof ModelRegistryProtocol & string>(method: K, ...args: ModelRegistryProtocol[K]["args"]) =>
			Promise.resolve(dispatch(method, args)),
		callSync: <K extends keyof ModelRegistryProtocol & string>(
			method: K,
			...args: ModelRegistryProtocol[K]["args"]
		) => dispatch(method, args),
		notify: (method, ...args) => {
			dispatch(method, args);
		},
	};
	const worker: { registry?: ModelRegistry } = {};
	const { snapshot, unsubscribe } = owner.subscribeMirror(batch => worker.registry?.applyMirrorBatch(batch));
	cleanups.push(unsubscribe);
	const inputs = owner.mirrorInputs();
	worker.registry = new ModelRegistry(owner.authStorage, inputs.modelsPath, {
		ignoreLocalModelConfig: inputs.ignoreLocalModelConfig,
		cacheDbPath: inputs.cacheDbPath,
		settings,
		owner: new RemoteModelRegistryOwner(remote),
	});
	worker.registry.applyMirrorBatch(snapshot);
	return worker.registry;
}

const windowOf = (models: readonly Model<Api>[]) =>
	models.find(model => model.provider === ASTRA.provider && model.id === ASTRA.id)?.contextWindow;

describe("T4: a settings change takes effect at the next read, without reapplyModelPolicies()", () => {
	for (const composed of [false, true]) {
		test(composed ? "a registry that composed its full catalog" : "a lazy registry", async () => {
			const { authStorage, settings, registry } = await setup();
			authStorage.keys.setRuntime(ASTRA.provider, "key-codex");
			if (composed) registry.getAll("all");
			// Warm every read path first, so a memo of any of them would answer with the old window.
			expect(windowOf(registry.getAvailable())).toBe(272_000);
			expect(windowOf(registry.getProviderModels(ASTRA.provider))).toBe(272_000);
			const before = registry.find(ASTRA.provider, ASTRA.id);
			expect(before?.contextWindow).toBe(272_000);

			cfgExtendedContext.set(settings, true);

			// The read that sees the new settings returns the new projection itself: no refresh to start or await.
			expect(windowOf(registry.getAvailable())).toBe(922_000);
			expect(windowOf(registry.getAvailableForProviders(new Set([ASTRA.provider])))).toBe(922_000);
			expect(windowOf(registry.getProviderModels(ASTRA.provider))).toBe(922_000);
			const after = registry.find(ASTRA.provider, ASTRA.id);
			expect(after?.contextWindow).toBe(922_000);
			expect(after).not.toBe(before);
			expect(windowOf(registry.getAll("all"))).toBe(922_000);
		});
	}

	test("a worker's mirror, whose reapplyModelPolicies() would only ask its owner", async () => {
		const { authStorage, registry: owner } = await setup();
		authStorage.keys.setRuntime(ASTRA.provider, "key-codex");
		const workerSettings = Settings.isolated();
		const worker = mirrorOf(owner, workerSettings);
		expect(windowOf(worker.getAvailable())).toBe(272_000);
		cfgExtendedContext.set(workerSettings, true);
		expect(windowOf(worker.getAvailable())).toBe(922_000);
		expect(worker.find(ASTRA.provider, ASTRA.id)?.contextWindow).toBe(922_000);
	});

	test("a settings change that no composition reads keeps the published catalog", async () => {
		const { settings, registry } = await setup();
		const catalog = registry.getAll("all");
		const generation = registry.generation;
		cfgDisabledProviders.set(settings, ["no-such-provider"]);
		expect(registry.getAll("all")).toBe(catalog);
		expect(registry.generation).toBe(generation);
	});
});

/**
 * Every public method of `ModelRegistry`, by reflection: each is a reader (it changes no registry state any
 * memo reads) or a mutator (it must move the generation). A method in neither list fails the test, so a new
 * mutator cannot be added without a generation move.
 */
const READERS = new Set([
	"constructor",
	"generation",
	"mirrorInputs",
	"subscribeMirror",
	"isBackgroundRefreshPending",
	"awaitBackgroundRefresh",
	"awaitInitialBackgroundRefresh",
	"hasLazyRuntimeMetadata",
	"getError",
	"drainConfigWarnings",
	"onDiscoveryLanded",
	"advertisedReasoningCacheSuffix",
	"contextWindowTiers",
	"fitContextWindow",
	"getAll",
	"getAvailableForProviders",
	"getAvailable",
	"hasConfiguredAuth",
	"hasConcreteAuth",
	"hasCommandBackedApiKey",
	"retriesFailedCommandKey",
	"missingKeyMayRecover",
	"getDiscoverableProviders",
	"getDiscoveryProviderId",
	"hasProvider",
	"getProviderDiscoveryState",
	"getRuntimeDiscoveryFailures",
	"isProviderDiscoveryPending",
	"find",
	"getProviderModels",
	"getProviderBaseUrl",
	"getProviderHeaders",
	"resolveModelHeaders",
	"getApiKeyAndHeaders",
	"resolver",
	"settleCommandKeyOnAbort",
	"turnResolver",
	"failCommandKeyRetryably",
	"commandKeyRetryAfterMs",
	"isUsingOAuth",
	"isUsingSubscription",
	"isSelectorSuppressed",
	"getApiKey",
	"getApiKeyForProvider",
	"getApiKeyWithCredentialForProvider",
	"selectorSuppressedUntil",
	"selectorSuppression",
]);

/** `registry` is the one the mutator runs on: the owner, or for `applyMirrorBatch` a worker's mirror of it. */
type Harness = Awaited<ReturnType<typeof setup>> & { owner: ModelRegistry };
const MUTATORS: Record<string, (h: Harness) => unknown> = {
	invalidateCommandConfigs: ({ registry }) => registry.invalidateCommandConfigs("fixture-provider"),
	applyMirrorBatch: ({ registry, owner }) => {
		const { snapshot, unsubscribe } = owner.subscribeMirror(() => {});
		unsubscribe();
		registry.applyMirrorBatch(snapshot);
	},
	refresh: ({ registry }) => registry.refresh("offline"),
	hydrateCredentialScopedModelCaches: ({ registry }) => registry.hydrateCredentialScopedModelCaches(),
	reapplyModelPolicies: ({ registry }) => registry.reapplyModelPolicies(),
	refreshInBackground: async ({ registry }) => {
		registry.refreshInBackground("offline");
		await registry.awaitBackgroundRefresh();
	},
	refreshIfStale: ({ registry }) => registry.refreshIfStale(),
	refreshProvider: ({ registry }) => registry.refreshProvider("fixture-provider", "offline"),
	refreshDiscoverableProviders: ({ registry }) =>
		registry.refreshDiscoverableProviders(["fixture-provider"], "offline"),
	refreshSelectedModelMetadata: ({ registry }) =>
		registry.refreshSelectedModelMetadata(registry.find("fixture-provider", "alpha")!),
	refreshRuntimeProviders: ({ registry }) => registry.refreshRuntimeProviders("offline"),
	clearSourceRegistrations: ({ registry }) => registry.clearSourceRegistrations("ext://fixture"),
	unregisterProvider: ({ registry }) => registry.unregisterProvider("fixture-provider"),
	syncExtensionSources: ({ registry }) => registry.syncExtensionSources([]),
	registerProvider: ({ registry }) =>
		registry.registerProvider("fixture-other", {
			api: "openai-completions",
			baseUrl: "https://other.example.invalid/v1",
			apiKey: "key-other",
			models: [{ ...definition, id: "beta" }],
		}),
	suppressSelector: ({ registry }) => registry.suppressSelector("fixture-provider/alpha", Date.now() + 60_000),
	clearSuppressedSelectors: ({ registry }) => registry.clearSuppressedSelectors(),
};

function publicMembers(): string[] {
	const names = new Set<string>();
	for (const name of Object.getOwnPropertyNames(ModelRegistry.prototype)) names.add(name);
	return [...names].sort();
}

describe("T5: every public mutator moves the registry generation", () => {
	test("every public member is classified as a reader or a mutator", () => {
		const unclassified = publicMembers().filter(name => !READERS.has(name) && !(name in MUTATORS));
		expect(unclassified).toEqual([]);
		const stale = Object.keys(MUTATORS).filter(name => !publicMembers().includes(name));
		expect(stale).toEqual([]);
	});

	for (const name of Object.keys(MUTATORS)) {
		test(`${name} moves the generation`, async () => {
			const harness = await setup();
			harness.registry.registerProvider(
				"fixture-provider",
				{
					api: "openai-completions",
					baseUrl: "https://fixture.example.invalid/v1",
					apiKey: "key-fixture",
					models: [{ ...definition, id: "alpha" }],
				},
				"ext://fixture",
			);
			const target =
				name === "applyMirrorBatch" ? mirrorOf(harness.registry, Settings.isolated()) : harness.registry;
			target.getAvailable();
			const before = target.generation;
			expect(typeof before).toBe("number");
			await MUTATORS[name]({ ...harness, owner: harness.registry, registry: target });
			expect(target.generation).toBeGreaterThan(before);
		});
	}

	test("a run of extension code (a modifyModels hook) moves the generation", async () => {
		const { authStorage, registry } = await setup();
		let calls = 0;
		registry.registerProvider(
			"hook-provider",
			{
				api: "openai-completions",
				baseUrl: "https://hook.example.invalid/v1",
				apiKey: "fallback-key",
				models: [{ ...definition, id: "bootstrap" }],
				oauth: {
					name: "Hook OAuth",
					login: async () => ({ access: "a", refresh: "r", expires: Date.now() + 60_000 }),
					refreshToken: async credentials => credentials,
					getApiKey: credentials => credentials.access,
					modifyModels: models => {
						calls++;
						return models;
					},
				},
			},
			"ext://hook",
		);
		await authStorage.credentials.set("hook-provider", {
			type: "oauth",
			access: "a",
			refresh: "r",
			expires: Date.now() + 60_000,
		});
		const before = registry.generation;
		registry.getAll("all");
		expect(calls).toBeGreaterThan(0);
		expect(registry.generation).toBeGreaterThan(before);
	});
});

/** Every object reachable from `roots` through own enumerable properties, functions excluded. */
function reachable(roots: readonly unknown[]): object[] {
	const seen = new Set<object>();
	const stack: unknown[] = [...roots];
	while (stack.length > 0) {
		const value = stack.pop();
		if (value === null || typeof value !== "object" || seen.has(value)) continue;
		seen.add(value);
		for (const key of Reflect.ownKeys(value)) {
			const descriptor = Object.getOwnPropertyDescriptor(value, key);
			if (descriptor && "value" in descriptor) stack.push(descriptor.value);
		}
	}
	return [...seen];
}

describe("T6: the published catalog is deep-frozen", () => {
	test("a composed catalog: every reachable object is frozen, no Map or Set, a nested write throws", async () => {
		const { registry } = await setup();
		const catalog = registry.getAll("all");
		const objects = reachable([catalog, registry.getAll("chat")]);
		expect(objects.length).toBeGreaterThan(catalog.length);
		expect(objects.filter(object => object instanceof Map || object instanceof Set)).toEqual([]);
		expect(objects.filter(object => !Object.isFrozen(object)).length).toBe(0);
		const routed = catalog.find(model => model.thinking?.effortRouting !== undefined);
		expect(routed).toBeDefined();
		expect(() => {
			(routed!.thinking!.effortRouting as Record<string, string>).high = "rewritten-wire-id";
		}).toThrow(TypeError);
		expect(() => {
			(catalog as Model<Api>[])[0] = { ...catalog[0], id: "replaced" };
		}).toThrow(TypeError);
	});

	test("a lazy registry: the models of every read are frozen", async () => {
		const { authStorage, registry } = await setup();
		authStorage.keys.setRuntime("anthropic", "key-anthropic");
		const models = [
			...registry.getAvailable(),
			...registry.getProviderModels("anthropic"),
			registry.find("anthropic", registry.getProviderModels("anthropic")[0].id)!,
		];
		expect(models.length).toBeGreaterThan(1);
		expect(reachable(models).filter(object => !Object.isFrozen(object)).length).toBe(0);
	});
});

const loginProvider = (registry: ModelRegistry) =>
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

describe("T9: a login reprojects an extension's credential-aware models", () => {
	const login = (authStorage: AuthStorage) =>
		authStorage.credentials.set("login-provider", {
			type: "oauth",
			access: "a",
			refresh: "r",
			expires: Date.now() + 60_000,
		});
	const loginIds = (registry: ModelRegistry) =>
		registry
			.getAvailable()
			.filter(model => model.provider === "login-provider")
			.map(model => model.id);

	test("in a registry not composed yet: bootstrap, then after-login", async () => {
		const { authStorage, registry } = await setup();
		loginProvider(registry);
		await registry.reapplyModelPolicies();
		expect(loginIds(registry)).toEqual(["bootstrap"]);
		await login(authStorage);
		expect(loginIds(registry)).toEqual(["after-login"]);
	});

	test("in a registry that composed its full catalog first: bootstrap stays (as at the clean base)", async () => {
		const { authStorage, registry } = await setup();
		loginProvider(registry);
		await registry.reapplyModelPolicies();
		registry.getAll("all");
		expect(loginIds(registry)).toEqual(["bootstrap"]);
		await login(authStorage);
		expect(loginIds(registry)).toEqual(["bootstrap"]);
	});

	test("a read before the provider registers, as on a session's first turn: bootstrap, then after-login", async () => {
		const { authStorage, registry } = await setup();
		registry.getAvailable();
		loginProvider(registry);
		expect(loginIds(registry)).toEqual(["bootstrap"]);
		await login(authStorage);
		expect(loginIds(registry)).toEqual(["after-login"]);
	});
});

describe("T10: lazy lookups by provider spelling (findings 10 and 11)", () => {
	test("the single-provider lazy branch returns only the requested provider's rows", async () => {
		const { settings, registry } = await setup();
		for (const [provider, id] of [
			["case-fixture", "enabled-model"],
			["CASE-FIXTURE", "disabled-model"],
		] as const) {
			registry.registerProvider(provider, {
				api: "openai-completions",
				baseUrl: `https://${id}.example.invalid/v1`,
				apiKey: `key-${id}`,
				models: [{ ...definition, id }],
			});
		}
		cfgDisabledProviders.set(settings, ["CASE-FIXTURE"]);
		const rows = (models: readonly Model<Api>[]) =>
			models
				.filter(model => model.provider.toLowerCase() === "case-fixture")
				.map(model => `${model.provider}/${model.id}`);
		// One requested provider takes the single-provider branch; the read is repeated warm.
		for (let read = 0; read < 2; read++) {
			expect(rows(registry.getAvailableForProviders(new Set(["case-fixture"]), "all"))).toEqual([
				"case-fixture/enabled-model",
			]);
		}
		expect(registry.find("CASE-FIXTURE", "disabled-model")).toBeUndefined();
	});

	test("re-registering a mixed-case provider leaves no old model available", async () => {
		const { registry } = await setup();
		const register = (id: string) =>
			registry.registerProvider("Upper-fixture", {
				api: "openai-completions",
				baseUrl: "https://upper.example.invalid/v1",
				apiKey: "key-upper",
				models: [{ ...definition, id }],
			});
		register("old-model");
		const ids = () =>
			registry
				.getAvailableForProviders(new Set(["Upper-fixture"]), "all")
				.filter(model => model.provider === "Upper-fixture")
				.map(model => model.id);
		expect(ids()).toEqual(["old-model"]);
		register("new-model");
		expect(ids()).toEqual(["new-model"]);
		expect(registry.find("Upper-fixture", "old-model")).toBeUndefined();
	});
});

describe("T11: registerProvider() with models under a bundled provider (finding 17, option a)", () => {
	const replacement = (registry: ModelRegistry) =>
		registry.registerProvider(
			"anthropic",
			{
				api: "anthropic-messages",
				baseUrl: "https://anthropic-proxy.example.invalid",
				apiKey: "key-proxy",
				models: [{ ...definition, id: "proxy-only" }],
			},
			"ext://proxy",
		);
	const anthropicRows = (registry: ModelRegistry) =>
		registry.getAvailable().filter(model => model.provider === "anthropic").length;

	test("read, then register: the registration merges into the 21 bundled rows (22)", async () => {
		const { authStorage, registry } = await setup();
		authStorage.keys.setRuntime("anthropic", "key-anthropic");
		expect(anthropicRows(registry)).toBe(21);
		replacement(registry);
		expect(anthropicRows(registry)).toBe(22);
	});

	test("register, then read: 22", async () => {
		const { authStorage, registry } = await setup();
		authStorage.keys.setRuntime("anthropic", "key-anthropic");
		replacement(registry);
		expect(anthropicRows(registry)).toBe(22);
	});

	test("compose the full catalog, then register: the registration replaces the rows (1)", async () => {
		const { authStorage, registry } = await setup();
		authStorage.keys.setRuntime("anthropic", "key-anthropic");
		registry.getAll("all");
		replacement(registry);
		expect(anthropicRows(registry)).toBe(1);
	});
});
