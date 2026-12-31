/**
 * Contract: `TurnRecovery.routeCandidates(requested)` walks the fallback chains once while
 * nothing the walk reads changes, and then answers what a fresh walk would. The rate-limit
 * check, the router's requests, compaction's held-fallback check and the continue hook each ask
 * for the candidates, often several times per turn event; a walk resolves every chain entry, and
 * with dozens of subagents in one process those walks froze the main thread
 * (2026-12-28). A change to the chains, the fallback switch, a disabled provider, a registered
 * provider or model, the requested thinking level or model's thinking fields, the session's role,
 * the dispatch policy or the serving provider under `models.offline` must show at once, and a
 * caller that changes a returned record must not change the next answer. Neither these walks nor
 * the route list compaction reads (`routeReaders`) may keep a replaced catalog alive in an idle
 * session.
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

describe("TurnRecovery.routeCandidates cache", () => {
	const tempDirs: TempDir[] = [];
	const authStorages: AuthStorage[] = [];

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const authStorage of authStorages.splice(0)) authStorage.close();
		await Promise.all(tempDirs.splice(0).map(tempDir => tempDir.remove().catch(() => {})));
	});

	async function setup(overrides: Record<string, unknown> = {}, composed = true) {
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
			["route-b", ["beta"]],
			["route-c", ["gamma"]],
		] as const) {
			registry.registerProvider(provider, {
				api: "openai-completions",
				baseUrl: `https://${provider}.example.invalid/v1`,
				apiKey: `key-${provider}`,
				models: ids.map(id => ({ ...definition, id })),
			});
		}
		if (composed) registry.getAll();
		const requested = registry.find("route-a", "alpha") as Model;
		const router = new ModelRouter({ registry, settings });
		/** What the host answers; a row changes a field to change one input of the walk. */
		const state: {
			thinkingLevel: ThinkingLevel | undefined;
			role: string | undefined;
			serving: Model;
			blocked: Set<string>;
		} = { thinkingLevel: undefined, role: undefined, serving: requested, blocked: new Set() };
		const host = {
			model: () => state.serving,
			requestedModel: () => requested,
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
		/** What a walk with no cache answers now. */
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

	test("a route that starts cooling is passed over at the next call, with the walk cached", async () => {
		const { recovery, router, requested } = await setup();
		const walk = vi.spyOn(recovery, "findRetryFallbackCandidates");
		expect(chosenRoute(recovery, router, requested)).toBe("route-a/alpha");
		const walks = walk.mock.calls.length;
		router.recordFailure("route-a/alpha", { cause: "error", retryAfterMs: 60_000 });
		expect(chosenRoute(recovery, router, requested)).toBe("route-b/beta");
		router.recordFailure("route-b/beta", { cause: "usage", retryAfterMs: 60_000 });
		expect(chosenRoute(recovery, router, requested)).toBe("route-c/gamma");
		// The cooldowns changed the choice, not the candidates: no new walk.
		expect(walk.mock.calls.length).toBe(walks);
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

	test("a requested model at the same route with other thinking fields walks the chain it matches", async () => {
		const { recovery, requested, state } = await setup({
			"retry.fallbackChains": { "route-a/alpha:high": ["route-b/beta"], "route-a/alpha": ["route-c/gamma"] },
		});
		state.thinkingLevel = Effort.XHigh;
		const thinks = {
			...requested,
			reasoning: true,
			thinking: { mode: "effort", efforts: [Effort.High, Effort.XHigh] },
		} as Model;
		const spell = (model: Model) => recovery.routeCandidates(model).map(c => c.spelling);
		expect(spell(requested)).toEqual(["route-a/alpha:xhigh", "route-b/beta"]);
		expect(spell(thinks)).toEqual(["route-a/alpha:xhigh", "route-c/gamma"]);
		expect(spell(requested)).toEqual(["route-a/alpha:xhigh", "route-b/beta"]);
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

	test("a runtime registration walks again, even one that adds no model", async () => {
		const { registry, recovery, requested } = await setup();
		const walk = vi.spyOn(recovery, "findRetryFallbackCandidates");
		recovery.routeCandidates(requested);
		const walks = walk.mock.calls.length;
		recovery.routeCandidates(requested);
		expect(walk.mock.calls.length).toBe(walks);
		const available = registry.getAvailable();
		registry.registerProvider("route-empty", {
			api: "openai-completions",
			fetchDynamicModels: async () => [],
		});
		expect(registry.getAvailable()).toEqual(available);
		recovery.routeCandidates(requested);
		expect(walk.mock.calls.length).toBeGreaterThan(walks);
	});

	test("a model registered for a provider already available walks again", async () => {
		const { registry, fresh, spellings } = await setup({
			"retry.fallbackChains": { "route-a/alpha": ["route-b/beta-2", "route-c/gamma"] },
		});
		expect(spellings()).toEqual(["route-a/alpha", "route-c/gamma"]);
		const providers = new Set(registry.getAvailable().map(model => model.provider));
		registry.registerProvider("route-b", {
			api: "openai-completions",
			baseUrl: "https://route-b.example.invalid/v1",
			apiKey: "key-route-b",
			models: [
				{ ...definition, id: "beta" },
				{ ...definition, id: "beta-2" },
			],
		});
		expect(new Set(registry.getAvailable().map(model => model.provider))).toEqual(providers);
		expect(spellings()).toEqual(["route-a/alpha", "route-b/beta-2", "route-c/gamma"]);
		expect(spellings()).toEqual(fresh());
	});

	test("with model fallback off, no catalog snapshot is read", async () => {
		const { registry, settings, recovery, requested } = await setup();
		cfgRetryModelFallback.override(settings, false);
		const available = vi.spyOn(registry, "getAvailable");
		expect(recovery.routeCandidates(requested).map(c => c.spelling)).toEqual(["route-a/alpha"]);
		expect(available).not.toHaveBeenCalled();
	});

	test("walks the chains once while nothing it reads changes", async () => {
		const { recovery, requested, fresh } = await setup();
		const walk = vi.spyOn(recovery, "findRetryFallbackCandidates");
		const first = recovery.routeCandidates(requested);
		expect(first.map(c => c.spelling)).toEqual(["route-a/alpha", "route-b/beta", "route-c/gamma"]);
		const walksAfterFirst = walk.mock.calls.length;
		expect(walksAfterFirst).toBeGreaterThan(0);
		for (let i = 0; i < 10; i++) expect(recovery.routeCandidates(requested).map(c => c.spelling)).toEqual(fresh());
		expect(walk.mock.calls.length).toBe(walksAfterFirst);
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

	test("keeps no replaced fallback model alive in a registry that never listed every model", async () => {
		const { registry, recovery, requested } = await setup({}, false);
		const old = (() => {
			const row = recovery.routeCandidates(requested).find(candidate => candidate.model.id === "beta")?.model;
			if (!row) throw new Error("expected a beta row");
			return new WeakRef(row);
		})();
		registry.registerProvider("route-b", {
			api: "openai-completions",
			baseUrl: "https://route-b.example.invalid/v2",
			apiKey: "key-route-b",
			models: [{ ...definition, id: "beta-new" }],
		});
		expect(await collected(old, COLLECT_DEADLINE_MS)).toBe(true);
		expect(recovery.routeCandidates(requested).map(c => c.spelling)).toEqual(["route-a/alpha", "route-c/gamma"]);
	});

	test("a fallback whose address the environment fills shows at the next call, before every model is listed", async () => {
		const names = [
			"GOOGLE_CLOUD_PROJECT",
			"GCP_PROJECT",
			"GCLOUD_PROJECT",
			"GOOGLE_VERTEX_LOCATION",
			"GOOGLE_CLOUD_LOCATION",
			"VERTEX_LOCATION",
		];
		const saved = names.map(name => [name, process.env[name]] as const);
		try {
			for (const name of names) delete process.env[name];
			const { registry, fresh, spellings } = await setup(
				{ "retry.fallbackChains": { "route-a/alpha": ["route-v/vee"] } },
				false,
			);
			registry.registerProvider("route-v", {
				api: "openai-completions",
				baseUrl:
					"https://{location}-aiplatform.googleapis.com/v1/projects/{project}/locations/{location}/endpoints/openapi",
				apiKey: "key-route-v",
				models: [{ ...definition, id: "vee" }],
			});
			expect(spellings()).toEqual(["route-a/alpha"]);
			process.env.GOOGLE_CLOUD_PROJECT = "project";
			process.env.GOOGLE_CLOUD_LOCATION = "us-central1";
			expect(fresh()).toEqual(["route-a/alpha", "route-v/vee"]);
			expect(spellings()).toEqual(fresh());
		} finally {
			for (const [name, value] of saved) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		}
	});

	test("with an extension's model modifier, before every model is listed, each call walks again", async () => {
		const { registry, authStorage, recovery, requested } = await setup({}, false);
		registry.registerProvider(
			"route-m",
			{
				api: "openai-completions",
				baseUrl: "https://route-m.example.invalid/v1",
				apiKey: "key-route-m",
				models: [{ ...definition, id: "em" }],
				oauth: {
					name: "Route M OAuth",
					login: async () => ({ access: "a", refresh: "r", expires: Date.now() + 60_000 }),
					refreshToken: async credentials => credentials,
					getApiKey: credentials => credentials.access,
					modifyModels: models => models,
				},
			},
			"ext://route-m",
		);
		await registry.reapplyModelPolicies();
		await authStorage.credentials.set("route-m", {
			type: "oauth",
			access: "a",
			refresh: "r",
			expires: Date.now() + 60_000,
		});
		const walk = vi.spyOn(recovery, "findRetryFallbackCandidates");
		expect(recovery.routeCandidates(requested).map(c => c.spelling)).toEqual([
			"route-a/alpha",
			"route-b/beta",
			"route-c/gamma",
		]);
		const walks = walk.mock.calls.length;
		expect(walks).toBeGreaterThan(0);
		recovery.routeCandidates(requested);
		expect(walk.mock.calls.length).toBeGreaterThan(walks);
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

	test("a selector rule that changes how an entry resolves walks again", async () => {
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

	test("a collapsed-variant alias learned by another catalog walks again", async () => {
		const { registry, spellings, fresh } = await setup({
			"retry.fallbackChains": { "route-a/alpha": ["route-b/wire-beta"] },
		});
		expect(spellings()).toEqual(["route-a/alpha"]);
		const beta = registry.find("route-b", "beta") as Model;
		const epoch = registry.catalogGeneration;
		// A process-wide alias, as a discovered family publishes: the registry's composition stays the same.
		collapseVariants([
			{
				...beta,
				requestModelId: "wire-beta",
				thinking: { mode: "effort", efforts: [Effort.High], effortRouting: { [Effort.High]: "wire-beta" } },
			},
		]);
		expect(registry.catalogGeneration).toBe(epoch);
		expect(fresh()).toEqual(["route-a/alpha", "route-b/wire-beta"]);
		expect(spellings()).toEqual(fresh());
	});

	test("a worker's model usage read as a new array of the same keys walks once", async () => {
		const { settings, recovery, requested } = await setup();
		const order = ["route-a/alpha", "route-b/beta"];
		vi.spyOn(settings, "getStorage").mockReturnValue({
			getModelUsageOrder: () => order.slice(),
		} as unknown as AgentStorageApi);
		const walk = vi.spyOn(recovery, "findRetryFallbackCandidates");
		recovery.routeCandidates(requested);
		const walked = walk.mock.calls.length;
		expect(walked).toBeGreaterThan(0);
		recovery.routeCandidates(requested);
		expect(walk.mock.calls.length).toBe(walked);
		// Control: another order is another input.
		order.reverse();
		recovery.routeCandidates(requested);
		expect(walk.mock.calls.length).toBeGreaterThan(walked);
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
