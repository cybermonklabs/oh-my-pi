/**
 * Contract: `TurnRecovery.routeCandidates(requested)` walks the fallback chains once while
 * nothing the walk reads changes, and then answers what a fresh walk would. The rate-limit
 * check, the compaction window and the continue hook each ask for the candidates, often several
 * times per turn event; a walk resolves every chain entry, and with dozens of subagents in one
 * process those walks froze session pods' main thread (2026-12-28). A change to the chains, the
 * fallback switch, a disabled provider, a registered provider, the session's dispatch policy, the
 * active model offline or the selector fallback the requested model serves must show at once, and
 * a caller that changes a returned record must not change the next answer.
 */
import { afterEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { cfgOffline } from "@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgDisabledProviders } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { ModelRouter } from "@oh-my-pi/pi-coding-agent/session/model-router";
import { cfgRetryFallbackChains, cfgRetryModelFallback } from "@oh-my-pi/pi-coding-agent/session/settings";
import type { ModelFallbackOf } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { TurnRecovery, type TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { RemoteAgentStorage } from "@oh-my-pi/pi-coding-agent/thread/services/runtime-remote";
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

	async function setup(options: { registrySettings?: Settings } = {}) {
		const tempDir = TempDir.createSync("@route-candidates-cache-");
		tempDirs.push(tempDir);
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorages.push(authStorage);
		const settings = Settings.isolated({
			"retry.fallbackChains": { "route-a/alpha": ["route-b/beta", "route-c/gamma"] },
		});
		const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), {
			settings: options.registrySettings ?? settings,
		});
		for (const [provider, id] of [
			["route-a", "alpha"],
			["route-b", "beta"],
			["route-c", "gamma"],
		]) {
			registry.registerProvider(provider, {
				api: "openai-completions",
				baseUrl: `https://${provider}.example.invalid/v1`,
				apiKey: `key-${provider}`,
				models: [{ ...definition, id }],
			});
		}
		registry.getAll();
		const requested = registry.find("route-a", "alpha") as Model;
		const router = new ModelRouter({ registry, settings });
		/** What the host reports now: the active model, the last model change, the providers dispatch refuses. */
		const live: {
			model?: Model;
			lastModelChange?: { id: string; model: string; role?: string; fallbackOf: ModelFallbackOf };
			refused: Set<string>;
		} = { refused: new Set() };
		const host = {
			model: () => live.model ?? requested,
			requestedModel: () => requested,
			thinkingLevelCeiling: () => undefined,
			thinkingLevel: () => undefined,
			sessionManager: {
				getSessionId: () => "route-cache",
				getLastModelChangeRole: () => undefined,
				getLastModelChange: () => live.lastModelChange,
			},
			settings,
			modelRegistry: registry,
			modelRouter: () => router,
			contextFitsModel: () => true,
			getContextUsage: () => undefined,
			configWarnings: [],
			assertDispatchModel: (model: Model) => {
				if (live.refused.has(model.provider)) throw new Error(`dispatch refuses ${model.provider}`);
			},
		} as unknown as TurnRecoveryHost;
		const recovery = new TurnRecovery(host, { deferFallbackChainValidation: true });
		/** What a walk with no cache answers now. */
		const fresh = () =>
			new TurnRecovery(host, { deferFallbackChainValidation: true }).routeCandidates(requested).map(c => c.spelling);
		return { settings, registry, authStorage, requested, router, recovery, fresh, live, host };
	}

	/** A bundled route with no credential in this environment (asserted): a Cerebras model. */
	function unconfiguredRoute(registry: ModelRegistry): { route: string; provider: string } {
		expect(registry.getAvailable().some(model => model.provider === "cerebras")).toBe(false);
		const model = registry.getAll().find(candidate => candidate.provider === "cerebras") as Model;
		return { route: `cerebras/${model.id}`, provider: "cerebras" };
	}

	/** The route the router would send the next run of `requested` to now. */
	function chosenRoute(recovery: TurnRecovery, router: ModelRouter, requested: Model): string | undefined {
		const answer = router.chooseNow(recovery.routeRequest(requested));
		return answer.kind === "model" ? answer.candidate.spelling : answer.kind;
	}

	test("a dispatch policy answer that changes changes the candidates at the next call", async () => {
		const { live, recovery, requested, fresh } = await setup();
		const spellings = () => recovery.routeCandidates(requested).map(c => c.spelling);
		expect(spellings()).toEqual(["route-a/alpha", "route-b/beta", "route-c/gamma"]);
		live.refused.add("route-b");
		expect(spellings()).toEqual(["route-a/alpha", "route-c/gamma"]);
		expect(spellings()).toEqual(fresh());
		live.refused.clear();
		expect(spellings()).toEqual(["route-a/alpha", "route-b/beta", "route-c/gamma"]);
	});

	test("offline, a change of the active model's provider changes the candidates", async () => {
		const { settings, registry, live, recovery, requested, fresh } = await setup();
		const spellings = () => recovery.routeCandidates(requested).map(c => c.spelling);
		cfgOffline.override(settings, true);
		// Offline chains keep the active model's provider alone.
		expect(spellings()).toEqual(["route-a/alpha"]);
		live.model = registry.find("route-b", "beta") as Model;
		expect(spellings()).toEqual(["route-a/alpha", "route-b/beta"]);
		expect(spellings()).toEqual(fresh());
	});

	test("a selector fallback the requested model starts serving changes the candidates", async () => {
		const { settings, live, recovery, requested, fresh } = await setup();
		const spellings = () => recovery.routeCandidates(requested).map(c => c.spelling);
		cfgRetryFallbackChains.override(settings, {
			"route-a/alpha": ["route-b/beta"],
			"wanted/model": ["route-a/alpha", "route-c/gamma"],
		});
		expect(spellings()).toEqual(["route-a/alpha", "route-b/beta"]);
		const fallbackOf = { selector: "wanted/model", chainKey: "wanted/model", notice: "served" };
		live.lastModelChange = { id: "change-1", model: "route-a/alpha", fallbackOf };
		// The rest of the selector's chain follows the served entry, before the served model's own chain.
		expect(spellings()).toEqual(["route-a/alpha", "route-c/gamma", "route-b/beta"]);
		expect(spellings()).toEqual(fresh());
		live.lastModelChange = undefined;
		expect(spellings()).toEqual(["route-a/alpha", "route-b/beta"]);
	});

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

	test("a route's only credential removed or added at runtime changes the candidates at the next call", async () => {
		const { settings, registry, authStorage, recovery, requested, fresh } = await setup();
		const { route, provider } = unconfiguredRoute(registry);
		cfgRetryFallbackChains.override(settings, { "route-a/alpha": [route, "route-c/gamma"] });
		const spellings = () => recovery.routeCandidates(requested).map(c => c.spelling);
		expect(spellings()).toEqual(["route-a/alpha", "route-c/gamma"]);
		authStorage.keys.setRuntime(provider, "key-runtime");
		expect(spellings()).toEqual(fresh());
		expect(spellings()).toEqual(["route-a/alpha", route, "route-c/gamma"]);
		authStorage.keys.removeRuntime(provider);
		expect(spellings()).toEqual(fresh());
		expect(spellings()).toEqual(["route-a/alpha", "route-c/gamma"]);
	});

	test("a provider its registry's own settings disable leaves the candidates at the next call", async () => {
		// A session and its registry can hold different settings. The route has configured auth (an alias
		// credential, as an XAI_API_KEY for xai-oauth) and no available model, so disabling its provider leaves
		// the available-model snapshot as it was.
		const registrySettings = Settings.isolated();
		const { settings, registry, recovery, requested, fresh } = await setup({ registrySettings });
		const { route, provider } = unconfiguredRoute(registry);
		cfgRetryFallbackChains.override(settings, { "route-a/alpha": [route, "route-c/gamma"] });
		const configured = registry.hasConfiguredAuth.bind(registry);
		vi.spyOn(registry, "hasConfiguredAuth").mockImplementation(
			model => model.provider === provider || configured(model),
		);
		const spellings = () => recovery.routeCandidates(requested).map(c => c.spelling);
		expect(spellings()).toEqual(["route-a/alpha", route, "route-c/gamma"]);
		const available = registry.getAvailable();
		cfgDisabledProviders.set(registrySettings, [provider]);
		expect(registry.getAvailable()).toBe(available);
		expect(spellings()).toEqual(fresh());
		expect(spellings()).toEqual(["route-a/alpha", "route-c/gamma"]);
	});

	test("a usage order read back as a new array with the same entries does not walk again", async () => {
		// A worker's storage (RemoteAgentStorage) drops its copy at the next event-loop turn and reads a new array.
		const { settings, recovery, requested } = await setup();
		let order = ["route-c/gamma", "route-b/beta"];
		vi.spyOn(settings, "getStorage").mockImplementation(() => ({ getModelUsageOrder: () => [...order] }) as never);
		const walk = vi.spyOn(recovery, "findRetryFallbackCandidates");
		recovery.routeCandidates(requested);
		const walks = walk.mock.calls.length;
		recovery.routeCandidates(requested);
		expect(walk.mock.calls.length).toBe(walks);
		order = ["route-b/beta", "route-c/gamma"];
		recovery.routeCandidates(requested);
		expect(walk.mock.calls.length).toBeGreaterThan(walks);
	});

	test("a requested model with no chain reads no catalog snapshot and no usage order", async () => {
		const { settings, registry, recovery, requested } = await setup();
		cfgRetryFallbackChains.override(settings, {});
		// On a worker, each usage-order read at a new event-loop turn is a call to the owner.
		const order = vi.fn(() => ["route-b/beta"]);
		vi.spyOn(settings, "getStorage").mockImplementation(() => ({ getModelUsageOrder: order }) as never);
		const available = vi.spyOn(registry, "getAvailable");
		expect(recovery.routeCandidates(requested).map(c => c.spelling)).toEqual(["route-a/alpha"]);
		expect(recovery.routeCandidates(requested).map(c => c.spelling)).toEqual(["route-a/alpha"]);
		expect(available).not.toHaveBeenCalled();
		expect(order).not.toHaveBeenCalled();
	});

	test("a Fireworks Fast route with no chain reads no catalog snapshot", async () => {
		const { settings, registry, recovery } = await setup();
		cfgRetryFallbackChains.override(settings, {});
		registry.registerProvider("fireworks", {
			api: "openai-completions",
			baseUrl: "https://fireworks.example.invalid/v1",
			apiKey: "key-fireworks",
			models: [
				{ ...definition, id: "fixture-model" },
				{ ...definition, id: "fixture-model-fast" },
			],
		});
		const fast = registry.find("fireworks", "fixture-model-fast") as Model;
		const available = vi.spyOn(registry, "getAvailable");
		for (let i = 0; i < 3; i++) {
			expect(recovery.routeCandidates(fast).map(c => c.spelling)).toEqual([
				"fireworks/fixture-model-fast",
				"fireworks/fixture-model",
			]);
		}
		expect(available).not.toHaveBeenCalled();
	});

	test("a recorded role with no configured value and no chain makes no worker call", async () => {
		const { settings, registry, host, recovery, requested } = await setup();
		cfgRetryFallbackChains.override(settings, {});
		vi.spyOn(
			host.sessionManager as unknown as { getLastModelChangeRole: () => string | undefined },
			"getLastModelChangeRole",
		).mockReturnValue("subagent:recorded-no-role-config");
		// A worker's storage: each usage-order read at a new event-loop turn is a call to the owner.
		const calls: string[] = [];
		const storage = new RemoteAgentStorage({
			callSync: (method: string) => {
				calls.push(method);
				return ["route-a/alpha"];
			},
		} as never);
		vi.spyOn(settings, "getStorage").mockReturnValue(storage);
		const available = vi.spyOn(registry, "getAvailable");
		for (let i = 0; i < 3; i++) {
			expect(recovery.routeCandidates(requested).map(c => c.spelling)).toEqual(["route-a/alpha"]);
			await new Promise<void>(resolve => setImmediate(resolve));
		}
		expect(calls).toEqual([]);
		expect(available).not.toHaveBeenCalled();
	});

	test("a Fireworks Standard model the first full composition removes leaves the cached pair", async () => {
		const { settings, host } = await setup();
		cfgRetryFallbackChains.override(settings, {});
		const tempDir = TempDir.createSync("@route-candidates-fireworks-");
		tempDirs.push(tempDir);
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorages.push(authStorage);
		const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), { settings });
		registry.registerProvider(
			"fireworks",
			{
				api: "openai-completions",
				baseUrl: "https://fireworks.example.invalid/v1",
				apiKey: "key-fireworks",
				models: [
					{ ...definition, id: "fixture-model" },
					{ ...definition, id: "fixture-model-fast" },
				],
				oauth: {
					name: "Fixture OAuth",
					login: async () => ({ access: "a", refresh: "r", expires: Date.now() + 60_000 }),
					refreshToken: async credentials => credentials,
					getApiKey: credentials => credentials.access,
					modifyModels: models =>
						models.filter(model => model.provider !== "fireworks" || model.id !== "fixture-model"),
				},
			},
			"ext://fireworks-fixture",
		);
		const fast = registry.find("fireworks", "fixture-model-fast") as Model;
		const lazyHost = { ...host, modelRegistry: registry, requestedModel: () => fast, model: () => fast };
		const spellings = (recovery: TurnRecovery) => recovery.routeCandidates(fast).map(c => c.spelling);
		const recovery = new TurnRecovery(lazyHost, { deferFallbackChainValidation: true });
		expect(spellings(recovery)).toEqual(["fireworks/fixture-model-fast", "fireworks/fixture-model"]);
		const epoch = registry.compositionEpoch;
		await authStorage.credentials.set("fireworks", {
			type: "oauth",
			access: "a",
			refresh: "r",
			expires: Date.now() + 60_000,
		});
		registry.getAll();
		// Precondition: the composition removed the Standard model without moving the epoch.
		expect(registry.find("fireworks", "fixture-model")).toBeUndefined();
		expect(registry.compositionEpoch).toBe(epoch);
		expect(spellings(recovery)).toEqual(["fireworks/fixture-model-fast"]);
		expect(spellings(recovery)).toEqual(
			spellings(new TurnRecovery(lazyHost, { deferFallbackChainValidation: true })),
		);
	});

	test("a route read a dispatch check starts inside a walk leaves the outer walk's role check recorded", async () => {
		const { settings, registry, authStorage, host, requested: inner } = await setup();
		const { route: roleRoute, provider } = unconfiguredRoute(registry);
		registry.registerProvider("fireworks", {
			api: "openai-completions",
			baseUrl: "https://fireworks.example.invalid/v1",
			apiKey: "key-fireworks",
			models: [
				{ ...definition, id: "outer-fixture", reasoning: true },
				{ ...definition, id: "outer-fixture-fast", reasoning: true },
			],
		});
		const outer = registry.find("fireworks", "outer-fixture-fast") as Model;
		const outerRoute = "fireworks/outer-fixture-fast";
		settings.setModelRole("review", `${roleRoute.slice(provider.length + 1)}, outer-fixture-fast:high`);
		vi.spyOn(
			host.sessionManager as unknown as { getLastModelChangeRole: () => string | undefined },
			"getLastModelChangeRole",
		).mockReturnValue("review");
		cfgRetryFallbackChains.override(settings, { review: ["route-b/beta", outerRoute] });
		let reenter = true;
		const nestingHost = {
			...host,
			requestedModel: () => outer,
			model: () => outer,
			assertDispatchModel(model: Model) {
				if (reenter && model.id === "outer-fixture") {
					reenter = false;
					recovery.routeCandidates(inner);
				}
			},
		};
		const recovery = new TurnRecovery(nestingHost, { deferFallbackChainValidation: true });
		const spellings = (r: TurnRecovery) => r.routeCandidates(outer).map(c => c.spelling);
		expect(spellings(recovery)).toEqual([outerRoute, "fireworks/outer-fixture"]);
		// Precondition: the dispatch check did start a nested read.
		expect(reenter).toBe(false);
		authStorage.keys.setRuntime(provider, "key-role");
		const fresh = spellings(new TurnRecovery(nestingHost, { deferFallbackChainValidation: true }));
		expect(fresh).toEqual([outerRoute, "fireworks/outer-fixture", "route-b/beta"]);
		expect(spellings(recovery)).toEqual(fresh);
	});

	test("a credential that lets a role's own model resolve opens the role's chain at the next call", async () => {
		// Role resolution reads the available models (`#resolveRole`) before any chain entry does, and a walk
		// that found no chain then has no entry of its own to record that read.
		const { settings, registry, recovery, authStorage, requested, fresh, host } = await setup();
		const { route, provider } = unconfiguredRoute(registry);
		settings.setModelRole("review", `${route.slice(provider.length + 1)}, alpha:high`);
		vi.spyOn(
			host.sessionManager as unknown as { getLastModelChangeRole: () => string | undefined },
			"getLastModelChangeRole",
		).mockReturnValue("review");
		cfgRetryFallbackChains.override(settings, { review: ["route-b/beta", "route-a/alpha"] });
		const spellings = () => recovery.routeCandidates(requested).map(c => c.spelling);
		expect(spellings()).toEqual(["route-a/alpha"]);
		expect(fresh()).toEqual(["route-a/alpha"]);
		authStorage.keys.setRuntime(provider, "key-review");
		expect(spellings()).toEqual(fresh());
		expect(spellings()).toEqual(["route-a/alpha", "route-b/beta"]);
	});

	test("a configured-auth answer that changes behind the snapshot changes the candidates", async () => {
		// An alias credential (an XAI_API_KEY for xai-oauth) changes hasConfiguredAuth and not getAvailable.
		const { registry, recovery, requested } = await setup();
		const spellings = () => recovery.routeCandidates(requested).map(c => c.spelling);
		expect(spellings()).toEqual(["route-a/alpha", "route-b/beta", "route-c/gamma"]);
		const available = registry.getAvailable();
		const configured = registry.hasConfiguredAuth.bind(registry);
		const auth = vi
			.spyOn(registry, "hasConfiguredAuth")
			.mockImplementation(model => (model.provider === "route-b" ? false : configured(model)));
		expect(registry.getAvailable()).toBe(available);
		expect(spellings()).toEqual(["route-a/alpha", "route-c/gamma"]);
		auth.mockRestore();
		expect(spellings()).toEqual(["route-a/alpha", "route-b/beta", "route-c/gamma"]);
	});

	test("a runtime registration walks again, even one that adds no model", async () => {
		const { registry, recovery, requested } = await setup();
		const walk = vi.spyOn(recovery, "findRetryFallbackCandidates");
		recovery.routeCandidates(requested);
		const walks = walk.mock.calls.length;
		recovery.routeCandidates(requested);
		expect(walk.mock.calls.length).toBe(walks);
		registry.registerProvider("route-empty", {
			api: "openai-completions",
			baseUrl: "https://route-empty.example.invalid/v1",
			apiKey: "key-route-empty",
		});
		recovery.routeCandidates(requested);
		expect(walk.mock.calls.length).toBeGreaterThan(walks);
	});

	test("with model fallback off, no catalog snapshot is read", async () => {
		const { registry, settings, recovery, requested } = await setup();
		cfgRetryModelFallback.override(settings, false);
		const available = vi.spyOn(registry, "getAvailable");
		expect(recovery.routeCandidates(requested).map(c => c.spelling)).toEqual(["route-a/alpha"]);
		expect(available).not.toHaveBeenCalled();
	});

	test("list candidates compare entry by entry, not by their joined text", async () => {
		const { recovery, requested } = await setup();
		const walk = vi.spyOn(recovery, "findRetryFallbackCandidates");
		recovery.modelCandidates = { role: "session:list", primary: "route-a/alpha", chain: [], tail: ["x", "y"] };
		recovery.routeCandidates(requested);
		const walks = walk.mock.calls.length;
		recovery.modelCandidates = { role: "session:list", primary: "route-a/alpha", chain: [], tail: ["x\ny"] };
		recovery.routeCandidates(requested);
		expect(walk.mock.calls.length).toBeGreaterThan(walks);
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

	// If this regresses, each live session keeps the whole catalog of every route it asked for before a rebuild.
	test("keeps no replaced catalog alive for a route it was asked for before", async () => {
		const { settings, registry, recovery, requested } = await setup();
		// The other route has a chain of its own, so its walk reads the catalog.
		cfgRetryFallbackChains.override(settings, {
			"route-a/alpha": ["route-b/beta", "route-c/gamma"],
			"route-b/beta": ["route-c/gamma"],
		});
		const other = registry.find("route-b", "beta") as Model;
		const replaced = (() => {
			expect(recovery.routeCandidates(other).map(c => c.spelling)).toEqual(["route-b/beta", "route-c/gamma"]);
			return new WeakRef<object>(registry.getAvailable());
		})();
		registry.registerProvider("route-d", {
			api: "openai-completions",
			baseUrl: "https://route-d.example.invalid/v1",
			apiKey: "key-route-d",
			models: [{ ...definition, id: "delta" }],
		});
		recovery.routeCandidates(requested);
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
		const { settings, registry, recovery, requested, fresh } = await setup();
		const spellings = () => recovery.routeCandidates(requested).map(c => c.spelling);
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
});
