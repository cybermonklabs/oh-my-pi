import type { Model } from "@oh-my-pi/pi-ai";
import { bareModelId } from "@oh-my-pi/pi-catalog/identity/id";
import { resolveSessionModelSelector } from "../config/model-resolver";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";
import {
	findRetryFallbackCandidates,
	isRetryFallbackModelKey,
	isRetryFallbackWildcardKey,
	parseRetryFallbackSelector,
	resolveRetryFallbackChainKey,
} from "./retry-fallback-chains";
import { cfgRetryFallbackChains } from "./settings";

export type RetiredSessionModelResolution =
	| { kind: "present" }
	| { kind: "migrated"; model: Model; thinkingLevel: ConfiguredThinkingLevel | undefined }
	| { kind: "refused" };

/**
 * Resolves a saved selector whose provider was removed through that selector's
 * own model-key chain. Role and wildcard keys cannot authorize a migration.
 */
export function resolveRetiredSessionModel(
	modelRegistry: ModelRegistry,
	settings: Settings,
	selector: string,
): RetiredSessionModelResolution {
	const saved = parseRetryFallbackSelector(selector, modelRegistry);
	if (!saved || modelRegistry.hasProvider(saved.provider)) return { kind: "present" };

	const context = {
		chains: cfgRetryFallbackChains.get(settings),
		getModelRole: (role: string) => settings.getModelRole(role),
		modelLookup: modelRegistry,
	};
	const chainKey = resolveRetryFallbackChainKey(context, selector);
	if (!chainKey || !isRetryFallbackModelKey(chainKey) || isRetryFallbackWildcardKey(chainKey)) {
		return { kind: "refused" };
	}
	const savedBareId = bareModelId(saved.id);

	for (const candidate of findRetryFallbackCandidates(context, chainKey, selector, undefined, {
		allowMissingPrimary: true,
	})) {
		const restored = resolveSessionModelSelector(modelRegistry, candidate.raw);
		if (!restored) continue;
		const candidateBareId = bareModelId(restored.model.id);
		if (candidateBareId !== savedBareId) continue;
		return {
			kind: "migrated",
			model: restored.model,
			thinkingLevel: restored.thinkingLevel ?? saved.thinkingLevel,
		};
	}
	return { kind: "refused" };
}

/** Discovery providers that can materialize this retired selector's migration targets. */
export function retiredSessionModelMigrationProviders(
	modelRegistry: ModelRegistry,
	settings: Settings,
	selector: string,
): Set<string> {
	const saved = parseRetryFallbackSelector(selector, modelRegistry);
	if (!saved || modelRegistry.hasProvider(saved.provider)) return new Set();

	const context = {
		chains: cfgRetryFallbackChains.get(settings),
		getModelRole: (role: string) => settings.getModelRole(role),
		modelLookup: modelRegistry,
	};
	const chainKey = resolveRetryFallbackChainKey(context, selector);
	if (!chainKey || !isRetryFallbackModelKey(chainKey) || isRetryFallbackWildcardKey(chainKey)) return new Set();

	const providers = new Set<string>();
	for (const candidate of findRetryFallbackCandidates(context, chainKey, selector, undefined, {
		allowMissingPrimary: true,
	})) {
		const provider = modelRegistry.getDiscoveryProviderId(candidate.provider);
		if (provider) providers.add(provider);
	}
	return providers;
}
