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

	async function setup() {
		const tempDir = TempDir.createSync("@route-candidates-cache-");
		tempDirs.push(tempDir);
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorages.push(authStorage);
		const settings = Settings.isolated({
			"retry.fallbackChains": { "route-a/alpha": ["route-b/beta", "route-c/gamma"] },
		});
		const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), { settings });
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
		return { settings, registry, authStorage, requested, router, recovery, fresh, live };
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

	test("a credential removed or added at runtime changes the candidates at the next call", async () => {
		const { authStorage, recovery, requested, fresh } = await setup();
		const spellings = () => recovery.routeCandidates(requested).map(c => c.spelling);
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
