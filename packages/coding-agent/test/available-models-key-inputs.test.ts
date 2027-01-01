/**
 * Contract: `ModelRegistry.getAvailable()` and the kept chain walks of `TurnRecovery` answer what an uncached read
 * answers at that moment, keyed on the values they read, not on object identity: a first read composes no full
 * catalog, a key, a model registered for a provider already available or a models.yml change shows at the next read,
 * a provider disabled in the registry's own settings leaves a kept walk though its only key is an alias, and answers
 * for earlier keys are not kept.
 */
import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgDisabledProviders } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { ModelRouter } from "@oh-my-pi/pi-coding-agent/session/model-router";
import { TurnRecovery, type TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { TempDir } from "@oh-my-pi/pi-utils";
import { liveAfterGc } from "./helpers/gc";

const definition = {
	name: "Fixture",
	reasoning: false,
	input: ["text"] as ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 1024,
};

const ids = (models: readonly Model[]) => models.map(model => `${model.provider}/${model.id}`);

describe("available models keyed on values", () => {
	const tempDirs: TempDir[] = [];
	const authStorages: AuthStorage[] = [];
	const xaiKey = process.env.XAI_API_KEY;

	afterEach(async () => {
		vi.restoreAllMocks();
		if (xaiKey === undefined) delete process.env.XAI_API_KEY;
		else process.env.XAI_API_KEY = xaiKey;
		for (const authStorage of authStorages.splice(0)) authStorage.close();
		await Promise.all(tempDirs.splice(0).map(tempDir => tempDir.remove().catch(() => {})));
	});

	async function setup(settings = Settings.isolated()) {
		const tempDir = TempDir.createSync("@available-models-key-");
		tempDirs.push(tempDir);
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorages.push(authStorage);
		const modelsPath = path.join(tempDir.path(), "models.yml");
		const make = () => new ModelRegistry(authStorage, modelsPath, { settings });
		return { authStorage, modelsPath, registry: make(), make, settings };
	}

	test("a first read of a registry that never listed every model composes no full catalog", async () => {
		const { authStorage, registry } = await setup();
		authStorage.keys.setRuntime("anthropic", "key-anthropic");
		const first = registry.getAvailable();
		expect(first.some(model => model.provider === "anthropic")).toBe(true);
		expect(registry.catalogRevision as Model[]).toHaveLength(0);
		expect(registry.getAvailable()).toBe(first);
		expect(registry.catalogRevision as Model[]).toHaveLength(0);
	});

	test("a key added for another provider of a lazy registry shows at the next read", async () => {
		const { authStorage, registry, make } = await setup();
		authStorage.keys.setRuntime("anthropic", "key-anthropic");
		const before = registry.getAvailable();
		expect(before.some(model => model.provider === "openai")).toBe(false);
		authStorage.keys.setRuntime("openai", "key-openai");
		const after = registry.getAvailable();
		expect(after).not.toBe(before);
		expect(ids(after)).toEqual(ids(make().getAvailable()));
		expect(after.some(model => model.provider === "openai")).toBe(true);
	});

	test("a model registered for a provider already available shows at the next read, lazy and composed", async () => {
		for (const composed of [false, true]) {
			const { registry } = await setup();
			const register = (models: string[]) =>
				registry.registerProvider("cfg-runtime", {
					api: "openai-completions",
					baseUrl: "https://cfg-runtime.example.invalid/v1",
					apiKey: "key-cfg-runtime",
					models: models.map(id => ({ ...definition, id })),
				});
			register(["first"]);
			if (composed) registry.getAll();
			const before = registry.getAvailable();
			expect(ids(before).filter(id => id.startsWith("cfg-runtime/"))).toEqual(["cfg-runtime/first"]);
			register(["first", "second"]);
			const after = registry.getAvailable();
			expect(new Set(after.map(model => model.provider))).toEqual(new Set(before.map(model => model.provider)));
			expect(ids(after).filter(id => id.startsWith("cfg-runtime/"))).toEqual([
				"cfg-runtime/first",
				"cfg-runtime/second",
			]);
		}
	});

	test("a models.yml change read by a refresh shows at the next read", async () => {
		const { registry, modelsPath, make } = await setup();
		const write = async (id: string, mtime: number) => {
			await Bun.write(
				modelsPath,
				Bun.YAML.stringify({
					providers: {
						"cfg-key": {
							baseUrl: "https://cfg-key.example.invalid/v1",
							api: "openai-completions",
							apiKey: "key-cfg",
							models: [{ ...definition, id }],
						},
					},
				}),
			);
			fs.utimesSync(modelsPath, mtime, mtime);
		};
		await write("first", 1_800_000_000);
		await registry.refresh("offline");
		const rows = () => ids(registry.getAvailable()).filter(id => id.startsWith("cfg-key/"));
		expect(rows()).toEqual(["cfg-key/first"]);
		await write("second", 1_800_000_100);
		await registry.refresh("offline");
		expect(rows()).toEqual(["cfg-key/second"]);
		expect(ids(registry.getAvailable())).toEqual(ids(make().getAvailable()));
	});

	test("answers for earlier keys are not kept", async () => {
		const { authStorage, registry, settings } = await setup();
		authStorage.keys.setRuntime("anthropic", "key-anthropic");
		const refs: WeakRef<object>[] = [];
		for (let i = 0; i < 40; i++) {
			cfgDisabledProviders.set(settings, [`absent-${i}`]);
			refs.push(new WeakRef(registry.getAvailable()));
		}
		cfgDisabledProviders.set(settings, []);
		const last = registry.getAvailable();
		expect(await liveAfterGc(refs)).toBeLessThanOrEqual(1);
		expect(last.length).toBeGreaterThan(0);
	});

	test("a provider the registry's own settings disable leaves a kept walk, though its only key is an alias", async () => {
		const registrySettings = Settings.isolated();
		const { authStorage, registry } = await setup(registrySettings);
		process.env.XAI_API_KEY = "key-xai-alias";
		expect(authStorage.keys.source("xai-oauth")).toBeUndefined();
		const alias = registry.getAll().find(model => model.provider === "xai-oauth");
		if (!alias) throw new Error("the bundled catalog lists no xai-oauth model");
		registry.registerProvider("route-a", {
			api: "openai-completions",
			baseUrl: "https://route-a.example.invalid/v1",
			apiKey: "key-route-a",
			models: [{ ...definition, id: "alpha" }],
		});
		const requested = registry.find("route-a", "alpha") as Model;
		const settings = Settings.isolated({
			"retry.modelFallback": true,
			"retry.fallbackChains": { "route-a/alpha": [`xai-oauth/${alias.id}`] },
		});
		const router = new ModelRouter({ registry, settings });
		const host = {
			model: () => requested,
			requestedModel: () => requested,
			thinkingLevelCeiling: () => undefined,
			thinkingLevel: () => undefined as ThinkingLevel | undefined,
			requestedThinkingLevel: () => undefined as ThinkingLevel | undefined,
			sessionManager: { getSessionId: () => "alias-disable", getLastModelChangeRole: () => undefined },
			settings,
			modelRegistry: registry,
			modelRouter: () => router,
			contextFitsModel: () => true,
			getContextUsage: () => undefined,
			configWarnings: [],
		} as unknown as TurnRecoveryHost;
		const recovery = new TurnRecovery(host, { deferFallbackChainValidation: true });
		const fresh = () =>
			new TurnRecovery(host, { deferFallbackChainValidation: true }).routeCandidates(requested).map(c => c.spelling);
		const kept = () => recovery.routeCandidates(requested).map(c => c.spelling);
		expect(kept()).toEqual(["route-a/alpha", `xai-oauth/${alias.id}`]);
		expect(ids(recovery.routeReaders(requested))).toEqual(["route-a/alpha", `xai-oauth/${alias.id}`]);
		const settingsRevision = settings.revision;
		const before = registry.getAvailable();
		cfgDisabledProviders.set(registrySettings, ["xai-oauth"]);
		expect(settings.revision).toBe(settingsRevision);
		expect(ids(registry.getAvailable())).toEqual(ids(before));
		expect(fresh()).toEqual(["route-a/alpha"]);
		expect(kept()).toEqual(fresh());
		expect(ids(recovery.routeReaders(requested))).toEqual(["route-a/alpha"]);
	});
});
