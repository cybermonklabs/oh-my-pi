/**
 * Contract: `TurnRecovery.routeReaders(requested)`, the route list compaction reads on every read of its settings, is
 * kept between reads and answers what a walk with no keep answers after any input of the walk changes. A
 * configured-auth or dispatch-policy answer can change with no stored login (a runtime API key, an alias environment
 * key, a live grant), a runtime key can make an entry resolve through the available models, the usage order can move
 * a bare model id of the session's role to another provider, and a process-wide selector rule or collapsed-variant
 * alias can change how an entry resolves, all with no settings or catalog change. Deployed 0f5a4af0 walked the routes
 * again at every read, so each of these showed at once there.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { setRuntimeProviderRule } from "@oh-my-pi/pi-catalog/compat/cascade";
import { collapseVariants } from "@oh-my-pi/pi-catalog/compat/collapse";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentStorageApi } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { ModelRouter } from "@oh-my-pi/pi-coding-agent/session/model-router";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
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

/** The environment keys of the bundled providers these rows give a runtime key to. */
const PROVIDER_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_FOUNDRY_API_KEY", "OPENROUTER_API_KEY"];

const ids = (models: readonly Model[]) => models.map(model => `${model.provider}/${model.id}`);

describe("TurnRecovery.routeReaders keep", () => {
	const tempDirs: TempDir[] = [];
	const authStorages: AuthStorage[] = [];
	const savedEnv = new Map<string, string | undefined>();

	beforeEach(() => {
		for (const name of PROVIDER_ENV) {
			savedEnv.set(name, process.env[name]);
			delete process.env[name];
		}
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const [name, value] of savedEnv) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		savedEnv.clear();
		for (const authStorage of authStorages.splice(0)) authStorage.close();
		await Promise.all(tempDirs.splice(0).map(tempDir => tempDir.remove().catch(() => {})));
	});

	async function setup(
		overrides: Record<string, unknown> = {},
		options: { requested?: readonly [string, string]; role?: string } = {},
	) {
		const tempDir = TempDir.createSync("@route-readers-key-");
		tempDirs.push(tempDir);
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorages.push(authStorage);
		const settings = Settings.isolated({
			"retry.fallbackChains": { "route-a/alpha": ["route-b/beta", "route-c/gamma"] },
			...overrides,
		});
		const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), { settings });
		for (const [provider, models] of [
			["route-a", ["alpha"]],
			["route-b", ["beta", "shared"]],
			["route-c", ["gamma", "shared"]],
		] as const) {
			registry.registerProvider(provider, {
				api: "openai-completions",
				baseUrl: `https://${provider}.example.invalid/v1`,
				apiKey: `key-${provider}`,
				models: models.map(id => ({ ...definition, id })),
			});
		}
		registry.getAll();
		const router = new ModelRouter({ registry, settings });
		const [provider, id] = options.requested ?? ["route-a", "alpha"];
		/** The session's requested model; a row replaces it. */
		let requested = registry.find(provider, id) as Model;
		/** Providers the session's dispatch policy refuses; a row changes it. */
		const blocked = new Set<string>();
		/** The model that serves, when another than the requested one; a row changes it. */
		let serving: Model | undefined;
		const host = {
			model: () => serving ?? requested,
			requestedModel: () => requested,
			thinkingLevelCeiling: () => undefined,
			thinkingLevel: () => undefined,
			requestedThinkingLevel: () => undefined,
			assertDispatchModel: (model: Model) => {
				if (blocked.has(model.provider)) throw new Error(`dispatch refuses ${model.provider}`);
			},
			sessionManager: { getSessionId: () => "route-readers-key", getLastModelChangeRole: () => options.role },
			settings,
			modelRegistry: registry,
			modelRouter: () => router,
			contextFitsModel: () => true,
			getContextUsage: () => undefined,
			configWarnings: [],
		} as unknown as TurnRecoveryHost;
		const recovery = new TurnRecovery(host, { deferFallbackChainValidation: true });
		/** What a walk with no keep answers now: what deployed read at each compaction read. */
		const fresh = () =>
			ids(
				new TurnRecovery(host, { deferFallbackChainValidation: true })
					.routeCandidates(requested)
					.map(candidate => candidate.model),
			);
		const readers = () => ids(recovery.routeReaders(requested));
		const setRequested = (model: Model) => {
			requested = model;
		};
		const setServing = (model: Model | undefined) => {
			serving = model;
		};
		return {
			settings,
			registry,
			authStorage,
			recovery,
			requested,
			setRequested,
			setServing,
			blocked,
			fresh,
			readers,
		};
	}

	test("keeps the list and walks no chain while nothing changes; only the host checks are asked again", async () => {
		const { registry, recovery, requested } = await setup();
		const walk = vi.spyOn(recovery, "findRetryFallbackCandidates");
		const auth = vi.spyOn(registry, "hasConfiguredAuth");
		const first = recovery.routeReaders(requested);
		const walks = walk.mock.calls.length;
		expect(walks).toBeGreaterThan(0);
		auth.mockClear();
		expect(recovery.routeReaders(requested)).toBe(first);
		expect(walk.mock.calls.length).toBe(walks);
		// beta and gamma: one lookup each.
		expect(auth.mock.calls.map(([model]) => model.id).sort()).toEqual(["beta", "gamma"]);
	});

	test("control: a settings change shows at the next read", async () => {
		const { settings, readers, fresh } = await setup();
		expect(readers()).toEqual(fresh());
		cfgRetryFallbackChains.override(settings, { "route-a/alpha": ["route-c/gamma"] });
		expect(fresh()).toEqual(["route-a/alpha", "route-c/gamma"]);
		expect(readers()).toEqual(fresh());
	});

	test("a runtime API key added for a fallback's provider shows at the next read", async () => {
		const { authStorage, readers, fresh } = await setup({
			"retry.fallbackChains": { "route-a/alpha": ["anthropic/claude-opus-5-5", "route-b/beta"] },
		});
		expect(readers()).toEqual(["route-a/alpha", "route-b/beta"]);
		authStorage.keys.setRuntime("anthropic", "anthropic-runtime-key");
		expect(fresh()).toEqual(["route-a/alpha", "anthropic/claude-opus-5-5", "route-b/beta"]);
		expect(readers()).toEqual(fresh());
	});

	test("a runtime API key removed from a fallback's provider shows at the next read", async () => {
		const { authStorage, readers, fresh } = await setup({
			"retry.fallbackChains": { "route-a/alpha": ["anthropic/claude-opus-5-5", "route-b/beta"] },
		});
		authStorage.keys.setRuntime("anthropic", "anthropic-runtime-key");
		expect(readers()).toEqual(["route-a/alpha", "anthropic/claude-opus-5-5", "route-b/beta"]);
		authStorage.keys.removeRuntime("anthropic");
		expect(fresh()).toEqual(["route-a/alpha", "route-b/beta"]);
		expect(readers()).toEqual(fresh());
	});

	test("a configured-auth answer that changes with no stored login shows at the next read", async () => {
		// An alias credential (an XAI_API_KEY for xai-oauth) changes hasConfiguredAuth alone.
		const { registry, readers, fresh } = await setup();
		expect(readers()).toEqual(["route-a/alpha", "route-b/beta", "route-c/gamma"]);
		const configured = registry.hasConfiguredAuth.bind(registry);
		vi.spyOn(registry, "hasConfiguredAuth").mockImplementation(model =>
			model.provider === "route-b" ? false : configured(model),
		);
		expect(fresh()).toEqual(["route-a/alpha", "route-c/gamma"]);
		expect(readers()).toEqual(fresh());
	});

	test("a dispatch policy that starts allowing a provider shows at the next read", async () => {
		// A revived subagent's guard reads its parent's live grant.
		const { blocked, readers, fresh } = await setup();
		blocked.add("route-b");
		expect(readers()).toEqual(["route-a/alpha", "route-c/gamma"]);
		blocked.clear();
		expect(fresh()).toEqual(["route-a/alpha", "route-b/beta", "route-c/gamma"]);
		expect(readers()).toEqual(fresh());
	});

	test("a runtime API key that makes an entry resolve through the available models shows at the next read", async () => {
		// The upstream pin resolves only against the available models; with no OpenRouter key nothing is checked.
		const { authStorage, readers, fresh } = await setup({
			"retry.fallbackChains": { "route-a/alpha": ["openrouter/z-ai/glm-4.7@cerebras"] },
		});
		expect(readers()).toEqual(["route-a/alpha"]);
		authStorage.keys.setRuntime("openrouter", "openrouter-runtime-key");
		expect(fresh()).toHaveLength(2);
		expect(readers()).toEqual(fresh());
	});

	test("a usage order that moves the session role's bare model id shows at the next read", async () => {
		const { settings, readers, fresh } = await setup(
			{ modelRoles: { smol: "shared" }, "retry.fallbackChains": { smol: ["route-a/alpha"] } },
			{ requested: ["route-b", "shared"], role: "smol" },
		);
		const order = ["route-b/shared"];
		vi.spyOn(settings, "getStorage").mockReturnValue({
			getModelUsageOrder: () => order.slice(),
		} as unknown as AgentStorageApi);
		const before = fresh();
		expect(readers()).toEqual(before);
		order.splice(0, 1, "route-c/shared");
		expect(fresh()).not.toEqual(before);
		expect(readers()).toEqual(fresh());
	});

	test("a requested model replaced by one at the same route with another API is the first route at the next read", async () => {
		// A metadata refresh or a temporary model switch can bring another object for the same route.
		const { recovery, requested, setRequested } = await setup();
		expect(recovery.routeReaders(requested)[0]).toBe(requested);
		const responses: Model = { ...requested, api: "openai-responses" };
		setRequested(responses);
		const first = recovery.routeReaders(responses)[0];
		expect(first).toBe(responses);
		expect(first?.api).toBe("openai-responses");
	});

	test("offline, a change of the serving model's provider shows at the next read", async () => {
		// Offline, the walk keeps only the chain entries of the serving model's provider.
		const { registry, setServing, readers, fresh } = await setup(
			{ "models.offline": true, "retry.fallbackChains": { "route-b/shared": ["route-b/beta"] } },
			{ requested: ["route-b", "shared"] },
		);
		setServing(registry.find("route-c", "gamma") as Model);
		expect(readers()).toEqual(["route-b/shared"]);
		setServing(undefined);
		expect(fresh()).toEqual(["route-b/shared", "route-b/beta"]);
		expect(readers()).toEqual(fresh());
	});

	test("a selector rule that changes how an entry resolves shows at the next read", async () => {
		const { registry, readers, fresh } = await setup({
			"retry.fallbackChains": { "route-a/alpha": ["route-b/beta"] },
		});
		registry.registerProvider("route-b", {
			api: "openai-completions",
			baseUrl: "https://route-b.example.invalid/v2",
			apiKey: "key-route-b",
			models: [{ ...definition, id: "beta@pin" }],
		});
		expect(readers()).toEqual(["route-a/alpha"]);
		try {
			// A process-wide rule: neither the settings nor the catalog changes.
			setRuntimeProviderRule("route-b", { "selector-revision-suffix": "@pin" });
			expect(fresh()).toEqual(["route-a/alpha", "route-b/beta@pin"]);
			expect(readers()).toEqual(fresh());
		} finally {
			setRuntimeProviderRule("route-b", undefined);
		}
	});

	// The alias is process-wide and cannot be removed; it names only this file's fixture provider and ids.
	test("a collapsed-variant alias learned by another catalog shows at the next read", async () => {
		const { registry, readers, fresh } = await setup({
			"retry.fallbackChains": { "route-a/alpha": ["route-b/readers-wire-beta"] },
		});
		expect(readers()).toEqual(["route-a/alpha"]);
		const catalog = registry.getAll("all");
		const beta = registry.find("route-b", "beta") as Model;
		collapseVariants([
			{
				...beta,
				requestModelId: "readers-wire-beta",
				thinking: { mode: "effort", efforts: [Effort.High], effortRouting: { [Effort.High]: "readers-wire-beta" } },
			},
		]);
		expect(registry.getAll("all")).toBe(catalog);
		expect(fresh()).toEqual(["route-a/alpha", "route-b/beta"]);
		expect(readers()).toEqual(fresh());
	});
});
