/**
 * A warm revive restores a parked subagent's overlay as the layers its spawn spec stores (what the transcript's JSON
 * gives back) with the writes its runs made on top: the park captures them from the live overlay
 * (`trackWarmReviveCache`'s disposer) and the revive applies them to each stored layer (`withLayerWrites`). Values
 * JSON changes or cannot write, explicit `undefined` and own `__proto__` keys survive both steps.
 */
import { expect, it } from "bun:test";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { OverlayLayers, RawSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { RuntimeSubagentSpawnSpec } from "@oh-my-pi/pi-coding-agent/task/spawn-spec";
import { trackWarmReviveCache, type WarmReviveCache } from "@oh-my-pi/pi-coding-agent/task/subagent-revive";
import {
	layerWrites,
	type SubagentSettingsWrites,
	withLayerWrites,
} from "@oh-my-pi/pi-coding-agent/task/subagent-settings";

type StoredSettings = RuntimeSubagentSpawnSpec["settings"];

/** The runs' writes a park captures from a live overlay holding `live`, over the `stored` layers. */
function park(stored: StoredSettings, live: OverlayLayers): SubagentSettingsWrites | undefined {
	const cache: WarmReviveCache = {
		model: undefined,
		prewalkTarget: undefined,
		settingsWrites: undefined,
		pendingCacheCandidate: undefined,
	};
	let dispose: (() => void) | undefined;
	const session = {
		settings: { overlayLayers: () => live },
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

/** The layers a revive restores: the stored ones with the parked writes applied. */
function revive(stored: StoredSettings, writes: SubagentSettingsWrites | undefined): OverlayLayers {
	return {
		global: withLayerWrites(stored.layers.global, writes?.global),
		overrides: withLayerWrites(stored.layers.overrides, writes?.overrides),
		derived: stored.layers.derived,
	};
}

/** `layer` as the transcript gives it back. */
function asJson(layer: RawSettings): RawSettings {
	return JSON.parse(JSON.stringify(layer));
}

class Threshold {
	level = 1;
}

const cycle: { self?: object } = {};
cycle.self = cycle;

it.each([
	{ name: "Date", value: new Date(123) },
	{ name: "RegExp", value: /warm/gi },
	{ name: "Map", value: new Map([["key", 7]]) },
	{ name: "Set", value: new Set([7]) },
	{ name: "typed array", value: new Uint8Array([1, 2]) },
	{ name: "BigInt", value: 7n },
	{ name: "NaN", value: Number.NaN },
	{ name: "infinity", value: Number.POSITIVE_INFINITY },
	{ name: "negative zero", value: -0 },
	{ name: "own undefined member", value: { kept: undefined } },
	{ name: "undefined array element", value: [undefined] },
	{ name: "sparse array", value: new Array(1) },
	{ name: "cycle", value: cycle },
])("keeps a run's $name setting through park and revive without a JSON conversion", ({ value }) => {
	const stored: StoredSettings = { layers: { global: {}, overrides: {}, derived: true } };
	const restored = revive(stored, park(stored, { global: { runtime: value }, overrides: {}, derived: true }));
	// The cache holds the run's value itself, not a JSON copy or the session's settings overlay.
	expect(Object.is(restored.global.runtime, value)).toBe(true);
	expect(stored.layers.global).toEqual({});
});

it.each([
	{ name: "a nested undefined member", spawned: { level: 1 }, written: { level: 1, cap: undefined } },
	{ name: "an undefined member in an array", spawned: [{ level: 1 }], written: [{ level: 1, cap: undefined }] },
	{ name: "a class instance", spawned: { level: 1 }, written: new Threshold() },
])("keeps a run's write of $name that the stored JSON baseline equals but for strictness", ({ spawned, written }) => {
	const stored: StoredSettings = { layers: { global: asJson({ runtime: spawned }), overrides: {}, derived: false } };
	const restored = revive(stored, park(stored, { global: { runtime: written }, overrides: {}, derived: false }));
	expect(Object.is(restored.global.runtime, written)).toBe(true);
	expect(Bun.deepEquals(restored.global.runtime, written, true)).toBe(true);
});

it("tells a removed key from an explicit undefined one by key presence, in both layers", () => {
	const spawned = { removed: 1, changed: 2, zero: 0 };
	const stored: StoredSettings = {
		layers: { global: asJson(spawned), overrides: asJson(spawned), derived: true },
	};
	const live = { changed: undefined, added: undefined, zero: -0 };
	const restored = revive(stored, park(stored, { global: { ...live }, overrides: { ...live }, derived: true }));
	for (const layer of [restored.global, restored.overrides]) {
		expect(Object.hasOwn(layer, "removed")).toBe(false);
		expect(Object.hasOwn(layer, "changed")).toBe(true);
		expect(Object.hasOwn(layer, "added")).toBe(true);
		expect(Object.is(layer.zero, -0)).toBe(true);
		expect(Bun.deepEquals(layer, live, true)).toBe(true);
	}
});

it("keeps an own __proto__ settings key an own data key without changing any prototype", () => {
	const stored: StoredSettings = { layers: { global: {}, overrides: {}, derived: true } };
	const live = JSON.parse('{"__proto__":{"kept":true}}') as RawSettings;
	const writes = park(stored, { global: live, overrides: {}, derived: true });
	expect(Object.hasOwn(writes?.global?.set ?? {}, "__proto__")).toBe(true);
	const restored = revive(stored, writes).global;
	expect(Object.getPrototypeOf(restored)).toBe(Object.prototype);
	expect(Object.hasOwn(restored, "__proto__")).toBe(true);
	expect(Object.getOwnPropertyDescriptor(restored, "__proto__")?.value).toEqual({ kept: true });
	expect(Object.hasOwn(Object.prototype, "kept")).toBe(false);
});

it("keeps unchanged own undefined and __proto__ data keys while restoring another run write", () => {
	const global = JSON.parse('{"__proto__":{"kept":true}}') as RawSettings;
	global.keptUndefined = undefined;
	const stored: StoredSettings = { layers: { global, overrides: {}, derived: true } };
	const live = { ...global, changed: 1 };
	const restored = revive(stored, park(stored, { global: live, overrides: {}, derived: true })).global;
	expect(Object.hasOwn(restored, "keptUndefined")).toBe(true);
	expect(Object.getPrototypeOf(restored)).toBe(Object.prototype);
	expect(Object.getOwnPropertyDescriptor(restored, "__proto__")?.value).toEqual({ kept: true });
	expect(restored.changed).toBe(1);
});

it("records no writes when the live layers hold what the spec stores", () => {
	const spawned = { task: { maxConcurrency: 2 } };
	const stored: StoredSettings = { layers: { global: asJson(spawned), overrides: {}, derived: true } };
	expect(layerWrites(stored.layers.global, { task: { maxConcurrency: 2 } })).toBeUndefined();
	expect(park(stored, { global: { task: { maxConcurrency: 2 } }, overrides: {}, derived: true })).toBeUndefined();
});
