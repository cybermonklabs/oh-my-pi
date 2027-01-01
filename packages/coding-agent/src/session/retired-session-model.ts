import type { Model } from "@oh-my-pi/pi-ai";
import { bareModelId } from "@oh-my-pi/pi-catalog/identity/id";
import type { ModelRegistry } from "../config/model-registry";
import { resolveSessionModelSelector } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";
import {
	findRetryFallbackCandidates,
	isRetryFallbackModelKey,
	isRetryFallbackWildcardKey,
	parseRetryFallbackSelector,
	type RetryFallbackResolutionContext,
	resolveRetryFallbackChainKey,
} from "./retry-fallback-chains";
import { cfgRetryFallbackChains } from "./settings";

export type RetiredSessionModelResolution =
	| { kind: "present" }
	| { kind: "migrated"; model: Model; thinkingLevel: ConfiguredThinkingLevel | undefined }
	| { kind: "refused" };

/**
 * The saved selector's own model-key chain when its provider is no longer registered. Role and
 * wildcard keys cannot move a saved model: only a key that names the saved selector itself can.
 */
function retiredSelectorChain(
	modelRegistry: ModelRegistry,
	settings: Settings,
	selector: string,
):
	| { kind: "present" }
	| { kind: "refused" }
	| {
			kind: "chain";
			context: RetryFallbackResolutionContext;
			chainKey: string;
			savedBareId: string;
			savedThinkingLevel: ConfiguredThinkingLevel | undefined;
	  } {
	const saved = parseRetryFallbackSelector(selector, modelRegistry);
	if (!saved || modelRegistry.hasProvider(saved.provider)) return { kind: "present" };
	const context: RetryFallbackResolutionContext = {
		chains: cfgRetryFallbackChains.get(settings),
		getModelRole: role => settings.getModelRole(role),
		modelLookup: modelRegistry,
	};
	const chainKey = resolveRetryFallbackChainKey(context, selector);
	if (!chainKey || !isRetryFallbackModelKey(chainKey) || isRetryFallbackWildcardKey(chainKey)) {
		return { kind: "refused" };
	}
	return {
		kind: "chain",
		context,
		chainKey,
		savedBareId: bareModelId(saved.id),
		savedThinkingLevel: saved.thinkingLevel,
	};
}

/**
 * Resolves a saved selector whose provider was removed through that selector's own model-key
 * chain: the first entry that resolves with credentials to the same bare model id wins.
 */
export function resolveRetiredSessionModel(
	modelRegistry: ModelRegistry,
	settings: Settings,
	selector: string,
): RetiredSessionModelResolution {
	const chain = retiredSelectorChain(modelRegistry, settings, selector);
	if (chain.kind !== "chain") return chain;
	for (const candidate of findRetryFallbackCandidates(chain.context, chain.chainKey, selector, undefined, {
		allowMissingPrimary: true,
	})) {
		const restored = resolveSessionModelSelector(modelRegistry, candidate.raw);
		if (!restored || bareModelId(restored.model.id) !== chain.savedBareId) continue;
		return {
			kind: "migrated",
			model: restored.model,
			thinkingLevel: restored.thinkingLevel ?? chain.savedThinkingLevel,
		};
	}
	return { kind: "refused" };
}

/** Discovery providers and signed-in built-in model managers that can materialize this retired selector's chain targets. */
export function retiredSessionModelMigrationProviders(
	modelRegistry: ModelRegistry,
	settings: Settings,
	selector: string,
): Set<string> {
	const providers = new Set<string>();
	const chain = retiredSelectorChain(modelRegistry, settings, selector);
	if (chain.kind !== "chain") return providers;
	for (const candidate of findRetryFallbackCandidates(chain.context, chain.chainKey, selector, undefined, {
		allowMissingPrimary: true,
	})) {
		const provider =
			modelRegistry.getDiscoveryProviderId(candidate.provider) ??
			modelRegistry.getBuiltInDiscoveryProviderId(candidate.provider);
		if (provider) providers.add(provider);
	}
	return providers;
}
