import type { ModelRegistry } from "../config/model-registry";
import {
	bareRoleNameAlias,
	disabledProviderIds,
	expandRoleAlias,
	type ModelMatchPreferences,
	normalizeModelPatternList,
	type ResolveCliModelResult,
	resolveCliModel,
} from "../config/model-resolver";
import { parseModelString } from "../config/model-selector";
import type { Settings } from "../config/settings";
import type { ModelRoleLookup } from "../modes/view-model/overlays/model-browser";
import type { PlanYolo, Prewalk } from "./agent-session";
import {
	everyEntryOnDisabledProvider,
	resolvePrewalkSelector,
	resolveTypedModelSelector,
	resolveUnservedSelectorChain,
	type TypedModelSelectorResolution,
} from "./retry-fallback-chains";

/**
 * Resolve prewalk with the same ordering before and after extension registration. The patterns are walked for
 * discovery only (a provider-qualified pattern the catalog lacks refreshes its provider, or defers the target until
 * extensions load); the target itself is then decided by the resolution a typed `/prewalk` target gets
 * ({@link resolvePrewalkSelector}: a list entry by entry, each as `resolveTypedModelSelector` decides it), so the two
 * paths agree on every target: a model with credentials arms; a refused copy, a model without credentials or a role
 * whose models cannot serve arms its chain's first usable entry, with its notice as the first warning; otherwise
 * prewalk is disabled with the typed path's reason. `roleLookup` is the roles as the launch read them, not as the
 * settings `--model` rewrote name them: every role the target reaches, through nested aliases (`review = @default`)
 * and inheritance (an unset `smol` reads `default`), is read from it.
 */
export async function resolvePrewalkTarget(
	patterns: readonly string[],
	target: string,
	modelRegistry: ModelRegistry,
	preferences: ModelMatchPreferences,
	settings: Settings,
	{
		deferUnregistered = false,
		beforeRefresh,
		roleLookup,
	}: { deferUnregistered?: boolean; beforeRefresh?: () => Promise<void>; roleLookup?: ModelRoleLookup } = {},
): Promise<{ prewalk?: Prewalk; warnings: string[]; deferred: boolean }> {
	const disabledProviders = disabledProviderIds(settings);
	let refreshedProviders: Set<string> | undefined;
	const resolveCandidate = (pattern: string) => resolveCliModel({ cliModel: pattern, modelRegistry, preferences });
	const usable = (candidate: ResolveCliModelResult) =>
		candidate.model !== undefined &&
		!disabledProviders.has(candidate.model.provider) &&
		modelRegistry.hasConfiguredAuth(candidate.model);

	// Each provider-qualified candidate gets its scoped discovery opportunity
	// before advancing to the next candidate in the configured role chain.
	for (const pattern of patterns) {
		const candidate = resolveCandidate(pattern);
		if (usable(candidate)) break;
		if (candidate.model) continue;
		const requestedProvider = parseModelString(pattern)?.provider.toLowerCase();
		if (requestedProvider && disabledProviders.has(requestedProvider)) continue;
		if (!requestedProvider) {
			if (deferUnregistered) return { warnings: [], deferred: true };
			continue;
		}
		if (refreshedProviders?.has(requestedProvider)) continue;
		const provider = modelRegistry.getDiscoveryProviderId(requestedProvider);
		if (!provider) {
			if (deferUnregistered) return { warnings: [], deferred: true };
			continue;
		}
		(refreshedProviders ??= new Set()).add(requestedProvider);
		await beforeRefresh?.();
		await modelRegistry.refreshDiscoverableProviders([provider], "online-if-uncached");
		if (usable(resolveCandidate(pattern))) break;
	}

	const resolved = resolvePrewalkSelector({
		selector: target,
		settings,
		modelRegistry,
		preferences,
		roleLookup,
	});
	if (deferUnregistered && (!resolved.model || resolved.fallbackOf)) {
		if (chainAwaitsRegistration(target, { settings, modelRegistry, preferences, roleLookup })) {
			return { warnings: [], deferred: true };
		}
	}
	if (resolved.model && resolved.fallbackOf) {
		return {
			prewalk: { target: resolved.model, thinkingLevel: resolved.thinkingLevel, fallbackOf: resolved.fallbackOf },
			warnings: [resolved.fallbackOf.notice],
			deferred: false,
		};
	}
	const warnings = resolved.warning ? [resolved.warning] : [];
	if (resolved.disabledProvider !== undefined) {
		warnings.push(`prewalk disabled — provider "${resolved.disabledProvider}" is disabled`);
	} else if (!resolved.model) {
		warnings.push(`prewalk disabled — ${resolved.error ?? `model "${target}" not found`}`);
	} else if (!modelRegistry.hasConfiguredAuth(resolved.model)) {
		warnings.push(`prewalk disabled — no API key for ${resolved.model.provider}/${resolved.model.id}`);
	} else {
		return { prewalk: { target: resolved.model, thinkingLevel: resolved.thinkingLevel }, warnings, deferred: false };
	}
	return { warnings, deferred: false };
}

/**
 * Whether an entry of `target` (a selector, or a comma list) that names no model with credentials has a chain whose
 * entry ahead of its first usable one is not in the catalog yet: an extension may supply it, so a launch target is kept
 * deferred until registration finishes, for a refused copy as for a role on a disabled provider. A bare role name is
 * that role, as {@link resolvePrewalkSelector} reads it.
 */
function chainAwaitsRegistration(
	target: string,
	args: {
		settings: Settings;
		modelRegistry: ModelRegistry;
		preferences: ModelMatchPreferences;
		roleLookup?: ModelRoleLookup;
	},
): boolean {
	const { settings, modelRegistry, preferences, roleLookup } = args;
	return normalizeModelPatternList(target).some(part => {
		const selector = bareRoleNameAlias(part, roleLookup ?? settings) ?? part;
		const candidate = resolveCliModel({ cliModel: selector, modelRegistry, settings, preferences, roleLookup });
		if (candidate.model && modelRegistry.hasConfiguredAuth(candidate.model)) return false;
		const role = candidate.configuredRole
			? { name: candidate.configuredRole, patterns: candidate.configuredPatterns ?? [] }
			: undefined;
		if (candidate.disabledProvider && !role) return false;
		return (
			resolveUnservedSelectorChain({
				selector,
				role,
				keyless: candidate.model,
				disabled: candidate.disabledProvider,
				settings,
				modelRegistry,
				preferences,
				roleLookup,
			})?.hasUnresolvedEntry === true
		);
	});
}

/**
 * The plan-yolo hand-off target `requested` names (`--plan-yolo-into`, else `@smol`), read as a typed selector
 * ({@link resolveTypedModelSelector}): its model, or, where it names no model the session may start on, its chain's
 * first entry with credentials, with that notice as a warning, as its fallback. With `deferUnregistered`, a single
 * selector, or a list every entry of which is on a disabled provider, whose chain names an entry not in the catalog
 * yet is left for session creation to resolve once extensions register (`deferred`), as a prewalk target is; any other
 * list is read now, as before. Otherwise it throws the refusal, naming `requested` as the user wrote it.
 */
export function resolvePlanYoloTarget(args: {
	requested: string;
	settings: Settings;
	modelRegistry: ModelRegistry;
	preferences: ModelMatchPreferences;
	deferUnregistered?: boolean;
}): { planYolo: PlanYolo; warnings: string[] } | { deferred: true } {
	const { requested, settings, modelRegistry, preferences } = args;
	const disabledProviders = disabledProviderIds(settings);
	const rolePattern = expandRoleAlias(requested, settings);
	let resolved: TypedModelSelectorResolution = resolveCliModel({ cliModel: rolePattern, modelRegistry, preferences });
	const warnings: string[] = [];
	// A target that names no model the session may start on (none, a refused copy, one without credentials, or a
	// role every model of which is on a disabled provider) hands off to its chain's first entry with credentials, as
	// a typed or prewalk target does; an empty or exhausted chain keeps the refusal below.
	if (
		!resolved.model ||
		disabledProviders.has(resolved.model.provider) ||
		!modelRegistry.hasConfiguredAuth(resolved.model)
	) {
		const served = resolveTypedModelSelector({ selector: requested, settings, modelRegistry, preferences });
		if (served.fallbackOf) {
			resolved = served;
			warnings.push(served.fallbackOf.notice);
		} else if (
			args.deferUnregistered &&
			(normalizeModelPatternList(requested).length <= 1 ||
				everyEntryOnDisabledProvider({ selector: requested, settings, modelRegistry, preferences })) &&
			chainAwaitsRegistration(requested, { settings, modelRegistry, preferences })
		) {
			return { deferred: true };
		}
	}
	if (resolved.warning) warnings.push(resolved.warning);
	if (resolved.error || !resolved.model) {
		throw new Error(resolved.error ?? `Model "${requested}" not found`);
	}
	if (disabledProviders.has(resolved.model.provider)) {
		throw new Error(
			`Provider "${resolved.model.provider}" is disabled. Remove it from disabledProviders to hand off to "${requested}".`,
		);
	}
	if (!modelRegistry.hasConfiguredAuth(resolved.model)) {
		throw new Error(`No API key for ${resolved.model.provider}/${resolved.model.id}`);
	}
	return {
		planYolo: {
			target: resolved.model,
			thinkingLevel: resolved.thinkingLevel,
			...(resolved.fallbackOf ? { fallbackOf: resolved.fallbackOf } : {}),
		},
		warnings,
	};
}
