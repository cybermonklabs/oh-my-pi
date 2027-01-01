/**
 * Contract: `TurnRecovery.routeCandidates(requested)` walks the fallback chains at every call and answers what a
 * fresh walk answers. It keeps no walk between calls: the walk's inputs come from many layers (settings, the journal
 * role, the catalog and its credentials, configured auth, the dispatch policy, process-wide rules), and a cache keyed
 * on them missed some in review. A change to the chains, the fallback switch, a disabled provider, a registered
 * provider, the requested thinking level, the session's role, the dispatch policy, the usage order, a process-wide
 * selector rule or collapsed-variant alias, or the serving provider under `models.offline` shows at the next call on
 * the same recovery, and a caller that changes a returned record does not change the next answer. Neither these
 * walks nor the route list compaction reads (`routeReaders`) keep a replaced catalog or fallback model alive in an
 * idle session. With model fallback off or no chain configured, no available-model array or usage order is read.
 */
import { afterEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { setRuntimeProviderRule } from "@oh-my-pi/pi-catalog/compat/cascade";
import { collapseVariants } from "@oh-my-pi/pi-catalog/compat/collapse";
import { cfgOffline } from "@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgDisabledProviders } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { AgentStorageApi } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { ModelRouter } from "@oh-my-pi/pi-coding-agent/session/model-router";
import { cfgRetryFallbackChains, cfgRetryModelFallback } from "@oh-my-pi/pi-coding-agent/session/settings";
import { TurnRecovery, type TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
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

describe("TurnRecovery.routeCandidates answers a fresh walk", () => {
	const tempDirs: TempDir[] = [];
	const authStorages: AuthStorage[] = [];

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const authStorage of authStorages.splice(0)) authStorage.close();
		await Promise.all(tempDirs.splice(0).map(tempDir => tempDir.remove().catch(() => {})));
	});

	async function setup(overrides: Record<string, unknown> = {}) {
		const tempDir = TempDir.createSync("@route-candidates-cache-");
		tempDirs.push(tempDir);
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorages.push(authStorage);
		const settings = Settings.isolated({
			"retry.fallbackChains": { "route-a/alpha": ["route-b/beta", "route-c/gamma"] },
			...overrides,
		});
		const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), { settings });
		for (const [provider, ids] of [
			["route-a", ["alpha", "alpha-2"]],
			["route-b", ["beta", "shared"]],
			["route-c", ["gamma", "shared"]],
		] as const) {
			registry.registerProvider(provider, {
				api: "openai-completions",
				baseUrl: `https://${provider}.example.invalid/v1`,
				apiKey: `key-${provider}`,
				models: ids.map(id => ({ ...definition, id })),
			});
		}
		registry.getAll();
		const requested = registry.find("route-a", "alpha") as Model;
		const router = new ModelRouter({ registry, settings });
		/** What the host answers; a row changes a field to change one input of the walk. */
		const state: {
			thinkingLevel: ThinkingLevel | undefined;
			role: string | undefined;
			/** The host's raw requested model; the usage-order row asks for another one. */
			requested: Model;
			serving: Model;
			blocked: Set<string>;
		} = { thinkingLevel: undefined, role: undefined, requested, serving: requested, blocked: new Set() };
		const host = {
			model: () => state.serving,
			requestedModel: () => state.requested,
			thinkingLevelCeiling: () => undefined,
			thinkingLevel: () => state.thinkingLevel,
			requestedThinkingLevel: () => state.thinkingLevel,
			assertDispatchModel: (model: Model) => {
				if (state.blocked.has(model.provider)) throw new Error(`dispatch refuses ${model.provider}`);
			},
			sessionManager: { getSessionId: () => "route-cache", getLastModelChangeRole: () => state.role },
			settings,
			modelRegistry: registry,
			modelRouter: () => router,
			contextFitsModel: () => true,
			getContextUsage: () => undefined,
			configWarnings: [],
		} as unknown as TurnRecoveryHost;
		const recovery = new TurnRecovery(host, { deferFallbackChainValidation: true });
		/** What a walk with no kept state answers now. */
		const fresh = () =>
			new TurnRecovery(host, { deferFallbackChainValidation: true }).routeCandidates(requested).map(c => c.spelling);
		const spellings = () => recovery.routeCandidates(requested).map(c => c.spelling);
		return { settings, registry, authStorage, requested, router, recovery, state, fresh, spellings };
	}

	/** The route the router would send the next run of `requested` to now. */
	function chosenRoute(recovery: TurnRecovery, router: ModelRouter, requested: Model): string | undefined {
		const answer = router.chooseNow(recovery.routeRequest(requested));
		return answer.kind === "model" ? answer.candidate.spelling : answer.kind;
	}

	test("a route that starts cooling is passed over at the next call", async () => {
		const { recovery, router, requested } = await setup();
		expect(chosenRoute(recovery, router, requested)).toBe("route-a/alpha");
		router.recordFailure("route-a/alpha", { cause: "error", retryAfterMs: 60_000 });
		expect(chosenRoute(recovery, router, requested)).toBe("route-b/beta");
		router.recordFailure("route-b/beta", { cause: "usage", retryAfterMs: 60_000 });
		expect(chosenRoute(recovery, router, requested)).toBe("route-c/gamma");
	});

	test("a credential removed or added at runtime changes the candidates at the next call", async () => {
		const { authStorage, fresh, spellings } = await setup();
		expect(spellings()).toEqual(["route-a/alpha", "route-b/beta", "route-c/gamma"]);
		authStorage.keys.setRuntime("route-b", "key-route-b-rotated");
		expect(spellings()).toEqual(fresh());
		authStorage.keys.removeRuntime("route-b");
		expect(spellings()).toEqual(fresh());
		authStorage.keys.setRuntime("route-b", "key-route-b-again");
		expect(spellings()).toEqual(fresh());
		expect(spellings()).toEqual(["route-a/alpha", "route-b/beta", "route-c/gamma"]);
	});

	test("a configured-auth answer that changes behind the snapshot changes the candidates", async () => {
		// An alias credential (an XAI_API_KEY for xai-oauth) changes hasConfiguredAuth and not getAvailable.
		const { registry, spellings } = await setup();
		expect(spellings()).toEqual(["route-a/alpha", "route-b/beta", "route-c/gamma"]);
		const configured = registry.hasConfiguredAuth.bind(registry);
		const auth = vi
			.spyOn(registry, "hasConfiguredAuth")
			.mockImplementation(model => (model.provider === "route-b" ? false : configured(model)));
		expect(spellings()).toEqual(["route-a/alpha", "route-c/gamma"]);
		auth.mockRestore();
		expect(spellings()).toEqual(["route-a/alpha", "route-b/beta", "route-c/gamma"]);
	});

	test("a dispatch policy that changes its answer changes the candidates at the next call", async () => {
		const { state, fresh, spellings } = await setup();
		expect(spellings()).toEqual(["route-a/alpha", "route-b/beta", "route-c/gamma"]);
		state.blocked.add("route-b");
		expect(spellings()).toEqual(["route-a/alpha", "route-c/gamma"]);
		expect(spellings()).toEqual(fresh());
		state.blocked.clear();
		expect(spellings()).toEqual(["route-a/alpha", "route-b/beta", "route-c/gamma"]);
	});

	test("a changed requested thinking level walks the chain of that level", async () => {
		const { state, fresh, spellings } = await setup({
			"retry.fallbackChains": { "route-a/alpha": ["route-b/beta"], "route-a/alpha:high": ["route-c/gamma"] },
		});
		expect(spellings()).toEqual(["route-a/alpha", "route-b/beta"]);
		state.thinkingLevel = Effort.High;
		expect(spellings()).toEqual(["route-a/alpha:high", "route-c/gamma"]);
		expect(spellings()).toEqual(fresh());
		state.thinkingLevel = undefined;
		expect(spellings()).toEqual(["route-a/alpha", "route-b/beta"]);
	});

	test("the session's own role changes which chain the next call walks", async () => {
		const { state, fresh, spellings } = await setup({
			modelRoles: { default: "route-a/alpha", smol: "route-a/alpha" },
			"retry.fallbackChains": { default: ["route-b/beta"], smol: ["route-c/gamma"] },
		});
		const unroled = spellings();
		expect(unroled).toEqual(fresh());
		state.role = "smol";
		const roled = spellings();
		expect(roled).toEqual(fresh());
		expect(roled).not.toEqual(unroled);
		expect(roled[1]).toBe("route-c/gamma");
		state.role = undefined;
		expect(spellings()).toEqual(unroled);
	});

	test("under models.offline, a serving model on another provider changes the candidates", async () => {
		const { settings, registry, state, fresh, spellings } = await setup({
			"retry.fallbackChains": { "route-a/alpha": ["route-a/alpha-2", "route-b/beta"] },
		});
		cfgOffline.override(settings, true);
		expect(spellings()).toEqual(["route-a/alpha", "route-a/alpha-2"]);
		// Offline keeps the chain entries on the serving model's provider; another one serves now.
		state.serving = registry.find("route-b", "beta") as Model;
		expect(spellings()).toEqual(["route-a/alpha"]);
		expect(spellings()).toEqual(fresh());
	});

	test("a serving model the agent's resolver refits answers what a fresh walk answers", async () => {
		// `Agent.setModelResolver` refits the serving model (a context window fitted to the agent's settings); the walk
		// lists catalog rows, so the candidates stay what a walk with no cache lists.
		const { settings, requested, state, fresh, spellings } = await setup();
		const before = spellings();
		state.serving = { ...requested, contextWindow: 4096 };
		expect(spellings()).toEqual(fresh());
		expect(spellings()).toEqual(before);
		cfgOffline.override(settings, true);
		expect(spellings()).toEqual(fresh());
	});

	test("a discovery-only registration keeps the available-model array, and the next call walks again", async () => {
		const { registry, recovery, requested, fresh, spellings } = await setup();
		const walk = vi.spyOn(recovery, "findRetryFallbackCandidates");
		const before = spellings();
		const walks = walk.mock.calls.length;
		const available = registry.getAvailable();
		// A discovery-only provider: no model now, so the available-model array stays the same.
		registry.registerProvider("route-empty", {
			api: "openai-completions",
			fetchDynamicModels: async () => [],
		});
		expect(registry.getAvailable()).toBe(available);
		recovery.routeCandidates(requested);
		expect(walk.mock.calls.length).toBeGreaterThan(walks);
		expect(spellings()).toEqual(fresh());
		expect(spellings()).toEqual(before);
	});

	test("with model fallback off, no catalog snapshot is read", async () => {
		const { registry, settings, recovery, requested } = await setup();
		cfgRetryModelFallback.override(settings, false);
		const available = vi.spyOn(registry, "getAvailable");
		expect(recovery.routeCandidates(requested).map(c => c.spelling)).toEqual(["route-a/alpha"]);
		expect(available).not.toHaveBeenCalled();
	});

	test("control: calls with no input change answer the same list, each from a walk of its own", async () => {
		const { recovery, requested, fresh } = await setup();
		const walk = vi.spyOn(recovery, "findRetryFallbackCandidates");
		const first = recovery.routeCandidates(requested);
		expect(first.map(c => c.spelling)).toEqual(["route-a/alpha", "route-b/beta", "route-c/gamma"]);
		const walksPerCall = walk.mock.calls.length;
		expect(walksPerCall).toBeGreaterThan(0);
		for (let i = 1; i <= 10; i++) {
			expect(recovery.routeCandidates(requested).map(c => c.spelling)).toEqual(fresh());
			expect(walk.mock.calls.length).toBe(walksPerCall * (i + 1));
		}
	});

	// If this regresses, each live session keeps the whole catalog of every route it asked for before a rebuild,
	// until it asks for a route again: a parked subagent never does.
	test("keeps no replaced catalog alive for a route it was asked for before", async () => {
		const { registry, recovery, requested } = await setup();
		const other = registry.find("route-b", "beta") as Model;
		const replaced = (() => {
			recovery.routeCandidates(other);
			return new WeakRef<object>(registry.getAvailable());
		})();
		registry.registerProvider("route-d", {
			api: "openai-completions",
			baseUrl: "https://route-d.example.invalid/v1",
			apiKey: "key-route-d",
			models: [{ ...definition, id: "delta" }],
		});
		// The registry composes its new catalog; the session asks for no route meanwhile.
		registry.getAvailable();
		expect(await collected(replaced, COLLECT_DEADLINE_MS)).toBe(true);
		expect(recovery.routeCandidates(requested).length).toBe(3);
	});

	test("a caller that changes a returned list or record does not change the next answer", async () => {
		const { recovery, requested } = await setup();
		const first = recovery.routeCandidates(requested);
		first[1].spelling = "changed";
		first.length = 1;
		const next = recovery.routeCandidates(requested);
		expect(next).not.toBe(first);
		expect(next.map(c => c.spelling)).toEqual(["route-a/alpha", "route-b/beta", "route-c/gamma"]);
	});

	test("answers what a fresh walk answers after each change it reads", async () => {
		const { settings, registry, fresh, spellings } = await setup();
		expect(spellings()).toEqual(fresh());

		cfgRetryFallbackChains.override(settings, { "route-a/alpha": ["route-c/gamma"] });
		expect(spellings()).toEqual(["route-a/alpha", "route-c/gamma"]);
		expect(spellings()).toEqual(fresh());

		cfgRetryModelFallback.override(settings, false);
		expect(spellings()).toEqual(["route-a/alpha"]);
		cfgRetryModelFallback.override(settings, true);
		expect(spellings()).toEqual(fresh());

		cfgDisabledProviders.set(settings, ["route-c"]);
		expect(spellings()).toEqual(fresh());
		cfgDisabledProviders.set(settings, []);
		expect(spellings()).toEqual(fresh());

		cfgRetryFallbackChains.override(settings, { "route-a/alpha": ["route-d/delta"] });
		expect(spellings()).toEqual(["route-a/alpha"]);
		registry.registerProvider("route-d", {
			api: "openai-completions",
			baseUrl: "https://route-d.example.invalid/v1",
			apiKey: "key-route-d",
			models: [{ ...definition, id: "delta" }],
		});
		expect(spellings()).toEqual(["route-a/alpha", "route-d/delta"]);
		expect(spellings()).toEqual(fresh());
	});

	// If this regresses, an idle session (a parked subagent) keeps each replaced fallback model it walked to.
	test("keeps no replaced fallback model alive while the session asks for no route", async () => {
		const { registry, recovery, requested } = await setup();
		const old = (() => {
			const row = recovery.routeCandidates(requested).find(candidate => candidate.model.id === "beta")?.model;
			// A throw, not expect(): the matcher may keep its operands.
			if (!row || row !== registry.find("route-b", "beta")) throw new Error("expected the catalog's beta row");
			return new WeakRef(row);
		})();
		registry.registerProvider("route-b", {
			api: "openai-completions",
			baseUrl: "https://route-b.example.invalid/v2",
			apiKey: "key-route-b",
			models: [{ ...definition, id: "beta-new" }],
		});
		// The registry composes its new catalog; the session asks for no route meanwhile.
		expect(registry.getAvailable().some(model => model.id === "beta-new")).toBe(true);
		expect(await collected(old, COLLECT_DEADLINE_MS)).toBe(true);
		expect(recovery.routeCandidates(requested).map(c => c.spelling)).toEqual(["route-a/alpha", "route-c/gamma"]);
	});

	// If this regresses, an idle session (a parked subagent) keeps the replaced catalog and each fallback model its
	// compaction last read, until it compacts again.
	test("the route list compaction reads keeps no replaced catalog or fallback model alive", async () => {
		const { registry, recovery, requested } = await setup();
		const old = (() => {
			const row = recovery.routeReaders(requested).find(model => model.id === "beta");
			// A throw, not expect(): the matcher may keep its operands.
			if (!row || row !== registry.find("route-b", "beta")) throw new Error("expected the catalog's beta row");
			return { row: new WeakRef(row), catalog: new WeakRef<object>(registry.getAll("all")) };
		})();
		registry.registerProvider("route-b", {
			api: "openai-completions",
			baseUrl: "https://route-b.example.invalid/v2",
			apiKey: "key-route-b",
			models: [{ ...definition, id: "beta-new" }],
		});
		// The registry composes its new catalog; the session reads no route meanwhile.
		expect(registry.getAll("all").some(model => model.id === "beta-new")).toBe(true);
		expect(await collected(old.catalog, COLLECT_DEADLINE_MS)).toBe(true);
		expect(await collected(old.row, COLLECT_DEADLINE_MS)).toBe(true);
		expect(recovery.routeReaders(requested).map(model => model.id)).toEqual(["alpha", "gamma"]);
	});

	test("a selector rule that changes how an entry resolves changes the next call", async () => {
		const { registry, spellings, fresh } = await setup({
			"retry.fallbackChains": { "route-a/alpha": ["route-b/beta"] },
		});
		registry.registerProvider("route-b", {
			api: "openai-completions",
			baseUrl: "https://route-b.example.invalid/v2",
			apiKey: "key-route-b",
			models: [{ ...definition, id: "beta@pin" }],
		});
		expect(spellings()).toEqual(["route-a/alpha"]);
		try {
			// A process-wide rule: neither the settings, the catalog nor the registry's composition changes.
			setRuntimeProviderRule("route-b", { "selector-revision-suffix": "@pin" });
			expect(fresh()).toEqual(["route-a/alpha", "route-b/beta"]);
			expect(spellings()).toEqual(fresh());
		} finally {
			setRuntimeProviderRule("route-b", undefined);
		}
	});

	test("a collapsed-variant alias learned by another catalog changes the next call", async () => {
		const { registry, spellings, fresh } = await setup({
			"retry.fallbackChains": { "route-a/alpha": ["route-b/wire-beta"] },
		});
		expect(spellings()).toEqual(["route-a/alpha"]);
		const beta = registry.find("route-b", "beta") as Model;
		const epoch = registry.compositionEpoch;
		// A process-wide alias, as a discovered family publishes: the registry's composition stays the same.
		collapseVariants([
			{
				...beta,
				requestModelId: "wire-beta",
				thinking: { mode: "effort", efforts: [Effort.High], effortRouting: { [Effort.High]: "wire-beta" } },
			},
		]);
		expect(registry.compositionEpoch).toBe(epoch);
		expect(fresh()).toEqual(["route-a/alpha", "route-b/wire-beta"]);
		expect(spellings()).toEqual(fresh());
	});

	test("a usage order that moves the session role's bare model id changes the next call", async () => {
		const { settings, registry, recovery, state } = await setup({
			modelRoles: { smol: "shared" },
			"retry.fallbackChains": { smol: ["route-a/alpha"] },
		});
		const shared = registry.find("route-b", "shared") as Model;
		state.requested = shared;
		state.serving = shared;
		state.role = "smol";
		const order = ["route-b/shared"];
		vi.spyOn(settings, "getStorage").mockReturnValue({
			getModelUsageOrder: () => order.slice(),
		} as unknown as AgentStorageApi);
		const routes = () => recovery.routeCandidates(shared).map(c => `${c.model.provider}/${c.model.id}`);
		expect(routes()).toEqual(["route-b/shared", "route-a/alpha"]);
		// Control: a worker's storage reads a new usage array with the same entries: the same list.
		expect(routes()).toEqual(["route-b/shared", "route-a/alpha"]);
		// The bare `shared` of the role now resolves to route-c: route-b's model is no longer the role's primary.
		order.splice(0, 1, "route-c/shared");
		expect(routes()).toEqual(["route-b/shared"]);
	});

	test("with no chain configured, no catalog snapshot or model usage is read", async () => {
		const { registry, settings, recovery, requested } = await setup({ "retry.fallbackChains": {} });
		const available = vi.spyOn(registry, "getAvailable");
		const storage = vi.spyOn(settings, "getStorage");
		expect(recovery.routeCandidates(requested).map(c => c.spelling)).toEqual(["route-a/alpha"]);
		expect(recovery.routeCandidates(requested)).toHaveLength(1);
		expect(available).not.toHaveBeenCalled();
		expect(storage).not.toHaveBeenCalled();
	});
});
