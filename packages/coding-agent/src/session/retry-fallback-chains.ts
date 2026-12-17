import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Effort, Model } from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "../config/model-registry";
import { cfgModelRoles } from "../config/model-settings";
import {
	formatModelSelectorValue,
	MAX_THINKING_SUFFIX_OPTIONS,
	parseModelString,
	splitThinkingSuffix,
	splitUpstreamRouting,
} from "@oh-my-pi/pi-tui/overlays/model-selector";
import { type FallbackChainSource, formatModelString, formatModelStringWithRouting } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import {
	AUTO_THINKING,
	type ConfiguredThinkingLevel,
	clampThinkingLevelToCeiling,
	concreteThinkingLevel,
	resolveThinkingLevelForModel,
} from "@oh-my-pi/pi-tui/thinking";
import { resolveConfiguredModelPatterns, resolveModelRoleValue } from "../config/model-resolver";
import { getRoleInfo, isKindRole, MODEL_ROLE_IDS } from "../config/model-roles";
import { hasCredentialShape } from "../secrets/patterns";
import { MODEL_CANDIDATES_ENTRY_TYPE, type SessionEntry } from "./session-entries";
import { cfgRetryFallbackChains, type RetrySettings } from "./settings";

/** Configured fallback chains keyed by role or model selector. */
export type RetryFallbackChains = Record<string, string[]>;

/**
 * Parsed model selector used by retry fallback resolution. `thinkingLevel`
 * keeps the configured `auto` sentinel; `undefined` means the selector carried
 * no suffix, so the session's configured level applies.
 */
export interface RetryFallbackSelector {
	raw: string;
	provider: string;
	id: string;
	thinkingLevel: ConfiguredThinkingLevel | undefined;
}

/** Minimal model lookup needed by fallback-chain resolution. */
export interface RetryFallbackModelLookup {
	find(provider: string, id: string): Model | undefined;
	hasProvider(provider: string): boolean;
}

/**
 * Inputs shared by startup (sdk) and runtime (turn-recovery) fallback-chain
 * resolution. `chains` is pre-expanded so callers can apply the default chain
 * to roles beyond the configured model roles (e.g. a subagent fallback role).
 */
export interface RetryFallbackResolutionContext {
	chains: RetryFallbackChains;
	getModelRole(role: string): string | undefined;
	modelLookup: RetryFallbackModelLookup;
}

/** Active retry fallback state retained until the primary can be restored. */
export interface ActiveRetryFallbackState {
	/** Chain key that produced this fallback: a model-role name or a model-selector key. */
	role: string;
	originalSelector: string;
	originalThinkingLevel: ConfiguredThinkingLevel | undefined;
	/** Picks the primary's level when it is restored (see `InitialRetryFallbackState`). */
	resolveOriginalThinkingLevel?: (primary: Model) => ConfiguredThinkingLevel | undefined;
	lastAppliedFallbackThinkingLevel: ConfiguredThinkingLevel | undefined;
	pinned: boolean;
	/**
	 * Set once a turn on the fallback target settles successfully. Until then the
	 * switch is only a routing decision — nothing has been produced by the new
	 * model, so no observer may report the run as having used it.
	 */
	served?: boolean;
}

/** Model a session's produced work is attributed to. */
export interface ServingModel {
	/** Full selector including routing and thinking level. */
	selector: string;
	/** Provider/id including routing, with no added thinking suffix. */
	modelIdentity?: string;
	/** Concrete thinking level captured with the attributed model. */
	thinkingLevel?: ThinkingLevel;
	/** Whether fallback routing, rather than the configured primary, owns it. */
	isFallback: boolean;
	/**
	 * Context window of the attributed model, carried verbatim from
	 * {@link Model.contextWindow} (`null` when the model declares none), so
	 * observers size context usage against the model that produced the turn
	 * instead of the one the run started on.
	 */
	contextWindow?: number | null;
}

const RETRY_BACKOFF_MAX_DELAY_MS = 8_000;
const RETRY_BACKOFF_JITTER_RATIO = 0.25;

/** Exponential backoff for `attempt`, capped; the jitter policies below shape it. */
function cappedRetryBackoffMs(baseDelayMs: number, attempt: number): number {
	return Math.min(Math.max(0, baseDelayMs) * 2 ** Math.max(0, attempt - 1), RETRY_BACKOFF_MAX_DELAY_MS);
}

/** Calculates capped exponential retry delay with downward jitter. */
export function calculateRetryBackoffDelayMs(baseDelayMs: number, attempt: number): number {
	return cappedRetryBackoffMs(baseDelayMs, attempt) * (1 - Math.random() * RETRY_BACKOFF_JITTER_RATIO);
}

/**
 * Capped exponential retry delay with **full** jitter: uniform over
 * `[0, cap)` rather than the narrow `[0.75, 1]` band
 * {@link calculateRetryBackoffDelayMs} uses.
 *
 * For a retry every session of a fleet reaches at the same instant — a shared
 * gateway restarting drops every open stream in the same millisecond — the
 * narrow band concentrates the replay into a window a quarter of the delay
 * wide, which is a wall for the host coming back up. Full jitter spreads the
 * same requests across the whole window. Only right where the delay is a
 * plain backoff with no provider-stated timing to honour.
 */
export function calculateFullJitterRetryDelayMs(baseDelayMs: number, attempt: number): number {
	return cappedRetryBackoffMs(baseDelayMs, attempt) * Math.random();
}

/** Parses a fallback selector, keeping its configured thinking level (`auto` included). */
function parseSelectorModelString(selector: string, modelLookup?: Pick<RetryFallbackModelLookup, "find">) {
	return parseModelString(selector, {
		allowMaxSuffix: true,
		allowAutoAlias: true,
		isLiteralModelId: (provider, id) => modelLookup?.find(provider, id) !== undefined,
	});
}

/** Parses a configured retry fallback selector. */
export function parseRetryFallbackSelector(
	selector: string,
	modelLookup?: Pick<RetryFallbackModelLookup, "find">,
): RetryFallbackSelector | undefined {
	const trimmed = selector.trim();
	if (!trimmed) return undefined;
	const parsed = parseSelectorModelString(trimmed, modelLookup);
	if (!parsed) return undefined;
	return {
		raw: trimmed,
		provider: parsed.provider,
		id: parsed.id,
		thinkingLevel: parsed.thinkingLevel,
	};
}

/** Whether a fallback-chain key is a model selector rather than a role. */
export function isRetryFallbackModelKey(key: string): boolean {
	return key.includes("/");
}

/** Whether a fallback-chain key or entry is a provider wildcard. */
export function isRetryFallbackWildcardKey(key: string): boolean {
	return key.endsWith("/*");
}

/** Splits a wildcard selector into provider and optional model-id prefix. */
export function parseRetryFallbackWildcard(
	key: string,
	isKnownProvider: (provider: string) => boolean,
): { provider: string; idPrefix: string | undefined } {
	const template = key.slice(0, -2);
	const slash = template.indexOf("/");
	if (slash < 0 || isKnownProvider(template)) return { provider: template, idPrefix: undefined };
	return { provider: template.slice(0, slash), idPrefix: template.slice(slash + 1) };
}

/** Formats a concrete model and thinking level as a fallback selector. */
export function formatRetryFallbackSelector(model: Model, thinkingLevel: ThinkingLevel | undefined): string {
	return formatModelSelectorValue(formatModelStringWithRouting(model), thinkingLevel);
}

/** Formats the model-only portion of a parsed fallback selector (`provider/id`, no thinking level). */
export function formatRetryFallbackBaseSelector(selector: RetryFallbackSelector): string {
	return `${selector.provider}/${selector.id}`;
}

/**
 * The thinking level a retry-fallback hop to `model` asks for: `requested` (the selector's level, else the
 * session's configured one) held to the session's effort `ceiling`; `auto` stays `auto`.
 */
export function retryFallbackThinkingLevel(
	model: Model,
	requested: ConfiguredThinkingLevel | undefined,
	ceiling: Effort | undefined,
): ConfiguredThinkingLevel | undefined {
	return requested === AUTO_THINKING ? requested : clampThinkingLevelToCeiling(model, requested, ceiling);
}

/** Whether a provider is registered or configured for discovery. */
export function isKnownProvider(
	modelRegistry: Pick<RetryFallbackModelLookup, "hasProvider">,
	provider: string,
): boolean {
	return modelRegistry.hasProvider(provider);
}

/** Apply the configured default chain to roles without their own chain. */
export function expandDefaultRetryFallbackChains(
	configuredChains: RetryFallbackChains,
	roleNames: readonly string[],
): RetryFallbackChains {
	const chains: RetryFallbackChains = { ...configuredChains };
	const defaultChain = chains.default;
	if (!Array.isArray(defaultChain)) return chains;
	for (const role of roleNames) {
		if (role !== "default" && !isKindRole(role) && chains[role] === undefined) chains[role] = defaultChain;
	}
	return chains;
}

/**
 * The `retry.fallbackChains` key a chain key of {@link expandDefaultRetryFallbackChains}'s result is written under:
 * the key itself, or `default` for a role that takes the default chain.
 */
export function configuredRetryFallbackChainKey(configuredChains: RetryFallbackChains, chainKey: string): string {
	return configuredChains[chainKey] === undefined && Array.isArray(configuredChains.default) ? "default" : chainKey;
}

/** Resolves configured fallback chains, applying the default chain to named roles. */
export function getRetryFallbackChains(settings: Settings): RetryFallbackChains {
	const configuredChains = cfgRetryFallbackChains.get(settings);
	if (!configuredChains || typeof configuredChains !== "object") return {};
	return expandDefaultRetryFallbackChains(configuredChains, Object.keys(settings.getModelRoles()));
}

/**
 * A dynamic role pinned to one model selector with its own fallback chain.
 * Subagents own one under `subagent:<id>`; `session_init` persists it so cold
 * revival restores the same routing the spawn installed.
 */
export interface RetryFallbackRole {
	/** Selector the role is assigned (the chain's primary). */
	primary: string;
	/** Fallback selectors walked after the primary; empty explicitly disables fallbacks. */
	chain: string[];
	/**
	 * The session's own model walks this chain and no other (`exclusiveRetryFallbackRole`). Settings
	 * cannot hold it, so installing the role ignores it; `session_init` stores it for cold revival.
	 */
	exclusive?: true;
}

/** Reads the primary and chain installed for `role`, including an explicitly empty chain. */
export function getRetryFallbackRole(settings: Settings, role: string): RetryFallbackRole | undefined {
	const primary = settings.getModelRole(role);
	const chain = cfgRetryFallbackChains.get(settings)[role];
	if (!primary || !Array.isArray(chain)) return undefined;
	return { primary, chain };
}

/**
 * Assigns `role` its primary and installs its chain ahead of every configured
 * chain, so another role assigned the same model cannot capture its routing.
 * Overrides are scoped to `settings`: nothing is written to the user's config.
 * Only a spawn's own `subagent:<id>` role goes here, in the spawn's own overlay,
 * whose revival contract records it; a `Settings` that sessions share takes no
 * session's candidates ({@link ModelCandidates}).
 */
export function installRetryFallbackRole(
	settings: Settings,
	role: string,
	{ primary, chain }: RetryFallbackRole,
): void {
	const modelRoles: Record<string, string> = {};
	const existingRoles = settings.getModelRoles();
	for (const key in existingRoles) {
		const selector = existingRoles[key];
		if (selector) modelRoles[key] = selector;
	}
	modelRoles[role] = primary;
	cfgModelRoles.override(settings, modelRoles);
	const fallbackChains: RetryFallbackChains = { [role]: chain };
	const existingChains = cfgRetryFallbackChains.get(settings);
	for (const key in existingChains) {
		if (key !== role) fallbackChains[key] = existingChains[key];
	}
	cfgRetryFallbackChains.override(settings, fallbackChains);
}

/**
 * The candidates a list gave a session's requested model, which belong to that session alone: the role its model
 * change records (`session:list`, a spawn's `subagent:<id>`), or the chain key a default role's model without a
 * key was started under (`default`, the model's own key), whose configured chain they replace in the session; the
 * requested model (`primary`); the list's later models (`chain`: the role's chain, or the entries of the default
 * role's chain within the `enabledModels` scope); and the candidates after the requested model's own chain
 * (`tail`: a spawn's default chain, the parent's model). The session keeps them (`TurnRecovery.modelCandidates`),
 * never a `Settings` another session may share, and a {@link MODEL_CANDIDATES_ENTRY_TYPE} entry keeps them for a
 * resume, a session switch and a revive.
 */
export interface ModelCandidates {
	role: string;
	primary: string;
	chain: string[];
	tail: string[];
}

/**
 * The latest list candidates `branch` records, if any. Pass the branch the session restores (`getBranch`), never
 * every entry of its file: a sibling branch's list belongs to another conversation.
 */
export function readModelCandidatesEntry(branch: readonly SessionEntry[]): ModelCandidates | undefined {
	const selectors = (value: unknown): value is string[] =>
		Array.isArray(value) && value.every(selector => typeof selector === "string");
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry.type !== "custom" || entry.customType !== MODEL_CANDIDATES_ENTRY_TYPE) continue;
		const data = entry.data as Partial<ModelCandidates> | undefined;
		if (typeof data?.role === "string" && typeof data.primary === "string" && selectors(data.chain)) {
			return {
				role: data.role,
				primary: data.primary,
				chain: data.chain,
				tail: selectors(data.tail) ? data.tail : [],
			};
		}
		return undefined;
	}
	return undefined;
}

/**
 * Whether `candidates` are `model`'s: their requested model is `model`'s route, spelled as it is or with an effort
 * suffix, `:max` and `:auto` included. A suffix-shaped tail of a model id the catalog holds is that model's id,
 * not an effort. A caller that names the transcript's requested model (a revive, an explicit model equal to it)
 * keeps its candidates.
 */
export function areCandidatesOf(
	candidates: ModelCandidates,
	model: Model,
	modelLookup: Pick<ModelRegistry, "find">,
): boolean {
	const route = formatModelStringWithRouting(model);
	if (candidates.primary === route) return true;
	const parsed = parseModelString(candidates.primary, {
		...MAX_THINKING_SUFFIX_OPTIONS,
		isLiteralModelId: (provider, id) => modelLookup.find(provider, id) !== undefined,
	});
	return parsed !== undefined && `${parsed.provider}/${parsed.id}` === route;
}

/**
 * Catalog slice covering every provider a selector's patterns name, or
 * `undefined` when a pattern is provider-less and needs the whole catalog.
 */
function providerScopedPool(
	modelRegistry: Pick<ModelRegistry, "find" | "getProviderModels">,
	patterns: readonly string[],
): Model[] | undefined {
	const providers = new Set<string>();
	for (const pattern of patterns) {
		const parsed = parseRetryFallbackSelector(pattern, modelRegistry);
		if (!parsed) return undefined;
		providers.add(parsed.provider);
	}
	const pool: Model[] = [];
	for (const provider of providers) pool.push(...modelRegistry.getProviderModels(provider));
	return pool;
}

/**
 * Validates configured fallback chains and reports each warning via `warn`.
 *
 * `options.isDiscoveryPending` suppresses "unknown model" warnings for
 * selectors whose provider discovery has not settled yet: a cold discovery
 * cache after `omp update` bumps the cache namespace (#10048), or a startup
 * cache replay the pending online refresh may still extend. Such selectors
 * are re-checked once background discovery settles. Logging is the caller's
 * responsibility so a post-discovery re-run does not double-log persistent
 * warnings.
 */
export function validateRetryFallbackChains(
	settings: Settings,
	modelRegistry: Pick<ModelRegistry, "getAll" | "find" | "hasProvider" | "getProviderModels">,
	warn: (message: string) => void,
	options: { isDiscoveryPending?: (provider: string) => boolean } = {},
): void {
	const configuredChains = cfgRetryFallbackChains.get(settings);
	if (configuredChains === undefined) return;
	const report = warn;
	const isDiscoveryPending = options.isDiscoveryPending ?? (() => false);
	if (!configuredChains || typeof configuredChains !== "object" || Array.isArray(configuredChains)) {
		report("retry.fallbackChains must be a mapping of role names or model selectors to selector arrays.");
		return;
	}

	for (const key in configuredChains) {
		const chain = configuredChains[key];
		const keyKind = isRetryFallbackModelKey(key) ? "model" : "role";
		const resolvesMigrationTarget =
			Array.isArray(chain) &&
			chain.length > 0 &&
			chain.every(selectorStr => {
				if (typeof selectorStr !== "string") return false;
				const parsed = parseRetryFallbackSelector(selectorStr, modelRegistry);
				return parsed !== undefined && modelRegistry.find(parsed.provider, parsed.id) !== undefined;
			});
		if (keyKind === "model") {
			if (isRetryFallbackWildcardKey(key)) {
				const { provider } = parseRetryFallbackWildcard(key, candidate =>
					isKnownProvider(modelRegistry, candidate),
				);
				if (!isKnownProvider(modelRegistry, provider)) {
					report(`retry.fallbackChains wildcard key references unknown provider: ${key}`);
				}
			} else {
				const parsedKey = parseRetryFallbackSelector(key, modelRegistry);
				if (!parsedKey) {
					report(`Invalid model selector key in retry.fallbackChains: ${key}`);
				} else if (
					!modelRegistry.find(parsedKey.provider, parsedKey.id) &&
					!isDiscoveryPending(parsedKey.provider) &&
					!(resolvesMigrationTarget && !modelRegistry.hasProvider(parsedKey.provider))
				) {
					report(`retry.fallbackChains key references unknown model: ${key}`);
				}
			}
		}
		if (!Array.isArray(chain)) {
			report(`Fallback chain for ${keyKind} '${key}' must be an array of selector strings.`);
			continue;
		}
		// Compatibility is a catalog property, independent of credentials and enabled providers.
		const kindRole = keyKind === "role" && isKindRole(key) ? getRoleInfo(key, settings) : undefined;
		// Provider-qualified selectors are checked against their providers' slices
		// first; the full catalog (expensive to compose) only backs a failed check,
		// so warnings are unchanged while the happy path stays cheap.
		let kindRoleCatalog: Model[] | undefined;
		const resolvesForKindRole = (selectorStr: string, pool: Model[] | undefined): boolean =>
			pool !== undefined &&
			kindRole !== undefined &&
			resolveModelRoleValue(selectorStr, pool.filter(kindRole.accepts), { settings }).model !== undefined;
		for (const selectorStr of chain) {
			if (typeof selectorStr !== "string") {
				report(`Fallback chain for ${keyKind} '${key}' contains a non-string selector.`);
				continue;
			}
			if (kindRole) {
				const patterns = resolveConfiguredModelPatterns(selectorStr, settings);
				if (resolvesForKindRole(selectorStr, providerScopedPool(modelRegistry, patterns))) continue;
				kindRoleCatalog ??= modelRegistry.getAll("all");
				if (resolvesForKindRole(selectorStr, kindRoleCatalog)) continue;

				const pending =
					patterns.length > 0 &&
					patterns.every(pattern => {
						const parsed = parseRetryFallbackSelector(pattern, modelRegistry);
						return parsed ? isDiscoveryPending(parsed.provider) : false;
					});
				if (!pending) {
					report(`Fallback chain for role '${key}' does not resolve to a compatible model: ${selectorStr}`);
				}
				continue;
			}
			if (isRetryFallbackWildcardKey(selectorStr)) {
				const { provider } = parseRetryFallbackWildcard(selectorStr, candidate =>
					isKnownProvider(modelRegistry, candidate),
				);
				if (!isKnownProvider(modelRegistry, provider)) {
					report(`Fallback chain for ${keyKind} '${key}' references unknown provider: ${selectorStr}`);
				}
				continue;
			}
			const parsed = parseRetryFallbackSelector(selectorStr, modelRegistry);
			if (!parsed) {
				report(`Invalid fallback selector format in ${keyKind} '${key}': ${selectorStr}`);
				continue;
			}
			if (!modelRegistry.find(parsed.provider, parsed.id) && !isDiscoveryPending(parsed.provider)) {
				report(`Fallback chain for ${keyKind} '${key}' references unknown model: ${selectorStr}`);
			}
		}
	}
}

/** Whether `retry.fallbackOn` lets a failure walk the fallback chain. */
export function retryFallbackAdmits(fallbackOn: RetrySettings["fallbackOn"], usageLimit: boolean): boolean {
	switch (fallbackOn) {
		case "any":
			return true;
		case "usage-limit":
			return usageLimit;
		case "except-usage-limit":
			return !usageLimit;
	}
}

/** Resolves the primary selector represented by a fallback-chain key. */
function getRetryFallbackPrimarySelector(
	context: RetryFallbackResolutionContext,
	chainKey: string,
): RetryFallbackSelector | undefined {
	if (isRetryFallbackWildcardKey(chainKey)) return undefined;
	if (isRetryFallbackModelKey(chainKey)) return parseRetryFallbackSelector(chainKey, context.modelLookup);
	const configuredSelector = context.getModelRole(chainKey);
	return configuredSelector ? parseRetryFallbackSelector(configuredSelector, context.modelLookup) : undefined;
}

/** How a chain key's primary selector matches the current selector. */
type SelectorMatchKind = "exact" | "normalized" | "base" | "effort" | "none";

/**
 * Classify how a chain key's primary selector matches the current selector.
 * Comparisons use parsed model + thinking-level values, so effort aliases
 * (`hi`/`med`/`min`) match their canonical forms (`high`/`medium`/`minimal`).
 *
 * - `exact` — same provider/model and parsed effort.
 * - `normalized` — same provider/model and both efforts clamp to the same
 *   level supported by the active model (`max` and `high` on a high-capped
 *   model).
 * - `base` — a suffixless key naming the same provider/model, so it applies
 *   to that model at any effort.
 * - `effort` — same provider/model at an explicit effort that stays distinct
 *   after model normalization. Model-selector keys treat this as no match;
 *   role keys accept it as their weakest tier, since a role's chain follows
 *   its assigned model across runtime effort changes.
 * - `none` — a different model, or no primary.
 */
function selectorMatchKind(
	primary: RetryFallbackSelector | undefined,
	current: RetryFallbackSelector,
	currentPlain: RetryFallbackSelector | undefined,
	currentModel: Model | null | undefined,
): SelectorMatchKind {
	if (!primary) return "none";
	const provider = primary.provider;
	const id = primary.id;
	const level = primary.thinkingLevel;
	let matchedCurrent: RetryFallbackSelector | undefined;
	if (provider === current.provider && id === current.id) {
		matchedCurrent = current;
	} else if (currentPlain !== undefined && provider === currentPlain.provider && id === currentPlain.id) {
		matchedCurrent = currentPlain;
	}
	if (!matchedCurrent) return "none";
	if (level === matchedCurrent.thinkingLevel) return "exact";
	// `auto` fixes no effort, so as a key it applies at any effort, like a suffixless key.
	if (level === undefined || level === AUTO_THINKING) return "base";
	if (
		currentModel &&
		resolveThinkingLevelForModel(currentModel, level) ===
			resolveThinkingLevelForModel(currentModel, concreteThinkingLevel(matchedCurrent.thinkingLevel))
	) {
		return "normalized";
	}
	return "effort";
}

/**
 * Resolve the chain key for a concrete selector by specificity: exact model,
 * longest matching wildcard, hinted role, then matching role keys with
 * `default` preferred over other shared assignments, then default.
 */
export function resolveRetryFallbackChainKey(
	context: RetryFallbackResolutionContext,
	currentSelector: string,
	currentModel?: Model | null,
	roleHint?: string,
): string | undefined {
	const parsedConfigured = parseRetryFallbackSelector(currentSelector, context.modelLookup);
	const currentPlainSelector = currentModel
		? formatModelSelectorValue(formatModelString(currentModel), parsedConfigured?.thinkingLevel)
		: undefined;
	const parsedCurrent =
		parsedConfigured ??
		(currentPlainSelector ? parseRetryFallbackSelector(currentPlainSelector, context.modelLookup) : undefined);
	if (!parsedCurrent) {
		if (roleHint && Array.isArray(context.chains[roleHint])) return roleHint;
		return undefined;
	}
	const parsedPlainCurrent =
		currentPlainSelector && currentPlainSelector !== currentSelector
			? (parseRetryFallbackSelector(currentPlainSelector, context.modelLookup) ?? parsedCurrent)
			: undefined;

	// 1. Model-selector keys — most specific. Parsed exact effort beats
	//    model-normalized effort, which beats a suffixless (any-effort) key,
	//    regardless of object/YAML order. Efforts that remain distinct after
	//    normalization never match.
	let normalizedModelKey: string | undefined;
	let baseModelKey: string | undefined;
	for (const key in context.chains) {
		if (!isRetryFallbackModelKey(key) || isRetryFallbackWildcardKey(key)) continue;
		const kind = selectorMatchKind(
			getRetryFallbackPrimarySelector(context, key),
			parsedCurrent,
			parsedPlainCurrent,
			currentModel,
		);
		if (kind === "exact") return key;
		if (kind === "normalized") normalizedModelKey ??= key;
		if (kind === "base") baseModelKey ??= key;
	}
	if (normalizedModelKey) return normalizedModelKey;
	if (baseModelKey) return baseModelKey;

	// 2. Provider wildcards — an id-prefixed key (`openrouter/google/*`)
	//    beats the plain `provider/*` key for ids under its prefix.
	let wildcardMatch: string | undefined;
	let wildcardPrefixLength = -1;
	for (const key in context.chains) {
		if (!isRetryFallbackWildcardKey(key) || !Array.isArray(context.chains[key])) continue;
		const { provider, idPrefix } = parseRetryFallbackWildcard(key, provider =>
			context.modelLookup.hasProvider(provider),
		);
		if (provider !== parsedCurrent.provider) continue;
		if (idPrefix !== undefined && !parsedCurrent.id.startsWith(`${idPrefix}/`)) continue;
		const prefixLength = idPrefix?.length ?? 0;
		if (prefixLength > wildcardPrefixLength) {
			wildcardMatch = key;
			wildcardPrefixLength = prefixLength;
		}
	}
	if (wildcardMatch) return wildcardMatch;

	// 3. The hinted role, then role keys matched by their assigned model.
	// A shared assignment (default and vision both the same model) must not
	// let yaml insertion order steal the live role's chain. Prefer the hint,
	// then `default` when it also matches. A role assigned the live model at a
	// different explicit effort (spawn `effort`, `/thinking`) still owns it,
	// but only after every role whose effort matches. Model-kind roles (`web`,
	// `judge`, ...) never match by model: a shared model assignment does not
	// mean the chat session owns the kind role (kind chains may hold chat
	// models too), so it must not adopt that chain. They apply only through the
	// explicit role hint above.
	if (roleHint && Array.isArray(context.chains[roleHint])) return roleHint;
	let matchedRole: string | undefined;
	let effortRole: string | undefined;
	for (const key in context.chains) {
		if (isRetryFallbackModelKey(key) || isKindRole(key)) continue;
		const kind = selectorMatchKind(
			getRetryFallbackPrimarySelector(context, key),
			parsedCurrent,
			parsedPlainCurrent,
			currentModel,
		);
		if (kind === "none") continue;
		if (kind === "effort") {
			if (key === "default" || effortRole === undefined) effortRole = key;
			continue;
		}
		if (key === "default") return "default";
		matchedRole ??= key;
	}
	if (matchedRole) return matchedRole;
	if (effortRole) return effortRole;

	// 4. The default chain. Use it even when `default` has an explicit role
	//    primary that is a *different* model than the live one (#12421): a
	//    /model switch or a mid-chain hop onto Fable/Astra must still reach
	//    glm/grok/… instead of resolving no key and aborting on wait > maxDelayMs.
	const defaultChain = context.chains.default;
	if (Array.isArray(defaultChain) && defaultChain.length > 0) {
		return "default";
	}
	return undefined;
}

/**
 * Parse one configured chain entry. A `provider/*` entry keeps the failing
 * model's id and swaps the provider (google-antigravity/x → google/x); an
 * id-prefixed `provider/prefix/*` entry re-prefixes the failing model's
 * bare id instead (openrouter/google/* : google-antigravity/x →
 * openrouter/google/x). Ids the target provider lacks are skipped by the
 * candidate loop's registry lookup.
 */
export function parseRetryFallbackChainEntry(
	context: Pick<RetryFallbackResolutionContext, "modelLookup">,
	entry: string,
	current: RetryFallbackSelector | undefined,
): RetryFallbackSelector | undefined {
	if (!isRetryFallbackWildcardKey(entry)) return parseRetryFallbackSelector(entry, context.modelLookup);
	if (!current) return undefined;
	const { provider, idPrefix } = parseRetryFallbackWildcard(entry, candidate =>
		context.modelLookup.hasProvider(candidate),
	);
	const bareId = current.id.slice(current.id.lastIndexOf("/") + 1);
	let id: string;
	if (idPrefix !== undefined) {
		id = `${idPrefix}/${bareId}`;
	} else if (
		bareId !== current.id &&
		!context.modelLookup.find(provider, current.id) &&
		context.modelLookup.find(provider, bareId)
	) {
		// Aggregator → direct: the failing id carries a vendor prefix the
		// target provider does not use (openrouter/google/x → google-vertex/x).
		id = bareId;
	} else {
		id = current.id;
	}
	return { raw: `${provider}/${id}`, provider, id, thinkingLevel: undefined };
}

/**
 * A candidate of an effective fallback chain, with where it came from: `entry` is the `retry.fallbackChains` entry as
 * configured (`text`, a wildcard before its expansion into `selector`, and its 1-based `position` in the chain), and
 * undefined for the chain's primary: the key's own model, a role key's model (`modelRoles.<role>`), or the current
 * model.
 */
export interface RetryFallbackChainCandidate {
	selector: RetryFallbackSelector;
	entry: { text: string; position: number } | undefined;
}

/** Builds a fallback chain beginning with its effective primary selector. */
function getRetryFallbackEffectiveChain(
	context: RetryFallbackResolutionContext,
	chainKey: string,
	currentSelector: string,
	currentModel: Model | null | undefined,
	allowMissingPrimary: boolean,
): RetryFallbackChainCandidate[] {
	const parsedConfigured = parseRetryFallbackSelector(currentSelector, context.modelLookup);
	const parsedCurrent =
		parsedConfigured ??
		(currentModel
			? parseRetryFallbackSelector(
					formatModelSelectorValue(formatModelString(currentModel), undefined),
					context.modelLookup,
				)
			: undefined);
	const seen = new Set<string>();
	const chain: RetryFallbackChainCandidate[] = [];
	if (isRetryFallbackWildcardKey(chainKey)) {
		// A wildcard key has no fixed primary: the active model is the
		// primary, followed by the configured provider-level fallbacks.
		if (parsedCurrent) {
			chain.push({ selector: parsedCurrent, entry: undefined });
			seen.add(parsedCurrent.raw);
		}
	} else {
		const primarySelector = getRetryFallbackPrimarySelector(context, chainKey);
		if (primarySelector) {
			chain.push({ selector: primarySelector, entry: undefined });
			seen.add(primarySelector.raw);
		} else if ((chainKey === "default" || allowMissingPrimary) && parsedCurrent) {
			chain.push({ selector: parsedCurrent, entry: undefined });
			seen.add(parsedCurrent.raw);
		} else if (!allowMissingPrimary) {
			return [];
		}
	}
	let position = 0;
	for (const entry of context.chains[chainKey] ?? []) {
		position += 1;
		const parsed = parseRetryFallbackChainEntry(context, entry, parsedCurrent);
		if (!parsed || seen.has(parsed.raw)) continue;
		seen.add(parsed.raw);
		chain.push({ selector: parsed, entry: { text: entry, position } });
	}
	return chain;
}

/**
 * Return candidates after the current selector in an effective chain.
 * `wrapAround` additionally appends entries before the current selector,
 * without returning the current selector itself.
 */
export function findRetryFallbackCandidates(
	context: RetryFallbackResolutionContext,
	chainKey: string,
	currentSelector: string,
	currentModel?: Model | null,
	options?: { allowMissingPrimary?: boolean; wrapAround?: boolean },
): RetryFallbackSelector[] {
	return findRetryFallbackChainCandidates(context, chainKey, currentSelector, currentModel, options).map(
		candidate => candidate.selector,
	);
}

/** {@link findRetryFallbackCandidates}, with the configured entry each candidate came from. */
export function findRetryFallbackChainCandidates(
	context: RetryFallbackResolutionContext,
	chainKey: string,
	currentSelector: string,
	currentModel?: Model | null,
	options?: { allowMissingPrimary?: boolean; wrapAround?: boolean },
): RetryFallbackChainCandidate[] {
	const chain = getRetryFallbackEffectiveChain(
		context,
		chainKey,
		currentSelector,
		currentModel,
		options?.allowMissingPrimary === true,
	);
	const parsedConfigured = parseRetryFallbackSelector(currentSelector, context.modelLookup);
	const currentPlainSelector = currentModel
		? formatModelSelectorValue(formatModelString(currentModel), parsedConfigured?.thinkingLevel)
		: undefined;
	const parsedCurrent =
		parsedConfigured ??
		(currentPlainSelector ? parseRetryFallbackSelector(currentPlainSelector, context.modelLookup) : undefined);
	if (!parsedCurrent) return chain;
	if (chain.length <= 1) return [];
	const currentBaseSelector = formatRetryFallbackBaseSelector(parsedCurrent);
	const currentPlainBaseSelector =
		parsedCurrent && currentPlainSelector && currentPlainSelector !== currentSelector
			? formatRetryFallbackBaseSelector(parseRetryFallbackSelector(currentPlainSelector) ?? parsedCurrent)
			: undefined;
	const exactIndex = chain.findIndex(
		({ selector }) => selector.raw === currentSelector || selector.raw === currentPlainSelector,
	);
	if (exactIndex >= 0) {
		const candidatesAfter = chain.slice(exactIndex + 1);
		return options?.wrapAround ? [...candidatesAfter, ...chain.slice(0, exactIndex)] : candidatesAfter;
	}
	const baseIndex = currentBaseSelector
		? chain.findIndex(({ selector }) => {
				const selectorBase = formatRetryFallbackBaseSelector(selector);
				return selectorBase === currentBaseSelector || selectorBase === currentPlainBaseSelector;
			})
		: -1;
	if (baseIndex >= 0) {
		const candidatesAfter = chain.slice(baseIndex + 1);
		return options?.wrapAround ? [...candidatesAfter, ...chain.slice(0, baseIndex)] : candidatesAfter;
	}
	return chain;
}

/**
 * Where in a fallback chain a candidate came from, as configured: an entry of `retry.fallbackChains[key]` (its text,
 * its 1-based position, and the selector a wildcard expanded to), or the model of a role whose chain it heads. This
 * is raw configuration text, which can hold a secret (a URL, a key in a suffix the resolver discarded or in an
 * `@upstream` route); a message prints it only through {@link quotableFallbackChainSource}.
 */
export type FallbackChainProvenance =
	| { kind: "entry"; key: string; entry: string; position: number; expanded: string }
	| { kind: "role"; role: string; selector: string };

/**
 * The spelling a message may print for a configured `selector` that matched `model`, else undefined: only the
 * `provider/id` that is the matched model's own catalog id (`model.id` for another provider's flat id, else
 * `provider/id`), a thinking level the parser accepted, and an `@upstream` route with a credential-shaped route
 * redacted. A suffix the resolver discarded, a URL, or other text it did not match leaves the selector unprinted.
 */
function quotableSelector(selector: string, model: Model): string | undefined {
	const trimmed = selector.trim();
	const catalogIds = [model.id, formatModelString(model)];
	if (catalogIds.includes(trimmed)) return trimmed;
	const parsed = parseModelString(trimmed, MAX_THINKING_SUFFIX_OPTIONS);
	if (!parsed) return undefined;
	const named = `${parsed.provider}/${parsed.id}`;
	const routing = splitUpstreamRouting(named);
	const base = routing?.base ?? named;
	if (!catalogIds.includes(base)) return undefined;
	const route = routing ? `@${hasCredentialShape(routing.upstream) ? "[redacted]" : routing.upstream}` : "";
	return formatModelSelectorValue(`${base}${route}`, parsed.thinkingLevel);
}

/**
 * A chain key or role name a message may print, else undefined: `default` and the built-in roles, or a key whose text
 * the requested patterns (which the message prints already) hold: a role they name (`@role` or `role`), a model key
 * equal to one of them but for a thinking suffix, a wildcard key whose prefix one of them starts with. Any other role
 * name is configuration text.
 */
function quotableChainKey(key: string, requested: readonly string[]): string | undefined {
	if (key === "default" || MODEL_ROLE_IDS.some(role => role === key)) return key;
	const patterns = requested.flatMap(pattern => pattern.split(",").map(selector => selector.trim()));
	const bases = patterns.map(pattern => splitThinkingSuffix(pattern, -1, MAX_THINKING_SUFFIX_OPTIONS).base);
	if (isRetryFallbackWildcardKey(key)) {
		const prefix = key.slice(0, -1);
		return patterns.some(pattern => pattern.startsWith(prefix)) ? key : undefined;
	}
	if (isRetryFallbackModelKey(key)) {
		return bases.includes(splitThinkingSuffix(key, -1, MAX_THINKING_SUFFIX_OPTIONS).base) ? key : undefined;
	}
	return bases.some(base => base === key || base === `@${key}`) ? key : undefined;
}

/**
 * What a not-found message may print of `provenance` for a refused match on `model`, given the patterns the session
 * was given (`requested`, which the message prints already): an entry by its quotable spelling, else its position,
 * and its chain's key only when that is quotable; a role only when its name is, and its model only when that is.
 * A wildcard entry is spelled only when its expansion is quotable and starts with the wildcard's prefix.
 */
export function quotableFallbackChainSource(
	provenance: FallbackChainProvenance,
	model: Model,
	requested: readonly string[],
): FallbackChainSource {
	if (provenance.kind === "role") {
		return {
			kind: "role",
			role: quotableChainKey(provenance.role, requested),
			model: quotableSelector(provenance.selector, model),
		};
	}
	const key = quotableChainKey(provenance.key, requested);
	const entry = provenance.entry.trim();
	if (!isRetryFallbackWildcardKey(entry)) {
		const spelling = quotableSelector(entry, model);
		return { kind: "entry", key, spelling, expansion: undefined, position: provenance.position };
	}
	const expansion = quotableSelector(provenance.expanded, model);
	const spelled = expansion !== undefined && expansion.startsWith(entry.slice(0, -1));
	return {
		kind: "entry",
		key,
		spelling: spelled ? entry : undefined,
		expansion: spelled ? expansion : undefined,
		position: provenance.position,
	};
}

/** Outcome of {@link resolveUnavailableModelReplacement} when the requested model's own chain owns it. */
export type UnavailableModelReplacement =
	| {
			kind: "replaced";
			/** The requested model's own key: exact `provider/id`, else a `provider/*` or prefixed wildcard. */
			chainKey: string;
			model: Model;
			/**
			 * The candidate's own thinking level, else the requested selector's
			 * configured level, `auto` included (bare entries inherit it).
			 */
			thinkingLevel: ConfiguredThinkingLevel | undefined;
			/** The requested selector's configured level, restored if the requested model later serves again. */
			requestedThinkingLevel: ConfiguredThinkingLevel | undefined;
	  }
	| {
			kind: "refused";
			/** The requested model's own key: exact `provider/id`, else a `provider/*` or prefixed wildcard. */
			chainKey: string;
			/** Every candidate the chain named, none usable; empty for an empty chain. */
			tried: string[];
	  };

/**
 * Replace a requested model that cannot serve at startup — absent from the
 * catalog, or without working credentials — through its own
 * `retry.fallbackChains` entry: an exact `provider/id` key, else the most
 * specific `provider/*` or prefixed wildcard key. Wildcard entries in that
 * chain expand against the requested model, as they do for a runtime failure,
 * and `resolveCandidate` resolves each entry to a model the way runtime
 * recovery does (routes, fuzzy ids). The first candidate `isUsable` accepts
 * replaces it; candidates are tried in chain order and the walk stops there,
 * so a check that runs a credential lookup runs it only up to the chosen
 * entry. An empty chain, or one with no usable candidate, refuses it.
 * Role and `default` chains do not decide startup: `undefined` when no key of
 * the model's own owns it, so the caller keeps its own default.
 */
export async function resolveUnavailableModelReplacement(
	context: RetryFallbackResolutionContext,
	requested: { selector: string; model: Model | undefined },
	resolveCandidate: (selector: RetryFallbackSelector) => Model | undefined,
	isUsable: (candidate: Model, selector: RetryFallbackSelector) => Promise<boolean>,
): Promise<UnavailableModelReplacement | undefined> {
	const chainKey = resolveRetryFallbackChainKey(context, requested.selector, requested.model);
	if (chainKey === undefined || !isRetryFallbackModelKey(chainKey)) return undefined;
	const candidates = findRetryFallbackCandidates(context, chainKey, requested.selector, requested.model, {
		allowMissingPrimary: true,
	});
	// The configured level, not the concrete retry selector's: a bare entry
	// keeps a requested `auto`, as runtime fallback recovery does.
	const requestedThinkingLevel = parseSelectorModelString(
		requested.selector.trim(),
		context.modelLookup,
	)?.thinkingLevel;
	for (const candidate of candidates) {
		const model = resolveCandidate(candidate);
		if (!model) continue;
		if (requested.model && model.provider === requested.model.provider && model.id === requested.model.id) continue;
		if (!(await isUsable(model, candidate))) continue;
		return {
			kind: "replaced",
			chainKey,
			model,
			thinkingLevel: candidate.thinkingLevel ?? requestedThinkingLevel,
			requestedThinkingLevel,
		};
	}
	return { kind: "refused", chainKey, tried: candidates.map(candidate => candidate.raw) };
}
