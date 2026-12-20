import type { ModelRegistry } from "../config/model-registry";
import {
	disabledProviderIds,
	type ModelMatchPreferences,
	type ResolveCliModelResult,
	resolveCliModel,
} from "../config/model-resolver";
import { parseModelString } from "../config/model-selector";
import type { Settings } from "../config/settings";
import type { ModelRoleLookup } from "../modes/view-model/overlays/model-browser";
import type { Prewalk } from "./agent-session";
import { resolvePrewalkSelector } from "./retry-fallback-chains";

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
