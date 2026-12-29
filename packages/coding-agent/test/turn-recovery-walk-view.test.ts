/**
 * Contract: one route walk (`TurnRecovery.routeCandidates`) reads the available models once while nothing it
 * depends on moves, and every read after something moved is live. The walk's token is the registry's
 * `generation` and its AuthStorage's credential `revision`; an answer is kept only if the token is the same
 * before and after the read that produced it. A read that itself wrote (a lazy composition whose extension hook
 * set a key, a registry write) is never answered again. A walk ran once per stream and once per turn end, and
 * re-reading the available models for each chain entry froze session pods' main thread (2026-12-28).
 */
import { afterEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgDisabledProviders } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { ModelRouter } from "@oh-my-pi/pi-coding-agent/session/model-router";
import { TurnRecovery, type TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { TempDir } from "@oh-my-pi/pi-utils";

const definition = {
	name: "Fixture",
	reasoning: false,
	input: ["text"] as ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 1024,
};

const unusedOAuth = {
	name: "Unused OAuth",
	login: async () => ({ access: "a", refresh: "r", expires: Date.now() + 60_000 }),
	refreshToken: async <C>(credentials: C) => credentials,
	getApiKey: (credentials: { access: string }) => credentials.access,
};

/**
 * A spawn's tail entry that names `target-provider/target-bare-fixture` by a partial id: the available models resolve
 * it (fuzzy), and a lookup of the spawn identity in the whole catalog (exact) does not. So the entry is a candidate
 * only if the walk's available models hold the target.
 */
const TARGET_TAIL = "target-bare";

const tempDirs: TempDir[] = [];
const authStorages: AuthStorage[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const authStorage of authStorages.splice(0)) authStorage.close();
	await Promise.all(tempDirs.splice(0).map(tempDir => tempDir.remove().catch(() => {})));
});

/**
 * A registry with `req-provider/req-model` (the requested model) and `first-provider/first-fixture`, both with an
 * API key, and `target-provider/target-bare-fixture` with no credential. The requested model's chain is `chain`.
 */
async function setup(
	chain: string[] = ["first-provider/first-fixture"],
	options: { registrySettings?: Settings } = {},
) {
	const tempDir = TempDir.createSync("@walk-view-");
	tempDirs.push(tempDir);
	const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
	authStorages.push(authStorage);
	const settings = Settings.isolated({ "retry.fallbackChains": { "req-provider/req-model": chain } });
	const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), {
		settings: options.registrySettings ?? settings,
	});
	for (const [provider, id, apiKey] of [
		["req-provider", "req-model", "key-req"],
		["first-provider", "first-fixture", "key-first"],
		["target-provider", "target-bare-fixture", undefined],
	] as const) {
		registry.registerProvider(provider, {
			api: "openai-completions",
			baseUrl: `https://${provider}.example.invalid/v1`,
			// With no key, an OAuth login (none stored) is the only credential the provider could have.
			...(apiKey ? { apiKey } : { oauth: unusedOAuth }),
			models: [{ ...definition, id }],
		});
	}
	return { authStorage, settings, registry };
}

function recoveryFor(registry: ModelRegistry, settings: Settings, requested: Model): TurnRecovery {
	const router = new ModelRouter({ registry, settings });
	const host = {
		model: () => requested,
		requestedModel: () => requested,
		thinkingLevelCeiling: () => undefined,
		thinkingLevel: () => undefined,
		sessionManager: {
			getSessionId: () => "walk-view",
			getLastModelChangeRole: () => undefined,
			getLastModelChange: () => undefined,
		},
		settings,
		modelRegistry: registry,
		modelRouter: () => router,
		contextFitsModel: () => true,
		getContextUsage: () => undefined,
		configWarnings: [],
		assertDispatchModel: () => {},
	} as unknown as TurnRecoveryHost;
	const recovery = new TurnRecovery(host, { deferFallbackChainValidation: true });
	recovery.modelCandidates = {
		role: "subagent:walk-view",
		primary: "req-provider/req-model",
		chain: [],
		tail: [TARGET_TAIL],
	};
	return recovery;
}

const ids = (recovery: TurnRecovery, requested: Model) => recovery.routeCandidates(requested).map(c => c.model.id);

describe("T1: a read that writes is never answered again", () => {
	test("an extension hook that sets a key while a lazy registry composes: the next entry sees the key", async () => {
		const { authStorage, settings, registry } = await setup();
		let hookRuns = 0;
		registry.registerProvider(
			"hook-provider",
			{
				api: "openai-completions",
				baseUrl: "https://hook.example.invalid/v1",
				apiKey: "fallback-key",
				models: [{ ...definition, id: "hook-fixture" }],
				oauth: {
					name: "Hook OAuth",
					login: async () => ({ access: "a", refresh: "r", expires: Date.now() + 60_000 }),
					refreshToken: async credentials => credentials,
					getApiKey: credentials => credentials.access,
					modifyModels: models => {
						hookRuns++;
						authStorage.keys.setRuntime("target-provider", "key-target");
						return models;
					},
				},
			},
			"ext://hook",
		);
		const requested = registry.find("req-provider", "req-model") as Model;
		expect(requested).toBeDefined();
		// The credential arrives after registration, so the registry stays lazy and the walk's first read composes.
		await authStorage.credentials.set("hook-provider", {
			type: "oauth",
			access: "a",
			refresh: "r",
			expires: Date.now() + 60_000,
		});
		expect(hookRuns).toBe(0);
		const candidates = ids(recoveryFor(registry, settings, requested), requested);
		expect(hookRuns).toBeGreaterThan(0);
		expect(candidates).toEqual(["req-model", "first-fixture", "target-bare-fixture"]);
	});

	test("a credential write during the read: the next entry reads live", async () => {
		const { authStorage, settings, registry } = await setup();
		const requested = registry.find("req-provider", "req-model") as Model;
		// Warm: the registry's own first read loads lazily (a registry write); the walk's read must write only a key.
		registry.getAvailable();
		const getAvailable = registry.getAvailable.bind(registry);
		let reads = 0;
		vi.spyOn(registry, "getAvailable").mockImplementation((...args) => {
			const models = getAvailable(...args);
			if (reads++ === 0) authStorage.keys.setRuntime("target-provider", "key-target");
			return models;
		});
		expect(ids(recoveryFor(registry, settings, requested), requested)).toEqual([
			"req-model",
			"first-fixture",
			"target-bare-fixture",
		]);
	});

	test("a registry write during the read: the next entry reads live", async () => {
		const { settings, registry } = await setup();
		const requested = registry.find("req-provider", "req-model") as Model;
		registry.getAvailable();
		const getAvailable = registry.getAvailable.bind(registry);
		let reads = 0;
		vi.spyOn(registry, "getAvailable").mockImplementation((...args) => {
			const models = getAvailable(...args);
			if (reads++ === 0) {
				registry.registerProvider("target-provider", {
					api: "openai-completions",
					baseUrl: "https://target-provider.example.invalid/v1",
					apiKey: "key-target",
					models: [{ ...definition, id: "target-bare-fixture" }],
				});
			}
			return models;
		});
		expect(ids(recoveryFor(registry, settings, requested), requested)).toEqual([
			"req-model",
			"first-fixture",
			"target-bare-fixture",
		]);
	});

	test("control: a key set before the walk is seen, and one never set leaves the entry out", async () => {
		const unset = await setup();
		const unsetRequested = unset.registry.find("req-provider", "req-model") as Model;
		expect(ids(recoveryFor(unset.registry, unset.settings, unsetRequested), unsetRequested)).toEqual([
			"req-model",
			"first-fixture",
		]);
		const set = await setup();
		set.authStorage.keys.setRuntime("target-provider", "key-target");
		const setRequested = set.registry.find("req-provider", "req-model") as Model;
		expect(ids(recoveryFor(set.registry, set.settings, setRequested), setRequested)).toEqual([
			"req-model",
			"first-fixture",
			"target-bare-fixture",
		]);
	});
});

describe("T3: one read per walk while nothing moves", () => {
	test("a walk over a chain entry and a tail entry reads the available models once", async () => {
		const { settings, registry } = await setup();
		const requested = registry.find("req-provider", "req-model") as Model;
		const recovery = recoveryFor(registry, settings, requested);
		// A registry's first read may load what it reads lazily, which is a write; a session's walks run after it.
		registry.getAvailable();
		const spy = vi.spyOn(registry, "getAvailable");
		expect(ids(recovery, requested)).toEqual(["req-model", "first-fixture"]);
		expect(spy).toHaveBeenCalledTimes(1);
		// Each walk reads for itself: a second walk reads once more.
		ids(recovery, requested);
		expect(spy).toHaveBeenCalledTimes(2);
	});

	test("a composition in the middle of a walk (a tail identity read through getAll) makes the next read live", async () => {
		const { settings, registry } = await setup();
		const requested = registry.find("req-provider", "req-model") as Model;
		const recovery = recoveryFor(registry, settings, requested);
		// The first tail entry resolves to nothing, so its spawn identity is looked up in the whole catalog, which a
		// lazy registry composes.
		recovery.modelCandidates = {
			role: "subagent:walk-view",
			primary: "req-provider/req-model",
			chain: [],
			tail: ["absent-provider/absent-model", TARGET_TAIL],
		};
		registry.getAvailable();
		const reads = vi.spyOn(registry, "getAvailable");
		const compositions = vi.spyOn(registry, "getAll");
		ids(recovery, requested);
		expect(compositions).toHaveBeenCalled();
		expect(reads).toHaveBeenCalledTimes(2);
	});

	/**
	 * A stub whose available models change from `before-fixture` to `after-fixture` when `getAll()` runs, as a
	 * composition can; `moves` says whether that composition moves the generation.
	 */
	function stubRegistry(moves: boolean) {
		const model = (provider: string, id: string) =>
			({
				...definition,
				id,
				name: id,
				provider,
				api: "openai-completions",
				baseUrl: "https://stub.example.invalid/v1",
			}) as unknown as Model;
		const requested = model("req-provider", "req-model");
		const before = [requested, model("stub-provider", "before-fixture")];
		const after = [requested, model("stub-provider", "after-fixture")];
		let composed = false;
		let generation = 1;
		const registry = {
			get generation() {
				return generation;
			},
			authStorage: { revision: 1 },
			getAvailable: () => (composed ? after : before),
			getAll: () => {
				composed = true;
				if (moves) generation++;
				return composed ? after : before;
			},
			find: (provider: string, id: string) =>
				(composed ? after : before).find(m => m.provider === provider && m.id === id),
			hasConfiguredAuth: () => true,
		};
		return { registry: registry as unknown as ModelRegistry, requested };
	}

	for (const [moves, picked] of [
		[true, "after-fixture"],
		[false, "before-fixture"],
	] as const) {
		test(`control: a composition that ${moves ? "moves" : "does not move"} the generation gives ${picked}`, () => {
			const { registry, requested } = stubRegistry(moves);
			const settings = Settings.isolated({ "retry.fallbackChains": {} });
			const recovery = recoveryFor(registry, settings, requested);
			recovery.modelCandidates = {
				role: "subagent:walk-view",
				primary: "req-provider/req-model",
				chain: [],
				tail: ["absent-provider/absent-model", "fixture"],
			};
			expect(ids(recovery, requested)).toEqual(["req-model", picked]);
		});
	}

	test("a walk with an empty chain and no tail reads nothing", async () => {
		const { settings, registry } = await setup([]);
		const requested = registry.find("req-provider", "req-model") as Model;
		const recovery = recoveryFor(registry, settings, requested);
		recovery.modelCandidates = undefined;
		registry.getAvailable();
		const spy = vi.spyOn(registry, "getAvailable");
		expect(ids(recovery, requested)).toEqual(["req-model"]);
		expect(spy).toHaveBeenCalledTimes(0);
	});
});

describe("finding 2: a provider that the registry's own settings disable is not a candidate", () => {
	test("disabled between two walks, in the registry's Settings and not the session's: the second walk leaves it out", async () => {
		const registrySettings = Settings.isolated();
		const { settings, registry } = await setup(["first-provider/first-fixture"], { registrySettings });
		const requested = registry.find("req-provider", "req-model") as Model;
		const recovery = recoveryFor(registry, settings, requested);
		recovery.modelCandidates = undefined;
		expect(ids(recovery, requested)).toEqual(["req-model", "first-fixture"]);
		cfgDisabledProviders.override(registrySettings, ["first-provider"]);
		expect(cfgDisabledProviders.get(settings)).toEqual([]);
		expect(ids(recovery, requested)).toEqual(["req-model"]);
	});
});
