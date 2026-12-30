/**
 * A subagent's settings overlay: the overlay over its parent's settings, tagged with the root values its chain pins
 * (compaction thresholds, prompt-cache retention, the Spotlight switch); the settings a spawn writes to it; the snapshot of its layers a spawn spec stores and a revive
 * restores; and the writes its runs make beyond the spawn's, which only a warm revive holds.
 */
import type { ServiceTierByFamily } from "@oh-my-pi/pi-ai";
import { SERVICE_TIER_FAMILIES } from "@oh-my-pi/pi-ai/types";
import { validateAgentSpotlightOverrides } from "../config/agent-spotlight";
import type { CacheRetentionSettingValue } from "../config/cache-retention";
import type { CompactionThresholdPair } from "../config/compaction-threshold";
import { cfgModelRoles } from "../config/model-settings";
import { all as allSettings } from "../config/registry";
import { isServiceTierForFamily, resolveSubagentServiceTier } from "../config/service-tier";
import { deleteByPath, getByPath, type OverlayLayers, type RawSettings, type Settings } from "../config/settings";
import {
	cfgCompactionModelThresholdsEnabled,
	cfgCompactionThresholdPercent,
	cfgCompactionThresholdTokens,
} from "../session/context-settings";
import {
	cfgDefaultThinkingLevel,
	cfgProvidersCacheRetention,
	cfgRetryFallbackChains,
	cfgTiers,
	cfgTierSubagent,
} from "../session/settings";
import { cfgSpotlightExperimentEnabled } from "../spotlight/settings";
import { cfgTaskAgentSpotlightOverrides, cfgTaskEnableLsp } from "./settings";
import { type SpawnSpecSettings, spawnSpecSettings } from "./spawn-spec";

/**
 * Per-family tiers a subagent inherits: the parent's live tiers when a live session supplied
 * them, else its configured `tier.*`. Live entries a family can't realize (a resumed session
 * file may carry `{anthropic: "flex"}`) are dropped — the subagent overlay rejects them.
 */
export function inheritedSubagentServiceTiers(
	baseSettings: Settings,
	inheritedServiceTier?: ServiceTierByFamily | null,
): ServiceTierByFamily {
	if (inheritedServiceTier === undefined) {
		return cfgTiers.get(baseSettings);
	}
	const tiers: ServiceTierByFamily = {};
	for (const family of SERVICE_TIER_FAMILIES) {
		const tier = inheritedServiceTier?.[family];
		if (isServiceTierForFamily(family, tier)) tiers[family] = tier;
	}
	return tiers;
}

/**
 * Values of the root (non-subagent) settings a subagent chain started from.
 * Per-agent entries (`task.agentCompactionThresholdOverrides`,
 * `task.agentCacheRetentionOverrides`, `task.agentSpotlightOverrides`) apply only
 * to the agent they name; every other descendant resolves against these root
 * values, not an ancestor's override.
 */
export const kChainRoot = Symbol("task.chainRoot");

/** Root compaction thresholds a subagent chain pins (see {@link kChainRoot}). */
export interface RootCompactionThresholds extends CompactionThresholdPair {
	modelThresholdsEnabled: boolean;
}

/**
 * The root settings' values for every per-agent override: compaction thresholds and, likewise for a
 * `task.agentCacheRetentionOverrides` entry, `providers.cacheRetention`. One record, so every path that
 * moves settings (warm revive, worker placement, a spawn spec) carries all of them together.
 */
export interface SubagentChainRoot {
	compactionThresholds: RootCompactionThresholds;
	cacheRetention: CacheRetentionSettingValue;
	/**
	 * `spotlight.experiment.enabled`, recorded only below an agent with its own `task.agentSpotlightOverrides`
	 * entry. Other descendants read the switch live, so turning it off mid-session still stops their requests.
	 */
	spotlightEnabled?: boolean;
}

/** Settings from {@link createSubagentSettings}, tagged with its chain's root values. */
export interface SubagentChainSettings extends Settings {
	[kChainRoot]?: SubagentChainRoot;
}

/** Settings overrides applying an exact-name prompt-cache retention entry to one subagent. */
export function cacheRetentionSettings(
	retention: CacheRetentionSettingValue | undefined,
): Readonly<SubagentOverlayOverrides> | undefined {
	return retention === undefined ? undefined : { "providers.cacheRetention": retention };
}

/** Settings overrides applying `agentName`'s exact-name `task.agentSpotlightOverrides` entry, at spawn and cold revive. */
export function agentSpotlightSettings(
	settings: Settings,
	agentName: string | undefined,
): Readonly<SubagentOverlayOverrides> | undefined {
	const overrides = validateAgentSpotlightOverrides(cfgTaskAgentSpotlightOverrides.get(settings));
	return agentName !== undefined && Object.hasOwn(overrides, agentName)
		? { "spotlight.experiment.enabled": overrides[agentName] }
		: undefined;
}

/**
 * Settings overrides applying an exact-name compaction threshold entry to one
 * subagent. The agent entry outranks `compaction.modelThresholds`, including
 * entries added while the agent runs, so model entries are switched off for it.
 */
export function compactionThresholdSettings(
	threshold: CompactionThresholdPair | undefined,
): Readonly<SubagentOverlayOverrides> | undefined {
	return threshold === undefined
		? undefined
		: {
				"compaction.thresholdPercent": threshold.thresholdPercent,
				"compaction.thresholdTokens": threshold.thresholdTokens,
				"compaction.modelThresholdsEnabled": false,
			};
}

/**
 * Settings a subagent's edits and writes skip LSP formatting and diagnostics
 * under, unless `task.enableLsp` opts in: the per-edit writethrough is the cost
 * that setting gates, while the `lsp` tool itself stays available on demand.
 */
export function subagentLspWritethroughSettings(settings: Settings): Readonly<SubagentOverlayOverrides> | undefined {
	return cfgTaskEnableLsp.get(settings)
		? undefined
		: { "lsp.formatOnWrite": false, "lsp.diagnosticsOnWrite": false, "lsp.diagnosticsOnEdit": false };
}

/** Overrides for an agent with `memory: false`: no recall, memory tools, or autolearn writes into the bank. */
export const MEMORY_OFF_SETTINGS = {
	"memory.backend": "off",
	"autolearn.enabled": false,
} as const satisfies Readonly<SubagentOverlayOverrides>;

export function createSubagentSettings(
	baseSettings: SubagentChainSettings,
	overrides?: Readonly<SubagentOverlayOverrides>,
	inheritedServiceTier?: ServiceTierByFamily | null,
): Settings {
	// Resolve the subagent's per-family tiers from `tier.subagent` ("inherit" =
	// match the parent's live tiers when a live session supplied them, else the
	// subagent's own configured tier.* settings). The result is stamped onto the
	// overlay so createAgentSession's tier.* reads pick it up.
	const inheritedTiers = inheritedSubagentServiceTiers(baseSettings, inheritedServiceTier);
	const subagentTiers = resolveSubagentServiceTier(cfgTierSubagent.get(baseSettings), inheritedTiers);
	// A parent subagent's own per-agent threshold must not leak to its children: descendants
	// of a subagent pin the root's thresholds. A root parent's children read them through live.
	// The same holds for a parent subagent's own cache retention and Spotlight entries.
	const inheritedRoot = baseSettings[kChainRoot];
	const inheritedRootThresholds = inheritedRoot?.compactionThresholds;
	let chainRoot: SubagentChainRoot = inheritedRoot ?? {
		compactionThresholds: {
			thresholdPercent: cfgCompactionThresholdPercent.get(baseSettings),
			thresholdTokens: cfgCompactionThresholdTokens.get(baseSettings),
			modelThresholdsEnabled: cfgCompactionModelThresholdsEnabled.get(baseSettings),
		},
		cacheRetention: cfgProvidersCacheRetention.get(baseSettings),
	};
	if (chainRoot.spotlightEnabled === undefined && overrides?.["spotlight.experiment.enabled"] !== undefined) {
		chainRoot = { ...chainRoot, spotlightEnabled: cfgSpotlightExperimentEnabled.get(baseSettings) };
	}
	const pinnedThresholds: Readonly<SubagentOverlayOverrides> | undefined = inheritedRootThresholds && {
		"compaction.thresholdPercent": inheritedRootThresholds.thresholdPercent,
		"compaction.thresholdTokens": inheritedRootThresholds.thresholdTokens,
		"compaction.modelThresholdsEnabled": inheritedRootThresholds.modelThresholdsEnabled,
	};
	// Every other setting reads through to the parent live; writes on the overlay stay local.
	const writes: Readonly<SubagentOverlayOverrides> = {
		...pinnedThresholds,
		...cacheRetentionSettings(inheritedRoot?.cacheRetention),
		...(inheritedRoot?.spotlightEnabled !== undefined && {
			"spotlight.experiment.enabled": inheritedRoot.spotlightEnabled,
		}),
		// A subagent's thinking level is chosen at spawn (agent definition, `effort`, or this
		// snapshot of the parent default); a later parent default edit must not re-steer it.
		defaultThinkingLevel: cfgDefaultThinkingLevel.get(baseSettings),
		"tier.openai": subagentTiers.openai ?? "none",
		"tier.anthropic": subagentTiers.anthropic ?? "none",
		"tier.google": subagentTiers.google ?? "none",
		"tier.devin": subagentTiers.devin ?? "none",
		// Async jobs and bash/eval auto-backgrounding are inherited from the parent:
		// background jobs are owner-routed to the subagent's own session, and
		// the run driver's quiescence barrier + teardown reap guarantee no
		// owner job outlives the run, so worktree capture/cleanup stays
		// race-free (previously both were force-disabled here).

		// Subagents run headless — there is no UI to confirm prompts against, so
		// the parent task approval is the authorization boundary. Use yolo mode
		// to preserve unattended subagent execution. User `tools.approval` policies still apply.
		"tools.approvalMode": "yolo",
		// Subagents run unadvised by default; runSubprocess opts a spawn back in
		// per agent (frontmatter `advisor` / `task.agentAdvisor`) via overrides.
		"advisor.enabled": false,
		// A subagent assignment is one turn: its tool loop ends only when the run
		// yields, so post-turn `checkCompaction` (driven from `agent_end`) fires
		// after the run is over and `maintainContextMidRun` is the only proactive
		// compaction the child ever reaches. `compaction.midTurnEnabled` encodes an
		// interactive preference — keep compaction boundaries on real user turns —
		// that has no counterpart here, so inheriting `false` left hours-long
		// worker runs sailing past the configured threshold until the provider
		// rejected the context (#13211). A per-spawn override still wins.
		"compaction.midTurnEnabled": true,
		...overrides,
	};
	const subagentSettings: SubagentChainSettings = baseSettings.overlay(writes, { derived: true });
	subagentSettings[kChainRoot] = chainRoot;
	return subagentSettings;
}

/**
 * Every setting a spawn writes to a subagent's overlay that a revive restores: {@link createSubagentSettings}' own,
 * the spawn's per-agent overrides and the retry-fallback role it installs. A cold revive restores only these from
 * a stored overlay; any other stored value reads through to the live parent. (`workspace.additionalDirectories`
 * is written only for an isolated run, which is never revived.) Each writer types its writes with
 * {@link SubagentOverlayOverrides}, so a write of a setting this list leaves out fails the type check.
 */
export const SUBAGENT_OVERLAY_SETTINGS = [
	"compaction.thresholdPercent",
	"compaction.thresholdTokens",
	"compaction.modelThresholdsEnabled",
	"compaction.midTurnEnabled",
	"providers.cacheRetention",
	"spotlight.experiment.enabled",
	"defaultThinkingLevel",
	"tier.openai",
	"tier.anthropic",
	"tier.google",
	"tier.devin",
	"tools.approvalMode",
	"advisor.enabled",
	"read.summarize.enabled",
	"lsp.formatOnWrite",
	"lsp.diagnosticsOnWrite",
	"lsp.diagnosticsOnEdit",
	"memory.backend",
	"autolearn.enabled",
	// `installRetryFallbackRole` writes the `subagent:<id>` role through setting handles, so these two are its
	// handles' ids, each typed as its literal id.
	cfgModelRoles.id,
	cfgRetryFallbackChains.id,
] as const;

/** The id of a setting a spawn writes to a subagent's overlay: one of {@link SUBAGENT_OVERLAY_SETTINGS}. */
type SubagentOverlaySettingId = (typeof SUBAGENT_OVERLAY_SETTINGS)[number];

/** The ids a spawn writes to a subagent's overlay: the restored ones, and the roots an isolated run clears. */
type SubagentOverlayWriteId = SubagentOverlaySettingId | "workspace.additionalDirectories";

/** Values a spawn writes to a subagent's overlay, by setting id. */
export type SubagentOverlayOverrides = Partial<Record<SubagentOverlayWriteId, unknown>>;

/**
 * A subagent overlay's own writes and the root values its chain pins ({@link SubagentChainRoot}), flat as a spawn
 * spec stores them: a spec written before the cache retention and Spotlight values holds only `rootThresholds`.
 */
export interface SubagentSettingsSnapshot {
	layers: OverlayLayers;
	rootThresholds: RootCompactionThresholds | undefined;
	cacheRetention?: CacheRetentionSettingValue;
	spotlightEnabled?: boolean;
}

/** The snapshot of `settings`, a subagent overlay: its own layers and the root values its chain pins. */
export function captureSubagentSettings(settings: SubagentChainSettings): SubagentSettingsSnapshot {
	const root = settings[kChainRoot];
	return {
		layers: settings.overlayLayers(),
		rootThresholds: root?.compactionThresholds,
		...(root && { cacheRetention: root.cacheRetention }),
		...(root?.spotlightEnabled !== undefined && { spotlightEnabled: root.spotlightEnabled }),
	};
}

/**
 * The subagent overlay `snapshot` holds, restored over `parent`, each stored setting checked as `overlay()`
 * checks its overrides. It is derived whatever `snapshot` says: every spawn writes a derived overlay, and a
 * stored one (a transcript's) never becomes grant authority.
 *
 * @throws Error when the overlay names an unknown setting or holds a value its definition rejects.
 */
export function restoreSubagentSettings(
	parent: Settings,
	snapshot: Omit<SubagentSettingsSnapshot, "rootThresholds"> & { rootThresholds?: RootCompactionThresholds },
): Settings {
	const settings: SubagentChainSettings = parent.restoreOverlay({ ...snapshot.layers, derived: true });
	settings[kChainRoot] = snapshot.rootThresholds && {
		compactionThresholds: snapshot.rootThresholds,
		// A spec stored before the chain root held cache retention: the parent's, as a new spawn takes it.
		cacheRetention: snapshot.cacheRetention ?? cfgProvidersCacheRetention.get(parent),
		...(snapshot.spotlightEnabled !== undefined && { spotlightEnabled: snapshot.spotlightEnabled }),
	};
	return settings;
}

/** `layer` without the value of any credential setting (`Setting.isCredential`: an API key, a token, a password). */
function withoutCredentials(layer: RawSettings): RawSettings {
	let kept: RawSettings | undefined;
	for (const setting of allSettings()) {
		if (!setting.isCredential || getByPath(kept ?? layer, setting.segments) === undefined) continue;
		// A copy, so deleting from it leaves the caller's layer unchanged.
		kept ??= structuredClone(layer);
		deleteByPath(kept, setting.segments);
	}
	return kept ?? layer;
}

/**
 * `snapshot` without the values of credential settings, as a spawn spec stores it: the transcript file stores what it
 * is given, unmasked unless the session store is masked. A credential the overlay held stays in the live overlay,
 * and a warm revive holds it among the runs' writes ({@link layerWrites} against the stored layers finds it).
 */
export function withoutCredentialSettings(snapshot: SubagentSettingsSnapshot): SubagentSettingsSnapshot {
	const { global, overrides, derived } = snapshot.layers;
	return {
		...snapshot,
		layers: { global: withoutCredentials(global), overrides: withoutCredentials(overrides), derived },
	};
}

/**
 * The layers and root thresholds a spawn spec stores of `settings`, a spawn's overlay: as JSON gives them back, and
 * without the values of credential settings.
 */
export function storedSpawnSettings(settings: SubagentChainSettings): SpawnSpecSettings {
	return spawnSpecSettings(withoutCredentialSettings(captureSubagentSettings(settings)));
}

/** Writes a subagent's runs made to one layer of its settings overlay, by top-level key. */
export interface SettingsLayerWrites {
	/** Keys a run set, each with the value it held when the live session was disposed. */
	readonly set?: Readonly<Record<string, unknown>>;
	/** Keys a run removed. */
	readonly removed?: readonly string[];
}

/**
 * Settings writes a subagent's runs made to its overlay's own layers beyond the layers its spawn spec stores, the
 * values JSON changes or cannot write among them; only a warm revive holds them (class `S+P` of the spawn input
 * inventory).
 */
export interface SubagentSettingsWrites {
	readonly global?: SettingsLayerWrites;
	readonly overrides?: SettingsLayerWrites;
}

/** Sets `key` of `target` as an own data property: assigning an own `__proto__` key would set the prototype. */
function defineOwn(target: Record<string, unknown>, key: string, value: unknown): void {
	Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

/**
 * The top-level keys whose value in `layer` differs from `baseline`'s; `undefined` when none does. A key is removed
 * only where `layer` holds no own key; an own key holding `undefined` is set. Values compare strictly, so a nested
 * undefined member, a class or a sparse array JSON would flatten is a write.
 */
export function layerWrites(baseline: RawSettings, layer: RawSettings): SettingsLayerWrites | undefined {
	let set: Record<string, unknown> | undefined;
	let removed: string[] | undefined;
	for (const key of new Set([...Object.keys(baseline), ...Object.keys(layer)])) {
		const present = Object.hasOwn(layer, key);
		if (present === Object.hasOwn(baseline, key) && Bun.deepEquals(baseline[key], layer[key], true)) continue;
		if (!present) (removed ??= []).push(key);
		else defineOwn((set ??= {}), key, layer[key]);
	}
	return set || removed ? { set, removed } : undefined;
}

/** `layer` with `writes` applied: each set key an own key of the result, an explicit `undefined` too. */
export function withLayerWrites(layer: RawSettings, writes: SettingsLayerWrites | undefined): RawSettings {
	if (!writes) return layer;
	const set = writes.set ?? {};
	const removed = new Set(writes.removed);
	const written: RawSettings = {};
	for (const key of new Set([...Object.keys(layer), ...Object.keys(set)])) {
		if (Object.hasOwn(set, key)) defineOwn(written, key, set[key]);
		else if (!removed.has(key) && Object.hasOwn(layer, key)) defineOwn(written, key, layer[key]);
	}
	return written;
}
