import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Effort, Model } from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "../config/model-registry";
import { cfgModelRoles } from "../config/model-settings";
import { formatModelSelectorValue, MAX_THINKING_SUFFIX_OPTIONS, parseModelString } from "../config/model-selector";
import {
	disabledProviderIds,
	enabledProviderModels,
	type FallbackChainSource,
	formatModelString,
	formatModelStringWithRouting,
	getModelMatchPreferences,
	type ModelMatchPreferences,
	parseModelPattern,
	type RefusedMatch,
	resolveCliModel,
	type ResolveCliModelResult,
	refusedSwapOf,
	refusedSwapReason,
	registryProviderId,
	type SwapCredentials,
	swapsToUncredentialedProvider,
} from "../config/model-resolver";
import { setOwn, type Settings } from "../config/settings";
import type { ModelRoleLookup } from "../modes/view-model/overlays/model-browser";
import {
	AUTO_THINKING,
	clampThinkingLevelToCeiling,
	concreteThinkingLevel,
	resolveThinkingLevelForModel,
} from "../thinking/levels";
import { type ConfiguredThinkingLevel } from "../utils/render-utils";
import {
	bareRoleNameAlias,
	normalizeModelPatternList,
	resolveConfiguredModelPatterns,
	resolveModelRoleValue,
	resolveRoutedModelSelector,
	revisionSpellingKey,
} from "../config/model-resolver";
import { getRoleInfo, isKindRole } from "../config/model-roles";
import { MODEL_CANDIDATES_ENTRY_TYPE, type ModelFallbackOf, type SessionEntry } from "./session-entries";
import { cfgRetryFallbackChains, cfgRetryModelFallback, type RetrySettings } from "./settings";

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

/** The model a usage fallback stands in for, as the session's status shows it. */
export interface PreferredModel {
	/** `provider/id` of the model the session left, with routing and no thinking suffix. */
	selector: string;
	/** Whether the session returns to it by itself (the revert policy allows it). */
	returns: boolean;
	/** Earliest reported reset of its usage (epoch ms), when one was reported. */
	resetsAt: number | undefined;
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
	/**
	 * A model explicitly picked since (model selector, `/switch`, `agent://<id>/model`) that has
	 * not answered a turn yet. The fields above keep naming the model that served the last turn,
	 * so observers show the pick without crediting it with that model's work.
	 */
	picked?: PickedModel;
}

/** An explicit model pick awaiting its first turn; see {@link ServingModel.picked}. */
export interface PickedModel {
	/** Full selector including routing and thinking level. */
	selector: string;
	/** Provider/id including routing, with no added thinking suffix. */
	modelIdentity: string;
	/** Thinking level the session runs the pick at. */
	thinkingLevel?: ThinkingLevel;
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

/** Parses a configured retry fallback selector. */
export function parseRetryFallbackSelector(
	selector: string,
	modelLookup?: Pick<RetryFallbackModelLookup, "find">,
): RetryFallbackSelector | undefined {
	const trimmed = selector.trim();
	if (!trimmed) return undefined;
	const parsed = parseModelString(trimmed, {
		allowMaxSuffix: true,
		allowAutoAlias: true,
		isLiteralModelId: (provider, id) => modelLookup?.find(provider, id) !== undefined,
	});
	if (!parsed) return undefined;
	// Adopt the catalog id for a dotted revision spelling (`claude-sonnet-5.5` for
	// `claude-sonnet-5-5`): the lookup that validated the key accepts it, so the
	// key must match the live model too. Other lookup aliases (effort-tier
	// variants, wire-route ids) carry an effort the parsed level lacks, so they
	// keep their own id.
	const found = modelLookup?.find(parsed.provider, parsed.id);
	const id =
		found && found.id !== parsed.id && revisionSpellingKey(found.id) === revisionSpellingKey(parsed.id)
			? found.id
			: parsed.id;
	return {
		raw: trimmed,
		provider: parsed.provider,
		id,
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
		// Only an own chain counts: `chains.__proto__` and `chains.constructor` read inherited values.
		if (role !== "default" && !isKindRole(role) && (!Object.hasOwn(chains, role) || chains[role] === undefined)) {
			setOwn(chains, role, defaultChain);
		}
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

/**
 * The warning a session shows where it serves the chain of a selector that names no model it may start on: the same
 * text at startup (`sdk.ts`), on `/model` and `/switch`, and for a prewalk target. Why it did not start the selector:
 * `refused`, the other provider's copy it matched; `keyless`, the model it names, which has no credentials; `disabled`,
 * the provider every model of a role is on, which `disabledProviders` turns off, with the chain entry that serves
 * (`via`), so the switch is never silent; else it matched nothing (a role whose models the catalog lacks).
 */
export function chainServedNotice(
	selector: string,
	why:
		| { refused: RefusedMatch }
		| { keyless: Model }
		| { disabled: string; via: FallbackChainSource | undefined }
		| undefined,
): string {
	if (why !== undefined && "disabled" in why) {
		const { disabled, via } = why;
		const entry =
			via?.kind === "entry"
				? ` "${via.entry}"${via.expanded === via.entry ? "" : ` (${via.expanded})`} of "${via.key}"`
				: "";
		return `Model "${selector}" not started (provider "${disabled}" is disabled; remove "${disabled}" from disabledProviders to use it); served by its retry.fallbackChains entry${entry}`;
	}
	const reason =
		why === undefined
			? "not found"
			: "refused" in why
				? `not started: ${refusedSwapReason(why.refused)}`
				: `not started (${formatModelString(why.keyless)} has no credentials)`;
	return `Model "${selector}" ${reason}; served by its retry.fallbackChains entry`;
}

/**
 * What {@link resolveTypedModelSelector} made of a selector a person typed: `resolveCliModel`'s result, with
 * `fallbackOf` where the chain of that selector served: its `notice` is the text to show, and the caller records it
 * with the model it selects (`ModelChangeEntry.fallbackOf`), so the session serves the model as that selector's
 * fallback.
 */
export type TypedModelSelectorResolution = ResolveCliModelResult & { fallbackOf?: ModelFallbackOf };

/**
 * What {@link resolveUnservedSelectorChain} reads of a model registry. A registry without `getProviderId` names a
 * refused swap's provider from its models ({@link registryProviderId}).
 */
export type UnservedChainRegistry = Pick<
	ModelRegistry,
	"getAll" | "getAvailable" | "find" | "hasProvider" | "hasConfiguredAuth" | "hasConfiguredProviderNameAuth"
> &
	Partial<Pick<ModelRegistry, "getProviderId">>;

/**
 * The credential questions a provider swap is judged by ({@link SwapCredentials}), asked of `modelRegistry`: the
 * matched model's own provider, and the provider name the selector typed, in any case; and the id it holds for that
 * name, which a refused swap names ({@link registryProviderId}).
 */
export function registrySwapCredentials(
	modelRegistry: Pick<ModelRegistry, "hasConfiguredAuth" | "hasConfiguredProviderNameAuth"> &
		Partial<Pick<ModelRegistry, "getProviderId" | "getAll" | "getAvailable">>,
): SwapCredentials {
	return {
		model: model => modelRegistry.hasConfiguredAuth(model),
		name: name => modelRegistry.hasConfiguredProviderNameAuth(name),
		provider: name => registryProviderId(modelRegistry, name),
	};
}

/**
 * The match a session refuses to start `selector` on: its match among `models` (the enabled catalog), where that is
 * another provider's copy without credentials ({@link swapsToUncredentialedProvider}), with the provider `selector`
 * names as the registry holds it ({@link refusedSwapOf}). Startup (`sdk.ts`, `main.ts`)
 * and a typed selector ({@link resolveTypedModelSelector}) all ask this one question, so a selector is refused, and its
 * chain read, the same way on every path, whether or not the provider it names lists other models. A valid
 * `:<level>` suffix matches as the selector it qualifies; an invalid one matches nothing, as for `--model`
 * (`resolveCliModel`).
 */
export function refusedSwapMatch(
	selector: string,
	models: Model[],
	preferences: ModelMatchPreferences | undefined,
	credentials: SwapCredentials,
): RefusedMatch | undefined {
	const match = parseModelPattern(selector, models, preferences, {
		allowInvalidThinkingSelectorFallback: false,
	}).model;
	return match && swapsToUncredentialedProvider(selector, match, credentials)
		? refusedSwapOf(selector, match, credentials)
		: undefined;
}

/** The arguments a typed selector resolves with ({@link resolveTypedModelSelector}). */
type TypedSelectorArgs = {
	selector: string;
	settings: Settings;
	modelRegistry: ModelRegistry;
	availableModels?: Model[];
	preferences?: ModelMatchPreferences;
	/** What a role names, where that is not what `settings` holds now ({@link servedByChain}). */
	roleLookup?: ModelRoleLookup;
};

/**
 * Resolves a selector a person typed at a live session: `/model`, `/switch`, `--plan-yolo-into`, a prewalk target.
 * Role aliases, the session's `--models` scope and match preferences apply as for `--model` ({@link resolveCliModel}).
 * Where the selector names no model the session may start on, its chain serves instead
 * ({@link resolveUnservedSelectorChain}), with the notice startup shows: refusing there would skip the fallback chain
 * of the model the person asked for. Only an empty or exhausted chain refuses. A role every model of which is on a
 * disabled provider serves its chain too, as at startup, with the notice naming the provider and the entry; with no
 * chain entry that can serve it keeps its refusal, and so does any other selector that names a disabled provider. A
 * comma list is read as a whole, as before a disabled role's chain could serve: a model with credentials that the whole
 * text matches, as `--model` matches it (an id with a comma, or a match on part of an id), serves first; otherwise,
 * where every entry is on a disabled provider, the first role whose chain can serve does
 * ({@link resolveListDisabledRoleChain}). A launch prewalk target resolves through
 * {@link resolvePrewalkSelector}, with `roleLookup`, the roles as the launch read them, so the two paths decide a role
 * the same way.
 */
export function resolveTypedModelSelector(args: TypedSelectorArgs): TypedModelSelectorResolution {
	const entries = normalizeModelPatternList(args.selector);
	if (entries.length <= 1) return resolveTypedEntry(args, true);
	const whole = resolveTypedEntry(args, false);
	if (namesKeyedModel(whole, args.modelRegistry)) return whole;
	return servedDisabledRoleChain(args, entries) ?? whole;
}

/**
 * Resolves a prewalk target (`--prewalk-into`, `prewalk.into`, `prewalk.autoTarget`, `/prewalk`), which may be a
 * comma-separated list (`a,b`), entry by entry, in order: the first entry that names a model with credentials arms;
 * where none does, the first entry whose own chain serves (a refused copy, a model without credentials) arms that
 * chain's entry; where none does and every entry is on a disabled provider, the first role whose chain can serve does
 * ({@link resolveListDisabledRoleChain}), with its notice. With none of these, the first entry's resolution stands,
 * with its refusal. This is the order a role whose value is the same list resolves in (`resolveCliModel` prefers a
 * model with credentials among all the role's patterns before its chain). An entry that is a bare role name
 * (`default`) is that role (`@default`), as a launch has always read a bare `default`: before a model whose id is the
 * same word (`cursor/default`). A launch target and a typed one both resolve here, so the two agree on a list as they
 * do on one selector.
 */
export function resolvePrewalkSelector(args: TypedSelectorArgs): TypedModelSelectorResolution {
	const roles = args.roleLookup ?? args.settings;
	const entries = normalizeModelPatternList(args.selector).map(entry => bareRoleNameAlias(entry, roles) ?? entry);
	if (entries.length <= 1) return resolveTypedEntry({ ...args, selector: entries[0] ?? args.selector }, true);
	const resolutions = entries.map(entry => resolveTypedEntry({ ...args, selector: entry }, false));
	return (
		resolutions.find(resolved => namesKeyedModel(resolved, args.modelRegistry)) ??
		resolutions.find(resolved => resolved.model && resolved.fallbackOf) ??
		servedDisabledRoleChain(args, entries) ??
		resolutions[0]
	);
}

/** `resolved` names a model with credentials, as the selector itself, not a chain's fallback. */
function namesKeyedModel(resolved: TypedModelSelectorResolution, modelRegistry: ModelRegistry): boolean {
	return resolved.model !== undefined && !resolved.fallbackOf && modelRegistry.hasConfiguredAuth(resolved.model);
}

/** The list's disabled role's chain ({@link resolveListDisabledRoleChain}) serving it, as a typed resolution. */
function servedDisabledRoleChain(
	args: TypedSelectorArgs,
	entries: readonly string[],
): TypedModelSelectorResolution | undefined {
	const { settings, modelRegistry, roleLookup } = args;
	const preferences = args.preferences ?? getModelMatchPreferences(settings);
	const listChain = resolveListDisabledRoleChain({
		selector: entries,
		settings,
		modelRegistry,
		availableModels: args.availableModels,
		preferences,
		roleLookup,
	});
	if (!listChain) return undefined;
	const { resolved, chain, selector, role } = listChain;
	const served = servedByChain(chain, { selector, role, settings, roleLookup });
	return served ? { ...resolved, ...served, error: undefined, disabledProvider: undefined } : undefined;
}

/**
 * One selector, as {@link resolveTypedModelSelector} reads it; a role on a disabled provider serves its chain only
 * with `serveDisabledRole`: a list leaves that to its own decision ({@link resolveListDisabledRoleChain}).
 */
function resolveTypedEntry(args: TypedSelectorArgs, serveDisabledRole: boolean): TypedModelSelectorResolution {
	const { selector, settings, modelRegistry, availableModels, roleLookup } = args;
	const preferences = args.preferences ?? getModelMatchPreferences(settings);
	const resolved = resolveCliModel({
		cliModel: selector,
		modelRegistry,
		availableModels,
		settings,
		roleLookup,
		preferences,
	});
	const role =
		resolved.configuredRole !== undefined
			? { name: resolved.configuredRole, patterns: resolved.configuredPatterns ?? [] }
			: undefined;
	if (resolved.disabledProvider !== undefined) {
		return (serveDisabledRole && servedDisabledRoleChain(args, [selector])) || resolved;
	}
	// A model with credentials serves; one without them is no model the session may start on, so its chain serves,
	// and with no usable entry the caller's "No API key" stands.
	const keyless = resolved.model && !modelRegistry.hasConfiguredAuth(resolved.model) ? resolved.model : undefined;
	if (resolved.model && !keyless) return resolved;
	const chain = resolveUnservedSelectorChain({
		selector: selector.trim(),
		role,
		keyless,
		settings,
		modelRegistry,
		preferences,
		roleLookup,
	});
	const served = chain && servedByChain(chain, { selector, role, keyless, settings, roleLookup });
	return served ? { ...resolved, ...served, error: undefined } : resolved;
}

/**
 * The model `chain`, the chain of a selector that names no model the session may start on, serves it by: its first
 * usable entry, with its thinking level and `fallbackOf` (the selector, the chain's key, and the notice naming
 * `selector` as typed, and why it did not start: the disabled provider and the entry that serves, the refused copy,
 * or `keyless`). Undefined where no entry can serve: the caller's refusal stands. `roleLookup` answers what a role
 * names where that is not what `settings` holds now (a launch's `default`, which `--model` rewrote);
 * `fallbackOf.selector`, what the session asks for again before each prompt, is then the role's patterns as that
 * lookup expands them (`role.patterns`), where the settings now expand the selector to others, also through a nested
 * role (`review = @default`) or an inherited one (an unset `smol`): the session returns to the model the person meant,
 * not to `--model`'s.
 */
function servedByChain(
	chain: UnservedSelectorChain,
	args: {
		selector: string;
		role: { name: string; patterns: readonly string[] } | undefined;
		keyless?: Model;
		settings: Settings;
		roleLookup?: ModelRoleLookup;
	},
): { model: Model; thinkingLevel: ConfiguredThinkingLevel | undefined; fallbackOf: ModelFallbackOf } | undefined {
	const { role, keyless, settings, roleLookup } = args;
	const trimmed = args.selector.trim();
	const served = chain.entries[0];
	if (!served) return undefined;
	const live = role && roleLookup ? resolveConfiguredModelPatterns([trimmed], settings) : undefined;
	const meant = role && live && role.patterns.join(",") !== live.join(",") ? role.patterns.join(",") : undefined;
	return {
		model: served.model,
		thinkingLevel: served.thinkingLevel,
		fallbackOf: {
			selector: meant ?? trimmed,
			chainKey: chain.chainKey,
			notice: chainServedNotice(
				trimmed,
				chain.disabled !== undefined
					? { disabled: chain.disabled, via: served.via }
					: chain.refused
						? { refused: chain.refused }
						: keyless
							? { keyless }
							: undefined,
			),
		},
	};
}

/**
 * The context a selector the session cannot start on reads its chain in: the configured chains as written, the
 * settings' roles, and `modelRegistry` for the models an entry names. Startup (`sdk.ts`) reads a spawn's model the
 * catalog does not hold in it, and {@link resolveUnservedSelectorChain} a match refused as another provider's copy,
 * so both resolve the same key for the same selector.
 */
export function absentModelChainContext(
	settings: Settings,
	modelRegistry: RetryFallbackModelLookup,
): RetryFallbackResolutionContext {
	return {
		chains: cfgRetryFallbackChains.get(settings),
		getModelRole: role => settings.getModelRole(role),
		modelLookup: modelRegistry,
	};
}

/**
 * The context a role alias whose models cannot serve reads its role's chain in: the configured chains with the
 * default chain applied to the settings' roles and to `role`, as startup (`sdk.ts`) and
 * {@link resolveUnservedSelectorChain} both read it. `roleLookup`, where given, answers what a role names in place of
 * `settings` (a launch's `default` before `--model` rewrote it).
 */
export function roleChainContext(
	settings: Settings,
	modelRegistry: RetryFallbackModelLookup,
	role: string,
	roleLookup: ModelRoleLookup = settings,
): RetryFallbackResolutionContext {
	return {
		chains: expandDefaultRetryFallbackChains(cfgRetryFallbackChains.get(settings), [
			...Object.keys(settings.getModelRoles()),
			role,
		]),
		getModelRole: name => roleLookup.getModelRole(name),
		modelLookup: modelRegistry,
	};
}

/** The chain {@link resolveUnservedSelectorChain} serves a selector from, and its entries that can serve. */
export interface UnservedSelectorChain {
	/** The chain's key: the selector's own `retry.fallbackChains` key, or the role's. */
	chainKey: string;
	/** The other provider's copy the selector, or a model of its role, matched and the session refused. */
	refused: RefusedMatch | undefined;
	/** The disabled provider every model of the role is on, where `resolveCliModel` refused the role for it. */
	disabled?: string;
	/** An enabled entry before the first usable entry is not in the current catalog. */
	hasUnresolvedEntry: boolean;
	/** The key the chain's entries are written under, and every entry walked, as written, usable or not. */
	tried: { key: string; entries: string[] };
	/**
	 * The chain's entries that can serve, in order: each names a model with credentials, on a provider the settings do
	 * not disable, that is no other provider's copy without credentials; with its own thinking level, else the
	 * selector's, and the `retry.fallbackChains` entry that names it (`via`, undefined for the chain's primary).
	 */
	entries: Array<{ model: Model; thinkingLevel: ConfiguredThinkingLevel | undefined; via?: FallbackChainSource }>;
}

/**
 * The chain a session serves in place of a selector that names no model it may start on, as startup reads it
 * (`sdk.ts`): for a role alias (`role`, the role and its models), the role's chain, whose primary is the role's first
 * model; for any other selector, where its match among the enabled models is another provider's copy without
 * credentials ({@link refusedSwapMatch}), or where it names a model without credentials (`keyless`), the selector's
 * own chain, by the key runtime fallback resolves from the selector, never from a refused copy, whose provider is
 * another. Undefined where `retry.modelFallback` is off, where a direct selector is neither refused nor keyless (a
 * model the catalog lacks has no chain here), or where there is no chain. A chain with no entry that serves has empty
 * `entries`: the caller then refuses as before.
 */
export function resolveUnservedSelectorChain(args: {
	selector: string;
	role: { name: string; patterns: readonly string[] } | undefined;
	/** The model the selector names, where it has no credentials. */
	keyless?: Model;
	/**
	 * The disabled provider `resolveCliModel` refused `role` for, every model of which is on a disabled provider: the
	 * role's first model, on that provider, keys the role's chain as it does when the provider is on, so a key for that
	 * model (`provider/id`, `provider/*`) applies however the role spells it.
	 */
	disabled?: string;
	settings: Settings;
	modelRegistry: UnservedChainRegistry;
	preferences?: ModelMatchPreferences;
	/** What a role names, where that is not what `settings` holds now ({@link roleChainContext}). */
	roleLookup?: ModelRoleLookup;
}): UnservedSelectorChain | undefined {
	const { selector, role, keyless, disabled, settings, modelRegistry, preferences, roleLookup } = args;
	if (!cfgRetryModelFallback.get(settings)) return undefined;
	const { catalog, parse, credentials, usable } = unservedEntryFilter(settings, modelRegistry, preferences);
	let context: RetryFallbackResolutionContext;
	let primary: string;
	let primaryModel: Model | undefined;
	let primaryThinkingLevel: ConfiguredThinkingLevel | undefined;
	let refused: RefusedMatch | undefined;
	let chainKey: string | undefined;
	if (role) {
		const [first] = role.patterns;
		if (first === undefined) return undefined;
		context = roleChainContext(settings, modelRegistry, role.name, roleLookup);
		primary = first;
		let parsedPrimary = parse(first);
		if (!parsedPrimary.model && disabled !== undefined) {
			const off = disabledProviderIds(settings);
			parsedPrimary = parseModelPattern(
				first,
				modelRegistry.getAll().filter(model => off.has(model.provider)),
				preferences,
			);
		}
		primaryModel = parsedPrimary.model;
		if (parsedPrimary.explicitThinkingLevel) primaryThinkingLevel = parsedPrimary.thinkingLevel;
		chainKey = resolveRetryFallbackChainKey(context, first, primaryModel, role.name);
		for (const pattern of role.patterns) {
			refused = refusedSwapMatch(pattern, catalog, preferences, credentials);
			if (refused) break;
		}
	} else {
		refused = keyless ? undefined : refusedSwapMatch(selector, catalog, preferences, credentials);
		if (!refused && !keyless) return undefined;
		context = absentModelChainContext(settings, modelRegistry);
		primary = selector;
		primaryModel = keyless;
		chainKey = resolveRetryFallbackChainKey(context, selector, keyless, "default");
	}
	if (!chainKey) return undefined;
	const level =
		parseModelString(primary, {
			allowMaxSuffix: true,
			allowAutoAlias: true,
			isLiteralModelId: (provider, id) => modelRegistry.find(provider, id) !== undefined,
		})?.thinkingLevel ?? primaryThinkingLevel;
	// An entry is named under the key it is written under: `default` for a role that takes the default chain.
	const key = configuredRetryFallbackChainKey(cfgRetryFallbackChains.get(settings), chainKey);
	const entries: UnservedSelectorChain["entries"] = [];
	const tried: string[] = [];
	let hasUnresolvedEntry = false;
	const disabledProviders = disabledProviderIds(settings);
	for (const { selector: candidate, entry } of findRetryFallbackChainCandidates(
		context,
		chainKey,
		primary,
		primaryModel,
		{ allowMissingPrimary: true },
	)) {
		if (entry !== undefined) tried.push(entry);
		const resolved = usable(candidate.raw);
		if (!resolved) {
			if (
				entries.length === 0 &&
				!disabledProviders.has(candidate.provider) &&
				!modelRegistry.find(candidate.provider, candidate.id)
			) {
				hasUnresolvedEntry = true;
			}
			continue;
		}
		entries.push({
			model: resolved.model,
			thinkingLevel: resolved.explicitThinkingLevel ? resolved.thinkingLevel : level,
			via: entry === undefined ? undefined : { kind: "entry", key, entry, expanded: candidate.raw },
		});
	}
	return { chainKey, refused, disabled, hasUnresolvedEntry, tried: { key, entries: tried }, entries };
}

/**
 * The chain a role serves where `resolveCliModel` refused it because every model it names is on a disabled provider
 * (`resolved.disabledProvider`, with the role kept in `configuredRole` and `configuredPatterns`): the role's chain, by
 * the key a role whose models cannot serve reads ({@link resolveUnservedSelectorChain}), with its entries that can
 * serve. A provider the user switched off is the clearest case of a model that is not available, which is what a
 * chain is for, and nothing is sent to that provider. Every path that resolves a selector reads it through
 * {@link resolveListDisabledRoleChain}, which applies it only where every entry of a list is disabled. Sessions name the
 * provider and the entry that serves ({@link chainServedNotice}). An unresolved entry also returns the chain so launch
 * can defer until extension registration. Undefined for a refusal that names no role (a direct pin keeps its
 * refusal), and for a role with no chain or no usable or unresolved entry: the refusal stands.
 */
export function resolveDisabledRoleChain(args: {
	selector: string;
	resolved: ResolveCliModelResult;
	settings: Settings;
	modelRegistry: UnservedChainRegistry;
	preferences?: ModelMatchPreferences;
	/** What a role names, where that is not what `settings` holds now ({@link roleChainContext}). */
	roleLookup?: ModelRoleLookup;
}): (UnservedSelectorChain & { disabled: string }) | undefined {
	const { resolved } = args;
	const disabled = resolved.disabledProvider;
	if (disabled === undefined || resolved.configuredRole === undefined) return undefined;
	const chain = resolveUnservedSelectorChain({
		selector: args.selector.trim(),
		role: { name: resolved.configuredRole, patterns: resolved.configuredPatterns ?? [] },
		disabled,
		settings: args.settings,
		modelRegistry: args.modelRegistry,
		preferences: args.preferences,
		roleLookup: args.roleLookup,
	});
	return chain && (chain.entries.length > 0 || chain.hasUnresolvedEntry) ? { ...chain, disabled } : undefined;
}

/** The disabled role whose chain {@link resolveListDisabledRoleChain} serves a selector list by. */
export interface ListDisabledRoleChain {
	/** The list's entry that is that role (`@review`): the notice names it, and the session asks for it again. */
	selector: string;
	/** The role and its models. */
	role: { name: string; patterns: string[] };
	/** `resolveCliModel`'s refusal of that entry. */
	resolved: ResolveCliModelResult;
	chain: UnservedSelectorChain & { disabled: string };
}

/** The selector list {@link resolveListDisabledRoleChain} and {@link everyEntryOnDisabledProvider} read. */
type SelectorListArgs = {
	selector: string | readonly string[];
	settings: Settings;
	modelRegistry: UnservedChainRegistry;
	availableModels?: Model[];
	preferences?: ModelMatchPreferences;
	/** What a role names, where that is not what `settings` holds now ({@link roleChainContext}). */
	roleLookup?: ModelRoleLookup;
};

/** Each entry of a selector list, with `resolveCliModel`'s reading of it. */
function resolveListEntries(args: SelectorListArgs): Array<{ entry: string; resolved: ResolveCliModelResult }> {
	const { settings, modelRegistry, availableModels, preferences, roleLookup } = args;
	return normalizeModelPatternList(typeof args.selector === "string" ? args.selector : [...args.selector]).map(
		entry => ({
			entry,
			resolved: resolveCliModel({
				cliModel: entry,
				modelRegistry,
				availableModels,
				settings,
				roleLookup,
				preferences,
			}),
		}),
	);
}

/**
 * Whether every entry of a selector list is on a disabled provider: `resolveCliModel` refuses each one for it. An
 * entry that is not (one with credentials, one without, one the catalog lacks) leaves the list as it resolved before
 * a disabled role's chain could serve, except that a disabled role's alias is never read as a model.
 */
export function everyEntryOnDisabledProvider(args: SelectorListArgs): boolean {
	const entries = resolveListEntries(args);
	return entries.length > 0 && entries.every(({ resolved }) => resolved.disabledProvider !== undefined);
}

/**
 * How a selector list (`a,b`, or a spawn's entries) is served where an entry is a role every model of which is on a
 * disabled provider: the one decision launch (`main.ts`), deferred selection and so a task spawn (`sdk.ts`), the stdio
 * gateway (`selectorCandidates`), a typed selector and a prewalk target ({@link resolveTypedModelSelector}) share.
 * A role serves its chain ({@link resolveDisabledRoleChain}) only where every model it names is unavailable, so it
 * applies only where every entry of the list is on a disabled provider ({@link everyEntryOnDisabledProvider}): then
 * the first role, in list order, whose chain
 * can serve, or may once an extension registers an entry, serves. Undefined where an entry is not on a disabled
 * provider (the list resolves as it did before, with or without that entry's credentials), or where no role's chain
 * can serve (the refusal stands). A single selector is a list of one.
 */
export function resolveListDisabledRoleChain(args: SelectorListArgs): ListDisabledRoleChain | undefined {
	const { settings, modelRegistry, preferences, roleLookup } = args;
	if (!everyEntryOnDisabledProvider(args)) return undefined;
	for (const { entry, resolved } of resolveListEntries(args)) {
		if (resolved.configuredRole === undefined) continue;
		const chain = resolveDisabledRoleChain({
			selector: entry,
			resolved,
			settings,
			modelRegistry,
			preferences,
			roleLookup,
		});
		if (chain) {
			const role = { name: resolved.configuredRole, patterns: resolved.configuredPatterns ?? [] };
			return { selector: entry, role, resolved, chain };
		}
	}
	return undefined;
}

/**
 * The refusal of `selector`, a role every model of which is on a disabled provider, once no entry of its chain could
 * serve: `resolved.error`, then the chain that was tried and its entries, so a refusal reached after a launch deferred
 * the role says why the chain did not serve it. A role with no chain, or an empty one, and a selector that names no
 * role keep the plain refusal.
 */
export function disabledRoleRefusal(args: {
	selector: string;
	resolved: ResolveCliModelResult;
	settings: Settings;
	modelRegistry: UnservedChainRegistry;
	preferences?: ModelMatchPreferences;
}): string {
	const { resolved } = args;
	const refusal = resolved.error ?? `Provider "${resolved.disabledProvider}" is disabled.`;
	if (resolved.configuredRole === undefined || resolved.disabledProvider === undefined) return refusal;
	const chain = resolveUnservedSelectorChain({
		selector: args.selector.trim(),
		role: { name: resolved.configuredRole, patterns: resolved.configuredPatterns ?? [] },
		disabled: resolved.disabledProvider,
		settings: args.settings,
		modelRegistry: args.modelRegistry,
		preferences: args.preferences,
	});
	if (!chain || chain.tried.entries.length === 0) return refusal;
	const tried = chain.tried.entries.map(entry => `"${entry}"`).join(", ");
	return `${refusal} retry.fallbackChains["${chain.tried.key}"] was tried, and none of its entries resolved to a model with credentials on an enabled provider: ${tried}.`;
}

/**
 * The entries of a selector's chain after the one serving it (`served`), that can serve, in order: while a session
 * serves a selector's fallback (`ModelChangeEntry.fallbackOf`), a failure of that entry moves on to these, as it
 * does when startup served the chain. `fallbackOf.chainKey` names the chain: a role's, read as a typed role alias
 * reads it ({@link roleChainContext}), else the selector's own ({@link absentModelChainContext}). The filter is
 * {@link resolveUnservedSelectorChain}'s; each entry keeps the spelling and the thinking level the chain gives it.
 */
export function selectorChainContinuation(args: {
	fallbackOf: ModelFallbackOf;
	served: Model;
	settings: Settings;
	modelRegistry: UnservedChainRegistry;
	preferences?: ModelMatchPreferences;
}): Array<{ model: Model; candidate: RetryFallbackSelector }> {
	const { fallbackOf, served, settings, modelRegistry, preferences } = args;
	if (!cfgRetryModelFallback.get(settings)) return [];
	const { usable } = unservedEntryFilter(settings, modelRegistry, preferences);
	const context =
		settings.getModelRole(fallbackOf.chainKey) !== undefined
			? roleChainContext(settings, modelRegistry, fallbackOf.chainKey)
			: absentModelChainContext(settings, modelRegistry);
	const continuation: Array<{ model: Model; candidate: RetryFallbackSelector }> = [];
	for (const candidate of findRetryFallbackCandidates(
		context,
		fallbackOf.chainKey,
		formatModelString(served),
		served,
		{
			allowMissingPrimary: true,
		},
	)) {
		const resolved = usable(candidate.raw);
		if (resolved) continuation.push({ model: resolved.model, candidate });
	}
	return continuation;
}

/**
 * How startup and a typed selector judge a chain entry ({@link resolveUnservedSelectorChain}): matched among the
 * enabled providers' models with credentials first, then among every enabled model (`sdk.ts`,
 * `enabledProviderModels`); usable when it names a model with credentials that is no other provider's copy without
 * credentials.
 */
function unservedEntryFilter(
	settings: Settings,
	modelRegistry: UnservedChainRegistry,
	preferences: ModelMatchPreferences | undefined,
) {
	const disabled = disabledProviderIds(settings);
	const catalog = enabledProviderModels(modelRegistry.getAll(), disabled);
	const keyed = enabledProviderModels(modelRegistry.getAvailable(), disabled);
	const parse = (pattern: string) => {
		const found = parseModelPattern(pattern, keyed, preferences);
		return found.model ? found : parseModelPattern(pattern, catalog, preferences);
	};
	const credentials = registrySwapCredentials(modelRegistry);
	const usable = (raw: string) => {
		const resolved = parse(raw);
		return resolved.model &&
			!swapsToUncredentialedProvider(raw, resolved.model, credentials) &&
			modelRegistry.hasConfiguredAuth(resolved.model)
			? { ...resolved, model: resolved.model }
			: undefined;
	};
	return { catalog, parse, credentials, usable };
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
		if (selector) setOwn(modelRoles, key, selector);
	}
	setOwn(modelRoles, role, primary);
	cfgModelRoles.override(settings, modelRoles);
	const fallbackChains: RetryFallbackChains = { [role]: chain };
	const existingChains = cfgRetryFallbackChains.get(settings);
	for (const key in existingChains) {
		if (key !== role) setOwn(fallbackChains, key, existingChains[key]);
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
					!resolveRoutedModelSelector(modelRegistry, parsedKey.raw) &&
					!isDiscoveryPending(parsedKey.provider) &&
					!(
						!modelRegistry.hasProvider(parsedKey.provider) &&
						Array.isArray(chain) &&
						chain.length > 0 &&
						chain.every(
							selector =>
								typeof selector === "string" &&
								resolveRoutedModelSelector(modelRegistry, selector) !== undefined,
						)
					)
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
			if (!resolveRoutedModelSelector(modelRegistry, parsed.raw) && !isDiscoveryPending(parsed.provider)) {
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
 * model's id and swaps the provider (openrouter/x → google/x); an
 * id-prefixed `provider/prefix/*` entry re-prefixes the failing model's
 * bare id instead (openrouter/google/* : google-vertex/x →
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
 * configured (a wildcard before its expansion into `selector`), and undefined for the chain's primary: the key's own
 * model, a role key's model (`modelRoles.<role>`), or the current model.
 */
export interface RetryFallbackChainCandidate {
	selector: RetryFallbackSelector;
	entry: string | undefined;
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
	// Keyed by catalog identity, so a respelled entry for a model already in the chain is dropped.
	const seen = new Set<string>();
	const identity = (selector: RetryFallbackSelector) =>
		`${formatRetryFallbackBaseSelector(selector)}:${selector.thinkingLevel ?? ""}`;
	const chain: RetryFallbackChainCandidate[] = [];
	if (isRetryFallbackWildcardKey(chainKey)) {
		// A wildcard key has no fixed primary: the active model is the
		// primary, followed by the configured provider-level fallbacks.
		if (parsedCurrent) {
			chain.push({ selector: parsedCurrent, entry: undefined });
			seen.add(identity(parsedCurrent));
		}
	} else {
		const primarySelector = getRetryFallbackPrimarySelector(context, chainKey);
		if (primarySelector) {
			chain.push({ selector: primarySelector, entry: undefined });
			seen.add(identity(primarySelector));
		} else if ((chainKey === "default" || allowMissingPrimary) && parsedCurrent) {
			chain.push({ selector: parsedCurrent, entry: undefined });
			seen.add(identity(parsedCurrent));
		} else if (!allowMissingPrimary) {
			return [];
		}
	}
	for (const entry of context.chains[chainKey] ?? []) {
		const parsed = parseRetryFallbackChainEntry(context, entry, parsedCurrent);
		if (!parsed || seen.has(identity(parsed))) continue;
		seen.add(identity(parsed));
		chain.push({ selector: parsed, entry });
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
	const requestedThinkingLevel = parseRetryFallbackSelector(requested.selector, context.modelLookup)?.thinkingLevel;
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
