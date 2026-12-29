/**
 * A warm revive restores a parked subagent's overlay as the layers its spawn spec stores (what the transcript's JSON
 * gives back) with the writes its runs made on top: the park captures them from the live overlay's
 * `Settings.overlayLayers()` copy (`trackWarmReviveCache`'s disposer), and the revive applies them to each stored
 * layer (`withLayerWrites`) and restores the result over the parent (`restoreSubagentSettings`), which checks every
 * setting as `overlay()` checks its overrides. A run's removal of a setting, its writes to either layer, and an own
 * `undefined` member or own `__proto__` key of a record setting survive both steps.
 */
import { expect, it } from "bun:test";
import { cfgAdvisorEnabled } from "@oh-my-pi/pi-coding-agent/advisor/settings";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgModelRoles } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { cfgTaskMaxConcurrency } from "@oh-my-pi/pi-coding-agent/task/settings";
import type { RuntimeSubagentSpawnSpec } from "@oh-my-pi/pi-coding-agent/task/spawn-spec";
import { trackWarmReviveCache, type WarmReviveCache } from "@oh-my-pi/pi-coding-agent/task/subagent-revive";
import {
	createSubagentSettings,
	layerWrites,
	restoreSubagentSettings,
	storedSpawnSettings,
	type SubagentSettingsWrites,
	withLayerWrites,
} from "@oh-my-pi/pi-coding-agent/task/subagent-settings";
import { cfgToolsApprovalMode } from "@oh-my-pi/pi-coding-agent/tools/settings";

type StoredSettings = RuntimeSubagentSpawnSpec["settings"];

/** The runs' writes a park captures from `live`, a subagent's settings overlay, over the `stored` layers. */
function park(live: Settings, stored: StoredSettings): SubagentSettingsWrites | undefined {
	const cache: WarmReviveCache = {
		model: undefined,
		prewalkTarget: undefined,
		settingsWrites: undefined,
		pendingCacheCandidate: undefined,
	};
	let dispose: (() => void) | undefined;
	const session = {
		settings: live,
		sessionManager: { getHeader: () => undefined, getTaskSiblingCandidate: () => undefined },
		addDisposer: (callback: () => void) => {
			dispose = callback;
		},
	} as unknown as AgentSession;
	const registry = { find: () => undefined } as unknown as ModelRegistry;
	trackWarmReviveCache(session, cache, stored, registry);
	if (!dispose) throw new Error("The cache did not register its park disposer");
	dispose();
	return cache.settingsWrites;
}

/** The overlay a revive restores over `parent`: the stored layers with the parked writes applied. */
function revive(parent: Settings, stored: StoredSettings, writes: SubagentSettingsWrites | undefined): Settings {
	return restoreSubagentSettings(parent, {
		layers: {
			global: withLayerWrites(stored.layers.global, writes?.global),
			overrides: withLayerWrites(stored.layers.overrides, writes?.overrides),
			derived: stored.layers.derived,
		},
		rootThresholds: stored.rootThresholds,
	});
}

it("keeps a run's model-role write that the stored JSON equals but for an own undefined role", () => {
	// If this regresses, the park compares the role maps as JSON does and records no write: the revived subagent's
	// runtime layer loses the `plan` key, and the role reads as configured by no layer instead of by the run.
	const parent = Settings.isolated();
	const live = createSubagentSettings(parent, { modelRoles: { default: "mock/spawned" } });
	const stored = storedSpawnSettings(live);
	// The map as an untyped caller (an extension, an SDK host) writes it; the setting's type has no undefined member.
	const roles: Record<string, string | undefined> = { default: "mock/spawned", plan: undefined };
	cfgModelRoles.override(live, roles as Record<string, string>);
	const restored = revive(parent, stored, park(live, stored));
	expect(restored.overlayLayers()).toStrictEqual(live.overlayLayers());
	expect(restored.getModelRoleProvenance("plan")).toBe("runtime");
});

it("keeps a run's own __proto__ model role an own role without changing the role map's prototype", () => {
	// If this regresses, the revived subagent loses the role, its role map takes the role's value as its prototype, or
	// the role list per-call grants and role chains read, or a later write of another role, leaves the role out.
	const parent = Settings.isolated();
	const live = createSubagentSettings(parent);
	const stored = storedSpawnSettings(live);
	// A role map as JSON gives it (a config file, an RPC client): its `__proto__` role is an own data key.
	cfgModelRoles.override(live, JSON.parse('{"__proto__":["mock/first","mock/second"]}'));
	const restored = revive(parent, stored, park(live, stored));
	const restoredRoles = cfgModelRoles.get(restored);
	expect(Object.hasOwn(restoredRoles, "__proto__")).toBe(true);
	expect(Object.getPrototypeOf(restoredRoles)).toBe(Object.prototype);
	expect(restored.getModelRole("__proto__")).toBe("mock/first,mock/second");
	// The role list as per-call grants, role chains and retry fallback chains read it, before and after the revived
	// subagent writes another role, which rebuilds the role map of its runtime layer.
	expect(Object.entries(restored.getModelRoles())).toEqual([["__proto__", "mock/first,mock/second"]]);
	restored.overrideModelRoles({ plan: "mock/plan" });
	expect(Object.entries(restored.getModelRoles())).toEqual([
		["__proto__", "mock/first,mock/second"],
		["plan", "mock/plan"],
	]);
});

it("restores a run's removal of a spawn setting and its write to the other layer over the stored layers", () => {
	// If this regresses, the revived subagent pins the advisor setting the run cleared, loses the run's concurrency
	// write, or reads the parent's approval mode instead of the one its spawn wrote.
	const parent = Settings.isolated({ "advisor.enabled": true, "tools.approvalMode": "write" });
	const live = createSubagentSettings(parent);
	const stored = storedSpawnSettings(live);
	cfgAdvisorEnabled.clearOverride(live);
	cfgTaskMaxConcurrency.set(live, 2);
	const restored = revive(parent, stored, park(live, stored));
	expect(restored.overlayLayers()).toStrictEqual(live.overlayLayers());
	expect([
		cfgAdvisorEnabled.get(restored),
		cfgTaskMaxConcurrency.get(restored),
		cfgToolsApprovalMode.get(restored),
	]).toEqual([true, 2, "yolo"]);
	// The stored layers stay the baseline of the revived session's next park, so the revive leaves them as stored.
	expect(stored.layers.overrides.advisor).toEqual({ enabled: false });
});

it("records no writes when the live layers hold what the spec stores", () => {
	const spawned = { task: { maxConcurrency: 2 } };
	// The spec's layer as the transcript gives it back.
	const stored: StoredSettings = {
		layers: { global: JSON.parse(JSON.stringify(spawned)), overrides: {}, derived: true },
	};
	const live = Settings.isolated().overlay({}, { derived: true });
	cfgTaskMaxConcurrency.set(live, 2);
	expect(layerWrites(stored.layers.global, { task: { maxConcurrency: 2 } })).toBeUndefined();
	expect(park(live, stored)).toBeUndefined();
});

it("records a layer's own __proto__ key that the baseline lacks, even when its value is {}", () => {
	// Read through the baseline, the missing key yields Object.prototype, which deep-equals `{}`; an own `{}` still
	// differs from an absent key.
	const layer = JSON.parse('{"__proto__":{},"theme":"light"}');
	const writes = layerWrites({ theme: "light" }, layer);
	const set = writes?.set ?? {};
	expect({
		keys: Object.keys(set),
		value: Object.getOwnPropertyDescriptor(set, "__proto__")?.value,
		removed: writes?.removed,
	}).toEqual({ keys: ["__proto__"], value: {}, removed: undefined });
});
