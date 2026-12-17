import {
	MAX_THINKING_SUFFIX_OPTIONS,
	parseThinkingSuffix,
	splitThinkingSuffix,
	parseModelString,
	splitUpstreamRouting,
} from "@oh-my-pi/pi-tui/overlays/model-selector";
/**
 * Model resolution, scoping, and initial selection.
 *
 * Layering:
 * - `matchModel` is the single matching engine. Order: exact `provider/id`
 *   reference (with variant-alias and OpenRouter routed/date fallbacks) →
 *   exact bare id → retired variant alias → substring (bare selectors only)
 *   with alias-vs-dated pick.
 * - `parseModelPatternWithContext`/`parseModelPattern` layer the selector
 *   grammar on top: trailing `:level` thinking suffixes (`splitThinkingSuffix`)
 *   and `@upstream` provider routing (`splitUpstreamRouting`).
 * - Everything else (`resolveModelFromString`, `resolveModelOverride*`,
 *   `resolveRoleSelection`, `resolveModelScope`, `resolveCliModel`,
 *   `findSmolModel`/`findSlowModel`) adapts inputs — roles, settings patterns,
 *   CLI flags, scope globs — onto that pipeline.
 */

import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { ModelRoleLookup } from "@oh-my-pi/pi-tui/overlays/model-browser";
import type { Api, Effort, KnownProvider, Model, ModelSpec } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { roleDefaultModels } from "@oh-my-pi/pi-catalog/compat/behavior";
import { resolveBareVariantSelector, resolveVariantSelector } from "@oh-my-pi/pi-catalog/compat/collapse";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { providerEntry } from "@oh-my-pi/pi-catalog/compat/providers";
import { collapseVariantId, stripThinkingVariantSuffix } from "@oh-my-pi/pi-catalog/compat/taxonomy";
import { modelMatchesHost } from "@oh-my-pi/pi-catalog/hosts";
import { buildModelProviderPriorityRank } from "@oh-my-pi/pi-catalog/identity";
import { clampThinkingLevelForModel } from "@oh-my-pi/pi-catalog/model-thinking";
import {
	type GeneratedProvider,
	getBundledModels,
	getBundledProviders,
	modelsAreEqual,
} from "@oh-my-pi/pi-catalog/models";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { DEFAULT_MODEL_PER_PROVIDER } from "@oh-my-pi/pi-catalog/provider-models";
import { fuzzyMatch } from "@oh-my-pi/pi-tui";
import { logger } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import {
	AUTO_THINKING,
	type ConfiguredThinkingLevel,
	concreteThinkingLevel,
	parseConfiguredThinkingLevel,
	resolveThinkingLevelForModel,
} from "@oh-my-pi/pi-tui/thinking";
import { isAuthenticated, kNoAuth, type ModelRegistry, probeModelApiKey } from "./model-registry";
import {
	DEFAULT_MODEL_ROLE_ALIAS,
	formatModelRoleAlias,
	LEGACY_MODEL_ROLE_ALIAS_PREFIX,
	CHAT_MODEL_ROLE_IDS,
	MODEL_ROLE_ALIAS_PREFIX,
	MODEL_ROLE_IDS,
	type ModelRole,
} from "./model-roles";
import type { Settings } from "./settings";

import { cfgDisabledProviders, cfgEnabledModels, cfgModelProviderOrder } from "./model-settings";
import { cfgRetryFallbackChains } from "../session/settings";

function isKnownProvider(provider: string): provider is KnownProvider {
	return provider in DEFAULT_MODEL_PER_PROVIDER;
}

/**
 * Pick the first auto-selectable provider-default model in availability order.
 * A provider's default is the model its discovery marks as the account default
 * (`isProviderDefault`), else its bundled `default-model`.
 *
 * When `hasConcreteCredential` is supplied and at least one available model
 * belongs to a provider with a concrete credential, the candidate pool is
 * restricted to those providers first. This keeps a provider that is merely
 * *ambiently* available — an `amazon-bedrock`/`google-vertex` transport that
 * self-resolves credentials from a stray `~/.aws` profile or Application
 * Default Credentials — from winning the startup default over the provider the
 * user actually signed into (issue #9967). A provider that is the *only*
 * credentialed option is still selected.
 *
 * If multiple providers expose that same default id, rank only that shared-id
 * group by canonical provider priority so native/OAuth transports beat mirrors
 * without changing unrelated provider fallback precedence.
 * Providers with `automatic-default #false` remain available to explicit model
 * selectors but cannot become the startup fallback.
 */
export function pickDefaultAvailableModel(
	availableModels: Model<Api>[],
	hasConcreteCredential?: (provider: string) => boolean,
): Model<Api> | undefined {
	const autoSelectable = availableModels.filter(model => providerEntry(model.provider)?.automaticDefault !== false);
	const models =
		hasConcreteCredential === undefined
			? autoSelectable
			: (() => {
					const concreteAuthByProvider = new Map<string, boolean>();
					const concrete = autoSelectable.filter(model => {
						const cached = concreteAuthByProvider.get(model.provider);
						if (cached !== undefined) return cached;
						const hasConcreteAuth = hasConcreteCredential(model.provider);
						concreteAuthByProvider.set(model.provider, hasConcreteAuth);
						return hasConcreteAuth;
					});
					return concrete.length > 0 ? concrete : autoSelectable;
				})();
	const accountDefaultProviders = new Set(
		models.filter(model => model.isProviderDefault).map(model => model.provider),
	);
	const isDefaultForProvider = (model: Model<Api>): boolean =>
		accountDefaultProviders.has(model.provider)
			? model.isProviderDefault === true
			: isKnownProvider(model.provider) && DEFAULT_MODEL_PER_PROVIDER[model.provider] === model.id;
	const firstDefault = models.find(isDefaultForProvider);
	if (!firstDefault) return models[0];

	const providerPriority = buildModelProviderPriorityRank();
	const sharedDefaultMatches = models.filter(model => model.id === firstDefault.id && isDefaultForProvider(model));
	return [...sharedDefaultMatches].sort((a, b) => {
		const aRank = providerPriority.get(a.provider.toLowerCase()) ?? Number.POSITIVE_INFINITY;
		const bRank = providerPriority.get(b.provider.toLowerCase()) ?? Number.POSITIVE_INFINITY;
		if (aRank !== bRank) return aRank - bRank;
		return models.indexOf(a) - models.indexOf(b);
	})[0];
}

export interface ScopedModel {
	model: Model<Api>;
	thinkingLevel?: ThinkingLevel;
	explicitThinkingLevel: boolean;
}

function matchingGlobModels(pattern: string, availableModels: readonly Model<Api>[]): Model<Api>[] {
	const glob = new Bun.Glob(pattern.toLowerCase());
	return availableModels.filter(model => {
		const fullId = `${model.provider}/${model.id}`;
		return glob.match(fullId.toLowerCase()) || glob.match(model.id.toLowerCase());
	});
}

function resolveGlobScopePattern(
	pattern: string,
	availableModels: readonly Model<Api>[],
): { models: Model<Api>[]; thinkingLevel?: ThinkingLevel; explicitThinkingLevel: boolean } {
	// Glob scopes describe which models are enabled, not per-role thinking.
	// Coerce the `auto` sentinel to a concrete-only view so scope callers stay
	// typed on `ThinkingLevel` and `enabledModels: [\"openai/*:auto\"]` doesn't
	// pin a stray per-model level.
	const strictSuffix = splitThinkingSuffix(pattern);
	if (strictSuffix.level !== undefined) {
		const thinkingLevel = concreteThinkingLevel(strictSuffix.level);
		return {
			models: matchingGlobModels(strictSuffix.base, availableModels),
			thinkingLevel,
			explicitThinkingLevel: thinkingLevel !== undefined,
		};
	}

	const maxSuffix = splitThinkingSuffix(pattern, -1, MAX_THINKING_SUFFIX_OPTIONS);
	if (maxSuffix.level !== undefined) {
		const literalMatches = matchingGlobModels(pattern, availableModels);
		if (literalMatches.length > 0) {
			return { models: literalMatches, thinkingLevel: undefined, explicitThinkingLevel: false };
		}
		const thinkingLevel = concreteThinkingLevel(maxSuffix.level);
		return {
			models: matchingGlobModels(maxSuffix.base, availableModels),
			thinkingLevel,
			explicitThinkingLevel: thinkingLevel !== undefined,
		};
	}

	return {
		models: matchingGlobModels(pattern, availableModels),
		thinkingLevel: undefined,
		explicitThinkingLevel: false,
	};
}

/**
 * Format a model as "provider/modelId" string.
 */
export function formatModelString(model: Pick<Model<Api>, "provider" | "id">): string {
	return `${model.provider}/${model.id}`;
}

function getSingleRoutingOnly(routing: unknown): string | undefined {
	if (!routing || typeof routing !== "object" || !("only" in routing) || !Array.isArray(routing.only)) {
		return undefined;
	}
	if (routing.only.length !== 1) return undefined;
	const upstream = routing.only[0];
	return typeof upstream === "string" && upstream ? upstream : undefined;
}

/** The upstream routing block an aggregator request of `model` carries (OpenRouter's, Vercel AI Gateway's), if any. */
function getUpstreamRouting(model: Model<Api>): unknown {
	const compat = model.compat;
	if (!compat || typeof compat !== "object") return undefined;
	if (modelMatchesHost(model, "vercelAIGateway") && "vercelGatewayRouting" in compat) {
		return compat.vercelGatewayRouting;
	}
	if (modelMatchesHost(model, "openrouter") && "openRouterRouting" in compat) {
		return compat.openRouterRouting;
	}
	return undefined;
}

export function formatModelStringWithRouting(model: Model<Api>): string {
	const selector = formatModelString(model);
	const upstream = getSingleRoutingOnly(getUpstreamRouting(model));
	return upstream ? `${selector}@${upstream}` : selector;
}

/**
 * Whether `a` and `b` carry the same upstream routing. A route ({@link formatModelStringWithRouting}) names only a
 * single-upstream `only`, so two models of one route may still restrict their requests to different upstreams.
 */
export function hasSameUpstreamRouting(a: Model<Api>, b: Model<Api>): boolean {
	return Bun.deepEquals(getUpstreamRouting(a), getUpstreamRouting(b));
}

/** Registry surface {@link resolveSpawnModelIdentity} reads: every model, with credentials or without. */
export type SpawnModelRegistry = Pick<ModelRegistry, "getAll">;

/**
 * The model a subagent spawn started on, from its stored identity (`formatModelStringWithRouting`):
 * a catalog model, an `@upstream` pin, an OpenRouter requested-id clone or a Bedrock inference-profile
 * model, each rebuilt by the function that made it at spawn, from the identity alone. Searches every
 * model the registry holds, so a model whose provider has no credentials still resolves; undefined
 * when no model has the identity. It reads no settings: a caller holds the model to the providers
 * `disabledProviders` turns off.
 */
export function resolveSpawnModelIdentity(identity: string, registry: SpawnModelRegistry): Model<Api> | undefined {
	return resolveSpawnModelIdentityIn(identity, registry.getAll());
}

function resolveSpawnModelIdentityIn(identity: string, models: readonly Model<Api>[]): Model<Api> | undefined {
	const literal = models.find(model => formatModelStringWithRouting(model) === identity);
	if (literal) return literal;
	const routing = splitUpstreamRouting(identity);
	if (routing) {
		const base = resolveSpawnModelIdentityIn(routing.base, models);
		if (base && supportsUpstreamRouting(base)) {
			const routed = applyUpstreamRouting(base, routing.upstream);
			if (formatModelStringWithRouting(routed) === identity) return routed;
		}
	}
	// Requested-id clones and inference profiles come from the provider reference lookup.
	const slashIndex = identity.indexOf("/");
	if (slashIndex <= 0) return undefined;
	const derived = resolveProviderModelReference(identity.slice(0, slashIndex), identity.slice(slashIndex + 1), models);
	return derived && formatModelStringWithRouting(derived) === identity ? derived : undefined;
}

function getOpenRouterRouteSuffix(modelId: string): { baseId: string; suffix: string } | undefined {
	const colonIdx = modelId.lastIndexOf(":");
	if (colonIdx === -1) {
		return undefined;
	}

	const suffix = modelId.slice(colonIdx + 1).trim();
	// `max` is a thinking-level suffix, never an OpenRouter route suffix, so
	// `openrouter/<id>:max` falls through to the max-aware selector split instead of
	// being cloned into a literal `<id>:max` model id with the reasoning level lost.
	if (!suffix || parseThinkingSuffix(suffix, MAX_THINKING_SUFFIX_OPTIONS)) {
		return undefined;
	}

	return { baseId: modelId.slice(0, colonIdx), suffix };
}

function stripOpenRouterDateSuffix(modelId: string): string | undefined {
	const stripped = modelId.replace(/-\d{8}(?=$|:)/i, "");
	return stripped !== modelId ? stripped : undefined;
}

function getOpenRouterFallbackModelIds(modelId: string): string[] {
	const orderedCandidates: string[] = [];
	const queue = [modelId];
	const seen = new Set<string>();

	while (queue.length > 0) {
		const candidate = queue.shift();
		if (!candidate || seen.has(candidate)) {
			continue;
		}
		seen.add(candidate);
		orderedCandidates.push(candidate);

		const routedSuffix = getOpenRouterRouteSuffix(candidate);
		if (routedSuffix) {
			queue.push(routedSuffix.baseId);
		}

		const strippedDate = stripOpenRouterDateSuffix(candidate);
		if (strippedDate) {
			queue.push(strippedDate);
		}
	}

	return orderedCandidates;
}

function cloneModelWithRequestedId(model: Model<Api>, requestedId: string): Model<Api> {
	return {
		...model,
		id: requestedId,
		...(model.name === model.id ? { name: requestedId } : {}),
	};
}

const AMAZON_BEDROCK_PROVIDER = "amazon-bedrock";
const BEDROCK_INFERENCE_PROFILE_ARN =
	/^arn:aws(?:-[a-z]+)*:bedrock:[a-z0-9-]+:[0-9]*:(?:application-inference-profile|inference-profile)\/[a-z0-9][a-z0-9._:-]*$/i;

function hasBedrockInferenceProfileThinkingSuffix(modelId: string): boolean {
	const { base, level } = splitThinkingSuffix(modelId);
	return level !== undefined && BEDROCK_INFERENCE_PROFILE_ARN.test(base.trim());
}

function resolveBedrockInferenceProfileModelId(
	modelId: string,
	availableModels: readonly Model<Api>[],
): Model<Api> | undefined {
	const requestedId = modelId.trim();
	if (hasBedrockInferenceProfileThinkingSuffix(requestedId) || !BEDROCK_INFERENCE_PROFILE_ARN.test(requestedId)) {
		return undefined;
	}

	const template = availableModels.find(model => model.provider.toLowerCase() === AMAZON_BEDROCK_PROVIDER);
	if (!template) return undefined;

	return buildModel({
		id: requestedId,
		name: "Bedrock inference profile",
		api: "bedrock-converse-stream",
		provider: AMAZON_BEDROCK_PROVIDER,
		baseUrl: template.baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: null,
		maxTokens: null,
		...(template.headers ? { headers: template.headers } : {}),
		...(template.resolveHeaders ? { resolveHeaders: template.resolveHeaders } : {}),
		...(template.transport !== undefined ? { transport: template.transport } : {}),
		...(template.guardrailIdentifier !== undefined ? { guardrailIdentifier: template.guardrailIdentifier } : {}),
		...(template.guardrailVersion !== undefined ? { guardrailVersion: template.guardrailVersion } : {}),
		...(template.guardrailTrace !== undefined ? { guardrailTrace: template.guardrailTrace } : {}),
		...(template.requestMetadata !== undefined ? { requestMetadata: template.requestMetadata } : {}),
	});
}

function resolveBedrockInferenceProfileReference(
	provider: string,
	modelId: string,
	availableModels: readonly Model<Api>[],
): Model<Api> | undefined {
	if (provider.toLowerCase() !== AMAZON_BEDROCK_PROVIDER) return undefined;
	return resolveBedrockInferenceProfileModelId(modelId, availableModels);
}

/** OpenRouter and Vercel AI Gateway are the aggregators that honor per-request upstream routing. */
function supportsUpstreamRouting(model: Model<Api>): boolean {
	return modelMatchesHost(model, "openrouter") || modelMatchesHost(model, "vercelAIGateway");
}

/** Pin a resolved aggregator model to a single upstream provider via its compat routing block. */
function applyUpstreamRouting(model: Model<Api>, upstream: string): Model<Api> {
	const aggregatorModel = model as Model<"openai-completions">;
	const routing = { only: [upstream] };
	return buildModel({
		...model,
		compat: modelMatchesHost(model, "vercelAIGateway")
			? { ...aggregatorModel.compatConfig, vercelGatewayRouting: routing }
			: { ...aggregatorModel.compatConfig, openRouterRouting: routing },
	} as ModelSpec<Api>);
}

const kProviderModelIndex = Symbol("model-resolver.providerIndex");
const kProviderExactIndex = Symbol("model-resolver.providerExactIndex");
const kProviderSpellingIndex = Symbol("model-resolver.providerSpellingIndex");
type ModelsWithProviderIndex = readonly Model<Api>[] & {
	[kProviderModelIndex]?: Map<string, Model<Api> | null>;
	[kProviderExactIndex]?: Map<string, Model<Api> | null>;
	[kProviderSpellingIndex]?: Map<string, Model<Api> | null>;
};

/**
 * Collapse the dotted revision spelling aggregators use (`claude-fable-5.1`,
 * `gpt-4.1`) onto the dashed spelling first-party ids use (`claude-fable-5-1`,
 * `gpt-4-1`). Only digit-bounded dots are separators; anything else stays
 * verbatim so unrelated punctuation never coalesces.
 */
function revisionSpellingKey(id: string): string {
	return id.toLowerCase().replace(/(?<=\d)\.(?=\d)/g, "-");
}

function buildProviderIndex(
	availableModels: readonly Model<Api>[],
	idKey: (id: string) => string,
): Map<string, Model<Api> | null> {
	const index = new Map<string, Model<Api> | null>();
	for (const m of availableModels) {
		const key = `${m.provider.toLowerCase()}\u0000${idKey(m.id)}`;
		if (index.has(key)) {
			index.set(key, null); // ambiguous sentinel; do not overwrite back
		} else {
			index.set(key, m);
		}
	}
	return index;
}

function getProviderModelIndex(availableModels: readonly Model<Api>[]): Map<string, Model<Api> | null> {
	const tagged = availableModels as ModelsWithProviderIndex;
	const cached = tagged[kProviderModelIndex];
	if (cached) return cached;
	const index = buildProviderIndex(availableModels, id => id.toLowerCase());
	tagged[kProviderModelIndex] = index;
	return index;
}

/**
 * `provider\0id` → model with the id kept case-sensitive. Lets an exact id win
 * when a provider carries ids differing only by case (a `models.yml` entry
 * `MiMo-V2.6-Pro` beside the bundled `mimo-v2.6-pro`), which the
 * case-insensitive {@link getProviderModelIndex} marks ambiguous.
 */
function getProviderExactIndex(availableModels: readonly Model<Api>[]): Map<string, Model<Api> | null> {
	const tagged = availableModels as ModelsWithProviderIndex;
	const cached = tagged[kProviderExactIndex];
	if (cached) return cached;
	const index = buildProviderIndex(availableModels, id => id);
	tagged[kProviderExactIndex] = index;
	return index;
}

/** `provider\0revisionSpellingKey(id)` → model; the dot/dash-tolerant twin of {@link getProviderModelIndex}. */
function getProviderSpellingIndex(availableModels: readonly Model<Api>[]): Map<string, Model<Api> | null> {
	const tagged = availableModels as ModelsWithProviderIndex;
	const cached = tagged[kProviderSpellingIndex];
	if (cached) return cached;
	const index = buildProviderIndex(availableModels, revisionSpellingKey);
	tagged[kProviderSpellingIndex] = index;
	return index;
}

const kProviderWireRouteIndex = Symbol("model-resolver.wireRouteIndex");
type ModelsWithWireRouteIndex = readonly Model<Api>[] & {
	[kProviderWireRouteIndex]?: Map<string, Model<Api> | null>;
};

/**
 * Reverse index over collapsed models' `thinking.effortRouting`:
 * `provider\0wireId` → the logical model that routes to it. Families collapsed
 * at discovery time (Devin's dynamic catalog) carry no hand-table alias, so
 * their raw upstream uids would otherwise be unselectable. Ambiguous wire ids
 * (two logical models routing to one uid) map to the `null` sentinel and
 * resolve to nothing, exactly like the exact-id index.
 */
function getProviderWireRouteIndex(availableModels: readonly Model<Api>[]): Map<string, Model<Api> | null> {
	const tagged = availableModels as ModelsWithWireRouteIndex;
	const cached = tagged[kProviderWireRouteIndex];
	if (cached) return cached;
	const index = new Map<string, Model<Api> | null>();
	for (const m of availableModels) {
		const routing = m.thinking?.effortRouting;
		if (routing === undefined) continue;
		const providerKey = m.provider.toLowerCase();
		for (const effort in routing) {
			const wireId = routing[effort as keyof typeof routing];
			if (wireId === undefined) continue;
			const key = `${providerKey}\u0000${wireId.toLowerCase()}`;
			const existing = index.get(key);
			if (existing === undefined) {
				index.set(key, m);
			} else if (existing !== null && existing !== m) {
				index.set(key, null); // ambiguous sentinel; do not overwrite back
			}
		}
	}
	tagged[kProviderWireRouteIndex] = index;
	return index;
}

export function resolveProviderModelReference(
	provider: string,
	modelId: string,
	availableModels: readonly Model<Api>[],
): Model<Api> | undefined {
	const normalizedProvider = provider.trim().toLowerCase();
	const trimmedModelId = modelId.trim();
	const normalizedModelId = trimmedModelId.toLowerCase();
	if (!normalizedProvider || !normalizedModelId) {
		return undefined;
	}

	const exactCase = getProviderExactIndex(availableModels).get(`${normalizedProvider}\u0000${trimmedModelId}`);
	if (exactCase) {
		return exactCase;
	}

	const index = getProviderModelIndex(availableModels);
	const exact = index.get(`${normalizedProvider}\u0000${normalizedModelId}`);
	if (exact === null) {
		return undefined; // ambiguous
	}
	if (exact !== undefined) {
		return exact;
	}

	// Retired effort-tier variant ids resolve to their collapsed logical
	// model: hand-table aliases first, then the `X-thinking` → `X` grammar
	// for auto-derived pairs. Exact lookup above always wins while raw is live.
	const collapsedVariant = collapseVariantId(normalizedProvider, normalizedModelId);
	const variantAliasId =
		resolveVariantSelector(normalizedProvider, normalizedModelId) ??
		(collapsedVariant.thinkingVariant ? collapsedVariant.logicalId : undefined);
	if (variantAliasId) {
		const aliased = index.get(`${normalizedProvider}\u0000${variantAliasId.toLowerCase()}`);
		if (aliased) {
			return aliased;
		}
	}

	// Dynamically collapsed families have no hand-table alias: fall back to the
	// per-effort wire ids the live model routes to, so a raw upstream uid still
	// selects its logical model. The exact lookup above keeps a live raw model
	// winning over the collapsed carrier.
	const routed = getProviderWireRouteIndex(availableModels).get(`${normalizedProvider}\u0000${normalizedModelId}`);
	if (routed) {
		return routed;
	}

	const bedrockInferenceProfile = resolveBedrockInferenceProfileReference(provider, modelId, availableModels);
	if (bedrockInferenceProfile) {
		return bedrockInferenceProfile;
	}

	// Dotted vs dashed revision spelling (`anthropic/claude-fable-5.1` for the
	// first-party `claude-fable-5-1`). Resolving it here, inside the named
	// provider, keeps the selector from falling through to the exact-bare-id
	// phase, where the dotted form is verbatim an aggregator id (OpenRouter's
	// `anthropic/claude-fable-5.1`) and would silently re-bind the request.
	const spelled = getProviderSpellingIndex(availableModels).get(
		`${normalizedProvider}\u0000${revisionSpellingKey(normalizedModelId)}`,
	);
	if (spelled) {
		return spelled;
	}

	// Revision-pinned ids (Vertex `claude-opus-4-8@default`) are also named without
	// the revision the catalog declares for them (`selector-revision-suffix`).
	if (!normalizedModelId.includes("@")) {
		const revisioned = availableModels.find(model => {
			if (model.provider.toLowerCase() !== normalizedProvider) return false;
			const suffix = resolveCatalogPolicy(model).selectorRevisionSuffix;
			return typeof suffix === "string" && model.id.toLowerCase() === `${normalizedModelId}${suffix.toLowerCase()}`;
		});
		if (revisioned) return revisioned;
	}

	if (normalizedProvider !== "openrouter") {
		return undefined;
	}

	for (const fallbackId of getOpenRouterFallbackModelIds(modelId).slice(1)) {
		const fallback = index.get(`${normalizedProvider}\u0000${fallbackId.toLowerCase()}`);
		if (fallback === null) {
			return undefined;
		}
		if (fallback !== undefined) {
			return cloneModelWithRequestedId(fallback, modelId);
		}
	}

	return undefined;
}

export interface ModelMatchPreferences {
	/** Most-recently-used model keys (provider/modelId) to prefer when ambiguous. */
	usageOrder?: string[];
	/** Provider precedence used for ambiguous unqualified model patterns. */
	providerOrder?: readonly string[];
	/** Providers to deprioritize when no recent usage or provider priority is available. */
	deprioritizeProviders?: string[];
	/**
	 * Whether a provider exists beyond the models matched against, such as a
	 * discovery provider whose cache is still empty: a `provider/id` selector
	 * naming one never falls back to another provider's ids.
	 */
	isKnownProvider?: (provider: string) => boolean;
}

export type ModelLookupRegistry = Pick<ModelRegistry, "getAvailable">;
type CliModelRegistry = Pick<ModelRegistry, "getAll" | "getAvailable"> &
	Partial<Pick<ModelRegistry, "hasProvider" | "hasConfiguredAuth" | "hasConfiguredProviderNameAuth">>;
type InitialModelRegistry = Pick<ModelRegistry, "getAvailable" | "find" | "hasConcreteAuth">;
type RestorableModelRegistry = Pick<ModelRegistry, "getAvailable" | "find" | "getApiKey" | "hasConcreteAuth">;

const kModelOrderIndex = Symbol("model-resolver.modelOrderIndex");
type ModelsWithOrderIndex = readonly Model<Api>[] & {
	[kModelOrderIndex]?: Map<string, number>;
};

/** `provider/id` → last position in `availableModels`; cached on the array like the provider indexes. */
function getModelOrderIndex(availableModels: readonly Model<Api>[]): Map<string, number> {
	const tagged = availableModels as ModelsWithOrderIndex;
	const cached = tagged[kModelOrderIndex];
	if (cached) return cached;
	const index = new Map<string, number>();
	for (let i = 0; i < availableModels.length; i += 1) {
		index.set(formatModelString(availableModels[i]), i);
	}
	tagged[kModelOrderIndex] = index;
	return index;
}

interface ModelPreferenceContext {
	modelUsageRank: Map<string, number>;
	providerUsageRank: Map<string, number>;
	providerPriorityRank: Map<string, number>;
	deprioritizedProviders: Set<string>;
	modelOrder: Map<string, number>;
	isKnownProvider: ((provider: string) => boolean) | undefined;
}

function buildPreferenceContext(
	availableModels: Model<Api>[],
	preferences: ModelMatchPreferences | undefined,
): ModelPreferenceContext {
	const modelUsageRank = new Map<string, number>();
	const providerUsageRank = new Map<string, number>();
	const usageOrder = preferences?.usageOrder ?? [];
	for (let i = 0; i < usageOrder.length; i += 1) {
		const key = usageOrder[i];
		if (!modelUsageRank.has(key)) {
			modelUsageRank.set(key, i);
		}
		const parsed = parseModelString(key);
		if (parsed && !providerUsageRank.has(parsed.provider)) {
			providerUsageRank.set(parsed.provider, i);
		}
	}
	const providerPriorityRank = buildModelProviderPriorityRank(preferences?.providerOrder);
	const deprioritizedProviders = new Set(preferences?.deprioritizeProviders ?? []);
	const modelOrder = getModelOrderIndex(availableModels);

	return {
		modelUsageRank,
		providerUsageRank,
		providerPriorityRank,
		deprioritizedProviders,
		modelOrder,
		isKnownProvider: preferences?.isKnownProvider,
	};
}

export function getModelMatchPreferences(settings?: Settings): ModelMatchPreferences {
	if (!settings) return { usageOrder: undefined, providerOrder: undefined };
	return {
		usageOrder: settings.getStorage()?.getModelUsageOrder(),
		providerOrder: cfgModelProviderOrder.get(settings),
	};
}

function mergeModelMatchPreferences(
	settings: Settings | undefined,
	preferences: ModelMatchPreferences | undefined,
): ModelMatchPreferences {
	const settingsPreferences = getModelMatchPreferences(settings);
	return {
		usageOrder: preferences?.usageOrder ?? settingsPreferences.usageOrder,
		providerOrder: preferences?.providerOrder ?? settingsPreferences.providerOrder,
		deprioritizeProviders: preferences?.deprioritizeProviders,
		isKnownProvider: preferences?.isKnownProvider,
	};
}

function pickPreferredModel(candidates: Model<Api>[], context: ModelPreferenceContext): Model<Api> {
	if (candidates.length <= 1) return candidates[0];
	return [...candidates].sort((a, b) => {
		const aKey = formatModelString(a);
		const bKey = formatModelString(b);
		const aUsage = context.modelUsageRank.get(aKey);
		const bUsage = context.modelUsageRank.get(bKey);
		if (aUsage !== undefined || bUsage !== undefined) {
			return (aUsage ?? Number.POSITIVE_INFINITY) - (bUsage ?? Number.POSITIVE_INFINITY);
		}

		const aProviderPriority = context.providerPriorityRank.get(a.provider.toLowerCase());
		const bProviderPriority = context.providerPriorityRank.get(b.provider.toLowerCase());
		if (aProviderPriority !== undefined || bProviderPriority !== undefined) {
			return (aProviderPriority ?? Number.POSITIVE_INFINITY) - (bProviderPriority ?? Number.POSITIVE_INFINITY);
		}

		const aProviderUsage = context.providerUsageRank.get(a.provider);
		const bProviderUsage = context.providerUsageRank.get(b.provider);
		if (aProviderUsage !== undefined || bProviderUsage !== undefined) {
			return (aProviderUsage ?? Number.POSITIVE_INFINITY) - (bProviderUsage ?? Number.POSITIVE_INFINITY);
		}

		const aDeprioritized = context.deprioritizedProviders.has(a.provider);
		const bDeprioritized = context.deprioritizedProviders.has(b.provider);
		if (aDeprioritized !== bDeprioritized) {
			return aDeprioritized ? 1 : -1;
		}

		const aOrder = context.modelOrder.get(aKey) ?? 0;
		const bOrder = context.modelOrder.get(bKey) ?? 0;
		return aOrder - bOrder;
	})[0];
}

/**
 * Helper to check if a model ID looks like an alias (no date suffix)
 * Dates are typically in format: -20241022 or -20250929
 */
function isAlias(id: string): boolean {
	// Check if ID ends with -latest
	if (id.endsWith("-latest")) return true;

	// Check if ID ends with a date pattern (-YYYYMMDD)
	const datePattern = /-\d{8}$/;
	return !datePattern.test(id);
}

function includeSyntheticAllowedModels(available: Model<Api>[], allowedModels: Iterable<Model<Api>>): Model<Api>[] {
	const allowedByKey = new Map<string, Model<Api>>();
	for (const model of allowedModels) {
		const key = formatModelString(model);
		if (!allowedByKey.has(key)) {
			allowedByKey.set(key, model);
		}
	}
	if (allowedByKey.size === 0) return [];

	const result: Model<Api>[] = [];
	for (const model of available) {
		if (allowedByKey.delete(formatModelString(model))) {
			result.push(model);
		}
	}

	result.push(...allowedByKey.values());
	return result;
}

/**
 * Provider-lock a raw-id cross match.
 *
 * A slash-prefixed selector like `anthropic/claude-opus-5` is ambiguous: it is
 * both the `anthropic` provider's canonical selector and — verbatim — an
 * OpenRouter aggregator model id. When the named provider genuinely carries
 * that model id in the bundled catalog but the model is missing from the
 * candidate set (provider disabled, no credentials, or filtered out), letting
 * the raw-id fallback re-bind the request onto a different provider's
 * same-named model is a silent, expensive surprise — typically the aggregator's
 * copy (OpenRouter bills published per-token Claude prices). Such a reference
 * is provider-locked: it must fail rather than shadow.
 *
 * The lock only applies when the named provider carries the exact id in the
 * bundled catalog. An aggregator raw id the named provider does NOT carry
 * (e.g. `openai/gpt-4o:extended` — `openai` bundles `gpt-4o`, not the
 * `:extended` variant) is legitimately an aggregator id and keeps resolving
 * through the raw-id fallback, so bare aggregator selectors keep working.
 */
function isProviderLockedCrossMatch(pattern: string, matchedModel: Model<Api>): boolean {
	const slashIdx = pattern.indexOf("/");
	if (slashIdx <= 0) {
		return false;
	}
	const provider = pattern.slice(0, slashIdx).toLowerCase();
	const modelId = revisionSpellingKey(pattern.slice(slashIdx + 1));
	if (matchedModel.provider.toLowerCase() === provider) {
		return false;
	}
	// A cross-provider exact-id match on a provider that has no bundled
	// catalog at all is a user-configured custom provider (models.json /
	// models.yml): the user wrote this literal id explicitly, so resolving
	// it is stated intent rather than an aggregator shadow, and the lock
	// must not fire (#8800). Bundled providers (e.g. OpenRouter) keep the
	// lock below unchanged.
	if (getBundledModels(matchedModel.provider.toLowerCase() as GeneratedProvider).length === 0) {
		return false;
	}
	// Case- and revision-spelling-insensitive on both halves: the surrounding
	// matcher lowercases the selector before comparing ids, and
	// resolveProviderModelReference accepts `5.1` for `5-1`, so the lock must
	// not evaporate on either variance (catalog provider keys are lowercase;
	// model ids may not be).
	return getBundledModels(provider as GeneratedProvider).some(m => revisionSpellingKey(m.id) === modelId);
}

/** The two credential questions a provider swap is judged by. */
export interface SwapCredentials {
	/** Whether the matched model can be called: its exact provider, env aliases included. */
	model: (model: Model<Api>) => boolean;
	/** Whether the provider a person typed, in any case, has credentials, whatever it lists. */
	name: (name: string) => boolean;
}

/**
 * Whether `model` answers a provider-qualified `selector` from another
 * provider that has no credentials, while the provider the selector names has
 * credentials. Such a match is another provider's flat id (Kilo's
 * `openai/gpt-6.3-astra` for a gateway-backed `openai` that lacks
 * `gpt-6.3-astra`): starting on it would answer a request for the named
 * provider from one the user did not name and cannot use, so a caller that
 * matched against models without credentials too treats the selector as not
 * found. A flat id on a provider with credentials (`openai/gpt-oss-120b` on a
 * keyed OpenRouter) is not a swap, nor is a literal id of a provider with no
 * bundled catalog: a models.yml provider whose id the user wrote is stated
 * intent (#8800). Providers are the same only by exact id: a models.yml
 * `OpenRouter` and the bundled `openrouter` are two providers, so the matched
 * provider is judged by its exact registered id, and only the typed name is
 * matched in any case for its credentials.
 */
export function swapsToUncredentialedProvider(
	selector: string,
	model: Model<Api>,
	credentials: SwapCredentials,
): boolean {
	const slashIdx = selector.indexOf("/");
	if (slashIdx <= 0) return false;
	const named = selector.slice(0, slashIdx);
	if (model.provider === named) return false;
	if (getBundledModels(model.provider.toLowerCase() as GeneratedProvider).length === 0) return false;
	return !credentials.model(model) && credentials.name(named);
}

/** OpenRouter's model variants (`openrouter/<id>:free`), which a message may print after a model's catalog id. */
const OPENROUTER_VARIANTS: Readonly<Record<string, true>> = {
	free: true,
	extended: true,
	exacto: true,
	thinking: true,
	online: true,
	nitro: true,
	floor: true,
};

/** The models a message checks a model's id against, by exact `provider/id`: a registry's, or {@link SHIPPED_CATALOG}. */
export type HeldModelRegistry = Pick<ModelRegistry, "getAll">;

let shippedModels: Model<Api>[] | undefined;

/**
 * The bundled catalog that ships with omp, every provider and kind: the only ids a diagnostic this branch added (the
 * refused-swap note and its fallback-chain parts) may print. A registry also holds ids a person configured or a
 * provider listed (models.yml, runtime registration, discovery), and such an id can hold a credential, so holding an
 * id does not make it safe to print there. Message sites that 9ae88b95 already printed keep the registry.
 */
export const SHIPPED_CATALOG: HeldModelRegistry = {
	getAll: () => {
		shippedModels ??= getBundledProviders().flatMap(provider => getBundledModels(provider));
		return shippedModels;
	},
};

/**
 * A selector as a message prints it ({@link printableModelSelector}): a `provider/id` with a thinking level, never a
 * route, and no part of a model id the registry does not hold.
 */
export interface PrintedSelector {
	selector: string;
	/** The selector carried an `@upstream` route, which is not printed. */
	routeHidden: boolean;
	/**
	 * Part of the model id is not printed: a requested-id clone's suffix (`"suffix"`, `selector` naming its base
	 * model), or the whole id (`"id"`, `selector` naming the provider alone).
	 */
	idHidden?: "suffix" | "id";
}

/** What a message prints of a model id: an id, and whether a route or a suffix after it was left out. */
interface PrintableId {
	id: string;
	routeHidden: boolean;
	idHidden?: "suffix";
}

/**
 * The longest id that `known` names (in its own spelling) that `id` starts with up to a `:` or an `@`, and what a
 * message prints after it: an `@` part is a route, whatever it holds; a `:` part prints only as one of
 * {@link OPENROUTER_VARIANTS}, else as a hidden suffix, and an `@` after either is a route left out. Undefined where
 * `id` starts with no id `known` names. An `@` as the id's first character starts no route, since an id is never
 * empty.
 */
function longestKnownPrefix(id: string, known: (candidate: string) => string | undefined): PrintableId | undefined {
	for (let end = id.length - 1; end > 0; end--) {
		const mark = id[end];
		if (mark !== ":" && mark !== "@") continue;
		const base = known(id.slice(0, end));
		if (base === undefined) continue;
		if (mark === "@") return { id: base, routeHidden: true };
		const rest = id.slice(end + 1);
		const at = rest.indexOf("@");
		const word = at === -1 ? rest : rest.slice(0, at);
		// The word prints as stored; only the check is without regard to case.
		return OPENROUTER_VARIANTS[word.toLowerCase()] === true
			? { id: `${base}:${word}`, routeHidden: at !== -1 }
			: { id: base, routeHidden: at !== -1, idHidden: "suffix" };
	}
	return undefined;
}

/**
 * A lookup of `ids` that gives an id in its own spelling: the candidate itself where `ids` holds it exactly, else the
 * one id that matches it without regard to case, as the resolver finds ids. Where several ids differ only in case
 * (`qwen/qwen3-235b-a22b` and `Qwen/Qwen3-235B-A22B`, two models) and none matches exactly, it gives none, so a message
 * never names one of them for the other.
 */
function knownIds(ids: Iterable<string>): (candidate: string) => string | undefined {
	const exact = new Set<string>();
	// The one spelling of each lower-cased id, or null where it has several.
	const byLowerCase = new Map<string, string | null>();
	for (const id of ids) {
		exact.add(id);
		const key = id.toLowerCase();
		const spelled = byLowerCase.get(key);
		if (spelled === undefined) byLowerCase.set(key, id);
		else if (spelled !== id) byLowerCase.set(key, null);
	}
	return candidate => (exact.has(candidate) ? candidate : (byLowerCase.get(candidate.toLowerCase()) ?? undefined));
}

/**
 * What a message may print of `model`'s own id, checked against `registry`'s ids. A name that leaves nothing out (no
 * hidden id, suffix or route) is the id exactly as the model holds it; a catalog spelling prints only where the id is
 * cut ({@link cutModelId}).
 */
function printableModelId(
	model: Model<Api>,
	registry: HeldModelRegistry,
): { id: string | undefined; routeHidden?: boolean; idHidden?: "suffix" | "id" } {
	// Every kind: a held judge or image model is as printable as a chat model (`getAll()` alone is chat-only).
	const held = registry
		.getAll("all")
		.filter(candidate => candidate.provider === model.provider)
		.map(candidate => candidate.id);
	// A Bedrock inference-profile ARN is no catalog id: it prints only where the registry, not the shipped catalog,
	// decides, as 9ae88b95's message sites printed it.
	const printed = cutModelId(model, knownIds(held), registry !== SHIPPED_CATALOG);
	return printed.idHidden === undefined && printed.routeHidden !== true ? { id: model.id } : printed;
}

/**
 * Where {@link printableModelId} cuts `model`'s id: nowhere where the ids hold it (`known`, {@link knownIds}) or, with
 * `trustInferenceProfiles`, where it is an Amazon Bedrock inference-profile ARN, the only form the resolver builds such
 * a model from; otherwise after the longest held id it starts with up to a `:` or `@` ({@link longestKnownPrefix}, the
 * rule a gone identity follows too), and for an OpenRouter requested-id clone whose id holds no such id (a date
 * stripped from it) after the held model it was cloned from, with its suffix kept only where that is one of
 * {@link OPENROUTER_VARIANTS} and an `@` part left out as a route. Any other id is not printed.
 */
function cutModelId(
	model: Model<Api>,
	known: (candidate: string) => string | undefined,
	trustInferenceProfiles: boolean,
): { id: string | undefined; routeHidden?: boolean; idHidden?: "suffix" | "id" } {
	if (known(model.id) !== undefined) return { id: model.id };
	if (
		trustInferenceProfiles &&
		model.provider.toLowerCase() === AMAZON_BEDROCK_PROVIDER &&
		BEDROCK_INFERENCE_PROFILE_ARN.test(model.id)
	) {
		return { id: model.id };
	}
	const prefixed = longestKnownPrefix(model.id, known);
	if (prefixed) return prefixed;
	if (model.provider.toLowerCase() === "openrouter") {
		for (const fallbackId of getOpenRouterFallbackModelIds(model.id).slice(1)) {
			const base = known(fallbackId);
			if (base === undefined) continue;
			// An `@` the clone's id holds beyond its base's starts a route, whatever it holds.
			const routeHidden = model.id.split("@").length > base.split("@").length;
			const variant = model.id.toLowerCase().startsWith(`${base.toLowerCase()}:`)
				? model.id.slice(base.length + 1).toLowerCase()
				: undefined;
			return variant !== undefined && OPENROUTER_VARIANTS[variant] === true
				? { id: `${base}:${variant}`, routeHidden }
				: { id: base, routeHidden, idHidden: "suffix" };
		}
	}
	return { id: undefined, idHidden: "id" };
}

/**
 * What a message may print of the identity of a model the registry no longer holds. A name that leaves nothing out (no
 * hidden id, suffix or route) is the identity exactly as stored; a catalog spelling prints only where the identity is
 * cut ({@link cutGoneIdentity}).
 */
function printableGoneIdentity(identity: string): PrintedSelector {
	const printed = cutGoneIdentity(identity);
	return printed.idHidden === undefined && !printed.routeHidden ? { selector: identity, routeHidden: false } : printed;
}

/**
 * Where {@link printableGoneIdentity} cuts an identity: nowhere where it is a bundled catalog `provider/id`
 * ({@link knownIds}), so a catalog id that holds a `:` or `@` stays whole; else after the longest bundled id it starts
 * with up to a `:` or `@` ({@link longestKnownPrefix}, as a held model is cut), in that id's own spelling; else at the
 * first `@` that can start a route (one after the provider segment and the id's first character, since an id is never
 * empty), whatever the route holds, and an OpenRouter id again at its first `:` unless what follows is one of
 * {@link OPENROUTER_VARIANTS} (a requested-id clone's suffix). What comes before that `@` still prints. An identity
 * with no provider segment, which this code never writes, prints none of its text.
 */
function cutGoneIdentity(identity: string): PrintedSelector {
	const slash = identity.indexOf("/");
	if (slash <= 0) return { selector: "an unknown model", routeHidden: false, idHidden: "id" };
	const provider = identity.slice(0, slash);
	const known = knownIds(getBundledModels(provider as GeneratedProvider).map(model => model.id));
	if (known(identity.slice(slash + 1)) !== undefined) return { selector: identity, routeHidden: false };
	const prefixed = longestKnownPrefix(identity.slice(slash + 1), known);
	if (prefixed) {
		return { selector: `${provider}/${prefixed.id}`, routeHidden: prefixed.routeHidden, idHidden: prefixed.idHidden };
	}
	const at = identity.indexOf("@", slash + 2);
	const base = at === -1 ? identity : identity.slice(0, at);
	const routeHidden = at !== -1;
	if (provider.toLowerCase() === "openrouter") {
		const colon = base.indexOf(":", slash + 1);
		if (colon !== -1 && OPENROUTER_VARIANTS[base.slice(colon + 1).toLowerCase()] !== true) {
			return { selector: base.slice(0, colon), routeHidden, idHidden: "suffix" };
		}
	}
	return { selector: base, routeHidden };
}

/**
 * What a message may print of configured `selector` text that matched `model` (a fallback-chain entry, a role's model,
 * a wildcard's expansion), checked against `registry`'s ids, else undefined: a `provider/id`, never an `@upstream`
 * route, which is dropped whatever it holds (a key can be a valid route name), and of a model id only what
 * {@link printableModelId} allows. The text is trimmed, as the resolver reads it. A model whose id is printable as it
 * stands prints as its own catalog id (`model.id` for another provider's flat id, else `provider/id`) where the text
 * spells it, without the text's thinking level, which is configuration the catalog id does not hold; a suffix the
 * resolver discarded, a URL, or other text it did not match leaves the selector unprinted. A model whose id is not
 * printable as it stands prints as {@link printableModelId} allows, whatever the text.
 */
export function printableModelSelector(
	selector: string,
	model: Model<Api>,
	registry: HeldModelRegistry,
): PrintedSelector | undefined {
	const trimmed = selector.trim();
	const own = printableModelId(model, registry);
	if (own.id !== model.id || own.idHidden !== undefined || own.routeHidden === true) {
		return {
			selector: own.id === undefined ? model.provider : `${model.provider}/${own.id}`,
			routeHidden: own.routeHidden === true || splitUpstreamRouting(trimmed) !== undefined,
			idHidden: own.idHidden,
		};
	}
	const catalogIds = [model.id, formatModelString(model)];
	if (catalogIds.includes(trimmed)) return { selector: trimmed, routeHidden: false };
	const parsed = parseModelString(trimmed, MAX_THINKING_SUFFIX_OPTIONS);
	if (!parsed) return undefined;
	const named = `${parsed.provider}/${parsed.id}`;
	const routing = splitUpstreamRouting(named);
	const base = routing?.base ?? named;
	if (!catalogIds.includes(base)) return undefined;
	return { selector: base, routeHidden: routing !== undefined };
}

/**
 * What a message may print of a stored `identity`, the identity this code wrote for a model
 * ({@link formatModelStringWithRouting}), `model` being the model it names where the registry still holds one, checked
 * against `registry`'s ids ({@link printableModelId}), else the gone-identity rule ({@link printableGoneIdentity}). A
 * stored identity is not configured text: the printers read it without surrounding whitespace, so a catalog id stays
 * whole, and where nothing is hidden it prints byte for byte, as stored.
 */
export function printableModelIdentity(
	identity: string,
	model: Model<Api> | undefined,
	registry: HeldModelRegistry,
): PrintedSelector {
	const trimmed = identity.trim();
	const printed = model ? printableHeldIdentity(trimmed, model, registry) : printableGoneIdentity(trimmed);
	return printed.idHidden === undefined && !printed.routeHidden && printed.selector === trimmed
		? { selector: identity, routeHidden: false }
		: printed;
}

function printableHeldIdentity(identity: string, model: Model<Api>, registry: HeldModelRegistry): PrintedSelector {
	if (identity !== formatModelStringWithRouting(model)) {
		// An identity in another spelling than the model's own reads as text that matched it.
		return printableModelSelector(identity, model, registry) ?? printableGoneIdentity(identity);
	}
	const own = printableModelId(model, registry);
	return {
		selector: own.id === undefined ? model.provider : `${model.provider}/${own.id}`,
		routeHidden: identity !== formatModelString(model) || own.routeHidden === true,
		idHidden: own.idHidden,
	};
}

/**
 * How many models a printed name stands for, by what each left out: `ids`, the distinct model ids whose suffix or id
 * is not shown; `routes`, the models whose route is not shown; `unrouted`, whether the name also stands for a model
 * with no route.
 */
interface HiddenCounts {
	ids: number;
	routes: number;
	unrouted: boolean;
}

/** What a message says it left out of `printed`, for the models `counts` says it names (by default only itself). */
function hiddenNotes(
	printed: PrintedSelector,
	counts: HiddenCounts = { ids: 1, routes: printed.routeHidden ? 1 : 0, unrouted: false },
): string[] {
	const notes: string[] = [];
	if (printed.idHidden === "suffix")
		notes.push(counts.ids === 1 ? "suffix not shown" : `${counts.ids} suffixes not shown`);
	if (printed.idHidden === "id")
		notes.push(counts.ids === 1 ? "model id not shown" : `${counts.ids} model ids not shown`);
	const { routes, unrouted } = counts;
	if (routes === 1 && !unrouted) notes.push("route not shown");
	else if (routes > 0) notes.push(`${unrouted ? "also " : ""}${routes} route${routes === 1 ? "" : "s"} not shown`);
	return notes;
}

function describePrinted(printed: PrintedSelector, counts?: HiddenCounts): string {
	const notes = hiddenNotes(printed, counts);
	return notes.length > 0 ? `${printed.selector} (${notes.join(", ")})` : printed.selector;
}

/**
 * How an error returned to a parent names a model by the identity this code wrote for it
 * ({@link formatModelStringWithRouting}), `model` being the model it names where the registry still holds one:
 * as {@link printableModelIdentity} prints it, with what it left out.
 */
export function describeModelIdentity(
	identity: string,
	model: Model<Api> | undefined,
	registry: HeldModelRegistry,
): string {
	return describePrinted(printableModelIdentity(identity, model, registry));
}

/**
 * The part of a fallback chain that asked for a refused match, as a message may print it: an entry of
 * `retry.fallbackChains["<key>"]` by its spelling when that is printable exactly as written, else by its 1-based
 * position, with what it named (a wildcard's expansion, or the held catalog id of an entry with a route, a hidden
 * suffix or a thinking level); or the model of a role whose chain it heads (`modelRoles.<role>`). A value is
 * undefined where configuration text may not be printed; `quotableFallbackChainSource`
 * (session/retry-fallback-chains) builds every value of this type.
 */
export type FallbackChainSource =
	| {
			kind: "entry";
			key: string | undefined;
			position: number;
			spelling: string | undefined;
			named: PrintedSelector | undefined;
	  }
	| { kind: "role"; role: string | undefined; model: PrintedSelector | undefined };

/** A match {@link swapsToUncredentialedProvider} refused; `via` is set when a fallback chain asked for it. */
export interface RefusedMatch {
	model: Model<Api>;
	via?: FallbackChainSource;
}

/** How a not-found message names the part of a fallback chain that asked for a match. */
function describeFallbackChainSource(via: FallbackChainSource): string {
	if (via.kind === "role") {
		const model =
			via.model === undefined ? "" : ` (${[`"${via.model.selector}"`, ...hiddenNotes(via.model)].join(", ")})`;
		return via.role === undefined ? `the model of a role not shown${model}` : `model role "${via.role}"${model}`;
	}
	const key = via.key === undefined ? "a chain whose key is not shown" : `"${via.key}"`;
	const named = via.named === undefined ? "" : ` (${[via.named.selector, ...hiddenNotes(via.named)].join(", ")})`;
	return via.spelling === undefined
		? `fallback chain entry ${via.position} of ${key}${named}`
		: `fallback chain entry "${via.spelling}"${named} of ${key}`;
}

/**
 * The clause a "not found" message adds for a match {@link swapsToUncredentialedProvider} refused, naming the part
 * of a fallback chain that asked for it when one did, and the match as {@link describeModelIdentity} names it against
 * {@link SHIPPED_CATALOG}: a model id from the bundled catalog, else its provider alone. 9ae88b95 printed none of this
 * clause, so a configured or discovered id never prints in it, whatever registry holds it.
 */
export function refusedSwapNote(model: Model<Api>, via?: FallbackChainSource): string {
	const printed = printableModelIdentity(formatModelString(model), model, SHIPPED_CATALOG);
	const name = describePrinted(printed);
	const matched = via ? `${describeFallbackChainSource(via)} matched ${name}` : `${name} matched`;
	const select = printed.idHidden === "id" ? "by its full id" : "by that name";
	return ` (${matched}, but ${model.provider} has no credentials; add them, then select it ${select})`;
}

/**
 * Resolve the first of `patterns` that matches in `models` and that `accept`
 * (when given) takes; patterns are already expanded, never role names.
 */
function resolveExpandedModelPatterns(
	patterns: readonly string[],
	models: Model<Api>[],
	options?: { settings?: Settings; matchPreferences?: ModelMatchPreferences },
	accept?: (model: Model<Api>, pattern: string) => boolean,
): ResolvedModelRoleValue {
	let warning: string | undefined;
	const matchPreferences = mergeModelMatchPreferences(options?.settings, options?.matchPreferences);
	// Build the O(n) preference context (model-order map over all available
	// models) once and reuse it across every fallback pattern instead of
	// rebuilding it per pattern inside parseModelPattern.
	const preferenceContext = buildPreferenceContext(models, matchPreferences);
	for (const [patternIndex, pattern] of patterns.entries()) {
		const resolved = matchPatternWithContext(pattern, models, preferenceContext);
		if (resolved.model && (accept === undefined || accept(resolved.model, pattern))) {
			return {
				model: resolved.model,
				matchedPatternIndex: patternIndex,
				thinkingLevel: resolved.explicitThinkingLevel
					? resolved.thinkingLevel === AUTO_THINKING
						? AUTO_THINKING
						: (resolveThinkingLevelForModel(resolved.model, resolved.thinkingLevel) ?? resolved.thinkingLevel)
					: resolved.thinkingLevel,
				explicitThinkingLevel: resolved.explicitThinkingLevel,
				warning: resolved.warning,
			};
		}
		if (!warning && resolved.warning) {
			warning = resolved.warning;
		}
	}
	return { model: undefined, thinkingLevel: undefined, explicitThinkingLevel: false, warning };
}

/**
 * Find an exact explicit provider/model match.
 */
function findExactModelReferenceMatch(modelReference: string, availableModels: Model<Api>[]): Model<Api> | undefined {
	const trimmedReference = modelReference.trim();
	if (!trimmedReference) {
		return undefined;
	}

	const slashIndex = trimmedReference.indexOf("/");
	if (slashIndex !== -1) {
		const provider = trimmedReference.substring(0, slashIndex).trim();
		const modelId = trimmedReference.substring(slashIndex + 1).trim();
		if (provider && modelId) {
			return resolveProviderModelReference(provider, modelId, availableModels);
		}
	}
	return undefined;
}
/**
 * The single model-matching engine. Tries, in order:
 * 1. exact `provider/id` reference (variant-alias and OpenRouter routed/date
 *    fallbacks included),
 * 2. exact bare id (preference-ranked),
 * 3. retired effort-tier variant alias (collapsed catalog entries),
 * 4. substring match with the alias-vs-dated pick.
 * A selector whose prefix names a known provider stops after the exact phases:
 * it never falls back to a sibling id. Returns the matched model or undefined.
 *
 * `exactOnly` stops after the exact phases (1-3), skipping the substring
 * fallback (4). Callers use it to resolve the full selector exactly before
 * a trailing `:<level>` thinking suffix is split off, so the suffix can never
 * be absorbed into a longer sibling id (e.g. `kimi-for-coding:high`
 * must not match `kimi-for-coding-highspeed`).
 */
function matchModel(
	modelPattern: string,
	availableModels: Model<Api>[],
	context: ModelPreferenceContext,
	options?: { exactOnly?: boolean },
): Model<Api> | undefined {
	const exactRefMatch = findExactModelReferenceMatch(modelPattern, availableModels);
	if (exactRefMatch) {
		return exactRefMatch;
	}

	// Exact ID match (case-insensitive) — this must happen before the
	// provider-qualified cut-off below so raw IDs that contain slashes (for example OpenRouter model
	// IDs like "openai/gpt-4o:extended") still resolve as IDs instead of being
	// misread as a provider-qualified selector. A provider-qualified pattern
	// whose named provider carries the id stays locked to that provider when its
	// only exact-id matches live on a different provider (isProviderLockedCrossMatch).
	const lowerPattern = modelPattern.toLowerCase();
	const exactMatches = availableModels.filter(m => m.id.toLowerCase() === lowerPattern);
	if (exactMatches.length > 0) {
		const unlockedMatches = exactMatches.filter(m => !isProviderLockedCrossMatch(modelPattern, m));
		if (unlockedMatches.length > 0) {
			return pickPreferredModel(unlockedMatches, context);
		}
		return undefined;
	}

	const bedrockInferenceProfile = resolveBedrockInferenceProfileModelId(modelPattern, availableModels);
	if (bedrockInferenceProfile) {
		return bedrockInferenceProfile;
	}

	// Retired effort-tier variant ids (bare, no provider prefix) resolve to
	// their collapsed logical model; models from the providers whose table
	// declared the alias win ties. Auto-derived `X-thinking` pairs resolve
	// through the grammar fallback.
	const bareAlias = resolveBareVariantSelector(modelPattern);
	const bareAliasTargetId = bareAlias?.id ?? stripThinkingVariantSuffix(modelPattern);
	if (bareAliasTargetId) {
		const lowerAliasTarget = bareAliasTargetId.toLowerCase();
		const aliasMatches = availableModels.filter(m => m.id.toLowerCase() === lowerAliasTarget);
		if (aliasMatches.length > 0) {
			const preferred = bareAlias ? aliasMatches.filter(m => bareAlias.providers.includes(m.provider)) : [];
			return pickPreferredModel(preferred.length > 0 ? preferred : aliasMatches, context);
		}
	}

	// Exact phases exhausted. Fuzzy/substring fallbacks (below) subsequence-match
	// the whole pattern and would let a trailing `:<level>` thinking suffix bleed
	// into a longer sibling id; callers that still hold an unstripped suffix ask
	// for exact-only so the suffix is split off before any fuzzy attempt.
	if (options?.exactOnly) {
		return undefined;
	}
	// A `provider/modelId` selector naming a known provider resolves exactly or
	// not at all: the exact phases above already covered its ids and aliases, and
	// fuzzy-matching within the provider would silently run a sibling model
	// (`anthropic/claude-haiku-5-5` → `claude-haiku-4-5`). Returning undefined also
	// lets the aggregator routing fallback apply `@upstream` slugs.
	const slashIndex = modelPattern.indexOf("/");
	if (slashIndex !== -1) {
		const lowerProvider = modelPattern.substring(0, slashIndex).toLowerCase();
		// Known means in this candidate set, a catalog provider (KDL), even one
		// with no bundled rows or credentials, or one the caller knows otherwise (a
		// discovery provider with an empty cache): absent from an availability-filtered
		// pool, its selector must still not fall through to another provider's raw
		// ids (`google/gemini-2.5` → OpenRouter's `google/gemini-2.5-*`).
		if (
			availableModels.some(m => m.provider.toLowerCase() === lowerProvider) ||
			providerEntry(lowerProvider) ||
			context.isKnownProvider?.(lowerProvider)
		) {
			return undefined;
		}
		// The prefix is not a known provider, so treat the slash as part of the
		// raw model ID and continue with generic matching.
	}

	// No exact match - fall back to partial matching
	const matches = availableModels.filter(
		m => m.id.toLowerCase().includes(lowerPattern) || m.name?.toLowerCase().includes(lowerPattern),
	);

	if (matches.length === 0) {
		return undefined;
	}

	// Separate into aliases and dated versions
	const aliases = matches.filter(m => isAlias(m.id));
	const datedVersions = matches.filter(m => !isAlias(m.id));

	if (aliases.length > 0) {
		return pickPreferredModel(aliases, context);
	}
	if (datedVersions.length === 0) return undefined;

	if (datedVersions.length === 1) {
		return datedVersions[0];
	}

	const sortedById = [...datedVersions].sort((a, b) => b.id.localeCompare(a.id));
	const topId = sortedById[0]?.id;
	if (!topId) return undefined;
	const topCandidates = sortedById.filter(model => model.id === topId);
	return pickPreferredModel(topCandidates, context);
}

/**
 * The not-found hint for a `provider/id` selector: ` Did you mean a, b, c?` naming up
 * to three ids of that provider that fuzzy-match the id (thinking suffix ignored),
 * or `""` when the selector names no known provider or nothing is close.
 * Provider-qualified selectors never resolve to these; they only feed the message.
 */
export function providerModelHint(selector: string, models: readonly Model<Api>[]): string {
	const slashIndex = selector.indexOf("/");
	if (slashIndex === -1) return "";
	const lowerProvider = selector.slice(0, slashIndex).toLowerCase();
	const modelId = splitThinkingSuffix(selector.slice(slashIndex + 1), -1, MAX_THINKING_SUFFIX_OPTIONS).base;
	const nearMatches = models
		.filter(model => model.provider.toLowerCase() === lowerProvider)
		.map(model => ({ model, match: fuzzyMatch(modelId, model.id) }))
		.filter(entry => entry.match.matches)
		.sort((a, b) => a.match.score - b.match.score)
		.slice(0, 3)
		.map(entry => formatModelString(entry.model));
	return nearMatches.length > 0 ? ` Did you mean ${nearMatches.join(", ")}?` : "";
}

/**
 * The message for model patterns that resolve to no model: `Model "<pattern>" not found`, or
 * `Model one of "<a>", "<b>" not found`; a single provider-qualified pattern also names its
 * provider's closest ids ({@link providerModelHint} over `models`). `refused`, a match
 * {@link swapsToUncredentialedProvider} refused, is named with the part of a fallback chain that
 * asked for it, if one did ({@link refusedSwapNote}), so a user who meant it can select it outright.
 */
export function modelNotFoundMessage(
	patterns: readonly string[],
	models: readonly Model<Api>[],
	refused?: RefusedMatch,
): string {
	const requested =
		patterns.length === 1 ? `"${patterns[0]}"` : `one of ${patterns.map(pattern => `"${pattern}"`).join(", ")}`;
	const hint = patterns.length === 1 ? providerModelHint(patterns[0], models) : "";
	const note = refused ? refusedSwapNote(refused.model, refused.via) : "";
	return `Model ${requested} not found${note}${hint ? `.${hint}` : ""}`;
}

/**
 * Recover the effort a retired wire-tier id (e.g. `gemini-3.8-flash-high`) implied before it was
 * collapsed into a logical model. Only a route owned by exactly one level carries intent: the
 * model's default wire id and ids shared by several levels imply nothing, so the caller's level
 * still applies.
 */
function inferWireRouteThinkingLevel(pattern: string, model: Model<Api>): ConfiguredThinkingLevel | undefined {
	const routing = model.thinking?.effortRouting;
	if (!routing) return undefined;
	const normalized = pattern.trim().toLowerCase();
	const providerPrefix = `${model.provider.toLowerCase()}/`;
	const wireId = normalized.startsWith(providerPrefix) ? normalized.slice(providerPrefix.length) : normalized;
	if (wireId === model.id.toLowerCase() || wireId === model.requestModelId?.toLowerCase()) return undefined;

	const levels = [ThinkingLevel.Off, ...(model.thinking?.efforts ?? [])];
	const matches = levels.filter(level => routing[level]?.toLowerCase() === wireId);
	return matches.length === 1 ? parseConfiguredThinkingLevel(matches[0]) : undefined;
}

export interface ParsedModelResult {
	model: Model<Api> | undefined;
	/** Thinking level if explicitly specified in pattern, undefined otherwise */
	thinkingLevel?: ConfiguredThinkingLevel;
	/** Upstream provider slug from an `@upstream` routing selector, if present. */
	upstream?: string;
	warning: string | undefined;
	explicitThinkingLevel: boolean;
}

/**
 * Parse a pattern to extract model and thinking level.
 * Handles models with colons in their IDs (e.g., OpenRouter's :exacto suffix).
 *
 * 1. Try to match the full pattern as a model
 * 2. If it names a collapsed wire route, preserve that route's thinking level
 * 3. If not found and it has colons, split on the last colon:
 *    - If the suffix is a valid thinking level, use it and recurse on the prefix
 *    - If the suffix is invalid, warn and recurse on the prefix
 *
 * @internal Exported for testing
 */
function parseModelPatternWithContext(
	pattern: string,
	availableModels: Model<Api>[],
	context: ModelPreferenceContext,
	options?: { allowInvalidThinkingSelectorFallback?: boolean },
): ParsedModelResult {
	// Exact match on the full pattern first (no fuzzy): a literal id that
	const exactMatch = matchModel(pattern, availableModels, context, { exactOnly: true });
	if (exactMatch) {
		const thinkingLevel = inferWireRouteThinkingLevel(pattern, exactMatch);
		return {
			model: exactMatch,
			thinkingLevel,
			warning: undefined,
			explicitThinkingLevel: thinkingLevel !== undefined,
		};
	}

	// Prefer a fuzzy match whose actual id ends in the suffix, preserving
	// shorthand selectors for literal tier models such as `router:low`. Other
	// fuzzy results (e.g. `kimi-for-coding-highspeed`) cannot absorb the suffix.
	const { base, level } = splitThinkingSuffix(pattern, -1, MAX_THINKING_SUFFIX_OPTIONS);
	if (level) {
		const literalSuffixMatch = matchModel(pattern, availableModels, context);
		if (literalSuffixMatch?.id.toLowerCase().endsWith(`:${level}`)) {
			return {
				model: literalSuffixMatch,
				thinkingLevel: undefined,
				warning: undefined,
				explicitThinkingLevel: false,
			};
		}

		// Strip a valid thinking suffix and recurse before accepting any other
		// fuzzy match, so `:<level>` cannot be absorbed into a longer sibling
		// id (e.g. `kimi-for-coding:high` must not match
		// `kimi-for-coding-highspeed`). `max` is accepted only after the exact
		// match above failed, so literal model IDs ending in `:max` keep winning.
		const result = parseModelPatternWithContext(base, availableModels, context, options);
		if (result.model) {
			// Only use this thinking level if no warning from inner recursion
			const explicitThinkingLevel = !result.warning;
			return {
				model: result.model,
				thinkingLevel: explicitThinkingLevel ? level : undefined,
				warning: result.warning,
				explicitThinkingLevel,
			};
		}
		return result;
	}

	// No valid thinking suffix: fall back to fuzzy/substring matching on the
	// whole pattern.
	const fallbackMatch = matchModel(pattern, availableModels, context);
	if (fallbackMatch) {
		return { model: fallbackMatch, thinkingLevel: undefined, warning: undefined, explicitThinkingLevel: false };
	}

	const lastColonIndex = pattern.lastIndexOf(":");
	if (lastColonIndex === -1) {
		// No colons, pattern simply doesn't match any model
		return { model: undefined, thinkingLevel: undefined, warning: undefined, explicitThinkingLevel: false };
	}
	const prefix = pattern.substring(0, lastColonIndex);
	const suffix = pattern.substring(lastColonIndex + 1);

	const allowFallback = options?.allowInvalidThinkingSelectorFallback ?? true;
	if (!allowFallback) {
		return { model: undefined, thinkingLevel: undefined, warning: undefined, explicitThinkingLevel: false };
	}

	// Invalid suffix - recurse on prefix and warn
	const result = parseModelPatternWithContext(prefix, availableModels, context, options);
	if (result.model) {
		return {
			model: result.model,
			thinkingLevel: undefined,
			warning: `Invalid thinking level "${suffix}" in pattern "${pattern}". Using default instead.`,
			explicitThinkingLevel: false,
		};
	}
	return result;
}

/** Match a single pattern with a pre-built preference context (direct match plus
 *  the `@upstream` routing fallback), so role resolution can reuse one context
 *  across every fallback pattern instead of rebuilding it per pattern. */
function matchPatternWithContext(
	pattern: string,
	availableModels: Model<Api>[],
	context: ModelPreferenceContext,
	options?: { allowInvalidThinkingSelectorFallback?: boolean },
): ParsedModelResult {
	const direct = parseModelPatternWithContext(pattern, availableModels, context, options);
	if (direct.model) return direct;

	// No direct match: a trailing `@upstream` may be a provider-routing selector.
	// Only honor it when the base resolves to an aggregator model (OpenRouter /
	// Vercel Gateway); otherwise `@` stays part of the id and `direct` stands.
	const routing = splitUpstreamRouting(pattern);
	if (routing) {
		const routed = parseModelPatternWithContext(routing.base, availableModels, context, options);
		if (routed.model && supportsUpstreamRouting(routed.model)) {
			return { ...routed, model: applyUpstreamRouting(routed.model, routing.upstream), upstream: routing.upstream };
		}
	}
	return direct;
}

export function parseModelPattern(
	pattern: string,
	availableModels: Model<Api>[],
	preferences?: ModelMatchPreferences,
	options?: { allowInvalidThinkingSelectorFallback?: boolean },
): ParsedModelResult {
	return matchPatternWithContext(
		pattern,
		availableModels,
		buildPreferenceContext(availableModels, preferences),
		options,
	);
}

const DEFAULT_MODEL_ROLE = "default";
const MODEL_ROLE_ALIAS_PREFIXES = [MODEL_ROLE_ALIAS_PREFIX, LEGACY_MODEL_ROLE_ALIAS_PREFIX];

function isModelRole(role: string): role is ModelRole {
	return (MODEL_ROLE_IDS as string[]).includes(role);
}

/**
 * Minimum colon index for splitting a `:<level>` suffix off a role alias, or
 * `undefined` when `value` is not role-alias shaped. Doubles as the slice
 * offset of the role name for prefixed aliases (`@role`, `pi/role`); the bare
 * `*` default alias returns 0 because its colon sits immediately after the
 * one-character token (`*:xhigh`).
 */
function modelRoleAliasPrefixLength(value: string): number | undefined {
	if (value === DEFAULT_MODEL_ROLE_ALIAS || value.startsWith(`${DEFAULT_MODEL_ROLE_ALIAS}:`)) return 0;
	return MODEL_ROLE_ALIAS_PREFIXES.find(prefix => value.startsWith(prefix))?.length;
}

function getModelRoleAlias(value: string, settings?: ModelRoleLookup): string | undefined {
	const normalized = value.trim();
	const prefixLength = modelRoleAliasPrefixLength(normalized);
	if (prefixLength === undefined) return undefined;

	const candidate = normalized === DEFAULT_MODEL_ROLE_ALIAS ? DEFAULT_MODEL_ROLE : normalized.slice(prefixLength);
	if (isModelRole(candidate) || settings?.getModelRole(candidate) !== undefined) return candidate;
	return undefined;
}

/** Normalize comma-separated or array model selectors into an ordered pattern list. */
export function normalizeModelPatternList(value: string | string[] | undefined): string[] {
	if (!value) return [];
	const patterns = Array.isArray(value) ? value.flatMap(pattern => pattern.split(",")) : value.split(",");
	return patterns.map(pattern => pattern.trim()).filter(Boolean);
}

/**
 * Extract the first explicit model-role alias from a raw model selection.
 *
 * This intentionally runs before role expansion so callers can retain the
 * source identity (`@smol`, `pi/slow`, or `*`) even when it resolves to a
 * concrete provider/model or inherited fallback. Bare role names and explicit
 * provider/model selectors are not role aliases.
 */
export function resolveExplicitModelRole(
	value: string | string[] | undefined,
	settings?: ModelRoleLookup,
): string | undefined {
	for (const pattern of normalizeModelPatternList(value)) {
		const prefixLength = modelRoleAliasPrefixLength(pattern);
		if (prefixLength === undefined) continue;
		const { base } = splitThinkingSuffix(pattern, prefixLength, MAX_THINKING_SUFFIX_OPTIONS);
		const role = getModelRoleAlias(base, settings);
		if (role) return role;
	}
	return undefined;
}

function isSessionInheritedAgentPattern(value: string): boolean {
	return (
		value === DEFAULT_MODEL_ROLE ||
		value === formatModelRoleAlias(DEFAULT_MODEL_ROLE) ||
		value === DEFAULT_MODEL_ROLE_ALIAS ||
		value === `${LEGACY_MODEL_ROLE_ALIAS_PREFIX}${DEFAULT_MODEL_ROLE}` ||
		value === formatModelRoleAlias("task") ||
		value === `${LEGACY_MODEL_ROLE_ALIAS_PREFIX}task`
	);
}

function shouldInheritDefaultBeforePriority(role: ModelRole): boolean {
	return role === "smol" || role === "slow";
}

/**
 * Roles that have no catalog default chain (`roleDefaultModels()`) reuse another role's
 * list. The advisor — a second-opinion reviewer — uses a configured `slow`
 * role before that list, but never inherits the primary's model when `slow`
 * is unset, so it stays a distinct strong model out of the box. The `tiny`
 * role — the override for online title/classifier tasks — resolves through
 * `smol` so it picks the same configured, inherited, or built-in fast model.
 * The `memory` role first reuses a configured/effective `tiny` role, then the
 * same `smol` priority list. The `widget` role — the author of background-job
 * widget specs — resolves exactly like `smol` until configured on its own.
 */
const ROLE_PRIORITY_ALIAS: Partial<Record<ModelRole, string>> = {
	advisor: "slow",
	memory: "smol",
	tiny: "smol",
	widget: "smol",
};

interface ConfiguredRoleFallback {
	role: ModelRole;
	/** Skip the target role's default inheritance when it has no explicit configuration. */
	configuredOnly: boolean;
}

const ROLE_CONFIGURED_FALLBACK: Partial<Record<ModelRole, ConfiguredRoleFallback>> = {
	advisor: { role: "slow", configuredOnly: true },
	memory: { role: "tiny", configuredOnly: false },
	tiny: { role: "smol", configuredOnly: false },
	widget: { role: "smol", configuredOnly: false },
};

function hasOwnKey<T extends object>(value: T, key: PropertyKey): key is keyof T {
	return Object.hasOwn(value, key);
}

/** Built-in priority patterns for a role, following {@link ROLE_PRIORITY_ALIAS}. */
export function rolePriorityDefaults(role: string): string[] {
	const alias = hasOwnKey(ROLE_PRIORITY_ALIAS, role) ? ROLE_PRIORITY_ALIAS[role] : undefined;
	const key = alias ?? role;
	const defaults = roleDefaultModels();
	return hasOwnKey(defaults, key) ? normalizeModelPatternList([...defaults[key]]) : [];
}

/** Resolve aliases inside a configured pattern list without leaking cycles to model matching. */
function resolveNestedRolePatterns(
	value: string | string[],
	roleDefaults: string[],
	settings: ModelRoleLookup | undefined,
	visited: Set<string>,
): string[] {
	const resolved: string[] = [];
	for (const pattern of normalizeModelPatternList(value)) {
		const { base: aliasCandidate, level: thinkingLevel } = splitThinkingSuffix(
			pattern,
			modelRoleAliasPrefixLength(pattern) ?? LEGACY_MODEL_ROLE_ALIAS_PREFIX.length,
			MAX_THINKING_SUFFIX_OPTIONS,
		);
		const aliasRole = getModelRoleAlias(aliasCandidate, settings);
		if (!aliasRole) {
			resolved.push(pattern);
			continue;
		}
		if (visited.has(aliasRole)) {
			resolved.push(
				...(thinkingLevel
					? roleDefaults.map(defaultPattern => `${defaultPattern}:${thinkingLevel}`)
					: roleDefaults),
			);
			continue;
		}

		const recursed = resolveConfiguredRolePattern(pattern, settings, new Set(visited));
		if (recursed) resolved.push(...recursed);
	}
	return resolved;
}

function resolveDefaultInheritedPatterns(
	role: ModelRole,
	configuredDefault: string | undefined,
	roleDefaults: string[],
	settings: ModelRoleLookup | undefined,
	visited: Set<string>,
): string[] {
	if (!shouldInheritDefaultBeforePriority(role) || !configuredDefault) return [];
	return resolveNestedRolePatterns(configuredDefault, roleDefaults, settings, visited);
}

function resolveConfiguredRolePattern(
	value: string,
	settings?: ModelRoleLookup,
	visited: Set<string> = new Set(),
): string[] | undefined {
	const normalized = value.trim();
	if (!normalized) return undefined;

	const { base: aliasCandidate, level: thinkingLevel } = splitThinkingSuffix(
		normalized,
		modelRoleAliasPrefixLength(normalized) ?? LEGACY_MODEL_ROLE_ALIAS_PREFIX.length,
		MAX_THINKING_SUFFIX_OPTIONS,
	);
	const role = getModelRoleAlias(aliasCandidate, settings);
	if (!role) return [normalized];
	if (visited.has(role)) return undefined;
	visited.add(role);

	const configured = settings?.getModelRole(role)?.trim();
	const configuredDefault = settings?.getModelRole(DEFAULT_MODEL_ROLE)?.trim();
	// Built-in defaults chain to other roles (judge: `@tiny`, `@smol`, `@default`). Left unexpanded, the
	// matcher reads them as literal ids and `@default` fuzzy-matches Vertex ids like `claude-opus-4-8@default`.
	const roleDefaults = isModelRole(role)
		? resolveNestedRolePatterns(rolePriorityDefaults(role), [], settings, visited)
		: [];
	const configuredFallback = isModelRole(role) ? ROLE_CONFIGURED_FALLBACK[role] : undefined;
	const fallbackPatterns =
		configured ||
		!configuredFallback ||
		(configuredFallback.configuredOnly && !settings?.getModelRole(configuredFallback.role)?.trim())
			? undefined
			: resolveConfiguredRolePattern(formatModelRoleAlias(configuredFallback.role), settings, new Set(visited));
	const resolved = configured
		? resolveNestedRolePatterns(configured, roleDefaults, settings, visited)
		: fallbackPatterns
			? fallbackPatterns
			: isModelRole(role)
				? resolveDefaultInheritedPatterns(role, configuredDefault, roleDefaults, settings, visited)
				: roleDefaults;
	if (resolved.length === 0) {
		resolved.push(...roleDefaults);
	}
	if (resolved.length === 0) {
		return undefined;
	}

	return thinkingLevel ? resolved.map(pattern => `${pattern}:${thinkingLevel}`) : resolved;
}

/**
 * Expand a role alias like "@smol" to the configured model string.
 */
export function expandRoleAlias(value: string, settings?: ModelRoleLookup): string {
	const normalized = value.trim();
	if (normalized === DEFAULT_MODEL_ROLE) {
		return settings?.getModelRole("default") ?? value;
	}

	const resolved = resolveConfiguredRolePattern(value, settings)?.[0];
	return resolved ?? value;
}

export function resolveConfiguredModelPatterns(
	value: string | string[] | undefined,
	settings?: ModelRoleLookup,
): string[] {
	const patterns = normalizeModelPatternList(value);
	return patterns.flatMap(pattern => {
		const resolved = resolveConfiguredRolePattern(pattern, settings);
		return resolved ?? [];
	});
}
export interface AgentModelPatternResolutionOptions {
	/** Highest-priority request selector, when supplied by a caller. */
	requestModel?: string | string[];
	settingsOverride?: string | string[];
	agentModel?: string | string[];
	settings?: Settings;
	/** The parent's model a child inherits when nothing else names one: its requested model, then its candidates. */
	activeModelPattern?: string | string[];
	fallbackModelPattern?: string;
}

interface EffectiveAgentModelSelection {
	source?: string | string[];
	patterns: string[];
}

function resolveEffectiveAgentModelSelection(
	options: AgentModelPatternResolutionOptions,
): EffectiveAgentModelSelection {
	const { requestModel, settingsOverride, agentModel, settings, activeModelPattern, fallbackModelPattern } = options;

	const requestPatterns = resolveConfiguredModelPatterns(requestModel, settings);
	if (requestPatterns.length > 0) {
		return { source: requestModel, patterns: requestPatterns };
	}

	const overridePatterns = resolveConfiguredModelPatterns(settingsOverride, settings);
	if (overridePatterns.length > 0) {
		return { source: settingsOverride, patterns: overridePatterns };
	}

	const normalizedAgentPatterns = normalizeModelPatternList(agentModel);
	const configuredAgentPatterns = resolveConfiguredModelPatterns(agentModel, settings);
	const singleAgentPattern = normalizedAgentPatterns.length === 1 ? normalizedAgentPatterns[0] : undefined;
	const agentInheritsSessionModel = singleAgentPattern ? isSessionInheritedAgentPattern(singleAgentPattern) : false;
	if (configuredAgentPatterns.length > 0) {
		if (
			singleAgentPattern === formatModelRoleAlias("task") ||
			singleAgentPattern === `${LEGACY_MODEL_ROLE_ALIAS_PREFIX}task`
		) {
			return { source: agentModel, patterns: configuredAgentPatterns };
		}
		if (!agentInheritsSessionModel) return { source: agentModel, patterns: configuredAgentPatterns };
	}

	const inheritedPatterns = normalizeModelPatternList(activeModelPattern);
	const fallback =
		inheritedPatterns.length > 0
			? inheritedPatterns
			: fallbackModelPattern?.trim() || settings?.getModelRole("default")?.trim() || "";
	return { patterns: resolveConfiguredModelPatterns(fallback, settings) };
}

/** Effective agent model patterns paired with the pre-expansion role alias behind them. */
export interface AgentModelSelection {
	/** Expanded model patterns to spawn with. */
	patterns: string[];
	/** Role alias the patterns came from (`@task` -> `task`), when the source named one. */
	role: string | undefined;
	/** Set when no request, override or agent definition named a model, so the patterns are the parent session's. */
	inherited?: true;
}

/**
 * Resolve an agent's model patterns together with the role identity they were
 * expanded from. Spawn paths MUST take both from this single call: the child's
 * inherited retry-fallback chain is keyed off the role, which the expansion
 * discards, and deriving the two halves separately is how they drift apart.
 */
export function resolveAgentModelSelection(options: AgentModelPatternResolutionOptions): AgentModelSelection {
	const { source, patterns } = resolveEffectiveAgentModelSelection(options);
	if (source === undefined) return { patterns, role: undefined, inherited: true };
	return { patterns, role: resolveExplicitModelRole(source, options.settings) };
}

/** Effective agent model patterns alone, for callers with no interest in role identity. */
export function resolveAgentModelPatterns(options: AgentModelPatternResolutionOptions): string[] {
	return resolveEffectiveAgentModelSelection(options).patterns;
}

/** Default prewalk hand-off target when no explicit target is configured. */
export const DEFAULT_PREWALK_TARGET = "@smol";

export interface AgentPrewalkResolutionOptions {
	/** `task.agentPrewalk` settings value for this agent: `"on"`, `"off"`, or a model pattern. */
	settingsOverride?: string;
	/** Agent definition `prewalk` frontmatter: `true` = default target, string = custom target pattern. */
	agentPrewalk?: boolean | string;
}

/**
 * Effective prewalk target pattern for a subagent, or `undefined` when prewalk
 * is disabled. The settings override decides enablement first ("off" wins,
 * "on" enables with the agent's own target or {@link DEFAULT_PREWALK_TARGET},
 * any other value is a custom target pattern); otherwise the agent
 * definition's `prewalk` field applies. Role aliases in the returned pattern
 * are expanded later by {@link resolveModelOverride}.
 */
export function resolveAgentPrewalkPattern(options: AgentPrewalkResolutionOptions): string | undefined {
	const agentPattern =
		typeof options.agentPrewalk === "string" && options.agentPrewalk.trim() ? options.agentPrewalk.trim() : undefined;
	const override = options.settingsOverride?.trim();
	if (override) {
		const lowered = override.toLowerCase();
		if (lowered === "off" || lowered === "false") return undefined;
		if (lowered === "on" || lowered === "true") return agentPattern ?? DEFAULT_PREWALK_TARGET;
		return override;
	}
	if (options.agentPrewalk === true) return DEFAULT_PREWALK_TARGET;
	return agentPattern;
}

export interface AgentAdvisorResolutionOptions {
	/** `task.agentAdvisor` settings value for this agent: `"on"`, `"off"`, or a model pattern. */
	settingsOverride?: string;
	/** Agent definition `advisor` frontmatter: `true` = default advisor-role model, string = custom model pattern. */
	agentAdvisor?: boolean | string;
}

/** Effective advisor for one spawned agent: absent `model` resolves through the `advisor` role. */
export interface AgentAdvisorSelection {
	model?: string;
}

/**
 * Effective advisor selection for a subagent, or `undefined` when the agent
 * runs unadvised. The settings override decides enablement first ("off" wins,
 * "on" enables with the agent's own model pattern or the `advisor` role, any
 * other value is a custom model pattern); otherwise the agent definition's
 * `advisor` field applies. Callers expand a returned pattern against the
 * owner's roles (`resolveAgentAdvisorRolePattern`) before it lands on the
 * spawned session's `modelRoles.advisor`, so `@advisor` cannot point at itself.
 */
export function resolveAgentAdvisorSelection(
	options: AgentAdvisorResolutionOptions,
): AgentAdvisorSelection | undefined {
	const agentPattern =
		typeof options.agentAdvisor === "string" && options.agentAdvisor.trim() ? options.agentAdvisor.trim() : undefined;
	const override = options.settingsOverride?.trim();
	if (override) {
		const lowered = override.toLowerCase();
		if (lowered === "off" || lowered === "false") return undefined;
		if (lowered === "on" || lowered === "true") return { model: agentPattern };
		return { model: override };
	}
	if (options.agentAdvisor === true) return {};
	return agentPattern ? { model: agentPattern } : undefined;
}

/**
 * Expand an agent advisor pattern against the owner's role lookup before it is
 * stamped onto a spawned session's `modelRoles.advisor`. Without this, a
 * self-referential `@advisor` lands as the child's own advisor role, trips the
 * cycle guard, and silently degrades to the built-in `slow` priority list.
 */
export function resolveAgentAdvisorRolePattern(pattern: string, settings?: ModelRoleLookup): string {
	const expanded = resolveConfiguredModelPatterns(pattern, settings);
	return expanded.length > 0 ? expanded.join(",") : pattern;
}

/**
 * Resolve a model role value into a concrete model and thinking metadata.
 */
export interface ResolvedModelRoleValue {
	model: Model<Api> | undefined;
	thinkingLevel?: ConfiguredThinkingLevel;
	/** matchedPatternIndex identifies the first configured pattern that matched an available model. */
	matchedPatternIndex?: number;
	explicitThinkingLevel: boolean;
	warning: string | undefined;
}

export function resolveModelRoleValue(
	roleValue: string | undefined,
	availableModels: Model<Api>[],
	options?: { settings?: Settings; roleLookup?: ModelRoleLookup; matchPreferences?: ModelMatchPreferences },
): ResolvedModelRoleValue {
	if (!roleValue) {
		return { model: undefined, thinkingLevel: undefined, explicitThinkingLevel: false, warning: undefined };
	}

	const normalized = roleValue.trim();
	if (!normalized || normalized === DEFAULT_MODEL_ROLE) {
		return { model: undefined, thinkingLevel: undefined, explicitThinkingLevel: false, warning: undefined };
	}

	const effectivePatterns = resolveConfiguredModelPatterns(normalized, options?.roleLookup ?? options?.settings);
	if (!effectivePatterns || effectivePatterns.length === 0) {
		return { model: undefined, thinkingLevel: undefined, explicitThinkingLevel: false, warning: undefined };
	}

	return resolveExpandedModelPatterns(effectivePatterns, availableModels, options);
}

interface ExplicitThinkingSelectorOptions {
	/** Exact ID lookup; an undefined provider checks unqualified IDs across the caller's model set. */
	isLiteralModelId?: (provider: string | undefined, id: string) => boolean;
}

function isLiteralModelSelector(value: string, options?: ExplicitThinkingSelectorOptions): boolean {
	const parsed = parseModelString(value);
	if (parsed) return options?.isLiteralModelId?.(parsed.provider, parsed.id) === true;
	return options?.isLiteralModelId?.(undefined, value) === true;
}

export function extractExplicitThinkingSelector(
	value: string | undefined,
	settings?: Settings,
	options?: ExplicitThinkingSelectorOptions,
): ConfiguredThinkingLevel | undefined {
	if (!value) return undefined;
	const normalized = value.trim();
	if (!normalized || normalized === DEFAULT_MODEL_ROLE) return undefined;

	const visited = new Set<string>();
	let current = normalized;
	while (!visited.has(current)) {
		visited.add(current);
		const rolePrefixLength = modelRoleAliasPrefixLength(current) ?? 0;
		const strictSelector = splitThinkingSuffix(current, rolePrefixLength).level;
		if (strictSelector) {
			return strictSelector;
		}
		const maxSelector = splitThinkingSuffix(current, rolePrefixLength, MAX_THINKING_SUFFIX_OPTIONS).level;
		if (
			maxSelector &&
			(modelRoleAliasPrefixLength(current) !== undefined || !isLiteralModelSelector(current, options))
		) {
			return maxSelector;
		}
		const expanded = expandRoleAlias(current, settings).trim();
		if (!expanded || expanded === current) break;
		if (expanded === DEFAULT_MODEL_ROLE) return undefined;
		current = expanded;
	}

	return undefined;
}

/**
 * Resolve a model identifier or pattern to a Model instance.
 */
export function resolveModelFromString(
	value: string,
	available: Model<Api>[],
	matchPreferences?: ModelMatchPreferences,
): Model<Api> | undefined {
	const exact = available.find(model => `${model.provider}/${model.id}` === value);
	if (exact) return exact;
	const parsed = parseModelString(value, {
		...MAX_THINKING_SUFFIX_OPTIONS,
		isLiteralModelId: (provider, id) => available.some(model => model.provider === provider && model.id === id),
	});
	if (parsed) {
		const parsedExact = available.find(model => model.provider === parsed.provider && model.id === parsed.id);
		if (parsedExact) return parsedExact;
	}
	return parseModelPattern(value, available, matchPreferences).model;
}

/**
 * Resolve a model from configured roles, honoring order and overrides.
 */
export function resolveModelFromSettings(options: {
	settings: Settings;
	availableModels: Model<Api>[];
	matchPreferences?: ModelMatchPreferences;
	roleOrder?: readonly ModelRole[];
}): Model<Api> | undefined {
	const { settings, availableModels, matchPreferences, roleOrder } = options;
	const roles = roleOrder ?? CHAT_MODEL_ROLE_IDS;
	let sawConfiguredProviderQualifiedRole = false;
	for (const role of roles) {
		const configured = settings.getModelRole(role);
		if (!configured) continue;
		const expanded = expandRoleAlias(configured, settings).trim();
		if (expanded.includes("/")) {
			sawConfiguredProviderQualifiedRole = true;
		}
		const resolved = resolveModelFromString(expanded, availableModels, matchPreferences);
		if (resolved) return resolved;
	}
	return sawConfiguredProviderQualifiedRole ? undefined : availableModels[0];
}

/** A resolved role-chain attempt and whether configuration explicitly admitted it. */
export interface RoleChainCandidate {
	model: Model<Api>;
	explicit: boolean;
	thinkingLevel?: ConfiguredThinkingLevel;
	/** A configured provider-qualified selector earlier in the chain that matched no model. */
	replaces?: string;
}

/** Resolve a role's primary and retry candidates in effective attempt order. */
export function resolveRoleChain(role: string, settings: Settings, pool: Model<Api>[]): RoleChainCandidate[] {
	const configuredRoles = settings.getModelRoles();
	const configured = settings.getModelRole(role)?.trim();
	const primarySelector = configured || formatModelRoleAlias(role);
	const configuredFallbacks = cfgRetryFallbackChains.get(settings)[role];
	const hasConfiguredFallbackChain = Array.isArray(configuredFallbacks);
	const fallbackSelectors = hasConfiguredFallbackChain ? configuredFallbacks : rolePriorityDefaults(role);
	const selectors = [
		{ selector: primarySelector, explicit: Object.hasOwn(configuredRoles, role) },
		...fallbackSelectors.map(selector => ({ selector, explicit: hasConfiguredFallbackChain })),
	];
	const candidates: RoleChainCandidate[] = [];
	const candidateByRoute = new Map<string, RoleChainCandidate>();
	// First explicitly configured provider-qualified selector that resolved to
	// nothing; the next candidate carries it so callers can say what replaced it.
	let unresolvedExplicit: string | undefined;
	for (const { selector, explicit } of selectors) {
		const resolved = resolveModelRoleValue(selector, pool, { settings });
		// An explicit value that resolved nothing, or a list that matched on a later
		// entry, skipped expanded patterns (role aliases included): record the first
		// provider-qualified one among them.
		if (explicit && (!resolved.model || (resolved.matchedPatternIndex ?? 0) > 0)) {
			const patterns = resolveConfiguredModelPatterns(selector, settings) ?? [selector];
			const skipped = resolved.model ? patterns.slice(0, resolved.matchedPatternIndex) : patterns;
			const qualifiedMiss = skipped.find(pattern => pattern.includes("/"));
			if (qualifiedMiss) unresolvedExplicit ??= qualifiedMiss;
		}
		if (!resolved.model) continue;
		const key = formatModelStringWithRouting(resolved.model);
		const existing = candidateByRoute.get(key);
		if (existing) {
			if (explicit) existing.explicit = true;
			continue;
		}
		const candidate: RoleChainCandidate = { model: resolved.model, explicit };
		if (resolved.thinkingLevel !== undefined) candidate.thinkingLevel = resolved.thinkingLevel;
		if (unresolvedExplicit !== undefined && candidates.length === 0) candidate.replaces = unresolvedExplicit;
		candidateByRoute.set(key, candidate);
		candidates.push(candidate);
	}
	return candidates;
}

/**
 * Resolve a list of override patterns to the first matching model.
 *
 * `exactOnly` matches each pattern only as a literal `provider/model-id`,
 * optionally followed by a supported `:level` and an aggregator `@upstream` pin:
 * no role aliases, globs, or fuzzy ids.
 */
export function resolveModelOverride(
	modelPatterns: string[],
	modelRegistry: ModelLookupRegistry,
	settings?: Settings,
	options?: { exactOnly?: boolean },
): { model?: Model<Api>; thinkingLevel?: ConfiguredThinkingLevel; explicitThinkingLevel: boolean; warning?: string } {
	if (modelPatterns.length === 0) return { explicitThinkingLevel: false };
	const availableModels = modelRegistry.getAvailable();
	if (options?.exactOnly) {
		const find = (selector: string) => availableModels.find(model => `${model.provider}/${model.id}` === selector);
		const exact = (selector: string) => {
			// Some real ids end in a level-shaped segment, so the literal id wins over a suffix split.
			const literal = find(selector);
			if (literal) return { model: literal, explicitThinkingLevel: false };
			const { base, level } = splitThinkingSuffix(selector, -1, MAX_THINKING_SUFFIX_OPTIONS);
			if (!level) return undefined;
			const model = find(base);
			if (!model) return undefined;
			return {
				model,
				thinkingLevel:
					level === AUTO_THINKING ? AUTO_THINKING : (resolveThinkingLevelForModel(model, level) ?? level),
				explicitThinkingLevel: true,
			};
		};
		for (const pattern of modelPatterns) {
			const selector = pattern.trim();
			const direct = exact(selector);
			if (direct) return direct;
			// The pin is part of the selection: it rides the resolved model to dispatch.
			const routing = splitUpstreamRouting(selector);
			const routed = routing ? exact(routing.base) : undefined;
			if (routing && routed && supportsUpstreamRouting(routed.model)) {
				return { ...routed, model: applyUpstreamRouting(routed.model, routing.upstream) };
			}
		}
		return { explicitThinkingLevel: false };
	}
	const matchPreferences = getModelMatchPreferences(settings);
	let warning: string | undefined;
	for (const pattern of modelPatterns) {
		const {
			model,
			thinkingLevel,
			explicitThinkingLevel,
			warning: patternWarning,
		} = resolveModelRoleValue(pattern, availableModels, {
			settings,
			matchPreferences,
		});
		if (model) {
			return { model, thinkingLevel, explicitThinkingLevel, warning: patternWarning };
		}
		if (!warning && patternWarning) warning = patternWarning;
	}
	return { explicitThinkingLevel: false, warning };
}

/**
 * Provider ids turned off through the `disabledProviders` setting, already
 * resolved for the current working directory's path scopes.
 *
 * A disabled provider is unreachable however a model is named — catalog
 * listing, configured role, or an explicit `provider/id` pin — so every
 * resolution path filters through this set.
 */
export function disabledProviderIds(settings?: Settings): ReadonlySet<string> {
	return new Set(settings ? cfgDisabledProviders.get(settings) : undefined);
}

/**
 * The models of `models` whose provider `disabled` ({@link disabledProviderIds}) leaves on: `models` itself
 * where none is off.
 */
export function enabledProviderModels(models: Model<Api>[], disabled: ReadonlySet<string>): Model<Api>[] {
	return disabled.size === 0 ? models : models.filter(model => !disabled.has(model.provider));
}

function parseSessionModelSelector(modelRegistry: ModelRegistry, selector: string) {
	return parseModelString(selector, {
		...MAX_THINKING_SUFFIX_OPTIONS,
		isLiteralModelId: (provider, id) => modelRegistry.find(provider, id) !== undefined,
	});
}

/** A saved session model selector, resolved: the model and the effort its suffix names. */
export interface RestoredSessionModel {
	model: Model<Api>;
	thinkingLevel?: ConfiguredThinkingLevel;
}

/**
 * Resolve a saved session model selector (`provider/id`, optionally with a
 * thinking suffix) to a registered model whose provider is enabled and has
 * credentials configured. Startup resume and runtime session switches share
 * this lookup, so both restore the same models.
 *
 * Uses the side-effect-free `hasConfiguredAuth` probe: it refreshes no OAuth
 * tokens and runs no `!command` keys, which would stall a restore on the network.
 */
export function resolveSessionModelSelector(
	modelRegistry: ModelRegistry,
	selector: string,
	options?: {
		/**
		 * False for a saved model whose list gave it candidates (`model-candidates`): a requested model without a
		 * key is still the requested one, and the route hook serves the next candidate.
		 */
		requireAuth?: boolean;
	},
): RestoredSessionModel | undefined {
	const parsed = parseSessionModelSelector(modelRegistry, selector);
	if (!parsed) return undefined;
	let model = modelRegistry.find(parsed.provider, parsed.id);
	if (!model) {
		// A saved aggregator model keeps its `@upstream` route (`openrouter/z-ai/glm-4.7@cerebras`).
		const routing = splitUpstreamRouting(`${parsed.provider}/${parsed.id}`);
		const base = routing
			? modelRegistry.find(parsed.provider, routing.base.slice(parsed.provider.length + 1))
			: undefined;
		if (routing && base && supportsUpstreamRouting(base)) model = applyUpstreamRouting(base, routing.upstream);
	}
	if (!model || (options?.requireAuth !== false && !modelRegistry.hasConfiguredAuth(model))) return undefined;
	return { model, thinkingLevel: parsed.thinkingLevel };
}

/**
 * Discovery-backed providers (models.yml `discovery:` or extension
 * `fetchDynamicModels`) that could still supply one of the saved selectors
 * after a provider-scoped refresh. Disabled providers are skipped.
 */
export function sessionModelDiscoveryProviders(
	modelRegistry: ModelRegistry,
	selectors: readonly string[],
	disabledProviders: ReadonlySet<string>,
): Set<string> {
	const providers = new Set<string>();
	for (const selector of selectors) {
		const parsed = parseSessionModelSelector(modelRegistry, selector);
		const provider = parsed && modelRegistry.getDiscoveryProviderId(parsed.provider);
		if (provider && !disabledProviders.has(provider)) providers.add(provider);
	}
	return providers;
}

/** What a model-pattern resolution with an auth pre-flight settled on. */
export interface ModelOverrideAuthResolution {
	model?: Model<Api>;
	thinkingLevel?: ConfiguredThinkingLevel;
	explicitThinkingLevel: boolean;
	authFallbackUsed: boolean;
	/** The requested model's key was checked and could not serve this spawn. */
	primaryAuthFailed: boolean;
	/**
	 * With `allowParentFallback: false`, each entry of the override list whose key was checked and did not
	 * work, set when no entry's key works; the resolution then holds no model.
	 */
	unauthenticatedModels?: Model<Api>[];
	warning?: string;
}

/**
 * Resolve a list of override patterns to the first matching model, with an
 * auth-aware fallback to the parent session's active model.
 *
 * Providers disabled through settings are removed before matching so ordered
 * overrides skip them and an all-disabled list resolves to no model.
 *
 * If the resolved subagent model has no working credentials (provider has no
 * usable auth), and the parent's active model resolves with working auth,
 * use the parent's model instead. This prevents subagent dispatch from
 * silently routing to a provider the user can't actually call (e.g.
 * `modelRoles.task` pointing at an unqualified id whose only available
 * provider variant has no configured credentials — see #985).
 *
 * `sessionId` is forwarded to `getApiKey` so that session-sticky OAuth
 * credentials resolve correctly during the pre-flight auth check. Without it,
 * providers with multiple OAuth accounts may return `undefined` even though
 * the credential is usable once the subagent session starts — see #5325.
 *
 * When the registry is scoped to an OAuth account pool, a provider no
 * permitted account can serve rejects rather than resolving `undefined`; that
 * is this model's unavailability, so it counts as a failed primary.
 *
 * Keyless-by-design providers (llama.cpp, ollama, lm-studio) advertise the
 * `kNoAuth` sentinel from `getApiKey` to signal that they do not require
 * credentials. Those are treated as authenticated here so an explicitly
 * configured local model is never silently rerouted to the parent's remote
 * provider (see #1008).
 *
 * If neither the subagent nor the parent has working auth, returns the
 * primary resolution unchanged so the existing error path still surfaces
 * a meaningful failure downstream. `primaryAuthFailed` reports whether the
 * primary's key was checked and did not work, whether or not a parent model
 * was given or could replace it; it stays false when an authenticated later
 * entry of the override list replaces the primary, since that list is the
 * caller's own choice.
 *
 * `allowParentFallback: false` (a subagent held to its named models) never
 * substitutes the parent's model: when no entry of the list has working
 * credentials, it returns no model and `unauthenticatedModels`, for the
 * caller to refuse the spawn with.
 */
export async function resolveModelOverrideWithAuthFallback(
	modelPatterns: string[],
	parentActiveModelPattern: string | undefined,
	modelRegistry: ModelLookupRegistry & Pick<ModelRegistry, "getApiKey">,
	settings?: Settings,
	sessionId?: string,
	options?: { exactOnly?: boolean; allowParentFallback?: boolean },
): Promise<ModelOverrideAuthResolution> {
	const allowParentFallback = options?.allowParentFallback !== false;
	const disabledProviders = disabledProviderIds(settings);
	let lookupRegistry: ModelLookupRegistry = modelRegistry;
	if (disabledProviders.size > 0) {
		const enabledModels = modelRegistry.getAvailable().filter(model => !disabledProviders.has(model.provider));
		lookupRegistry = { getAvailable: () => enabledModels };
	}
	const primary = resolveModelOverride(modelPatterns, lookupRegistry, settings, options);
	if (!primary.model) {
		return { ...primary, authFallbackUsed: false, primaryAuthFailed: false };
	}

	const primaryKey = await probeModelApiKey(modelRegistry, primary.model, sessionId);
	if (primaryKey === kNoAuth || isAuthenticated(primaryKey)) {
		return { ...primary, authFallbackUsed: false, primaryAuthFailed: false };
	}
	// The ordered override list is the caller's own fallback chain: an
	// authenticated later entry beats the parent's model, and serves when no
	// parent model is given (a prepared seance passes none).
	const unauthenticatedModels = [primary.model];
	const unauthenticated = new Set([formatModelStringWithRouting(primary.model)]);
	for (const pattern of resolveConfiguredModelPatterns(modelPatterns, settings)) {
		const candidate = resolveModelOverride([pattern], lookupRegistry, settings);
		if (!candidate.model || modelsAreEqual(candidate.model, primary.model)) continue;
		const candidateKey = await probeModelApiKey(modelRegistry, candidate.model, sessionId);
		if (candidateKey === kNoAuth || isAuthenticated(candidateKey)) {
			return { ...candidate, authFallbackUsed: false, primaryAuthFailed: false };
		}
		const identity = formatModelStringWithRouting(candidate.model);
		if (unauthenticated.has(identity)) continue;
		unauthenticated.add(identity);
		unauthenticatedModels.push(candidate.model);
	}

	if (!allowParentFallback) {
		return {
			explicitThinkingLevel: false,
			authFallbackUsed: false,
			primaryAuthFailed: true,
			unauthenticatedModels,
			warning: primary.warning,
		};
	}
	if (!parentActiveModelPattern) {
		return { ...primary, authFallbackUsed: false, primaryAuthFailed: true };
	}

	const fallback = resolveModelOverride([parentActiveModelPattern], lookupRegistry, settings);
	if (!fallback.model) {
		return { ...primary, authFallbackUsed: false, primaryAuthFailed: true };
	}
	if (modelsAreEqual(fallback.model, primary.model)) {
		return { ...primary, authFallbackUsed: false, primaryAuthFailed: true };
	}
	const fallbackKey = await probeModelApiKey(modelRegistry, fallback.model, sessionId);
	if (!isAuthenticated(fallbackKey)) {
		return { ...primary, authFallbackUsed: false, primaryAuthFailed: true };
	}

	return {
		...fallback,
		authFallbackUsed: true,
		primaryAuthFailed: true,
		warning: primary.warning ?? fallback.warning,
	};
}

/**
 * Why a subagent held to its named models has none to run on: none of `models` has working credentials. Each model is
 * named as {@link printableModelIdentity} prints it, once, with how many of its suffixes and routes were left out.
 */
export function formatUnauthenticatedNamedModelsError(
	models: readonly Model<Api>[],
	registry: HeldModelRegistry,
): string {
	const named = new Map<string, { printed: PrintedSelector; ids: Set<string>; routes: number; unrouted: boolean }>();
	for (const model of models) {
		const printed = printableModelIdentity(formatModelStringWithRouting(model), model, registry);
		const key = `${printed.selector}\u0000${printed.idHidden ?? ""}`;
		const entry = named.get(key) ?? { printed, ids: new Set<string>(), routes: 0, unrouted: false };
		entry.ids.add(formatModelString(model));
		if (printed.routeHidden) entry.routes += 1;
		else entry.unrouted = true;
		named.set(key, entry);
	}
	const names = [...named.values()].map(({ printed, ids, routes, unrouted }) =>
		describePrinted(printed, { ids: ids.size, routes, unrouted }),
	);
	return `No working credentials for named subagent model${models.length === 1 ? "" : "s"}: ${names.join(", ")}`;
}

/**
 * Resolve a list of role patterns to the first matching model.
 */
export function resolveRoleSelection(
	roles: readonly string[],
	settings: Settings,
	availableModels: Model<Api>[],
): { role: string; model: Model<Api>; thinkingLevel?: ConfiguredThinkingLevel } | undefined {
	const matchPreferences = getModelMatchPreferences(settings);
	for (const role of roles) {
		const resolved = resolveModelRoleValue(settings.getModelRole(role), availableModels, {
			settings,
			matchPreferences,
		});
		if (resolved.model) {
			return { role, model: resolved.model, thinkingLevel: resolved.thinkingLevel };
		}
	}
	return undefined;
}

/**
 * Resolve the model for the `advisor` role. A configured `modelRoles.advisor`
 * wins outright (a bad override surfaces as no model rather than silently
 * running something else); when unset it uses a configured `slow` role before
 * the built-in slow priority chain. It never inherits the primary model through
 * an unconfigured `slow` role. Returns undefined only when no candidate in the
 * resolved chain is available.
 */
export function resolveAdvisorRoleSelection(
	settings: Settings,
	availableModels: Model<Api>[],
): { model: Model<Api>; thinkingLevel?: ConfiguredThinkingLevel } | undefined {
	const resolved = resolveModelRoleValue(formatModelRoleAlias("advisor"), availableModels, {
		settings,
		matchPreferences: getModelMatchPreferences(settings),
	});
	return resolved.model ? { model: resolved.model, thinkingLevel: resolved.thinkingLevel } : undefined;
}

/**
 * Resolve model patterns to actual Model objects with optional thinking levels
 * Format: "pattern:level" where :level is optional
 * For each pattern, finds all matching models and picks the best version:
 * 1. Prefer alias (e.g., claude-sonnet-4-5) over dated versions (claude-sonnet-4-5-20250929)
 * 2. If no alias, pick the latest dated version
 *
 * Supports models with colons in their IDs (e.g., OpenRouter's model:exacto).
 * The algorithm tries to match the full pattern first, then progressively
 * strips colon-suffixes to find a match.
 */
export async function resolveModelScope(
	patterns: string[],
	modelRegistry: Pick<ModelRegistry, "getAvailable">,
	preferences?: ModelMatchPreferences,
	settings?: Settings,
): Promise<ScopedModel[]> {
	const availableModels = modelRegistry.getAvailable();
	const context = buildPreferenceContext(availableModels, preferences);
	const scopedModels: ScopedModel[] = [];
	const addScopedModel = (model: Model<Api>, thinkingLevel: ThinkingLevel | undefined, explicit: boolean) => {
		if (scopedModels.some(sm => modelsAreEqual(sm.model, model))) return;
		scopedModels.push({
			model,
			thinkingLevel: explicit
				? (resolveThinkingLevelForModel(model, thinkingLevel) ?? thinkingLevel)
				: thinkingLevel,
			explicitThinkingLevel: explicit,
		});
	};
	// The scope is chat-only (it feeds Ctrl+P cycling and the initial model). A
	// pattern naming an available non-chat runner (judge, search, image, …) is
	// not a typo: the model hub and role resolution use runners outside the scope.
	let runnerModels: Model<Api>[] | undefined;
	const reportUnmatched = (pattern: string, glob: boolean) => {
		runnerModels ??= modelRegistry.getAvailable("all").filter(model => modelKind(model) !== "chat");
		const namesRunner = glob
			? resolveGlobScopePattern(pattern, runnerModels).models.length > 0
			: parseModelPatternWithContext(pattern, runnerModels, buildPreferenceContext(runnerModels, preferences))
					.model !== undefined;
		if (namesRunner) {
			logger.debug(`Scope pattern "${pattern}" names a non-chat model; it stays out of the chat scope`);
			return;
		}
		logger.warn(`No models match pattern "${pattern}"`);
	};

	for (const pattern of patterns) {
		// Check if pattern contains glob characters
		if (pattern.includes("*") || pattern.includes("?") || pattern.includes("[")) {
			// Extract optional thinking level suffix (e.g., "provider/*:high") only
			// after literal `:max` globs had a chance to match real model IDs.
			const {
				models: matchingModels,
				thinkingLevel,
				explicitThinkingLevel,
			} = resolveGlobScopePattern(pattern, availableModels);

			if (matchingModels.length === 0) {
				reportUnmatched(pattern, true);
				continue;
			}

			for (const model of matchingModels) {
				addScopedModel(model, thinkingLevel, explicitThinkingLevel);
			}
			continue;
		}

		// Role aliases (`@smol`, `pi/slow`) resolve to the role's single concrete
		// model — not its whole fallback chain — so a role contributes one scope
		// entry exactly like `--model` would pick. (Bare `*` stays a match-all
		// glob above; scope semantics, not the default-role alias.)
		if (settings && modelRoleAliasPrefixLength(pattern) !== undefined) {
			const resolved = resolveModelRoleValue(pattern, availableModels, { settings, matchPreferences: preferences });
			if (resolved.warning) logger.warn(resolved.warning);
			if (!resolved.model) {
				logger.warn(`No models match pattern "${pattern}"`);
				continue;
			}
			if (resolved.thinkingLevel === AUTO_THINKING) {
				addScopedModel(resolved.model, undefined, false);
			} else {
				addScopedModel(resolved.model, resolved.thinkingLevel, resolved.explicitThinkingLevel);
			}
			continue;
		}

		const { model, thinkingLevel, warning, explicitThinkingLevel } = parseModelPatternWithContext(
			pattern,
			availableModels,
			context,
		);

		if (warning) {
			logger.warn(warning);
		}

		if (!model) {
			reportUnmatched(pattern, false);
			continue;
		}

		// Scoped models (Ctrl+P cycling) carry concrete per-model overrides;
		// `auto` lives on the session, so drop the sentinel here.
		if (thinkingLevel === AUTO_THINKING) {
			addScopedModel(model, undefined, false);
		} else {
			addScopedModel(model, thinkingLevel, explicitThinkingLevel);
		}
	}

	return scopedModels;
}

/**
 * Resolve the set of models a session is allowed to use, given the active
 * settings. Starts from `modelRegistry.getAvailable()` (so disabled providers
 * and providers without credentials are already filtered out) and, when
 * `enabledModels` is configured for the current path scope, further restricts
 * the result to models matching those patterns.
 *
 * Returns the unfiltered available list when `enabledModels` is empty.
 * Returns an empty list when `enabledModels` is configured but no model matches
 * any pattern — callers MUST treat this as "no usable model" rather than
 * falling back to the global default (see issue #1022).
 */
export async function resolveAllowedModels(
	modelRegistry: Pick<ModelRegistry, "getAvailable">,
	settings: Settings | undefined,
	preferences?: ModelMatchPreferences,
): Promise<Model<Api>[]> {
	const available = modelRegistry.getAvailable();
	const patterns = settings ? cfgEnabledModels.get(settings) : undefined;
	if (!patterns || patterns.length === 0) {
		return available;
	}
	const scoped = await resolveModelScope(patterns, modelRegistry, preferences, settings);
	if (scoped.length === 0) {
		return [];
	}
	return includeSyntheticAllowedModels(
		available,
		scoped.map(entry => entry.model),
	);
}

/**
 * Synchronous subset of {@link resolveAllowedModels} for contexts where async is unavailable
 * (e.g. `getAvailableModels()` which is called from the ACP model-list advertisement, RPC
 * `get_available_models`, and the `/model` slash command). Uses the same effective
 * `enabledModels` scope semantics as startup resolution:
 *
 * - Glob selectors match `provider/modelId` and bare model id
 * - Exact `provider/modelId`, bare ids, and bare substring selectors
 *   resolve through the shared model-pattern matcher
 * - Optional `:thinkingLevel` suffixes are stripped only when valid
 *
 * When no pattern resolves to any model (misconfiguration / typo) an empty list is returned,
 * consistent with the empty-list contract of {@link resolveAllowedModels}. Callers that render
 * a UI picker should treat an empty list as "hide the picker entry", matching how the SDK
 * surfaces the same misconfiguration during session initialization.
 */
export function filterAvailableModelsByEnabledPatterns(
	available: Model<Api>[],
	patterns: readonly string[],
	settings?: Settings,
): Model<Api>[] {
	if (patterns.length === 0) return available;

	const context = buildPreferenceContext(available, undefined);
	const allowedModels: Model<Api>[] = [];
	const addAllowed = (model: Model<Api>) => {
		allowedModels.push(model);
	};

	for (const pattern of patterns) {
		if (pattern.includes("*") || pattern.includes("?") || pattern.includes("[")) {
			for (const model of resolveGlobScopePattern(pattern, available).models) {
				addAllowed(model);
			}
			continue;
		}

		// Mirror resolveModelScope: role aliases resolve to the role's model.
		if (settings && modelRoleAliasPrefixLength(pattern) !== undefined) {
			const { model } = resolveModelRoleValue(pattern, available, { settings });
			if (model) addAllowed(model);
			continue;
		}

		const { model } = parseModelPatternWithContext(pattern, available, context);
		if (model) {
			addAllowed(model);
		}
	}

	return includeSyntheticAllowedModels(available, allowedModels);
}
function findExactCliModel(
	selector: string,
	allModels: Model<Api>[],
	availableModels: Model<Api>[],
	preferences: ModelMatchPreferences | undefined,
	options?: { catalogFallback?: boolean },
): Model<Api> | undefined {
	// Explicit provider/id references stay authoritative against the full catalog.
	const referenced = findExactModelReferenceMatch(selector, allModels);
	if (referenced) return referenced;

	// Flat-id (or full-selector-string) matches prefer authenticated providers,
	// ranked like any other ambiguous bare id (recent use, modelProviderOrder),
	// then fall back to catalog order. This covers aggregator-style flat ids
	// that merely look provider-qualified (e.g. "openai/gpt-oss-120b" hosted on
	// OpenRouter), where the provider/id decomposition above found nothing. A
	// provider-qualified selector whose named provider carries the id must not
	// re-bind onto another provider's same-named flat id
	// (isProviderLockedCrossMatch); it stays provider-locked and fails instead.
	const lower = selector.toLowerCase();
	const isFlatMatch = (model: Model<Api>) =>
		model.id.toLowerCase() === lower || formatModelString(model).toLowerCase() === lower;
	const preferred = availableModels.filter(m => isFlatMatch(m) && !isProviderLockedCrossMatch(selector, m));
	if (preferred.length > 0) return pickPreferredModel(preferred, buildPreferenceContext(availableModels, preferences));
	// The unauthenticated catalog fallback is a weak match: a bare id like
	// `default` collides with the bundled `cursor/default` model, which must not
	// shadow a configured `modelRoles.default` role the user can actually run.
	// Callers resolving a possible role name pass `catalogFallback: false` so the
	// role gets a chance first; the deferred fuzzy fallback below still recovers
	// the catalog id when no role matches.
	if (options?.catalogFallback === false) return undefined;
	return availableModels === allModels
		? undefined
		: allModels.find(m => isFlatMatch(m) && !isProviderLockedCrossMatch(selector, m));
}

export interface ResolveCliModelResult {
	model: Model<Api> | undefined;
	/** configuredPatterns contains the role's ordered primary candidates. */
	configuredPatterns?: string[];
	/** configuredRole identifies the role expanded into configuredPatterns. */
	configuredRole?: string;
	/** configuredPatternIndex identifies the configured role pattern that matched an available model. */
	configuredPatternIndex?: number;
	selector?: string;
	thinkingLevel?: ConfiguredThinkingLevel;
	warning: string | undefined;
	error: string | undefined;
	/**
	 * Provider the selector wanted but that `disabledProviders` turns off. Set
	 * only alongside `error`, so callers can refuse the selector outright
	 * instead of deferring it to a later resolution pass.
	 */
	disabledProvider?: string;
	/**
	 * The model a provider-qualified selector matched on another provider
	 * without credentials, refused as a provider swap ({@link swapsToUncredentialedProvider}).
	 * Set only alongside `error`. A caller that runs before extensions load can
	 * defer the selector instead of failing, and one that handles credentials
	 * itself (`omp bench`) can still start from it.
	 */
	refusedSwap?: { model: Model<Api>; thinkingLevel: ConfiguredThinkingLevel | undefined };
}

/** Inputs accepted by {@link resolveCliModel}. */
interface CliModelOptions {
	cliProvider?: string;
	cliModel?: string;
	modelRegistry: CliModelRegistry;
	/** Authenticated models to prefer for unqualified selectors; defaults to the registry's authenticated set. */
	availableModels?: Model<Api>[];
	settings?: Settings;
	preferences?: ModelMatchPreferences;
}

/**
 * Catalog a CLI selector may bind to: the full set, the preferred
 * (authenticated, or `--models`-scoped) subset, the authenticated set
 * whatever the scope (`usable`, a role's second tier), and the credential
 * checks a provider swap is judged by ({@link SwapCredentials}).
 */
interface CliModelScope {
	all: Model<Api>[];
	available: Model<Api>[];
	usable: Model<Api>[];
	credentials: SwapCredentials;
}

/**
 * Resolve a single model from CLI flags.
 *
 * Explicit `provider/id` references and authenticated bare ids take precedence
 * over configured role names, which in turn take precedence over an
 * unauthenticated catalog-only id (so a bundled `cursor/default` never shadows a
 * configured `modelRoles.default`).
 *
 * Disabled providers are dropped from both halves of the scope before matching,
 * so a selector naming one is refused rather than silently spending on it
 * (issue #13079); an unqualified selector falls through to an enabled provider
 * carrying the same id. The unfiltered catalog is consulted only after that
 * failed, to report which disabled provider the selector wanted.
 */
export function resolveCliModel(options: CliModelOptions): ResolveCliModelResult {
	const { cliProvider, cliModel, modelRegistry, settings, availableModels: preferredModels } = options;

	if (!cliModel) {
		return { model: undefined, selector: undefined, warning: undefined, error: undefined };
	}

	const scoped = { ...options, cliModel };
	const usable = modelRegistry.getAvailable();
	const scope: CliModelScope = {
		all: modelRegistry.getAll(),
		available: preferredModels ?? usable,
		usable,
		credentials: {
			model: model =>
				modelRegistry.hasConfiguredAuth?.(model) ?? usable.some(candidate => candidate.provider === model.provider),
			name: name =>
				modelRegistry.hasConfiguredProviderNameAuth?.(name) ??
				usable.some(candidate => candidate.provider.toLowerCase() === name.toLowerCase()),
		},
	};
	// A provider-qualified selector that resolved onto another provider's flat id
	// without credentials (any path: exact, fuzzy, a provider whose roster is
	// empty) is refused, as a role's catalog tier is. `--provider` names the
	// provider outright, so it is never a swap.
	const refuseSwap = (result: ResolveCliModelResult): ResolveCliModelResult =>
		!result.model ||
		cliProvider ||
		result.configuredPatterns ||
		!swapsToUncredentialedProvider(cliModel.trim(), result.model, scope.credentials)
			? result
			: {
					model: undefined,
					selector: undefined,
					thinkingLevel: undefined,
					warning: result.warning,
					error: `Model "${cliModel.trim()}" not found${refusedSwapNote(result.model)}. Run "omp models" to see available models.`,
					refusedSwap: { model: result.model, thinkingLevel: result.thinkingLevel },
				};
	const disabled = disabledProviderIds(settings);
	if (disabled.size === 0) return refuseSwap(resolveCliModelInScope(scoped, scope));

	const usableEnabled = scope.usable.filter(model => !disabled.has(model.provider));
	const enabled = refuseSwap(
		resolveCliModelInScope(scoped, {
			all: scope.all.filter(model => !disabled.has(model.provider)),
			available: preferredModels ? preferredModels.filter(model => !disabled.has(model.provider)) : usableEnabled,
			usable: usableEnabled,
			credentials: scope.credentials,
		}),
	);
	if (enabled.model) return enabled;

	// Nothing enabled matched. An explicit `--provider` names its target
	// directly; otherwise re-resolve unfiltered to see what the selector was
	// aiming at, so the refusal names the provider instead of reading as a typo.
	const blocked = cliProvider
		? scope.all.find(model => model.provider.toLowerCase() === cliProvider.toLowerCase())?.provider
		: refuseSwap(resolveCliModelInScope(scoped, scope)).model?.provider;
	if (blocked === undefined || !disabled.has(blocked)) return enabled;
	return {
		model: undefined,
		selector: undefined,
		thinkingLevel: undefined,
		warning: enabled.warning,
		error: `Provider "${blocked}" is disabled. Remove "${blocked}" from disabledProviders to use "${cliModel.trim()}".`,
		disabledProvider: blocked,
	};
}

function resolveCliModelInScope(
	options: CliModelOptions & { cliModel: string },
	scope: CliModelScope,
): ResolveCliModelResult {
	const { cliProvider, cliModel, settings, modelRegistry } = options;
	const preferences: ModelMatchPreferences = {
		...mergeModelMatchPreferences(settings, options.preferences),
		isKnownProvider: id => modelRegistry.hasProvider?.(id) ?? false,
	};
	const { all: allModels, available: availableModels } = scope;
	if (allModels.length === 0) {
		return {
			model: undefined,
			selector: undefined,
			warning: undefined,
			error: "No models available. Check your installation or add models to models.json.",
		};
	}

	const providerMap = new Map<string, string>();
	for (const model of allModels) {
		providerMap.set(model.provider.toLowerCase(), model.provider);
	}

	let provider = cliProvider ? providerMap.get(cliProvider.toLowerCase()) : undefined;
	if (cliProvider && !provider) {
		return {
			model: undefined,
			selector: undefined,
			warning: undefined,
			error: `Unknown provider "${cliProvider}". Run "omp models" to see available providers/models.`,
		};
	}

	const trimmedModel = cliModel.trim();
	if (!provider) {
		const exact = findExactCliModel(trimmedModel, allModels, availableModels, preferences, {
			catalogFallback: false,
		});
		if (exact) {
			return {
				model: exact,
				selector: formatModelString(exact),
				warning: undefined,
				thinkingLevel: undefined,
				error: undefined,
			};
		}
		const { base: exactBase, level: exactThinkingLevel } = splitThinkingSuffix(
			trimmedModel,
			-1,
			MAX_THINKING_SUFFIX_OPTIONS,
		);
		if (exactThinkingLevel) {
			const exactSuffixed = findExactCliModel(exactBase, allModels, availableModels, preferences, {
				catalogFallback: false,
			});
			if (exactSuffixed) {
				return {
					model: exactSuffixed,
					selector: formatModelString(exactSuffixed),
					warning: undefined,
					thinkingLevel: exactThinkingLevel,
					error: undefined,
				};
			}
		}
	}
	let configuredPatterns: string[] | undefined;
	if (!cliProvider) {
		const { base: bareRoleName, level: bareRoleThinkingLevel } = splitThinkingSuffix(
			trimmedModel,
			-1,
			MAX_THINKING_SUFFIX_OPTIONS,
		);
		const roleSelector =
			modelRoleAliasPrefixLength(trimmedModel) !== undefined
				? trimmedModel
				: settings?.getModelRole(bareRoleName) !== undefined
					? `${formatModelRoleAlias(bareRoleName)}${bareRoleThinkingLevel ? `:${bareRoleThinkingLevel}` : ""}`
					: undefined;
		if (roleSelector) {
			const { base: roleAlias } = splitThinkingSuffix(
				roleSelector,
				modelRoleAliasPrefixLength(roleSelector) ?? -1,
				MAX_THINKING_SUFFIX_OPTIONS,
			);
			const configuredRole = getModelRoleAlias(roleAlias, settings);
			configuredPatterns = resolveConfiguredModelPatterns([roleSelector], settings);
			const matchOptions = { settings, matchPreferences: preferences };
			// Prefer the session's `--models` scope, then the models with credentials,
			// then the whole catalog. In the catalog a pattern must not land on another
			// provider's flat id (`swapsToUncredentialedProvider`); a later pattern still may.
			let resolved = resolveModelRoleValue(roleSelector, availableModels, matchOptions);
			if (!resolved.model && scope.usable !== availableModels) {
				resolved = resolveModelRoleValue(roleSelector, scope.usable, matchOptions);
			}
			let refusedSwap: Model<Api> | undefined;
			if (!resolved.model) {
				resolved = resolveExpandedModelPatterns(
					configuredPatterns ?? [],
					allModels,
					matchOptions,
					(model, pattern) => {
						if (!swapsToUncredentialedProvider(pattern, model, scope.credentials)) return true;
						refusedSwap ??= model;
						return false;
					},
				);
			}
			if (resolved.model) {
				return {
					model: resolved.model,
					selector: formatModelString(resolved.model),
					configuredRole,
					configuredPatterns,
					configuredPatternIndex: resolved.matchedPatternIndex,
					thinkingLevel: resolved.thinkingLevel,
					warning: resolved.warning,
					error: undefined,
				};
			}
			if (configuredPatterns && configuredPatterns.length > 0) {
				return {
					model: undefined,
					configuredPatterns,
					configuredRole,
					selector: undefined,
					thinkingLevel: undefined,
					warning: resolved.warning,
					error: `Model "${trimmedModel}" not found${refusedSwap ? refusedSwapNote(refusedSwap) : ""}. Run "omp models" to see available models.`,
				};
			}
		}
	}

	let pattern = trimmedModel;

	if (!provider) {
		const slashIndex = cliModel.indexOf("/");
		if (slashIndex !== -1) {
			const maybeProvider = cliModel.substring(0, slashIndex);
			const canonical = providerMap.get(maybeProvider.toLowerCase());
			if (canonical) {
				provider = canonical;
				pattern = cliModel.substring(slashIndex + 1);
			}
		}
	} else {
		const prefix = `${provider}/`;
		if (cliModel.toLowerCase().startsWith(prefix.toLowerCase())) {
			pattern = cliModel.substring(prefix.length);
		}
	}

	if (provider) {
		const exactProviderMatch = resolveProviderModelReference(provider, pattern, allModels);
		if (exactProviderMatch) {
			return {
				model: exactProviderMatch,
				selector: formatModelString(exactProviderMatch),
				warning: undefined,
				thinkingLevel: undefined,
				error: undefined,
			};
		}
	}

	const candidates = provider ? allModels.filter(model => model.provider === provider) : availableModels;
	// Keep the explicit provider on the pattern: the raw-id phase provider-locks
	// `google/gemini-x` to the bundled `google` provider unless the selector
	// names the aggregator carrying it (`openrouter/google/gemini-x@upstream`).
	let parsed = parseModelPattern(provider ? `${provider}/${pattern}` : pattern, candidates, preferences, {
		allowInvalidThinkingSelectorFallback: false,
	});
	if (!parsed.model && !provider) {
		parsed = parseModelPattern(pattern, allModels, preferences, {
			allowInvalidThinkingSelectorFallback: false,
		});
	}
	const { model, thinkingLevel, warning, upstream } = parsed;

	if (!model) {
		const display = provider ? `${provider}/${pattern}` : cliModel;
		const hint = provider ? providerModelHint(display, candidates) : "";
		return {
			model: undefined,
			configuredPatterns,
			selector: undefined,
			thinkingLevel: undefined,
			warning,
			error: `Model "${display}" not found.${hint} Run "omp models" to see available models.`,
		};
	}

	let selector = provider ? formatModelString(model) : undefined;
	if (selector !== undefined && upstream) {
		selector = `${selector}@${upstream}`;
	}

	return {
		model,
		selector,
		thinkingLevel,
		warning,
		error: undefined,
	};
}

export interface InitialModelResult {
	model: Model<Api> | undefined;
	thinkingLevel?: ThinkingLevel;
	fallbackMessage: string | undefined;
}

/**
 * Find the initial model to use based on priority:
 * 1. CLI args (provider + model)
 * 2. First model from scoped models (if not continuing/resuming)
 * 3. Restored from session (if continuing/resuming)
 * 4. Saved default from settings
 * 5. First available model with valid API key
 */
export async function findInitialModel(options: {
	cliProvider?: string;
	cliModel?: string;
	scopedModels: ScopedModel[];
	isContinuing: boolean;
	defaultProvider?: string;
	defaultModelId?: string;
	defaultThinkingSelector?: Effort;
	modelRegistry: InitialModelRegistry;
}): Promise<InitialModelResult> {
	const {
		cliProvider,
		cliModel,
		scopedModels,
		isContinuing,
		defaultProvider,
		defaultModelId,
		defaultThinkingSelector,
		modelRegistry,
	} = options;

	let model: Model<Api> | undefined;
	let thinkingLevel: Effort | undefined;

	// 1. CLI args take priority
	if (cliProvider && cliModel) {
		const found = modelRegistry.find(cliProvider, cliModel);
		if (!found) {
			console.error(chalk.red(`Model ${cliProvider}/${cliModel} not found`));
			process.exit(1);
		}
		return { model: found, thinkingLevel: undefined, fallbackMessage: undefined };
	}

	// 2. Use first model from scoped models (skip if continuing/resuming)
	if (scopedModels.length > 0 && !isContinuing) {
		const scoped = scopedModels[0];
		const scopedThinkingSelector =
			scoped.thinkingLevel === ThinkingLevel.Inherit
				? defaultThinkingSelector
				: (scoped.thinkingLevel ?? defaultThinkingSelector);
		return {
			model: scoped.model,
			thinkingLevel:
				scopedThinkingSelector === ThinkingLevel.Off
					? ThinkingLevel.Off
					: clampThinkingLevelForModel(scoped.model, scopedThinkingSelector),
			fallbackMessage: undefined,
		};
	}

	// 3. Try saved default from settings
	if (defaultProvider && defaultModelId) {
		const found = modelRegistry.find(defaultProvider, defaultModelId);
		if (found) {
			model = found;
			thinkingLevel = clampThinkingLevelForModel(found, defaultThinkingSelector);
			return { model, thinkingLevel, fallbackMessage: undefined };
		}
	}

	// 4. Try first available model with valid API key
	const availableModels = modelRegistry.getAvailable();

	const fallback = pickDefaultAvailableModel(availableModels, provider => modelRegistry.hasConcreteAuth(provider));
	if (fallback) {
		return { model: fallback, thinkingLevel: undefined, fallbackMessage: undefined };
	}

	// 5. No model found
	return { model: undefined, thinkingLevel: undefined, fallbackMessage: undefined };
}

/**
 * Restore model from session, with fallback to available models
 */
export async function restoreModelFromSession(
	savedProvider: string,
	savedModelId: string,
	currentModel: Model<Api> | undefined,
	shouldPrintMessages: boolean,
	modelRegistry: RestorableModelRegistry,
): Promise<{ model: Model<Api> | undefined; fallbackMessage: string | undefined }> {
	const restoredModel = modelRegistry.find(savedProvider, savedModelId);

	// Check if restored model exists and has a valid API key
	const hasApiKey = restoredModel ? !!(await modelRegistry.getApiKey(restoredModel)) : false;

	if (restoredModel && hasApiKey) {
		if (shouldPrintMessages) {
			console.log(chalk.dim(`Restored model: ${savedProvider}/${savedModelId}`));
		}
		return { model: restoredModel, fallbackMessage: undefined };
	}

	// Model not found or no API key - fall back
	const reason = !restoredModel ? "model no longer exists" : "no API key available";

	if (shouldPrintMessages) {
		console.error(chalk.yellow(`Warning: Could not restore model ${savedProvider}/${savedModelId} (${reason}).`));
	}

	// If we already have a model, use it as fallback
	if (currentModel) {
		if (shouldPrintMessages) {
			console.log(chalk.dim(`Falling back to: ${currentModel.provider}/${currentModel.id}`));
		}
		return {
			model: currentModel,
			fallbackMessage: `Could not restore model ${savedProvider}/${savedModelId} (${reason}). Using ${currentModel.provider}/${currentModel.id}.`,
		};
	}

	// Try to find any available model
	const availableModels = modelRegistry.getAvailable();

	const fallbackModel = pickDefaultAvailableModel(availableModels, provider =>
		modelRegistry.hasConcreteAuth(provider),
	);
	if (fallbackModel) {
		if (shouldPrintMessages) {
			console.log(chalk.dim(`Falling back to: ${fallbackModel.provider}/${fallbackModel.id}`));
		}

		return {
			model: fallbackModel,
			fallbackMessage: `Could not restore model ${savedProvider}/${savedModelId} (${reason}). Using ${fallbackModel.provider}/${fallbackModel.id}.`,
		};
	}

	// No models available
	return { model: undefined, fallbackMessage: undefined };
}

/**
 * Find a smol/fast model using the priority chain.
 * Tries exact matches first, then fuzzy matches.
 *
 * @param modelRegistry The model registry to search
 * @param savedModel Optional saved model string from settings (provider/modelId)
 * @returns The best available smol model, or undefined if none found
 */
export async function findSmolModel(
	modelRegistry: ModelLookupRegistry,
	savedModel?: string,
): Promise<Model<Api> | undefined> {
	const availableModels = modelRegistry.getAvailable();
	if (availableModels.length === 0) return undefined;

	// 1. Try saved model from settings
	if (savedModel) {
		const match = resolveModelFromString(savedModel, availableModels, undefined);
		if (match) return match;
	}

	// 2. Try priority chain
	for (const pattern of roleDefaultModels().smol) {
		// Try exact match with provider prefix
		const providerMatch = availableModels.find(m => `${m.provider}/${m.id}`.toLowerCase() === pattern);
		if (providerMatch) return providerMatch;

		// Try exact match first
		const exactMatch = parseModelPattern(pattern, availableModels, undefined).model;
		if (exactMatch) return exactMatch;

		// Try fuzzy match (substring)
		const fuzzyMatch = availableModels.find(m => m.id.toLowerCase().includes(pattern));
		if (fuzzyMatch) return fuzzyMatch;
	}

	// 3. Fallback to first available (same as default)
	return availableModels[0];
}

/**
 * Find a slow/comprehensive model using the priority chain.
 * Prioritizes reasoning and codex models for thorough analysis.
 *
 * @param modelRegistry The model registry to search
 * @param savedModel Optional saved model string from settings (provider/modelId)
 * @returns The best available slow model, or undefined if none found
 */
export async function findSlowModel(
	modelRegistry: ModelLookupRegistry,
	savedModel?: string,
): Promise<Model<Api> | undefined> {
	const availableModels = modelRegistry.getAvailable();
	if (availableModels.length === 0) return undefined;

	// 1. Try saved model from settings
	if (savedModel) {
		const match = resolveModelFromString(savedModel, availableModels, undefined);
		if (match) return match;
	}

	// 2. Try priority chain
	for (const pattern of roleDefaultModels().slow) {
		// Try exact match first
		const exactMatch = parseModelPattern(pattern, availableModels, undefined).model;
		if (exactMatch) return exactMatch;

		// Try fuzzy match (substring)
		const fuzzyMatch = availableModels.find(m => m.id.toLowerCase().includes(pattern.toLowerCase()));
		if (fuzzyMatch) return fuzzyMatch;
	}

	// 3. Fallback to first available (same as default)
	return availableModels[0];
}
