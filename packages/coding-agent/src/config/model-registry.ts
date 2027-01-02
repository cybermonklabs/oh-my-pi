import { deserialize, serialize } from "bun:jsc";
import * as path from "node:path";
import type { ApiKeyResolver, CredentialSource, FetchImpl, ResolvedApiKey, UsageProvider } from "@oh-my-pi/pi-ai";
import { type AuthApiKeyOptions, type AuthPeekOptions, oauthAccountKey } from "@oh-my-pi/pi-ai/auth-storage";
import { registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { getProviderHooks, type ProviderHooks, setProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import {
	providerPauseReason,
	registerOAuthProvider,
	unregisterOAuthProvider,
	unregisterOAuthProviders,
} from "@oh-my-pi/pi-ai/oauth";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@oh-my-pi/pi-ai/oauth/types";
import { setCodexAttestationProvider } from "@oh-my-pi/pi-ai/providers/openai-codex-attestation";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { OAuthRefreshUnavailableError, SealedCredentialError } from "@oh-my-pi/pi-ai/error";
import { serviceTierOffersByAccount } from "@oh-my-pi/pi-ai/types";
import { wrapFetchForProxy } from "@oh-my-pi/pi-ai/utils/proxy";
import type {
	Api,
	Context,
	Model,
	ModelSpec,
	RemoteCompactionConfig,
	SimpleStreamOptions,
	StreamOptions,
	ThinkingConfig,
} from "@oh-my-pi/pi-ai/types";
import type {
	ImageGenerationOptions,
	ImageGenerationRequest,
	ImageGenerationResult,
} from "@oh-my-pi/pi-ai/images/types";
import type { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { litellmUsageProvider } from "@oh-my-pi/pi-ai/usage/litellm";
import { buildDiscoveredModel, buildModel, nextBuildPriceChange } from "@oh-my-pi/pi-catalog/build";
import {
	cascadeRulesRevision,
	catalogAxisProviders,
	hasRuntimeProviderRules,
	setRuntimeProviderRule,
} from "@oh-my-pi/pi-catalog/compat/cascade";
import { setFallbackProviderImageBudget } from "@oh-my-pi/snapcompact";
import { isProviderCatalogEndpointUrl, providerOwnsModelId } from "@oh-my-pi/pi-catalog/compat/catalog-endpoint";
import {
	collapseBuiltVariants,
	collapsedVariantAliasRevision,
	reviewedCollapseTable,
} from "@oh-my-pi/pi-catalog/compat/collapse";
import { compileRuleDirectives, isRuleDirective } from "@oh-my-pi/pi-catalog/compat/axes";
import { readEndpointTypeDetection, writeEndpointTypeDetection } from "@oh-my-pi/pi-catalog/compat/endpoint-detection";
import {
	clampCodexContextWindow,
	clampsContextOverride,
	resolveMaxContextWindow,
} from "@oh-my-pi/pi-catalog/compat/context-window";
import { vendorSeedIds } from "@oh-my-pi/pi-catalog/discovery/own-prefix";
import { isVendorEndpoint } from "@oh-my-pi/pi-catalog/discovery/vendor-endpoint";
import { hasVertexUrlTemplate, vertexUrlTemplateValues } from "@oh-my-pi/pi-catalog/hosts";
import { classifyModel } from "@oh-my-pi/pi-catalog/identity";
import { getBundledModelReferenceIndex } from "@oh-my-pi/pi-catalog/identity/bundled";
import { applyCatalogMetrics, CatalogMetricsIndex, catalogMetricsOf } from "@oh-my-pi/pi-catalog/identity/metrics";
import {
	areModelCacheRowsAbsent,
	type CacheEntry,
	claimLocalModelDiscoveryProbe,
	type ComposedCatalogDescriptor,
	getModelCacheWriteStats,
	readComposedCatalog,
	readComposedCatalogDescriptor,
	readModelCache,
	readModelCaches,
	retainModelCacheConnection,
	staticCatalogSources,
	writeComposedCatalog,
} from "@oh-my-pi/pi-catalog/model-cache";
import {
	createModelManager,
	DEFAULT_CACHE_TTL_MS,
	fingerprintStaticModels,
	type ModelManagerOptions,
	type ModelRefreshStrategy,
	type ModelResolutionResult,
	resolveProviderModels,
	shouldFetchRemoteSources,
} from "@oh-my-pi/pi-catalog/model-manager";
import {
	getBundledCatalogHash,
	getBundledModels,
	getBundledModelSlice,
	getBundledProviders,
	isGeneratedProvider,
} from "@oh-my-pi/pi-catalog/models";
import { providerEntry } from "@oh-my-pi/pi-catalog/compat/providers";
import {
	isCredentialScopedModelCacheProvider,
	kiroModelManagerOptions,
	MODELS_DEV_CATALOG_PROVIDER_IDS,
	modelsDevCatalogFallback,
	openaiCodexModelManagerOptions,
	PROVIDER_DESCRIPTORS,
	piNativeModelManagerOptions,
	type ProviderDescriptor,
	configuredHeaderScope,
	fullKeyCredentialScope,
	hasFullKeyCredentialScope,
	legacyConfiguredCacheProviderIds,
	legacyReferenceClassCacheProviderIds,
	type ReferenceClassScope,
	type ReferenceClassTag,
	referenceClassCacheProviderId,
	resolveConfiguredListCacheProviderId,
	resolveModelCacheProviderId,
	resolveOllamaModelCacheProviderId,
	resolvePiNativeModelCacheProviderId,
} from "@oh-my-pi/pi-catalog/provider-models";
import { OPENROUTER_BASE_URL } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import { withThinkingCapability } from "@oh-my-pi/pi-catalog/thinking-capability";
import { apiServesKind, type InputModality, modelKind, type ModelKind } from "@oh-my-pi/pi-catalog/types";
import { isOfficialCodexApiUrl } from "@oh-my-pi/pi-catalog/wire/codex";
import { STENCIL_PROVIDER, stencilCloudOriginOverride } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { getAgentDir, isBunTestRuntime, logger, wrapFetchForExtraCa } from "@oh-my-pi/pi-utils";
import { groupModelCandidates, resolveProviderModelReference } from "../config/model-resolver";
import { generateCodexAttestation } from "../live/attestation";
import type { AuthStorage } from "../session/auth-storage";
import { redactUrlForLog } from "../utils/redact-url";
import { END_SLICE, runSlicedWork } from "../utils/sliced-work";
import type { SearchParams } from "../web/search/providers/base";
import type { SearchResponse } from "../web/search/types";
import { type ApiKeyResolverModel, type ApiKeyResolverOptions, createApiKeyResolver } from "./api-key-resolver";
import { ConfigError, type ConfigFile, type LoadResult } from "./config-file";
import {
	buildCustomModelOverlay,
	type CustomModelDefinitionLike,
	type CustomModelOverlay,
	finalizeCustomModel,
	mergeAuthHeaderSources,
	normalizeSuppressedSelector,
	resolveModelOverrideWithAliases,
} from "./custom-models";
import {
	type ConfigValueDependency,
	commandConfigGeneration,
	commandConfigText,
	commandFailureRetryAfterMs,
	configValueDigest,
	configValueKind,
	createConfigHeaderResolver,
	environmentDigest,
	invalidateAllCommandConfigs,
	invalidateCommandConfig,
	isCommandConfigValue,
	onCommandConfigInvalidated,
	resolveConfigHeaders,
	resolveConfigValue,
	resolveConfigValueCached,
	resolveConfigValueNow,
	resolveModelListHeaders,
	withConfigDependencySink,
} from "./resolve-config-value";
import {
	buildLlamaCppModel,
	DISCOVERY_DEFAULT_MAX_TOKENS,
	type DiscoveryContext,
	DiscoveryEndpointUnavailableError,
	type DiscoveryProviderConfig,
	discoverLlamaCppModelRuntimeMetadata,
	discoverLmStudioModelRuntimeMetadata,
	discoverModelsByProviderType,
	getImplicitOllamaBaseUrl,
	getOllamaContextLengthOverride,
	isDiscoveryAuthRejection,
	LLAMA_CPP_DEFAULT_BASE_URLS,
	normalizeBareDiscoveryBaseUrl,
	normalizeLiteLLMDiscoveryBaseUrl,
	normalizeOpenAIModelsListBaseUrl,
	VENDOR_LIST_PROTOCOLS,
	type VendorListProtocol,
} from "./model-discovery";
import {
	AUTHORITATIVE_RUNTIME_CATALOG_PROVIDERS,
	applyModelOverride,
	applyModelPatch,
	dropProviderModels,
	type ModelPatch,
	mergeByModelKey,
	mergeCompat,
	mergeDiscoveredModel,
	mergeProviderRemoteCompactionConfig,
	mergeRemoteCompactionConfig,
	resolveProviderBaseUrl,
	type ProviderOverride,
	providersWithAuthoritativeProjectCatalog,
	unservedOverrideKind,
	withContextWindow,
} from "./model-patch";
import {
	type BuiltInDiscoveryResult,
	getOAuthCredentialsForProvider,
	isAuthenticated,
	isDiscoveryBearerApiKey,
	kNoAuth,
	type OAuthDiscoveryAccount,
	type ProviderDiscoveryState,
	RUNTIME_DYNAMIC_MODEL_FETCH_TIMEOUT_MS,
	resolveOAuthDiscoveryAccounts,
	SPECIAL_MODEL_MANAGER_PROVIDER_IDS,
	STARTUP_MODEL_CACHE_PROVIDER_IDS,
	withModelDiscoveryTimeout,
} from "./model-provider-discovery";

export { mergeDiscoveredModel } from "./model-patch";
export {
	isAuthenticated,
	kNoAuth,
	type OAuthDiscoveryAccount,
	type ProviderDiscoveryState,
	type ProviderDiscoveryStatus,
} from "./model-provider-discovery";

import {
	type ConfiguredDiscoveryPassResult,
	type ConfiguredModelDiscoveryResult,
	PartialDiscoveryLandings,
} from "./partial-discovery-landings";
import {
	getUnknownCompatKeys,
	ModelsConfigFile,
	type ProviderValidationModel,
	SKIPPED_MODELS_CONFIG_ENTRIES_STAGE,
	skippedModelsConfigEntries,
	validateProviderConfiguration,
} from "./models-config";
import { probeEndpointType } from "./endpoint-type-probe";
import { endpointTypeProbeBaseUrl, resolveProviderApi, resolveProviderEndpointType } from "./provider-endpoint-type";
import type { ModelOverride, ModelsConfig, ProviderAuthMode } from "./models-config-schema";
import { setConfiguredProviderIcons } from "./provider-icons";
import { type Settings, settings } from "./settings";

import { cfgDisabledProviders } from "./model-settings";
import {
	cfgCompactionModelThresholds,
	cfgCompactionModelThresholdsEnabled,
	cfgExtendedContext,
} from "../session/context-settings";
import { matchModelCompactionThreshold } from "./compaction-threshold";

// DeviceCheck attestation (`x-oai-attestation`) for ChatGPT-OAuth Codex
// requests; the pi-ai provider resolves it just-in-time per request.
setCodexAttestationProvider(generateCodexAttestation);

/** One built-in discovery pass rewriting more payload rows than this is debug-logged. */
const MODEL_CACHE_REWRITE_LOG_THRESHOLD = 5;
/** Minimum spacing of {@link ModelRegistry.retryUnavailableDiscovery} passes, and of a model view's refetches. */
const DISCOVERY_RETRY_INTERVAL_MS = 60_000;
/** Age past which opening a model view refetches a provider's list, behind the rows it already shows. */
const VIEW_REVALIDATE_MS = 5 * 60_000;
/** Let another startup publish its local roster without waiting out a crashed owner's lease. */
const LOCAL_PROBE_JOIN_MS = 750;
const LOCAL_PROBE_POLL_MS = 25;
/** The last moment a `Date` can hold (epoch ms). */
const MAX_DATE_MS = 8.64e15;
/** `scheme://user:pass@` in free text (e.g. a fetch error echoing the request URL). */
const URL_USERINFO_RE = /([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi;
const BUILT_IN_MODEL_MANAGER_PROVIDER_IDS: Readonly<Record<string, true>> = Object.freeze(
	Object.fromEntries(
		[...PROVIDER_DESCRIPTORS.map(descriptor => descriptor.providerId), ...SPECIAL_MODEL_MANAGER_PROVIDER_IDS].map(
			providerId => [providerId, true as const],
		),
	),
);
const MODELS_DEV_CATALOG_PROVIDER_ID_LOOKUP: Readonly<Record<string, true>> = Object.freeze(
	Object.fromEntries(MODELS_DEV_CATALOG_PROVIDER_IDS.map(providerId => [providerId, true as const])),
);
const SPECIAL_MODEL_MANAGER_PROVIDER_ID_LOOKUP: Readonly<Record<string, true>> = Object.freeze(
	Object.fromEntries(SPECIAL_MODEL_MANAGER_PROVIDER_IDS.map(providerId => [providerId, true as const])),
);
const ADDITIVE_MODELS_DEV_CATALOG_PROVIDER_ID_LOOKUP: Readonly<Record<string, true>> = Object.freeze(
	Object.fromEntries(
		MODELS_DEV_CATALOG_PROVIDER_IDS.filter(
			providerId =>
				!PROVIDER_DESCRIPTORS.some(
					descriptor => descriptor.providerId === providerId && descriptor.dynamicModelsAuthoritative,
				),
		).map(providerId => [providerId, true as const]),
	),
);
/**
 * Providers whose discovery is authoritative at any address and whose manager still records what
 * another endpoint states of each row (`DESCRIBED_ENDPOINT_ROWS`), so they follow that endpoint too.
 */
const DESCRIBED_AUTHORITATIVE_PROVIDER_IDS: Readonly<Record<string, true>> = {
	"ollama-cloud": true,
	openrouter: true,
};
/**
 * Built-in providers that, configured at an endpoint that is not their vendor's, take that
 * endpoint's model list as their roster (`ModelRegistry#takesRosterFromEndpoint`). Others whose
 * discovery is authoritative, or whose stored list is named by its credential, keep their own
 * roster rules at any address, as does a provider whose keyed manager is authoritative (TypeSafe,
 * `keyedDiscoveryAuthoritative`); a provider whose manager lists no models (Vertex,
 * `listsEndpointModels`) serves its catalog wherever it points.
 */
const ENDPOINT_ROSTER_PROVIDER_IDS: Readonly<Record<string, true>> = Object.freeze(
	Object.fromEntries(
		PROVIDER_DESCRIPTORS.filter(
			({ providerId, keyedDiscoveryAuthoritative, listsEndpointModels }) =>
				DESCRIBED_AUTHORITATIVE_PROVIDER_IDS[providerId] === true ||
				(!AUTHORITATIVE_RUNTIME_CATALOG_PROVIDERS.has(providerId) &&
					!isCredentialScopedModelCacheProvider(providerId) &&
					keyedDiscoveryAuthoritative !== true &&
					listsEndpointModels !== false),
		).map(({ providerId }) => [providerId, true as const]),
	),
);

/**
 * Providers that host other vendors' models under ids their manager maps, while their bundled rows
 * name only some of those vendors: at a gateway, a listed id of a vendor no bundled row names is
 * still one of theirs (`anthropic.claude-…` and `qwen.…` at Bedrock Mantle, whose rows are all GPTs).
 */
const MULTI_VENDOR_HOST_PROVIDER_IDS: Readonly<Record<string, true>> = { "bedrock-mantle": true };

/**
 * How long a redirected endpoint's model list stands: its cache lifetime, and
 * the period at which a running registry asks the endpoint again.
 */
const ENDPOINT_ROSTER_CACHE_TTL_MS = 30 * 60 * 1000;

/** A configured endpoint address as compared for its headers: trimmed, with no trailing slash. */
function endpointAddress(baseUrl: string): string {
	return baseUrl.trim().replace(/\/+$/, "");
}

/**
 * `next`'s configured headers over `base`'s, by name whatever its case. Values stay as configured (a
 * `!command` with a line continuation included): they are resolved when a request is sent, and never
 * pass through `Headers`, which rejects a raw value such a command's output would not contain.
 */
function mergeConfiguredHeaders(
	base: Readonly<Record<string, string>> | undefined,
	next: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
	const replaced = new Set(Object.keys(next ?? {}).map(name => name.toLowerCase()));
	const merged: Record<string, string> = {};
	for (const [name, value] of Object.entries(base ?? {})) {
		if (!replaced.has(name.toLowerCase())) merged[name] = value;
	}
	return Object.assign(merged, next);
}

/**
 * `fetchImpl`, following each request's redirect chain itself (up to fetch's own limit of 20 hops).
 * A hop that stays on the request's origin keeps every header; from the first hop to another origin
 * onward the request carries none of its own headers, so neither a configured header (a configured
 * `User-Agent` included) nor a credential (`authorization`, `x-api-key`, `x-goog-api-key`, a cookie)
 * follows it, even if a later hop returns; fetch adds its own defaults. A client certificate (`tls`)
 * stays behind with them. fetch itself strips only `authorization` there.
 */
function withCredentialBoundary(fetchImpl: FetchImpl): FetchImpl {
	const bounded = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		let target = input instanceof Request ? input.url : String(input);
		const origin = URL.parse(target)?.origin;
		const headers = new Headers(input instanceof Request ? input.headers : undefined);
		for (const [name, value] of new Headers(init?.headers)) headers.set(name, value);
		let options: BunFetchRequestInit = { ...init, headers, redirect: "manual" };
		let left = false;
		for (let hop = 0; hop <= 20; hop++) {
			const response = await fetchImpl(target, options);
			const { status } = response;
			const location =
				status === 301 || status === 302 || status === 303 || status === 307 || status === 308
					? response.headers.get("location")
					: null;
			if (!location) return response;
			const next = URL.parse(location, target);
			await response.body?.cancel();
			if (!next || (next.protocol !== "http:" && next.protocol !== "https:")) {
				throw new Error("invalid model list redirect");
			}
			if (!left && next.origin !== origin) {
				left = true;
				options = { ...options, headers: new Headers(), tls: undefined };
			}
			target = next.toString();
		}
		throw new Error("too many redirects");
	};
	return Object.assign(bounded, { preconnect: fetchImpl.preconnect });
}

/**
 * Bedrock provider-scoped fields to spread onto a model spec, dropping keys
 * that a provider override left unset so an override never clobbers an
 * existing value with `undefined`.
 */
function bedrockProviderFields(override: ProviderOverride): Partial<ModelSpec<Api>> {
	const fields: Partial<ModelSpec<Api>> = {};
	if (override.guardrailIdentifier !== undefined) fields.guardrailIdentifier = override.guardrailIdentifier;
	if (override.guardrailVersion !== undefined) fields.guardrailVersion = override.guardrailVersion;
	if (override.guardrailTrace !== undefined) fields.guardrailTrace = override.guardrailTrace;
	if (override.requestMetadata !== undefined) fields.requestMetadata = override.requestMetadata;
	return fields;
}

/** Result of loading custom models config. */
interface CustomModelsResult {
	models?: CustomModelOverlay[];
	overrides?: Map<string, ProviderOverride>;
	modelOverrides?: Map<string, Map<string, ModelOverride>>;
	keylessProviders?: Set<string>;
	discoverableProviders?: DiscoveryProviderConfig[];
	configuredProviders?: Set<string>;
	error?: ConfigError;
	found: boolean;
}

/** Hydrate every eligible credential-scoped provider, or only the named providers for this startup. */
export type HydrateStartupModelCaches = (providers?: ReadonlySet<string>) => Promise<void>;

interface StartupModelCacheHit {
	state: ProviderDiscoveryState;
	input: string;
	revision: string;
	runtimeManager: ModelManagerOptions<Api> | undefined;
	fresh: boolean;
}

/**
 * One provider's hydration in flight: it answers only for the generation it started in and the binding it was asked
 * under ({@link proofKey}), so only a hydration asked under both joins it.
 */
interface HydrationInFlight {
	readonly generation: number;
	readonly proof: string | undefined;
	readonly promise: Promise<void>;
}

interface StartupModelCacheLaunch {
	hits: Map<string, StartupModelCacheHit>;
	inFlight: Map<string, HydrationInFlight>;
}

interface StartupModelCachePass {
	launch: StartupModelCacheLaunch;
	revision: string;
	hits: StartupModelCacheHit[];
}

interface CredentialScopedCacheDiscovery {
	startup?: StartupModelCachePass;
}

/** An extension fetcher's list: its name, the key it is sent and its listing with a given key. */
interface FetcherListing {
	/** Decision D1 for the key in force when asked; undefined when the listing keeps no stored list (D1(b)). */
	readonly list: () => ListName | undefined;
	readonly sentKey: () => Promise<string | undefined>;
	readonly listWith: (key: string | undefined) => Promise<ModelSpec<Api>[]>;
	readonly supersedes: readonly string[];
}

/**
 * One source of a provider's roster (`ModelRegistry.rosterPlan`) and the stored list it reads and writes: the cache
 * locator its reader and its model manager use, which a manager reads as `options.cacheProviderId ?? providerId`.
 * - `extension`: an extension's own `fetchDynamicModels`, whose manager names the list by the extension's source, the
 *   registration's address and the key part decision D1 allows (`runtime-v4`).
 * - `gateway`: a pi-native gateway, named by its address and the key part D1 allows (`pi-native-v2`).
 * - `configured`: a models.yml `discovery:` entry or an inferred vendor-protocol entry.
 * - `endpoint`: the built-in manager at a redirected endpoint, named by the address, list headers, Google API scope and
 *   the key part D1 allows (`endpoint-v4`).
 * - `vendor`: the built-in manager or catalog; `list` names the namespace at a configured address and is undefined at
 *   the provider's own address.
 * - `credential`: a list named by the key a pass resolves (`#listNamedByCredential`, Stencil's gateway); undefined
 *   until then.
 *
 * `cohort` marks Codex's or Kiro's own manager (a `vendor` source), which lists each account or login a pass
 * prepares and unions the lists. It keeps no stored list: a stored union cannot say which account gave an id's
 * entry. Its binding names the ordered accounts with their routes, which only a pass resolves. The mark stays in
 * this registry: a published plan carries the kind alone.
 */
interface RosterSource {
	readonly kind: "extension" | "gateway" | "configured" | "endpoint" | "vendor" | "credential";
	readonly list: string | undefined;
	readonly cohort?: true;
	/**
	 * The source keeps no stored list (decision D1(b), `none`): no stored row, freshness or fallback is read or written
	 * for it, in the manager or here, and only a live pass gives its rows.
	 */
	readonly unstored?: true;
	/**
	 * The value of the key the listing sends completes the stored list's name (decision D1(a), {@link ListName}):
	 * `list` is the name's identity, which no resolution of the key moves, and no list is stored under it.
	 */
	readonly keyed?: true;
}

/** Providers whose special manager an extension's fetcher joins, in one composite (`#builtInDiscoverySources`). */
const SPECIAL_DISCOVERY_PROVIDER_IDS: ReadonlySet<string> = new Set(["kiro", "openai-codex"]);

/**
 * An opaque name, for this registry's lifetime, of the stored list one source of a plan reads
 * (`ModelRegistry#rosterId`). It is interned from the provider, the source's kind and slot, its exact locator and a
 * private discriminator, and carries none of them: only this name travels in a published layer (`rosters`,
 * `landed`), and it is never stored or logged.
 */
type RosterId = string;

/**
 * How a pass may read one source of a plan:
 * - `pending`: the credential the source lists with is not known yet (a runtime or stored key, a login, a
 *   `!command`); nothing lands for the source until a pass resolves it.
 * - `absent`: the provider has no credential the source can list with; its roster is withdrawn.
 * - `resolved`: the list the source reads and writes ({@link RosterId}).
 */
type SourceBinding =
	| { readonly state: "pending" }
	| { readonly state: "absent" }
	| { readonly state: "resolved"; readonly id: RosterId };

/**
 * What a provider reads its roster from (`ModelRegistry#rosterBinding`): the plan of its sources, the binding of
 * each source (one vector for the provider, resolved together), and the live sources a pass under it asks that name
 * no stored list: an extension's `discoverModels` in place of the built-in fetch, the manager of an extension's
 * fetcher, and the OAuth accounts a Codex or Kiro pass lists.
 */
interface RosterBinding extends RosterProof {
	readonly live: string;
	/**
	 * Per source, the synchronous auth inputs its binding came from (the kind of the credential in force and the
	 * configured key text): a `resolved` credential source stays resolved only while they hold. Memory only.
	 */
	readonly inputs: readonly string[];
}

/**
 * The two decisions the rules take for a provider's address that carry nothing private: whether it is the vendor's
 * own endpoint (`isVendorEndpoint`, which the port decides too) and whether its host is a catalog host
 * (`isProviderCatalogEndpointUrl`, the host alone). No configured address is the vendor's own endpoint.
 */
interface RouteDecisions {
	readonly vendorEndpoint: boolean;
	readonly catalogHost: boolean;
}

/**
 * The plan and binding a slice (rows, state, authority, replacement mark) landed or was read under, with the route
 * decisions taken when it was bound: a publication names them as they were, and never reads them again.
 */
interface RosterProof {
	readonly plan: readonly RosterSource[];
	readonly sources: readonly SourceBinding[];
	readonly route: RouteDecisions;
}

/** The roster a plan names: equal keys read and write the same stored lists, from sources of the same kinds. */
function rosterKey(plan: readonly RosterSource[] | undefined): string | undefined {
	return plan?.map(source => (source.list === undefined ? source.kind : `${source.kind}:${source.list}`)).join("\n");
}

/** How one source is bound, as it is published: its {@link RosterId}, or `pending` or `absent`. */
function bindingName(binding: SourceBinding | undefined): string {
	return binding === undefined ? "pending" : binding.state === "resolved" ? binding.id : binding.state;
}

/**
 * Equal keys are one plan bound to the same lists: a slice landed under one applies under the other. The route
 * decisions are not part of it: a decision that moves a list moves the plan's list too, and one that moves no list
 * (a transport-only address override of a list its credential names) keeps the roster. A mirror compares them
 * apart ({@link publishedKey}, {@link sameRoute}). The plan part comes first, then a blank line, then one binding
 * per source ({@link proofAdmits}).
 */
function proofKey(proof: RosterProof | undefined): string | undefined {
	if (proof === undefined) return undefined;
	return `${rosterKey(proof.plan)}\n\n${proof.sources.map(bindingName).join("\n")}`;
}

/** Whether two proofs were bound under the same route decisions ({@link RouteDecisions}). */
function sameRoute(a: RosterProof, b: RosterProof): boolean {
	return a.route.vendorEndpoint === b.route.vendorEndpoint && a.route.catalogHost === b.route.catalogHost;
}

/**
 * Whether a slice a pass asked for under the proof `recorded` ({@link proofKey}) lands under `current`, in the same
 * pass generation: an equal proof, or the same plan whose sources are bound as then, or were `pending` then. A source
 * is pending after a key event, which moved the generation before the pass started, so the pass asked with the key
 * in force; the key re-check that binds the source since moves the generation when it finds another list than one
 * bound before (`ModelRegistry#settleKeyRecheck`).
 */
function proofAdmits(recorded: string | undefined, current: RosterProof | undefined): boolean {
	const now = proofKey(current);
	if (recorded === now) return true;
	if (recorded === undefined || now === undefined) return false;
	const split = (proof: string): [string, string[]] => {
		const at = proof.indexOf("\n\n");
		return [proof.slice(0, at), proof.slice(at + 2).split("\n")];
	};
	const [recordedPlan, recordedSources] = split(recorded);
	const [plan, sources] = split(now);
	return (
		recordedPlan === plan &&
		recordedSources.length === sources.length &&
		sources.every((name, index) => recordedSources[index] === name || recordedSources[index] === "pending")
	);
}

/** The bindings of a {@link proofKey}, one {@link bindingName} per source, in plan order. */
function proofBindings(proof: string): string[] {
	return proof.slice(proof.indexOf("\n\n") + 2).split("\n");
}

/**
 * A source of a published plan ({@link ModelRegistryDiscoverySnapshot.rosters}): its kind, how the owner bound it
 * (`id`, as {@link bindingName} names it), and the route decisions it was bound under ({@link RouteDecisions}). A
 * `list` goes only with a constant vendor namespace, the provider's bare list: a list named by a private address,
 * key or header stays with the owner, and a worker takes the slices the owner read of it.
 */
interface PublishedRosterSource extends RouteDecisions {
	readonly kind: RosterSource["kind"];
	readonly id: string;
	readonly list?: string;
	readonly cohort?: true;
}

/** A plan and its bindings as a published layer carries them, one record per source. */
function publishedPlan(providerId: string, proof: RosterProof): PublishedRosterSource[] {
	const vendorList = resolveModelCacheProviderId(providerId);
	return proof.plan.map((source, index) => ({
		kind: source.kind,
		id: bindingName(proof.sources[index]),
		vendorEndpoint: proof.route.vendorEndpoint,
		catalogHost: proof.route.catalogHost,
		...(source.kind === "vendor" && source.list === vendorList ? { list: source.list } : {}),
		...(source.cohort ? { cohort: source.cohort } : {}),
	}));
}

/** The built-in manager's source in a published plan, as {@link builtInSource} finds it in a plan. */
function publishedBuiltIn(plan: readonly PublishedRosterSource[] | undefined): PublishedRosterSource | undefined {
	return plan?.find(source => !source.cohort && (source.kind === "endpoint" || source.kind === "vendor"));
}

/** The bindings of a published plan, in order, as one comparable string. */
function publishedIds(plan: readonly PublishedRosterSource[]): string {
	return plan.map(source => source.id).join("\n");
}

/**
 * The roster a published plan names, as a mirror compares it: each source's kind, its list when one is published,
 * and the route decisions. Equal keys read the same lists for a mirror that reads only published lists.
 */
function publishedKey(plan: readonly PublishedRosterSource[]): string {
	return plan
		.map(source => JSON.stringify([source.kind, source.list ?? "", source.vendorEndpoint, source.catalogHost]))
		.join("\n");
}

/** The plan and bindings a published plan carries: the owner's proof of the slice it landed ({@link publishedPlan}). */
function publishedProof(plan: readonly PublishedRosterSource[]): RosterProof {
	return {
		plan: plan.map(({ kind, list, cohort }): RosterSource => ({ kind, list, ...(cohort ? { cohort } : {}) })),
		sources: plan.map(({ id }): SourceBinding =>
			id === "pending" || id === "absent" ? { state: id } : { state: "resolved", id },
		),
		route: { vendorEndpoint: plan[0]?.vendorEndpoint ?? true, catalogHost: plan[0]?.catalogHost ?? true },
	};
}

/**
 * What one configured pass answered under, which its landing checks (`#runtimeDiscoveryLanding`): the generation it
 * ran in, the proof of the binding it prepared with ({@link proofKey}), and the discovery state it produced, which is
 * set only when its answer lands.
 */
interface ConfiguredPassStamp {
	readonly generation: number;
	readonly proof: string | undefined;
	readonly state: ProviderDiscoveryState | undefined;
}

/** One configured provider's discovery outcome, with what it answered under. */
type ConfiguredPassAnswer = ConfiguredModelDiscoveryResult & { readonly stamp: ConfiguredPassStamp };

/**
 * What one discovery pass runs under for each provider, and what it produced that lands only with the provider's
 * slice: the generation (a preparation that finds another binding moves it, and the pass runs in the new one), the
 * proof of the binding ({@link proofKey}), and the discovery states its built-in managers gave (undefined: the pass
 * clears the provider's state).
 */
interface DiscoveryPassLedger {
	readonly generations: Map<string, number>;
	readonly proofs: Map<string, string | undefined>;
	readonly states: Map<string, ProviderDiscoveryState | undefined>;
}

/**
 * An extension's fetcher registration: the fetcher, the registration it came with (address, api, compat), its
 * source and the configured key that names its list.
 */
interface RuntimeFetcherRegistration {
	readonly fetcher: NonNullable<ProviderConfigInput["fetchDynamicModels"]>;
	readonly config: ProviderConfigInput;
	readonly sourceId: string;
	readonly keyConfig: string;
}

/**
 * A provider's slice that a key event hid while its key resolves again (`ModelRegistry#maskRoster`): the binding it
 * was under, the static projection it was built with, and every field it was offered through, so an equal
 * re-resolution gives it back with no listing. Memory only.
 */
interface MaskedSlice {
	readonly binding: RosterBinding;
	/** The provider's settings the rows were projected with (`ModelRegistry#projectionStamp`), deep-compared. */
	readonly projection: readonly unknown[];
	readonly models: readonly Model<Api>[];
	readonly authoritative: boolean;
	readonly state: ProviderDiscoveryState | undefined;
	readonly replaced: boolean;
	readonly landed: RosterProof | undefined;
	/** The provider's stored list as the synchronous read gave it, with its authority. */
	readonly stored: readonly Model<Api>[] | undefined;
	readonly storedAuthoritative: boolean;
	readonly storedDiscoverable: readonly Model<Api>[];
	/** Whether the stored list was armed and not read yet. */
	readonly armed: boolean;
	/** The config values the slice's key and headers were resolved from (`ModelRegistry#valueDependencies`). */
	readonly dependencies: ReadonlyMap<string, ConfigValueDependency>;
}

/** The built-in manager's source in a plan, at its own address, a configured one or a redirected endpoint. */
function builtInSource(plan: readonly RosterSource[] | undefined): RosterSource | undefined {
	return plan?.find(source => !source.cohort && (source.kind === "endpoint" || source.kind === "vendor"));
}

/**
 * Whether a source is bound only once a pass prepares it: a list its credential names, or a cohort of accounts
 * (`ModelRegistry#reconcilePreparedSlot`).
 */
function preparedSlot(source: RosterSource): boolean {
	return source.kind === "credential" || source.cohort === true;
}

/**
 * What a key event did to a roster, from the binding before it and the one it leaves (`ModelRegistry#rosterBinding`
 * with `observed`): `moved` for another plan or a source that resolves now to another list or none, or another cohort
 * of accounts; `possible` for a source only a key resolve can name (an extension's fetcher, or a list its credential
 * names that no longer resolves at once); else `same`.
 */
function observedVerdict(before: RosterBinding, after: RosterBinding): "same" | "possible" | "moved" {
	if (rosterKey(before.plan) !== rosterKey(after.plan)) return "moved";
	let verdict: "same" | "possible" = "same";
	for (const [index, source] of after.plan.entries()) {
		if (source.kind === "extension") {
			verdict = "possible";
			continue;
		}
		const next = after.sources[index];
		if (bindingName(before.sources[index]) === bindingName(next)) continue;
		if (source.cohort !== true && preparedSlot(source) && (next === undefined || next.state === "pending")) {
			verdict = "possible";
			continue;
		}
		return "moved";
	}
	return verdict;
}

/**
 * Whether a slot only a pass binds (`preparedSlot`) is still pending in `before` under other inputs than `after`
 * reads (`ModelRegistry#sourceInput`), in the same plan: a key a pass resolves for it under the old inputs is not
 * the key in force.
 */
function pendingInputsMoved(before: RosterBinding, after: RosterBinding): boolean {
	if (rosterKey(before.plan) !== rosterKey(after.plan)) return false;
	return before.plan.some(
		(source, index) =>
			preparedSlot(source) &&
			bindingName(before.sources[index]) === "pending" &&
			before.inputs[index] !== after.inputs[index],
	);
}

/** The manager namespace covers the credential and route; no fetch closure or bearer is retained. */
function startupModelCacheInput(options: ModelManagerOptions<Api>): string {
	return JSON.stringify([
		options.cacheProviderId ?? options.providerId,
		options.staticModels === undefined ? undefined : fingerprintStaticModels(options.staticModels),
		options.cacheTtlMs,
		options.dynamicModelsAuthoritative,
		options.dynamicInputAuthoritative,
		options.dynamicReasoningAuthoritative,
		options.dynamicCostAuthoritative,
		options.keepStaticNames,
		options.dropCachedModelIdsOnStaticMismatch,
		options.restorableHeaderFallback && Bun.hash(JSON.stringify(options.restorableHeaderFallback)).toString(36),
		options.modelsDev?.additiveOnly,
		options.modelsDev !== undefined,
		options.fetchDynamicModels !== undefined,
	]);
}

function startupModelCacheFresh(state: ProviderDiscoveryState, options: ModelManagerOptions<Api>): boolean {
	const age = (options.now?.() ?? Date.now()) - (state.fetchedAt ?? Number.NEGATIVE_INFINITY);
	return age >= 0 && age <= (options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
}

/** A built-in provider's model manager; its options are absent when the provider has no usable credential. */
interface BuiltInDiscoverySource {
	providerId: string;
	options: ModelManagerOptions<Api> | Promise<ModelManagerOptions<Api> | undefined>;
}

/** What a discovery pass lands against the current configuration. */
interface RuntimeDiscoveryLanding {
	/** Discovered rows in merge order: configured providers still configured, then built-in managers. */
	discovered: Model<Api>[];
	/** Configured providers whose runtime rows the pass replaces. */
	replacedConfiguredProviders: string[];
	/** Every provider whose runtime layer the pass rewrites. */
	touchedProviders: Set<string>;
}

/**
 * `configuredHeaderScope` of `headers` when every value is literal text; undefined when one comes from the environment
 * or a `!command`, whose output changes the list with no change to the configuration (decision D1(b), `none`).
 */
function literalHeaderScope(headers: Readonly<Record<string, string>> | undefined): string | undefined {
	for (const value of Object.values(headers ?? {})) {
		if (configValueKind(value) !== "literal") return undefined;
	}
	return configuredHeaderScope(headers);
}

/** The key part of a non-native listing's stored list (decision D1); a listing that may keep none has no scope. */
interface StoredListScope {
	readonly headerScope: string;
	/** A literal key that is the key in force and is sent: the literal scope it had. */
	readonly pinnedLiteral?: string;
	/** The provider's full-key scope of the value of the key in force that it sends completes the name. */
	readonly keyed?: true;
}

/** The credential part of a keyed name's identity: no `fullKeyCredentialScope` hash has this form. */
const KEYED_LIST_IDENTITY = "by-key";

/**
 * A stored list's name as decision D1 gives it for one listing. `identity` names the list in a roster plan. A keyed
 * name (D1(a)) is completed by the value of the key in force that the listing sends: `named(value)` is the stored
 * list, undefined for a value with no full-key scope. Its identity has no part the value gives, so a key that
 * resolves, or resolves again to another value, does not move the plan; nothing is stored under it. A read that runs
 * nothing knows the value only of a configured key with stored output (`keyNow`); until then (a `!command` with no
 * stored output, a runtime, login or environment key) the list is `pending`: such a read takes nothing and proves no
 * absence, and a pass names the list from the key it sends. Any other name is its identity.
 */
interface ListName {
	readonly identity: string;
	readonly named?: (value: string) => string | undefined;
	/** The value of the key the listing sends, read without running anything; undefined while a pass must learn it. */
	readonly keyNow?: () => string | undefined;
	/**
	 * Whether the key still gives `sent`, without running anything: false once a configured key is invalidated or
	 * gives another value. A key of another kind holds: its change is a key event, which fences the write.
	 */
	readonly holds?: (sent: string) => boolean;
}

/** `list`'s stored list now, without running anything: undefined while a keyed name waits for its key. */
function listNameNow(list: ListName): string | undefined {
	if (list.named === undefined) return list.identity;
	const value = list.keyNow?.();
	return value === undefined ? undefined : list.named(value);
}

/** `list`'s stored list for the value `sent` of the key a pass sends; undefined for a keyed name without one. */
function listNameFor(list: ListName, sent: string | undefined): string | undefined {
	if (list.named === undefined) return list.identity;
	return sent === undefined ? undefined : list.named(sent);
}

/**
 * A write's check that a keyed list's key still gives the value that named it (`sent`), without running anything: an
 * invalidated command or a changed environment value stores nothing under the old value's list. Other names hold.
 */
function listNameHolds(list: ListName | undefined, sent: string | undefined): () => boolean {
	if (list?.named === undefined) return () => true;
	const { holds } = list;
	return () => sent !== undefined && (holds === undefined || holds(sent));
}

/** The plan source of `kind` for `list`: `unstored` for a listing that keeps none, `keyed` for a keyed name. */
function planSource(kind: RosterSource["kind"], list: ListName | undefined): RosterSource {
	if (list === undefined) return { kind, list: undefined, unstored: true };
	return list.named === undefined ? { kind, list: list.identity } : { kind, list: list.identity, keyed: true };
}

/**
 * The routes a configured non-vendor entry's adapter asks for its list, in request order
 * (`discoverModelsByProviderType`), and the serving base its rows carry when that is not the route's own base.
 */
function configuredListingRoutes(config: DiscoveryProviderConfig): { routes: string[]; servingBase?: string } {
	const { baseUrl, discovery } = config;
	switch (discovery.type) {
		case "openai-models-list":
		case "lm-studio": {
			if (config.vendorProtocol === "google-generative-ai") return { routes: [baseUrl ?? ""] };
			const root =
				discovery.injectV1 === false
					? normalizeBareDiscoveryBaseUrl(baseUrl)
					: normalizeOpenAIModelsListBaseUrl(baseUrl);
			return { routes: [`${root}/models`] };
		}
		case "proxy":
			return { routes: [`${normalizeOpenAIModelsListBaseUrl(baseUrl)}/models`] };
		case "litellm": {
			// The rich endpoints under the base, then the models route the adapter falls back to.
			const root = normalizeLiteLLMDiscoveryBaseUrl(baseUrl);
			const rich = ["/model_group/info", "/v2/model/info", "/model/info", "/v1/model/info"];
			return { routes: [...rich.map(path => `${root}${path}`), `${root}/models`] };
		}
		case "llama.cpp":
			return { routes: [baseUrl || LLAMA_CPP_DEFAULT_BASE_URLS[0], ...(config.fallbackBaseUrls ?? [])] };
		case "openrouter":
			return { routes: [`${OPENROUTER_BASE_URL}/models`], servingBase: baseUrl ?? OPENROUTER_BASE_URL };
		default:
			return { routes: [baseUrl ?? ""] };
	}
}

/** `discovery` with only the providers `keep` accepts. */
function keepDiscoveredProviders(
	discovery: BuiltInDiscoveryResult,
	keep: (provider: string) => boolean,
): BuiltInDiscoveryResult {
	return {
		models: discovery.models.filter(model => keep(model.provider)),
		authoritativeProviders: new Set([...discovery.authoritativeProviders].filter(keep)),
		replaceRuntimeProviders: new Set([...discovery.replaceRuntimeProviders].filter(keep)),
	};
}

/** References resolved during this discovery pass, never shared with another in-flight pass. */
interface PreparedDiscoveryReferences {
	ruleRevision: number;
	pools: Map<string, Model<Api>[]>;
	matches: Map<Model<Api>, Model<Api> | undefined>;
}

const emptyReferencePool: Model<Api>[] = [];

/** Both context-window resolutions of one row, and its tiers when the extended window is larger. */
interface ContextWindowResolution {
	standard: Model<Api>;
	extended: Model<Api>;
	tiers: ContextWindowTiers | undefined;
	/** First instant a rebuild could select another dated price card; the resolution holds until then. */
	validUntil: number;
}

/** Static base before configured discovery, runtime discoveries and live projections. */
interface StoredStaticBase {
	/** A provider name is a slot filled by that provider's live, transport-bearing composition. */
	rows: (Model<Api> | string)[];
	cache: [string, Model<Api>[]][];
	authoritative: string[];
	states: ProviderDiscoveryState[];
	tiers: [Model<Api>, ContextWindowTiers][];
}

/** Cache data is optional. Reject unknown formats and never accept stored request headers. */
function decodeStaticBase(payload: Uint8Array): StoredStaticBase | undefined {
	try {
		const base = deserialize(payload) as StoredStaticBase;
		const safe = (model: Model<Api>) =>
			model &&
			typeof model.provider === "string" &&
			typeof model.id === "string" &&
			model.identity !== undefined &&
			model.cost !== undefined &&
			!model.headers &&
			!model.resolveHeaders;
		if (
			!Array.isArray(base.rows) ||
			!base.rows.every(row => typeof row === "string" || safe(row)) ||
			!Array.isArray(base.cache) ||
			!base.cache.every(
				([provider, rows]) =>
					typeof provider === "string" &&
					Array.isArray(rows) &&
					rows.every(row => row.provider === provider && safe(row)),
			) ||
			!Array.isArray(base.authoritative) ||
			!base.authoritative.every(provider => typeof provider === "string") ||
			!Array.isArray(base.states) ||
			!base.states.every(state => typeof state.provider === "string" && Array.isArray(state.models)) ||
			!Array.isArray(base.tiers) ||
			!base.tiers.every(([model, tiers]) => safe(model) && tiers.standard > 0 && tiers.extended > tiers.standard)
		)
			return undefined;
		return base;
	} catch {
		return undefined;
	}
}

/** Held only until this launch's first full static composition, never across a runtime update. */
interface StartupCatalog {
	descriptor: ComposedCatalogDescriptor | null;
	providers: string[];
	configHash: string;
	observed: Map<string, string>;
	policyInputs?: string;
	startedAt: number;
	nextPriceChange: number;
}

/** What the hardcoded window policies read besides the row, fixed for one composition. */
interface HardcodedPolicyInputs {
	extendedContext: boolean;
	compactionPoints: unknown;
	now: number;
}

/** A row rebuilt under an override object, valid while that object is the override in force. */
interface OverrideBuild {
	override: object;
	built: Model<Api>;
	ruleRevision: number;
	validUntil: number;
}

/** A replacement row merged onto `existing` with the capacity fields it lacked. */
interface CapacityMerge {
	existing: Model<Api>;
	merged: Model<Api>;
}

/** A discovered row merged over `reference` under `override`, valid until the next dated price card. */
interface DiscoveredMerge {
	reference: Model<Api> | undefined;
	override: ProviderOverride | undefined;
	merged: Model<Api>;
	ruleRevision: number;
	validUntil: number;
}

/** `#contextWindowResolution` of a row; depends on the row alone. */
const kContextWindowResolution = Symbol("model-registry.contextWindowResolution");
/** A bundled row rebuilt under its provider's models.yml override (`#overriddenBuiltInModel`). */
const kProviderOverrideBuild = Symbol("model-registry.providerOverrideBuild");
/** A row rebuilt by `#applyProviderTransportOverrideToModel`. */
const kTransportOverrideBuild = Symbol("model-registry.transportOverrideBuild");
/** A replacement row's capacity merge in `#mergeResolvedModels`. */
const kCapacityMerge = Symbol("model-registry.capacityMerge");
/** A discovered row's `mergeDiscoveredModel` result (`#mergeDiscoveredModelMemoized`). */
const kDiscoveredMerge = Symbol("model-registry.discoveredMerge");

/**
 * Composition results memoized on the row they derive from. Recomposing after
 * a discovery lands re-derives every bundled and cached row; with these, only
 * rows whose inputs changed resolve catalog policy again, and an unchanged row
 * keeps its identity, which the discovered-merge memo keys references on. Each
 * entry records the inputs besides the row it was derived from and is reused
 * only while they hold, so registries sharing a bundled row stay correct.
 */
type TaggedModel = Model<Api> & {
	[kContextWindowResolution]?: ContextWindowResolution;
	[kProviderOverrideBuild]?: OverrideBuild;
	[kTransportOverrideBuild]?: OverrideBuild;
	[kCapacityMerge]?: CapacityMerge;
	[kDiscoveredMerge]?: DiscoveredMerge;
};

/** Age past which a cached provider slice reads as stale. */
const STANDARD_MODEL_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Records `state` on `row` under `key`. Non-enumerable: object spreads that
 * derive a new row from `row` must not carry its memo along.
 */
function tagModel<T>(row: Model<Api>, key: symbol, state: T): T {
	Object.defineProperty(row, key, { value: state, writable: true, configurable: true });
	return state;
}

/**
 * Credential-aware model projection supplied by an extension provider. Receives
 * the fully composed catalog and returns the list the host should serve.
 */
type ModifyModelsHook = (models: Model<Api>[], credentials: OAuthCredentials) => Model<Api>[];

function getDisabledProviderIdsFromSettings(settingsInstance?: Settings): Set<string> {
	try {
		return new Set(cfgDisabledProviders.get(settingsInstance ?? settings));
	} catch {
		return new Set();
	}
}

/**
 * Whether extended context windows are enabled: advertised maximum windows
 * plus premium long-context tiers. Matches the schema default (`false`) when
 * no settings source is available (SDK embedding without settings, early
 * boot): callers get default windows until they opt in, never silently
 * elevated ones.
 */
function isExtendedContextEnabledFromSettings(settingsInstance?: Settings): boolean {
	try {
		return cfgExtendedContext.get(settingsInstance ?? settings);
	} catch {
		return false;
	}
}

/** The `compaction.modelThresholds` map in force, or undefined when it is switched off or unreadable. */
function getModelCompactionPointsFromSettings(settingsInstance?: Settings): unknown {
	try {
		const scope = settingsInstance ?? settings;
		return cfgCompactionModelThresholdsEnabled.get(scope) ? cfgCompactionModelThresholds.get(scope) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Whether `model`'s `compaction.modelThresholds` token entry needs more than
 * `window`. A base entry stands in for the window, so it needs a larger one
 * once it exceeds `window`; a fixed trigger (`"f90000"`) needs room above it,
 * so it does at `window` already. Such an entry opts that model into its
 * extended window. Percentage entries scale with the window and never opt in.
 */
function compactionPointReaches(points: unknown, model: Model<Api>, window: number): boolean {
	const threshold = matchModelCompactionThreshold(points, model)?.threshold;
	if (!threshold || threshold.thresholdTokens <= 0) return false;
	return threshold.fixed ? threshold.thresholdTokens >= window : threshold.thresholdTokens > window;
}

function contextWindowKey(model: { provider: string; id: string }): string {
	return `${model.provider}\u0000${model.id}`;
}

/** The context window a model runs with by default, and the larger one extended context opts it into. */
export interface ContextWindowTiers {
	standard: number;
	extended: number;
}

/** Input spellings that can survive composition as a literal ID or register a global wire alias. */
function startupRoleRowCollision(
	rows: readonly Pick<ModelSpec<Api>, "provider" | "id" | "requestModelId" | "thinking">[],
	selectors: ReadonlySet<string>,
	competes?: (provider: string) => boolean,
): string | undefined {
	for (const model of rows) {
		if (competes && !competes(model.provider)) continue;
		if (selectors.has(model.id.trim().toLowerCase())) return `collision:literal-id:${model.provider}`;
		if (model.requestModelId && selectors.has(model.requestModelId.toLowerCase())) {
			return `collision:wire-alias:${model.provider}`;
		}
		const routes: Readonly<Record<string, string | undefined>> | undefined = model.thinking?.effortRouting;
		if (routes) {
			for (const effort in routes) {
				const id = routes[effort];
				if (id && selectors.has(id.toLowerCase())) return `collision:wire-alias:${model.provider}`;
			}
		}
	}
}

/** Rows of a registry layer owned by `providerFilter`, or the whole layer when unfiltered. */
function selectProviderModels<T extends { provider: string }>(models: T[], providerFilter?: ReadonlySet<string>): T[] {
	return providerFilter ? models.filter(model => providerFilter.has(model.provider)) : models;
}

/**
 * Extra knobs for {@link ModelRegistry.refresh} / {@link ModelRegistry.refreshProvider}.
 * Online discovery (`strategy: "online"`) is independent of credential minting:
 * opening `/models` and hovering a provider fetch catalogs without re-running
 * `!command` helpers. Pass `refreshCommandCredentials` only for explicit user
 * refresh (`omp models refresh`, TUI F5).
 */
/** A provider whose endpoint type may be fingerprinted (see {@link endpointTypeProbeBaseUrl}). */
interface EndpointProbeTarget {
	baseUrl: string;
	/** Raw configured headers (`!command` values intact), resolved per probe like discovery's. */
	headers: Record<string, string> | undefined;
	/** The provider config {@link resolveProviderEndpointType} reads. */
	config: { type?: string; discovery?: { type: string } };
}

export interface ModelRegistryRefreshOptions {
	/** Explicit user refresh: re-mint command credentials and bypass implicit local discovery cooldowns. */
	refreshCommandCredentials?: boolean;
}

/** Authentication material returned to legacy extensions for one model request. */
export type ResolvedRequestAuth =
	| {
			ok: true;
			apiKey?: string;
			headers?: Record<string, string>;
			env?: Record<string, string>;
	  }
	| { ok: false; error: string };

const kAvailability = Symbol("modelRegistry.fullAvailability");
interface FullCatalog extends Array<Model<Api>> {
	[kAvailability]?: { known: readonly string[]; providers: Map<string, boolean> };
}

/**
 * Whether `models` still holds exactly `members`, in order: nobody mutated a shared {@link ModelRegistry.getAvailable}
 * array.
 */
function sameModels(models: readonly Model<Api>[], members: readonly Model<Api>[]): boolean {
	if (models.length !== members.length) return false;
	for (let i = 0; i < models.length; i++) if (models[i] !== members[i]) return false;
	return true;
}

/**
 * Model registry - loads and manages models, resolves API keys via AuthStorage.
 */
export class ModelRegistry {
	#models: FullCatalog = [];
	#unprojectedModels: Model<Api>[] = [];
	/**
	 * Full-snapshot input to `#projectBaseModels`: resolved built-in, cached, and
	 * discovered models before custom overlays, overrides, and transport
	 * projections. Refreshes merge onto this, never onto `#unprojectedModels`,
	 * so each projection wraps header resolvers exactly once per refresh.
	 */
	#baseModels: Model<Api>[] = [];
	#hasFullSnapshot = false;
	// A previously materialized mirror keeps full-catalog lookup semantics but
	// pays for the rebuilt snapshot on its next model read, not in the RPC handler.
	#mirrorFullSnapshotPending = false;
	#startupCatalog?: StartupCatalog;
	#cachedStandardModelsByProvider: Map<string, Model<Api>[]> = new Map();
	#pendingStandardCacheProviders: Set<string> = new Set();
	#cachedDiscoverableModels: Model<Api>[] = [];
	#cachedAuthoritativeProviders: Set<string> = new Set();
	#runtimeDiscoveredModels: Model<Api>[] = [];
	#runtimeAuthoritativeProviders: Set<string> = new Set();
	// Providers whose cache-backed rows a discovery pass replaced since the last static reload and since the provider's
	// roster owner last moved (`#dropDiscoveredRoster`). A mirror holds the owner's marks for the rosters it reads
	// (`#applyMirroredDiscovery`).
	#replacedCacheProviders: Set<string> = new Set();
	#catalogMetrics = new CatalogMetricsIndex();
	// The scored rows `#catalogMetrics` was built from, in order, so a mirror rebuilds the same index.
	// A row whose id and metrics an earlier row already carried adds nothing to the index and is skipped,
	// so repeated discovery passes neither grow the list nor change its identity.
	#catalogMetricRows: Model<Api>[] = [];
	#catalogMetricRowKeys = new Set<string>();
	#internedStaticModels: Map<string, Model<Api>> = new Map();
	#knownProviderNames?: readonly string[];
	// Keep the last lazy scope, not every possible combination of available providers.
	#staticProjection?: {
		providers: Set<string> | undefined;
		models: Model<Api>[];
		policyKey: string;
		rulesRevision: number;
		aliasRevision: number;
		validUntil: number;
	};
	#providerLookupSnapshots: Map<string, Model<Api>[]> = new Map();
	#fullKindSnapshots = new WeakMap<Model<Api>[], Partial<Record<ModelKind, Model<Api>[]>>>();
	/**
	 * {@link getAvailable}'s last array per kind for the full snapshot's available rows (`revision`, the
	 * {@link availableCatalogRevision} they were filtered at), with a private copy of their members so a caller that
	 * mutates the shared array cannot poison it, and the stamp they were last checked at: the
	 * {@link compositionEpoch} and the process-wide {@link cascadeRulesRevision}. A new epoch can change which rows
	 * the filter keeps without replacing the catalog array or any provider's availability: a provider that registers
	 * its own fetcher stops taking its roster from its endpoint ({@link followsEndpointList}), and the rows that roster
	 * hid are offered again. So a new stamp filters again, and keeps the array when the rows are the same ones in the
	 * same order, with the new stamp, so the next call does not filter again. The rules part is redundant with the rule
	 * follow: a runtime `endpoint-hosts` rule can make a gateway the provider's own endpoint, but every read runs
	 * {@link #followCatalogRules} (from {@link #ensureFullSnapshot}) before it checks this stamp, and a new revision
	 * there drops the composed catalog, so the stamp only ever meets a catalog composed under the current rules. Keyed
	 * on the catalog array itself, not on that public revision, which a reader may keep (the judgment gate does): a
	 * replaced catalog takes these arrays with it.
	 */
	#availableSnapshots = new WeakMap<
		readonly Model<Api>[],
		{
			revision: object;
			byKind: Partial<
				Record<
					ModelKind | "all",
					{ models: Model<Api>[]; members: readonly Model<Api>[]; epoch: number; rules: number }
				>
			>;
		}
	>();
	/** Advances on every static load and runtime registration change ({@link compositionEpoch}). */
	#compositionEpoch = 0;
	/**
	 * The process-wide catalog rules revision ({@link cascadeRulesRevision}) this registry's loaded and composed state
	 * follows ({@link #followCatalogRules}), and the roster binding ({@link #rosterBinding}) each provider has had
	 * since ({@link #supersedeMovedDiscovery} keeps it current).
	 */
	#catalogRulesRevision = cascadeRulesRevision();
	#bindings = new Map<string, RosterBinding>();
	/**
	 * The plan and binding each provider's discovered slice (rows, authority, state and replacement mark) landed or
	 * was read under: what the layer publishes (`landed`), and what a removal checks before it keeps the slice.
	 */
	#landedRosters = new Map<string, RosterProof>();
	/** Each {@link RosterId} this registry named, by its private inputs; never stored or published. */
	readonly #rosterIds = new Map<string, RosterId>();
	/**
	 * A number per live source object (an extension's `discoverModels`, the manager options of its fetcher): a reading's
	 * live part.
	 */
	#liveSourceIds = new WeakMap<object, number>();
	#nextLiveSourceId = 0;
	/**
	 * A mirror in another thread only: the roster its owner read for each provider when it published its last discovery
	 * layer. That thread's catalog rules are its own copy, which a rule changed only in the owner's thread never
	 * reaches, so the mirror reads the roster and stored list its owner reads ({@link #atRedirectedEndpoint},
	 * {@link #configuredCacheList}).
	 */
	#ownerRosters: ReadonlyMap<string, readonly PublishedRosterSource[]> | undefined;
	/**
	 * Mirror only: providers whose discovery state this mirror took from its owner's layer, not from a read of its
	 * own; an owner layer that no longer gives such a slice withdraws the state ({@link #applyMirroredDiscovery}).
	 */
	#adoptedStates = new Set<string>();
	/**
	 * Whether the Vertex project and location were set when this registry last followed them
	 * ({@link #followCompositionInputs}).
	 */
	#vertexAddressable = vertexUrlTemplateValues() !== undefined;
	#customProviderApiKeys: Map<string, string> = new Map();
	// Every command-backed (`!cmd`) config value a provider carries — apiKey plus
	// provider/model-override header values — keyed by provider. The 401 auth
	// retry invalidates these command caches so the request-boundary resolver
	// re-materializes refreshed headers, not just the apiKey (#9760).
	#commandConfigsByProvider: Map<string, Set<string>> = new Map();
	#keylessProviders: Set<string> = new Set();
	#discoverableProviders: DiscoveryProviderConfig[] = [];
	/** Configured discovery passes in flight, each with the test that it still asks its entry's route. */
	readonly #configuredPasses = new Set<{ onRoute: () => boolean; route: AbortController }>();
	/** What each configured pass result answered under (`#runtimeDiscoveryLanding`). */
	readonly #configuredResultStamps = new WeakMap<object, ConfiguredPassStamp>();
	/** models.yml providers whose endpoint type may be fingerprinted, keyed by provider; rebuilt per load. */
	#configEndpointProbes: Map<string, EndpointProbeTarget> = new Map();
	/** Runtime-registered providers likewise; they survive static reloads. */
	#runtimeEndpointProbes: Map<string, EndpointProbeTarget> = new Map();
	/** Cached detections of probe targets: the last fallback of {@link resolveProviderEndpointType}. */
	#detectedEndpointTypes: Map<string, string> = new Map();
	/** The in-flight probe pass, shared by overlapping refreshes; resolves whether a type changed. */
	#endpointProbePass: Promise<boolean> | undefined;
	/**
	 * Local providers registered without a models.yml entry (ollama, llama.cpp,
	 * lm-studio, apple). Their models sort after every other provider's, so a
	 * bare id the user also defined in models.yml resolves to the configured one.
	 */
	#implicitLocalProviders: Set<string> = new Set();
	/** Implicit local provider → env var that set its discovery endpoint. */
	#implicitProviderEndpointEnv: Map<string, string> = new Map();
	#customModelOverlays: CustomModelOverlay[] = [];
	#providerOverrides: Map<string, ProviderOverride> = new Map();
	// Provider overrides as last loaded; a reload keeps the object of every entry that reads the same,
	// so memos keyed on override identity survive reloads that left the entry alone.
	#loadedProviderOverrides: Map<string, ProviderOverride> = new Map();
	// The latest discovery pass still preparing its land. A later pass lands after it, so
	// passes land in the order their fetches finished.
	#discoveryLandingTail: Promise<void> | undefined;
	#modelOverrides: Map<string, Map<string, ModelOverride>> = new Map();
	// `provider/id:kind` of modelOverrides kinds already reported as unserved, so
	// every rebuild does not log the same ignored override again.
	#warnedUnservedOverrideKinds: Set<string> = new Set();
	#configError: ConfigError | undefined = undefined;
	#warnedCompatKeys = new Set<string>();
	#configWarnings: string[] = [];
	/** Cached models.yml load last copied into {@link #configWarnings}. */
	#publishedModelsLoad?: LoadResult<ModelsConfig>;
	/** Findings copied from {@link #publishedModelsLoad}, replaced when a new load is published. */
	#publishedModelsFileWarnings: string[] = [];
	#modelsConfigFile: ConfigFile<ModelsConfig>;
	/** Last models config that loaded, served while a later edit fails to load. */
	#lastLoadedModelsConfig: ModelsConfig | undefined;
	/** `null` means no config file; `undefined` invalidates the static snapshot. */
	#lastStaticLoadMtime: number | null | undefined;
	#registeredProviderSources: Set<string> = new Set();
	#providerDiscoveryStates: Map<string, ProviderDiscoveryState> = new Map();
	#cacheDbPath?: string;
	/** Each cooling route's cooldown ({@link SelectorCooldown}); the model router writes them (`model-router.ts`). */
	#suppressedSelectors: Map<string, SelectorCooldown> = new Map();
	#backgroundRefresh?: Promise<void>;
	/** When the last catalog refresh that may reach the network started; undefined until one runs. */
	#lastOnlineRefreshAt?: number;
	#discoveryRetry?: Promise<void>;
	#lastDiscoveryRetryAt = Number.NEGATIVE_INFINITY;
	/** The refetch a model view's opening started; views opened meanwhile share it. */
	#viewRevalidation?: Promise<void>;
	/** When a model view last refetched each provider. */
	readonly #viewRefetchedAt = new Map<string, number>();
	readonly #catalogLandedListeners = new Set<() => void>();
	#catalogLandedQueued = false;
	/** Account-coverage discovery passes in flight, by provider; see {@link #checkDiscoveryAccountCoverage}. */
	readonly #accountCoveragePasses = new Map<string, Promise<void>>();
	/** Account keys a coverage pass fetched that discovery still does not tag (denied, or listing nothing), by provider. */
	readonly #undiscoverableAccounts = new Map<string, Set<string>>();
	#accountCoverageCheckQueued = false;
	#disposed = false;
	#unsubscribeCredentials: (() => void) | undefined;
	/** Owner only: stops following the credential selection (`#onSelectionChange`). */
	#unsubscribeSelection: (() => void) | undefined;
	/** Per provider, the number of the latest key event; a key re-check answers only for its own. */
	readonly #selectionEpochs = new Map<string, number>();
	/** Per provider, the key re-check of its latest key event, which {@link authSettled} waits for. */
	readonly #keyRechecks = new Map<string, Promise<void>>();
	/**
	 * Owner only: per provider, the pass generations the last key re-check that moved an extension's fetcher went
	 * from and to, with a memory-only digest of the key the fetcher is sent under the binding it installed
	 * ({@link #adoptRecheckedBinding}).
	 */
	readonly #recheckedFetcherKeys = new Map<string, { from: number; to: number; sent: string }>();
	/** Per provider, the slice a key event hid while its key resolves again. */
	readonly #maskedSlices = new Map<string, MaskedSlice>();
	/**
	 * Per provider, a memory-only digest of the key in force when a key re-check found an extension's fetcher listing
	 * with another key than its registration's: its list is then another roster than the one the registration names.
	 * A registration of the provider clears it.
	 */
	readonly #extensionKeyScopes = new Map<string, string>();
	/**
	 * Above zero while this registry writes keys itself (a registration, a reload, a removal, a pass's own auth
	 * retry). The selection events such a write fires are not observations: the flow that writes follows the binding.
	 */
	#ownKeyWrites = 0;
	/** Mirror only: providers whose owner publishes a pending binding, whose own stored read this mirror holds back. */
	readonly #ownerPendingProviders = new Set<string>();
	/**
	 * Owner only: per provider, the config values its key and its list headers were last resolved from, by kind and
	 * name: each `!command` with the generation its answer ran under, and each environment variable, with a
	 * memory-only digest of the value ({@link ConfigValueDependency}). An invalidation of one of its commands checks the
	 * provider again ({@link #onCommandInvalidated}).
	 */
	readonly #valueDependencies = new Map<string, Map<string, ConfigValueDependency>>();
	/**
	 * Owner only: providers whose discovery sent a request to their endpoint, whose headers are recorded per request
	 * (`#withEndpointHeaders`). A slice read from storage with no request records none, so it is no evidence that a
	 * header command was shadowed.
	 */
	readonly #requestEvidence = new Set<string>();
	/** Owner only: providers whose next key re-check must treat the slice's header commands as moved. */
	readonly #unprovenDependencies = new Set<string>();
	/** Owner only: stops following command invalidations (`#onCommandInvalidated`). */
	#unsubscribeInvalidation: (() => void) | undefined;
	/** Whether the first background discovery has settled; latches once so a late-armed waiter still resolves. */
	#initialRefreshSettled = false;
	/** Waiter armed before the initial background refresh starts (CLI kicks it off after the session is built, #10048). */
	#initialRefreshWaiters = new Set<() => void>();
	/** Next refresh of the endpoint rosters (`#scheduleEndpointRosterRefresh`). */
	#endpointRosterRefreshTimer?: NodeJS.Timeout;
	/**
	 * Since the endpoint rosters' refresh came due, the rosters whose current
	 * endpoint answered; undefined while no refresh is due (`#refreshEndpointRosters`).
	 */
	#answeredSinceDue?: Set<string>;
	/** An online pass has run; a restored endpoint roster can resume periodic refresh. */
	#onlineDiscoverySeen = false;
	/**
	 * Per provider, how many times the discovery that answers for its roster changed
	 * (`#supersedeMovedDiscovery`); a pass from before asks, writes and lands nothing.
	 */
	readonly #endpointGenerations = new Map<string, number>();
	/** Per provider, the abort of its current roster owner's requests and writes (`#ownerSignal`). */
	readonly #ownerAborts = new Map<string, AbortController>();
	readonly #credentialScopedCacheHydrations = new Map<string, HydrationInFlight>();
	readonly #landedStartupCacheStates = new WeakSet<ProviderDiscoveryState>();
	#startupCacheResetEpoch = 0;
	#credentialScopedCacheAuthPoll?: Promise<boolean | undefined>;
	#configuredDiscoveryInFlight: Map<
		DiscoveryProviderConfig,
		// Keyed by the strategy and the provider's generation the pass is asked in (`#discoverProviderModelsCoalesced`).
		Map<string, Promise<ConfiguredPassAnswer>>
	> = new Map();
	#policyReapply?: Promise<void>;
	// Window tiers of models whose extended window is larger: per row as the
	// hardcoded policies produced it (custom overlays replacing that row never
	// inherit them), and per `contextWindowKey` as composition finalized them.
	#policyWindowTiers = new WeakMap<Model<Api>, ContextWindowTiers>();
	#windowTiers = new Map<string, ContextWindowTiers>();
	// A catalog row refitted to the other tier by `fitContextWindow`; a row has only one other tier.
	#refittedRows = new WeakMap<Model<Api>, Model<Api>>();
	#lastDiscoveryWarnings: Map<string, string> = new Map();
	// Runtime extension model overlays — persist across refresh() cycles so that
	// models registered by extensions survive the model selector's offline reload.
	#runtimeModelOverlays: CustomModelOverlay[] = [];
	// `fallback` ranks the key below stored login credentials (see registerProvider).
	#runtimeProviderApiKeys: Map<string, { keyConfig: string; fallback: boolean }> = new Map();
	#runtimeProviderOverrides: Map<string, ProviderOverride> = new Map();
	/**
	 * Per provider, the address its runtime registrations set (none when none set one) and the headers
	 * registered **for that address**, merged by name across registrations that keep it, as configured.
	 * A list request to that address carries these and no header a registration set for an address the
	 * provider has left (`#endpointListHeaders`).
	 */
	#runtimeAddressHeaders = new Map<string, { baseUrl?: string; headers: Record<string, string> }>();
	// An endpoint override registered without models survives replacement of the
	// fixed models; a gateway URL supplied by those models' registration does not.
	#independentRuntimeRoutes = new Map<string, Pick<ProviderOverride, "baseUrl" | "transport">>();
	// Command-backed values from registerProvider (apiKey + provider/model
	// headers). Separate from #commandConfigsByProvider because static reload
	// rebuilds that map from models.yml only; runtime entries must survive.
	#runtimeCommandConfigsByProvider: Map<string, Set<string>> = new Map();
	// Credential-aware model projections registered via
	// `registerProvider({ oauth: { modifyModels } })`. Persisted for the same
	// reason as #runtimeModelOverlays: the overlays hold the *pre-projection*
	// definitions, so without re-applying the projection every static reload
	// would silently revert the provider to its unprojected catalog.
	#runtimeModelModifiers: Map<string, ModifyModelsHook> = new Map();
	/**
	 * The OAuth credential each of {@link #runtimeModelModifiers} last ran with ({@link #applyRuntimeModelModifiers}).
	 * A composed catalog and a provider's memoized rows outlive the call that composed them, so every lookup checks
	 * these against the live credentials first ({@link #followModifierCredentials}): a login, logout or rotation
	 * nobody told the registry of (an SDK host calling `authStorage.oauth.login()`) recomposes.
	 */
	#modifierCredentials = new Map<string, unknown>();
	#lastModelModifierWarnings: Map<string, string> = new Map();
	/** Extension web searches by provider ({@link ProviderConfigInput.webSearch}). */
	#runtimeWebSearches = new Map<string, NonNullable<ProviderConfigInput["webSearch"]>>();
	/** Extension discovery by built-in provider ({@link ProviderConfigInput.discoverModels}). */
	#runtimeDiscoveries = new Map<string, NonNullable<ProviderConfigInput["discoverModels"]>>();
	#runtimeProvidersBySource: Map<string, Set<string>> = new Map();
	#runtimeProviderSourceByName: Map<string, string> = new Map();
	// Runtime model managers registered by extensions via fetchDynamicModels.
	// Keyed by provider name; use the same SQLite cache path as builtins.
	#runtimeModelManagers: Map<
		string,
		{
			options: ModelManagerOptions<Api>;
			sourceId: string;
			/** What the manager was built from, so a key-only registration builds it anew (`#installRuntimeFetcher`). */
			registration: RuntimeFetcherRegistration;
		}
	> = new Map();
	/** Per installed fetcher manager, its list's name and how it lists with a given key (`#installRuntimeFetcher`). */
	readonly #fetcherListings = new WeakMap<ModelManagerOptions<Api>, FetcherListing>();
	#ignoreLocalModelConfig: boolean;
	#fetch: FetchImpl;
	#settings: Settings | undefined;
	/** Registry this one mirrors (on another thread); see the constructor option. */
	#owner: ModelRegistryOwner | undefined;
	#mirrorInputs: ModelRegistryMirrorInputs;
	// Every `registerProvider` call whose provider has not been cleared since, in call order:
	// replaying them over the same disk inputs reproduces this registry's runtime providers.
	#runtimeRegistrations: ModelRegistryRegisterChange[] = [];
	#mirrorListeners = new Set<(batch: ModelRegistryMirrorBatch) => void>();
	/** The listeners in {@link #mirrorListeners} of mirrors in another thread (`subscribeMirror`'s `remote`). */
	#remoteMirrorListeners = new Set<(batch: ModelRegistryMirrorBatch) => void>();
	#pendingMirrorChanges: ModelRegistryMirrorChange[] = [];
	#mirrorFlushQueued = false;
	// Sequence number of the latest runtime change (owner) or the latest applied one (mirror).
	#mirrorSeq = 0;
	// Nesting depth of runtime-change entry points; only the outermost records a change.
	#mirrorChangeDepth = 0;
	// Shared baseline for deltas: last sent by the owner, or last received by a mirror, as sent: a mirror applies to
	// itself only the part for the rosters it reads (`#applyMirroredDiscovery`). Keep it separate from layers a
	// mirror's replayed reload/registration may reset.
	#mirroredDiscovery: ModelRegistryDiscoverySnapshot | undefined;

	#captureCatalogMetrics(models: readonly Model<Api>[], replace: boolean): void {
		const scored = models.filter(model => catalogMetricsOf(model) !== undefined);
		if (replace) {
			if (scored.length > 0) {
				this.#catalogMetrics = new CatalogMetricsIndex(scored);
				this.#catalogMetricRows = [];
				this.#catalogMetricRowKeys.clear();
				this.#recordCatalogMetricRows(scored);
			}
			return;
		}
		this.#catalogMetrics.add(scored);
		this.#recordCatalogMetricRows(scored);
	}

	#recordCatalogMetricRows(scored: readonly Model<Api>[]): void {
		const fresh = scored.filter(model => {
			// The metrics index keeps one entry per classified identity, so two models sharing an id and metrics both survive.
			const { class: kind, family, revision, effort, thinkingVariant } = model.identity;
			const key = `${model.id.toLowerCase()}\u0000${model.int}\u0000${model.tps}\u0000${kind}\u0000${family}\u0000${revision}\u0000${effort}\u0000${thinkingVariant ?? false}`;
			if (this.#catalogMetricRowKeys.has(key)) return false;
			this.#catalogMetricRowKeys.add(key);
			return true;
		});
		if (fresh.length > 0) this.#catalogMetricRows = [...this.#catalogMetricRows, ...fresh];
	}

	/** Final pass: learned thinking capabilities, catalog metrics, then implicit local providers last. */
	#finalizeModels(models: Model<Api>[]): Model<Api>[] {
		let learned = models;
		for (let index = 0; index < models.length; index++) {
			const model = models[index];
			if (!model.thinking?.unverified && !model.thinking?.dialectUnverified) continue;
			const projected = withThinkingCapability(model, this.#cacheDbPath);
			if (projected === model) continue;
			if (learned === models) learned = models.slice();
			learned[index] = projected;
		}
		return this.#orderImplicitProvidersLast(
			this.#dropUnaddressableModels(applyCatalogMetrics(learned, this.#catalogMetrics)),
		);
	}

	/**
	 * Rows no request can address. A Vertex partner-model row carries its address
	 * as a template (`https://{location}-aiplatform.googleapis.com/v1/projects/{project}/…`),
	 * and only `GOOGLE_CLOUD_PROJECT`, `GCP_PROJECT` or `GCLOUD_PROJECT` with
	 * `GOOGLE_VERTEX_LOCATION`, `GOOGLE_CLOUD_LOCATION` or `VERTEX_LOCATION` fill
	 * it (`resolveVertexRequest`). With either unset the request goes to the host
	 * `{location}-aiplatform.googleapis.com`, which resolves to nothing, so the
	 * row cannot be used and is not offered.
	 *
	 * A row whose api composes its own URL from the same values (`google-vertex`,
	 * which raises a configuration error naming what is missing, and serves an
	 * API key without a project at all) is addressed without the template and
	 * stays.
	 */
	#dropUnaddressableModels(models: Model<Api>[]): Model<Api>[] {
		if (vertexUrlTemplateValues()) return models;
		const kept = models.filter(model => model.api === "google-vertex" || !hasVertexUrlTemplate(model.baseUrl));
		return kept.length === models.length ? models : kept;
	}

	/**
	 * Stable-partition implicit local provider models after all others. Model
	 * resolution breaks ties between equally ranked candidates by list order, so
	 * this keeps an auto-discovered endpoint (e.g. `OLLAMA_BASE_URL`) from
	 * shadowing a same-named model the user configured explicitly.
	 */
	#orderImplicitProvidersLast(models: Model<Api>[]): Model<Api>[] {
		const implicit = this.#implicitLocalProviders;
		if (implicit.size === 0) return models;
		let sawImplicit = false;
		for (const model of models) {
			if (implicit.has(model.provider)) {
				sawImplicit = true;
			} else if (sawImplicit) {
				const explicit: Model<Api>[] = [];
				const deferred: Model<Api>[] = [];
				for (const candidate of models) (implicit.has(candidate.provider) ? deferred : explicit).push(candidate);
				return explicit.concat(deferred);
			}
		}
		return models;
	}

	/**
	 * Accumulate every command-backed (`!cmd`) config value from an apiKey and a
	 * header record into `target`. Used at load time to record which commands a
	 * provider depends on so the 401 refresh path can invalidate all of them.
	 */
	#collectCommandConfigValues(
		target: Set<string>,
		apiKey: string | undefined,
		headers: Record<string, string> | undefined,
	): void {
		if (isCommandConfigValue(apiKey)) target.add(apiKey);
		if (!headers) return;
		for (const key in headers) {
			const value = headers[key];
			if (isCommandConfigValue(value)) target.add(value);
		}
	}

	/**
	 * Drop the process-cached results of every command-backed config value a
	 * provider carries (apiKey plus provider/model-override header commands) so
	 * the next resolve re-runs them. Invoked on the 401 force-refresh path: the
	 * apiKey alone was refreshed before, leaving command-backed header
	 * credentials pinned to their stale value across the retry (#9760).
	 */
	#invalidateProviderCommandConfigs(provider: string): void {
		this.#owner?.invalidateCommandConfigs(provider);
		this.#invalidateLocalProviderCommandConfigs(provider);
		this.#recordMirrorChange({ kind: "invalidateCommands", provider });
	}

	/**
	 * Drop only this process's cached results for `provider`'s command-backed values. Each command is invalidated
	 * once, though its key and a header may both name it: every invalidation tells the listeners, and a second one
	 * would drop the run the first started.
	 */
	#invalidateLocalProviderCommandConfigs(provider: string): void {
		const commands = new Map<string, string>();
		for (const config of [
			this.#customProviderApiKeys.get(provider),
			...(this.#commandConfigsByProvider.get(provider) ?? []),
			...(this.#runtimeCommandConfigsByProvider.get(provider) ?? []),
		]) {
			if (isCommandConfigValue(config) && !commands.has(commandConfigText(config))) {
				commands.set(commandConfigText(config), config);
			}
		}
		for (const config of commands.values()) invalidateCommandConfig(config);
	}

	#recordRuntimeCommandConfigs(providerName: string, config: ProviderConfigInput): void {
		const target = this.#runtimeCommandConfigsByProvider.get(providerName) ?? new Set<string>();
		this.#collectCommandConfigValues(target, config.apiKey, config.headers);
		for (const modelDef of config.models ?? []) {
			this.#collectCommandConfigValues(target, undefined, modelDef.headers);
		}
		if (target.size > 0) this.#runtimeCommandConfigsByProvider.set(providerName, target);
		else this.#runtimeCommandConfigsByProvider.delete(providerName);
	}

	/** Fold `!command` headers from a live `fetchDynamicModels` payload into the runtime tracker. */
	#recordRuntimeModelHeaderCommands(
		providerName: string,
		models: readonly { headers?: Record<string, string> }[],
	): void {
		if (models.length === 0) return;
		const target = this.#runtimeCommandConfigsByProvider.get(providerName) ?? new Set<string>();
		for (const modelDef of models) {
			this.#collectCommandConfigValues(target, undefined, modelDef.headers);
		}
		if (target.size > 0) this.#runtimeCommandConfigsByProvider.set(providerName, target);
	}

	#reloadStaticModelsForRefresh(options?: ModelRegistryRefreshOptions, providerId?: string): void {
		if (options?.refreshCommandCredentials) {
			if (providerId) this.#invalidateProviderCommandConfigs(providerId);
			else this.#invalidateAllCommandConfigs();
			this.#reloadStaticModels({ force: true, preserveRuntimeDiscovery: true });
			return;
		}
		this.#reloadStaticModels();
	}

	#installProviderApiKey(provider: string, keyConfig: string, options?: { fallback?: boolean }): void {
		this.#customProviderApiKeys.set(provider, keyConfig);
		if (!this.#owner) this.#writeKeys(() => this.authStorage.keys.setConfig(provider, keyConfig, options));
	}

	/** Runs a key write of this registry's own, whose selection events its own flow follows ({@link #ownKeyWrites}). */
	#writeKeys<T>(write: () => T): T {
		this.#ownKeyWrites++;
		try {
			return write();
		} finally {
			this.#ownKeyWrites--;
		}
	}

	#invalidateAllCommandConfigs(): void {
		this.#owner?.invalidateCommandConfigs();
		invalidateAllCommandConfigs();
		this.#recordMirrorChange({ kind: "invalidateCommands", provider: undefined });
	}

	/**
	 * Drop this process's cached `!command` results (one provider's, or all) so
	 * the next key or header resolve re-runs them. A mirror registry forwards
	 * this to its {@link ModelRegistryOwner}, whose resolver mints the keys.
	 */
	invalidateCommandConfigs(provider?: string): void {
		if (provider === undefined) this.#invalidateAllCommandConfigs();
		else this.#invalidateProviderCommandConfigs(provider);
	}

	/**
	 * @param authStorage - Auth storage for API key resolution
	 *
	 * Sync constructor — eagerly loads config (including migrations), cache
	 * metadata, and custom models. Bundled providers are enriched selectively
	 * when synchronous callers query them. Production boot paths SHOULD prefer
	 * {@link ModelRegistry.create} so the YAML/JSONC migration step lands off the
	 * event loop's hot path before the first `tryLoad()` runs.
	 */
	constructor(
		readonly authStorage: AuthStorage,
		modelsPath?: string,
		options?: {
			/**
			 * Gateway mode: ignore local `models.yml` entirely (provider overrides,
			 * config API keys, custom models, custom discovery). A broker-backed
			 * gateway serves only bundled + broker-discovered catalog metadata and
			 * must never apply client-side credential or routing overrides.
			 */
			ignoreLocalModelConfig?: boolean;
			/** Settings source for availability and context-window policies. */
			settings?: Settings;
			/** Model discovery cache database. Defaults beside an explicit models config. */
			cacheDbPath?: string;
			fetch?: FetchImpl;
			/**
			 * Make this registry a mirror of `owner` (a worker thread's replica of a
			 * main-thread registry built from its {@link mirrorInputs}). `authStorage`
			 * is shared with the owner: read it, but never install the config-value
			 * resolver, models.yml / runtime API keys, or runtime usage providers into
			 * it — the owner already did. Runtime providers and discovery results come
			 * only from the owner through {@link applyMirrorBatch}: local runtime
			 * registration calls are ignored, and discovery and refresh calls run on
			 * the owner. Command-cache invalidations are forwarded to the owner.
			 */
			owner?: ModelRegistryOwner;
		},
	) {
		this.#ignoreLocalModelConfig = options?.ignoreLocalModelConfig ?? false;
		this.#owner = options?.owner;
		this.#mirrorInputs = {
			modelsPath,
			ignoreLocalModelConfig: this.#ignoreLocalModelConfig,
			cacheDbPath: options?.cacheDbPath,
			settings: options?.settings,
		};
		this.#settings = options?.settings;
		this.#fetch =
			options?.fetch ??
			(isBunTestRuntime()
				? () => Promise.reject(new Error("network disabled in model-registry runtime test"))
				: wrapFetchForExtraCa(fetch));
		this.#modelsConfigFile = ModelsConfigFile.relocate(modelsPath ?? path.join(getAgentDir(), "models.yml"));
		this.#cacheDbPath =
			options?.cacheDbPath ?? (modelsPath ? path.join(path.dirname(modelsPath), "models.db") : undefined);
		if (!this.#owner) {
			this.authStorage.keys.setResolver(resolveConfigValue);
			// Logins join the pool after discovery ran: a new `/login`, or the logins an
			// extension's credential source lends, which list seconds after startup discovery.
			this.#unsubscribeCredentials = this.authStorage.credentials.onGeneration(() =>
				this.#queueAccountCoverageCheck(),
			);
			// A key set, removed or replaced outside registration, and a pool change, may move a roster its credential
			// names: each fences the provider's work at once and checks its key again.
			this.#unsubscribeSelection = this.authStorage.keys.onSelectionChange(provider =>
				this.#onSelectionChange(provider),
			);
			// An invalidated `!command` may print another value, which no selection event tells of: wherever it was
			// invalidated (another provider's refresh, a Model Context Protocol reload, another registry), each provider
			// whose key or list headers it gave is checked again.
			this.#unsubscribeInvalidation = onCommandConfigInvalidated(command => this.#onCommandInvalidated(command));
		}
		// Load config and cache-backed layers synchronously in the constructor.
		this.#loadModels();
		if (!hasRuntimeProviderRules()) {
			this.#startupCatalog = {
				descriptor: readComposedCatalogDescriptor(this.#cacheDbPath),
				providers: [...this.#pendingStandardCacheProviders],
				configHash: Bun.hash(
					JSON.stringify(this.#ignoreLocalModelConfig ? false : (this.#publishedModelsLoad?.value ?? null)),
				).toString(36),
				observed: new Map(),
				startedAt: Date.now(),
				nextPriceChange: Number.POSITIVE_INFINITY,
			};
		}
	}

	/**
	 * Construction inputs another thread needs to build an equivalent registry
	 * over the same {@link authStorage} (catalog read from the same disk sources).
	 */
	mirrorInputs(): ModelRegistryMirrorInputs {
		return this.#mirrorInputs;
	}

	/** The extension source of each runtime provider, including one whose registration threw partway. */
	get runtimeProviderSources(): ReadonlyMap<string, string> {
		return this.#runtimeProviderSourceByName;
	}

	/**
	 * Stop reacting to credential changes and asking the endpoint rosters again. For a registry
	 * that is replaced, or whose session ends, while its {@link authStorage} lives on.
	 */
	dispose(): void {
		this.#disposed = true;
		clearTimeout(this.#endpointRosterRefreshTimer);
		this.#endpointRosterRefreshTimer = undefined;
		this.#unsubscribeCredentials?.();
		this.#unsubscribeCredentials = undefined;
		this.#unsubscribeSelection?.();
		this.#unsubscribeSelection = undefined;
		this.#unsubscribeInvalidation?.();
		this.#unsubscribeInvalidation = undefined;
	}

	/**
	 * Resolves once the key re-check of each provider's latest key event has settled, including events that arrive
	 * while it waits. It starts no check and runs no key command: with no key event since the last check it returns.
	 * A mirror waits for its owner.
	 */
	async authSettled(): Promise<void> {
		if (this.#owner) return this.#owner.authSettled?.();
		while (this.#keyRechecks.size > 0) await Promise.all(this.#keyRechecks.values());
	}

	/** Database shared by model discovery and request-time thinking capability probes. */
	get modelsDbPath(): string | undefined {
		return this.#cacheDbPath;
	}

	/**
	 * Follow this registry's runtime state from a mirror: `snapshot` reproduces
	 * it now (every live runtime registration plus the discovery layer), and
	 * `listener` then receives each later change batch in order, coalesced per
	 * microtask, until `unsubscribe`. `remote` marks a mirror in another thread, which reads no private stored list
	 * itself: while one is subscribed, this registry reads each such list before it publishes a layer.
	 */
	subscribeMirror(
		listener: (batch: ModelRegistryMirrorBatch) => void,
		options?: { remote?: boolean },
	): {
		snapshot: ModelRegistryMirrorBatch;
		unsubscribe: () => void;
	} {
		// A mirror that subscribes after a rule change this registry has not followed yet starts from the followed
		// state, not from rosters the rule moved.
		this.#followCatalogRules();
		// Marked before the flush below, so the lists it reads reach every subscribed mirror before this snapshot.
		if (options?.remote) this.#remoteMirrorListeners.add(listener);
		// Mirrors share one last-sent layer, which row deltas are relative to:
		// bring the subscribed ones up to date so this snapshot starts from that layer.
		if (this.#mirrorListeners.size > 0) this.#flushMirror();
		const discovery = this.#discoveryLayer();
		if (this.#mirrorListeners.size === 0) this.#mirroredDiscovery = discovery;
		this.#mirrorListeners.add(listener);
		return {
			snapshot: {
				seq: this.#mirrorSeq,
				changes: [
					...this.#runtimeRegistrations,
					{ kind: "cooldowns", entries: [...this.#suppressedSelectors], seq: this.#mirrorSeq },
				],
				discovery,
			},
			unsubscribe: () => {
				this.#mirrorListeners.delete(listener);
				this.#remoteMirrorListeners.delete(listener);
			},
		};
	}

	/**
	 * Mirror only: apply a batch from the owner's {@link subscribeMirror} — the
	 * snapshot first, then each change batch in order. Changes the mirror
	 * already applied (by sequence number) are skipped.
	 */
	applyMirrorBatch(batch: ModelRegistryMirrorBatch): void {
		if (!this.#owner) throw new Error("applyMirrorBatch: this registry is not a mirror");
		let restoreDiscovery = false;
		for (const change of batch.changes) {
			if (change.seq <= this.#mirrorSeq) continue;
			if (
				change.kind !== "invalidateProjections" &&
				change.kind !== "invalidateCommands" &&
				change.kind !== "cooldowns" &&
				change.kind !== "clearCooldowns"
			) {
				restoreDiscovery = true;
			}
			try {
				if (change.kind === "register" && this.#hasFullSnapshot) this.#deferMirrorComposition();
				this.#applyMirrorChange(change);
			} catch (error) {
				// The owner hit the same failure applying it; its partial effect is mirrored.
				logger.warn("model registry mirror: owner change failed to apply", {
					change: change.kind,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		this.#mirrorSeq = Math.max(this.#mirrorSeq, batch.seq);
		if (batch.discovery || (restoreDiscovery && this.#mirroredDiscovery)) {
			this.#installDiscoveryLayer(batch.discovery, restoreDiscovery);
		}
	}

	#applyMirrorChange(change: ModelRegistryMirrorChange): void {
		switch (change.kind) {
			case "register":
				this.#compositionEpoch++;
				this.#registerProvider(change.name, change.config, change.sourceId);
				return;
			case "unregister":
				this.#compositionEpoch++;
				this.#unregisterProvider(change.name);
				return;
			case "clearSources":
				this.#compositionEpoch++;
				this.#clearSourceRegistrations(change.sourceIds);
				return;
			case "syncSources":
				this.#compositionEpoch++;
				this.#syncExtensionSources(change.activeSourceIds);
				return;
			case "reload":
				this.#reloadStaticModels({ force: true });
				return;
			case "invalidateProjections":
				this.#dropComposedCatalog();
				return;
			case "invalidateCommands":
				// Local caches only: forwarding to the owner would echo the invalidation back.
				if (change.provider === undefined) invalidateAllCommandConfigs();
				else this.#invalidateLocalProviderCommandConfigs(change.provider);
				return;
			case "cooldowns":
				// The owner's cooldowns beside this mirror's own: one this mirror recorded that has not reached the
				// owner yet stands until a cooldown of the owner's replaces it.
				for (const [key, cooldown] of change.entries) this.#keepStandingCooldown(key, cooldown);
				return;
			case "clearCooldowns":
				this.#suppressedSelectors.clear();
				return;
		}
	}

	/**
	 * Run one public runtime-change entry point; only the outermost one is
	 * recorded for mirrors, and only when it completed.
	 */
	#runtimeChange(change: ModelRegistryMirrorChangeInput, apply: () => void): void {
		const outermost = this.#mirrorChangeDepth === 0;
		this.#compositionEpoch++;
		this.#mirrorChangeDepth++;
		try {
			apply();
		} finally {
			this.#mirrorChangeDepth--;
		}
		if (outermost) this.#recordMirrorChange(change);
	}

	/** Owner only: number `change` and queue it for subscribed mirrors. A mirror's own sequence tracks its owner's. */
	#recordMirrorChange(change: ModelRegistryMirrorChangeInput): void {
		if (this.#owner) return;
		const recorded: ModelRegistryMirrorChange = { ...change, seq: ++this.#mirrorSeq };
		// After the registration ran: a source handoff inside it already dropped the provider's older entries.
		if (recorded.kind === "register") this.#runtimeRegistrations.push(recorded);
		if (this.#mirrorListeners.size === 0) return;
		this.#pendingMirrorChanges.push(recorded);
		this.#scheduleMirrorFlush();
	}

	#scheduleMirrorFlush(): void {
		if (this.#mirrorFlushQueued || this.#mirrorListeners.size === 0) return;
		this.#mirrorFlushQueued = true;
		queueMicrotask(() => this.#flushMirror());
	}

	#flushMirror(): void {
		this.#mirrorFlushQueued = false;
		const changes = this.#pendingMirrorChanges;
		this.#pendingMirrorChanges = [];
		if (this.#mirrorListeners.size === 0) return;
		const current = this.#discoveryLayer();
		const previous = this.#mirroredDiscovery;
		this.#mirroredDiscovery = current;
		const discovery = previous ? diffDiscovery(previous, current, changes) : current;
		if (!discovery && changes.length === 0) return;
		const batch: ModelRegistryMirrorBatch = { seq: this.#mirrorSeq, changes, discovery };
		for (const listener of this.#mirrorListeners) {
			try {
				listener(batch);
			} catch (error) {
				logger.warn("model registry mirror listener failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	#discoveryLayer(): ModelRegistryDiscoverySnapshot {
		const stored = this.#publishedStoredReads();
		return {
			states: [...this.#providerDiscoveryStates.values()],
			// The plans and bindings this registry follows now, which a mirror in another thread reads its redirected
			// endpoints and namespaces from, and the plan and binding each provider's slice landed under, which decide
			// where it applies.
			rosters: [...this.#bindings].map(
				([provider, binding]) => [provider, publishedPlan(provider, binding)] as const,
			),
			landed: [...this.#landedRosters].map(
				([provider, proof]) => [provider, publishedPlan(provider, proof)] as const,
			),
			catalog: {
				models:
					stored.models.length === 0
						? this.#runtimeDiscoveredModels
						: [...this.#runtimeDiscoveredModels, ...stored.models],
				authoritativeProviders: [...new Set([...this.#runtimeAuthoritativeProviders, ...stored.authoritative])],
				replacedCacheProviders: [...this.#replacedCacheProviders],
				storedProviders: stored.providers,
				metricRows: this.#catalogMetricRows,
			},
		};
	}

	/**
	 * Whether a mirror in another thread may read `providerId`'s stored list itself: only the provider's constant
	 * vendor list, whose name holds nothing private. Any other stored list (an endpoint's, a gateway's, an
	 * extension's) is named by a private address, key or header: only the owner reads it, and it publishes what it
	 * read ({@link #publishedStoredReads}).
	 */
	#storedListWorkerReadable(providerId: string): boolean {
		const source = this.#storedRosterSource(providerId);
		if (source === undefined) return true;
		const vendorList = resolveModelCacheProviderId(providerId);
		return source.kind === "vendor" && (source.list ?? vendorList) === vendorList;
	}

	/**
	 * Whether this registry reads `providerId`'s stored list itself: an owner and a mirror in its thread read every
	 * stored list; a mirror in another thread reads only a list it may read ({@link #storedListWorkerReadable}) and
	 * takes the owner's read of any other.
	 */
	#readsOwnStoredList(providerId: string): boolean {
		return this.#owner === undefined || this.#sharesOwnerRules() || this.#storedListWorkerReadable(providerId);
	}

	/**
	 * Owner only: what this registry read from private stored lists ({@link #storedListWorkerReadable}), with its
	 * authority, for each provider that no pass has replaced and that holds no discovered rows. A published layer
	 * carries it as a slice held under the plan the owner follows (`storedProviders`), which a mirror in another
	 * thread takes in place of a read of its own (`#applyMirroredDiscovery`). While such a mirror is subscribed, a
	 * private list still marked unread is read first, as this registry's next lookup would read it: that mirror reads
	 * none of them, so it offers what this registry offers from its first batch. A mirror in this thread reads those
	 * lists itself, so with none in another thread the lists stay unread here until a lookup asks for them.
	 */
	#publishedStoredReads(): { models: Model<Api>[]; authoritative: string[]; providers: string[] } {
		if (this.#remoteMirrorListeners.size > 0) {
			const unread = STARTUP_MODEL_CACHE_PROVIDER_IDS.filter(
				providerId =>
					this.#pendingStandardCacheProviders.has(providerId) && !this.#storedListWorkerReadable(providerId),
			);
			if (unread.length > 0) this.#getCachedStandardModels(new Set(unread));
		}
		const models: Model<Api>[] = [];
		const authoritative: string[] = [];
		const providers: string[] = [];
		for (const [providerId, rows] of this.#cachedStandardModelsByProvider) {
			if (this.#replacedCacheProviders.has(providerId) || this.#storedListWorkerReadable(providerId)) continue;
			if (this.#runtimeDiscoveredModels.some(model => model.provider === providerId)) continue;
			providers.push(providerId);
			models.push(...rows);
			if (this.#cachedAuthoritativeProviders.has(providerId)) authoritative.push(providerId);
		}
		return { models, authoritative, providers };
	}

	/** Restore the owner's layer after replay, not the disk/cache layer the replay happened to leave behind. */
	#installDiscoveryLayer(layer: ModelRegistryDiscoveryLayer | undefined, restore: boolean): void {
		const previous = this.#mirroredDiscovery;
		const snapshot = layer && "catalog" in layer ? layer : applyDiscoveryDelta(previous, layer);
		this.#mirroredDiscovery = snapshot;
		this.#startupCatalog = undefined;
		const rostersChanged = snapshot.rosters !== previous?.rosters;
		let moved = false;
		if (!this.#sharesOwnerRules() && (restore || rostersChanged)) {
			// A mirror in another thread reads the rosters its owner reads (`#atRedirectedEndpoint`), so it moves with
			// them as a rule change moves a registry; one in its owner's thread follows the rules themselves.
			this.#ownerRosters = new Map(snapshot.rosters);
			moved = this.#followRosterOwners();
		}
		const catalog = snapshot.catalog;
		const changed = restore || moved || rostersChanged || catalog !== previous?.catalog;
		this.#applyMirroredDiscovery(changed);
		if (!changed) return;
		if (this.#catalogMetricRows !== catalog.metricRows) {
			this.#catalogMetrics = new CatalogMetricsIndex(catalog.metricRows);
			this.#catalogMetricRows = catalog.metricRows;
		}
		this.#queueCatalogLanded();
	}

	/**
	 * Mirror only: installs the owner's discovery layer as it applies to the rosters this registry reads. Each
	 * provider's state, rows, authority and replacement mark belong to the plan and binding they landed under
	 * (`landed`), and apply only while this registry reads a roster of the same plan and the owner still binds its
	 * sources as they landed (`rosters`); a slice with no proof applies nowhere. A batch the owner sent before it
	 * followed a rule change that this mirror has followed carries the old roster's rows, authority and mark: they
	 * must neither drop the new roster's stored list nor prune its catalog, and the provider keeps the state its own
	 * stored list gave it. A mark that applies is current state, so after a reload it drops the stored list again.
	 * `#mirroredDiscovery` stays as the owner sent it: later deltas apply to it. With `catalogChanged` false only the
	 * states are installed again.
	 */
	#applyMirroredDiscovery(catalogChanged: boolean): void {
		const layer = this.#mirroredDiscovery;
		if (!layer) return;
		const landed = new Map(layer.landed);
		const bound = new Map(layer.rosters);
		// The owner's reads of private stored lists (`#publishedStoredReads`), held under the plan it follows now.
		const stored = new Set(layer.catalog.storedProviders);
		if (this.#followOwnerPending(bound) && !catalogChanged) this.#deferMirrorComposition();
		const verdicts = new Map<string, boolean>();
		const applies = (provider: string): boolean => {
			let verdict = verdicts.get(provider);
			if (verdict === undefined) {
				const binding = bound.get(provider);
				const proof = landed.get(provider) ?? (stored.has(provider) ? binding : undefined);
				verdict = proof !== undefined && this.#publishedPlanApplies(provider, proof, binding);
				verdicts.set(provider, verdict);
			}
			return verdict;
		};
		// A mirror in the owner's thread reads those lists itself, as its owner does; one in another thread takes the
		// owner's read and reads none of them (`#readsOwnStoredList`).
		const takes = (provider: string): boolean =>
			applies(provider) && !(stored.has(provider) && this.#sharesOwnerRules());
		// A state the owner gave stays only while the owner's slice applies; one this mirror read itself stays only
		// under the binding and route decisions it was read under, and not while the owner binds a source `pending`.
		const keepsLocal = (provider: string): boolean => {
			if (this.#adoptedStates.has(provider)) return false;
			if (bound.get(provider)?.some(source => source.id === "pending")) return false;
			const local = this.#landedRosters.get(provider);
			if (local === undefined) return true;
			const followed = this.#followedProof(provider);
			return proofKey(local) === proofKey(followed) && sameRoute(local, followed);
		};
		const states = new Map<string, ProviderDiscoveryState>(
			layer.states.filter(state => applies(state.provider)).map(state => [state.provider, state]),
		);
		const adopted = new Set(states.keys());
		for (const [provider, state] of this.#providerDiscoveryStates) {
			if (!applies(provider) && keepsLocal(provider)) states.set(provider, state);
		}
		const provenance = new Map<string, RosterProof>();
		for (const [provider, proof] of landed) if (applies(provider)) provenance.set(provider, publishedProof(proof));
		for (const [provider, proof] of this.#landedRosters) {
			if (!applies(provider) && keepsLocal(provider)) provenance.set(provider, proof);
		}
		this.#providerDiscoveryStates = states;
		this.#landedRosters = provenance;
		this.#adoptedStates = adopted;
		if (!catalogChanged) return;
		const { models, authoritativeProviders, replacedCacheProviders } = layer.catalog;
		const replaced = new Set(replacedCacheProviders.filter(applies));
		for (const provider of replaced) {
			this.#cachedStandardModelsByProvider.delete(provider);
			this.#pendingStandardCacheProviders.delete(provider);
			this.#cachedAuthoritativeProviders.delete(provider);
		}
		if (replaced.size > 0) {
			this.#cachedDiscoverableModels = this.#cachedDiscoverableModels.filter(model => !replaced.has(model.provider));
		}
		this.#replacedCacheProviders = replaced;
		this.#runtimeDiscoveredModels = models.every(model => takes(model.provider))
			? models
			: models.filter(model => takes(model.provider));
		this.#runtimeAuthoritativeProviders = new Set(authoritativeProviders.filter(takes));
		this.#deferMirrorComposition();
	}

	/**
	 * Mirror only: whether a slice the owner landed under `proof` applies here. The owner must still bind its sources
	 * as they landed (`binding`, its followed plan). A mirror in the owner's thread also takes the route decisions
	 * itself, and the slice applies only under the plan it follows now ({@link publishedKey}); one in another thread
	 * takes the owner's plan and decisions, and checks only that it follows sources of the same kinds.
	 */
	#publishedPlanApplies(
		providerId: string,
		proof: readonly PublishedRosterSource[],
		binding: readonly PublishedRosterSource[] | undefined,
	): boolean {
		if (binding !== undefined && publishedIds(proof) !== publishedIds(binding)) return false;
		const own = this.#followedProof(providerId);
		if (this.#sharesOwnerRules()) return publishedKey(proof) === publishedKey(publishedPlan(providerId, own));
		const kinds = (plan: readonly { kind: string }[]) => plan.map(source => source.kind).join("\n");
		return (
			(binding === undefined || publishedKey(proof) === publishedKey(binding)) && kinds(proof) === kinds(own.plan)
		);
	}

	/**
	 * Mirror only: while its owner hides a provider's slice until the key resolves again (`#maskRoster`), the owner
	 * publishes the provider's extension's fetcher as pending. This mirror then holds back its own read of the
	 * fetcher's stored list too, and reads it again once the owner binds the fetcher. Returns whether it changed.
	 */
	#followOwnerPending(bound: ReadonlyMap<string, readonly PublishedRosterSource[]>): boolean {
		const pending = (provider: string) =>
			bound.get(provider)?.some(source => source.kind === "extension" && source.id === "pending") === true;
		let changed = false;
		for (const provider of bound.keys()) {
			if (!pending(provider) || this.#ownerPendingProviders.has(provider)) continue;
			this.#ownerPendingProviders.add(provider);
			this.#forgetStoredRoster(provider);
			this.#pendingStandardCacheProviders.delete(provider);
			this.#invalidateProviderModelCache(provider);
			changed = true;
		}
		for (const provider of [...this.#ownerPendingProviders]) {
			if (pending(provider)) continue;
			this.#ownerPendingProviders.delete(provider);
			if (STARTUP_MODEL_CACHE_PROVIDER_IDS.includes(provider) && this.#keepsStoredList(provider)) {
				this.#pendingStandardCacheProviders.add(provider);
			}
			this.#invalidateProviderModelCache(provider);
			changed = true;
		}
		return changed;
	}

	/**
	 * Calls `listener` (on a microtask, once per burst) whenever discovered models land in
	 * the catalog, so an open model view shows each provider as it answers instead of
	 * waiting for the slowest one. Returns the unsubscribe function.
	 */
	onCatalogLanded(listener: () => void): () => void {
		this.#catalogLandedListeners.add(listener);
		return () => void this.#catalogLandedListeners.delete(listener);
	}

	#queueCatalogLanded(): void {
		if (this.#catalogLandedQueued || this.#catalogLandedListeners.size === 0) return;
		this.#catalogLandedQueued = true;
		queueMicrotask(() => {
			this.#catalogLandedQueued = false;
			for (const listener of this.#catalogLandedListeners) {
				try {
					listener();
				} catch (error) {
					logger.warn("catalog landing listener failed", { error: String(error) });
				}
			}
		});
	}

	#deferMirrorComposition(): void {
		const full = this.#hasFullSnapshot || this.#mirrorFullSnapshotPending;
		this.#dropComposedCatalog();
		this.#mirrorFullSnapshotPending = full;
	}

	#fullSnapshotForRead(): Model<Api>[] | undefined {
		this.#followCompositionInputs();
		this.#followModifierCredentials();
		if (this.#mirrorFullSnapshotPending) return this.#ensureFullSnapshot();
		return this.#hasFullSnapshot ? this.#models : undefined;
	}

	/**
	 * Follows the process-wide inputs a composition reads that nobody reports to this registry: the catalog rules
	 * ({@link #followCatalogRules}), and whether the Vertex project and location are set, which decides whether a
	 * templated Vertex row is offered ({@link #dropUnaddressableModels}; an SDK host can set them after the registry
	 * was built). After a change the catalog is composed again at the next read, as a registry built now composes it.
	 */
	#followCompositionInputs(): void {
		this.#followCatalogRules();
		const addressable = vertexUrlTemplateValues() !== undefined;
		if (addressable === this.#vertexAddressable) return;
		this.#vertexAddressable = addressable;
		this.#deferMirrorComposition();
	}

	/**
	 * Composes the catalog again when a whole-catalog modifier's OAuth credential is another than the one it last
	 * ran with ({@link #modifierCredentials}): a login, logout or rotation nobody told the registry of (an SDK host
	 * calling `authStorage.oauth.login()`). Every lookup reads the composed catalog or a provider's memoized rows, so
	 * each one checks this first and answers what a registry built now answers. Mirrors drop their composed catalog
	 * too.
	 */
	#followModifierCredentials(): void {
		if (this.#runtimeModelModifiers.size === 0 || !this.#modifierCredentialChanged()) return;
		this.#deferMirrorComposition();
		this.#recordMirrorChange({ kind: "invalidateProjections" });
	}

	/**
	 * Follows a change of the process-wide catalog rules made outside this registry (another registry's registration,
	 * a provider trial). The rules decide how every row builds and whether a provider takes its roster from a
	 * redirected endpoint: an `endpoint-hosts` rule can make the gateway the provider's own endpoint. A registry built
	 * now composes under the new rules and reads no roster that its provider's old owner listed, so this one does the
	 * same. A provider whose roster owner moved forgets that roster and reads its new owner's stored list, as a static
	 * load that moves it does ({@link #supersedeMovedOwners}), and the catalog is composed again at the next read.
	 * Subscribed mirrors take the discovered rosters from this registry's change batches, so a dropped roster is
	 * published to them. A mirror holds only the stored part of a roster itself, as its own static load reads it, so it
	 * forgets that part and reads its new owner's stored list, installs its owner's discovery layer for the rosters it
	 * now reads ({@link #applyMirroredDiscovery}), and composes again.
	 */
	#followCatalogRules(): void {
		const revision = cascadeRulesRevision();
		if (revision === this.#catalogRulesRevision) return;
		this.#catalogRulesRevision = revision;
		if (this.#followRosterOwners()) {
			if (this.#owner) {
				this.#applyMirroredDiscovery(true);
			} else {
				// A provider the rules moved onto a redirected endpoint takes its roster from it, refreshed as at startup.
				this.#resumeEndpointRosterRefresh();
				// A read is no runtime change, so no batch would carry the dropped rosters to the mirrors.
				this.#scheduleMirrorFlush();
			}
		}
		this.#deferMirrorComposition();
	}

	/**
	 * Moves each provider whose roster owner is no longer the one this registry followed ({@link rosterPlan}) to
	 * its new owner ({@link #moveRoster}). A rule can also keep the endpoint and move its stored list to another
	 * namespace: at an address with a port, which is never the vendor's, the rule still decides whether the host is the
	 * catalog's. That moves the roster too. Returns whether one moved.
	 */
	#followRosterOwners(): boolean {
		let moved = false;
		for (const [providerId, before] of this.#bindings) {
			// An extension fetcher's list names no rule, so its plan stays whatever the rules make of its endpoint.
			if (!this.#supersedeMovedDiscovery(providerId, before)) continue;
			moved = true;
			this.#moveRoster(providerId);
		}
		return moved;
	}

	/**
	 * Reload models from disk (built-in + custom config).
	 */
	async refresh(
		strategy: ModelRefreshStrategy = "online-if-uncached",
		options?: ModelRegistryRefreshOptions,
	): Promise<void> {
		if (this.#owner) return this.#owner.refresh(strategy, options);
		// Credential minting is opt-in. `strategy: "online"` only means "hit the
		// network for catalogs" — the unscoped model hub opens with that strategy
		// as a background reconcile, and must not spawn `!command` helpers.
		this.#reloadStaticModelsForRefresh(options);
		this.#dropExpiredSuppressedSelectors();
		if (strategy !== "offline") this.#lastOnlineRefreshAt = Date.now();
		const probes = strategy === "offline" ? undefined : this.#probeEndpointTypes();
		await this.#refreshRuntimeDiscoveries(
			strategy,
			undefined,
			undefined,
			options?.refreshCommandCredentials === true,
		);
		// New detections re-type static overlays; discovered rows re-type at projection.
		if (probes && (await probes)) this.#reloadStaticModels({ force: true, preserveRuntimeDiscovery: true });
	}

	/** Fingerprint every probe target without a fresh cached detection. */
	#probeEndpointTypes(): Promise<boolean> {
		this.#endpointProbePass ??= this.#runEndpointProbes().finally(() => {
			this.#endpointProbePass = undefined;
		});
		return this.#endpointProbePass;
	}

	async #runEndpointProbes(): Promise<boolean> {
		const pending: Promise<boolean>[] = [];
		for (const targets of [this.#configEndpointProbes, this.#runtimeEndpointProbes]) {
			for (const [provider, target] of targets) {
				if (this.#isProviderDisabled(provider)) continue;
				if (readEndpointTypeDetection(provider, target.baseUrl, this.#cacheDbPath)) continue;
				pending.push(this.#probeEndpointType(provider, target));
			}
		}
		if (pending.length === 0) return false;
		return (await Promise.all(pending)).includes(true);
	}

	/** Probe one target with discovery's request auth and cache the outcome; resolves whether its type changed. */
	async #probeEndpointType(provider: string, target: EndpointProbeTarget): Promise<boolean> {
		try {
			const headers: Record<string, string> = { ...(await resolveConfigHeaders(target.headers)) };
			const apiKey = await this.getApiKeyForProvider(provider);
			if (isDiscoveryBearerApiKey(apiKey)) headers.Authorization = `Bearer ${apiKey}`;
			const detection = await probeEndpointType(this.#discoveryFetch(provider), target.baseUrl, headers);
			if (!detection) return false;
			writeEndpointTypeDetection(provider, target.baseUrl, detection, this.#cacheDbPath);
			if (detection.type === undefined) return false;
			logger.debug("detected provider endpoint type", {
				provider,
				type: detection.type,
				evidence: detection.evidence,
			});
			return this.#detectedEndpointTypes.get(provider) !== detection.type;
		} catch (error) {
			logger.debug("provider endpoint type probe failed", { provider, error: String(error) });
			return false;
		}
	}

	/**
	 * Read every probe target's cached detection, then re-type the overlays of
	 * those providers; static reloads call this so a mirror learns detections too.
	 */
	#loadDetectedEndpointTypes(): void {
		this.#detectedEndpointTypes.clear();
		for (const targets of [this.#configEndpointProbes, this.#runtimeEndpointProbes]) {
			for (const [provider, target] of targets) {
				const type = readEndpointTypeDetection(provider, target.baseUrl, this.#cacheDbPath)?.type;
				if (type !== undefined) this.#detectedEndpointTypes.set(provider, type);
			}
		}
		this.#customModelOverlays = this.#withDetectedEndpointTypes(
			this.#customModelOverlays,
			this.#configEndpointProbes,
		);
		this.#runtimeModelOverlays = this.#withDetectedEndpointTypes(
			this.#runtimeModelOverlays,
			this.#runtimeEndpointProbes,
		);
	}

	#withDetectedEndpointTypes(
		overlays: CustomModelOverlay[],
		targets: ReadonlyMap<string, EndpointProbeTarget>,
	): CustomModelOverlay[] {
		if (targets.size === 0) return overlays;
		let typed = overlays;
		for (let index = 0; index < overlays.length; index++) {
			const overlay = overlays[index];
			const target = targets.get(overlay.provider);
			if (!target) continue;
			const providerType = resolveProviderEndpointType(
				overlay.provider,
				target.config,
				this.#detectedEndpointTypes.get(overlay.provider),
			);
			if (overlay.providerType === providerType) continue;
			if (typed === overlays) typed = overlays.slice();
			typed[index] = { ...overlay, providerType };
		}
		return typed;
	}

	/**
	 * Hydrate credential-scoped built-in catalogs from their exact cache rows.
	 *
	 * The synchronous constructor cannot resolve credentials, so session startup
	 * awaits this local-only, best-effort pass before validating model selectors.
	 * An omitted scope loads every eligible provider; an empty scope does no work.
	 * Only in-flight reads are shared: a later call must see cache rows written
	 * by other registries or processes even when its auth/config hasn't changed.
	 */
	hydrateCredentialScopedModelCaches(providers?: ReadonlySet<string>): Promise<void> {
		return this.#hydrateCredentialScopedModelCaches(providers);
	}

	/**
	 * Share successful offline cache reads within one launch, re-resolving the
	 * current credential and manager options on every call. Do not retain this
	 * callback for later sessions or explicitly requested refreshes.
	 */
	createStartupModelCacheHydrator(): HydrateStartupModelCaches {
		const launch: StartupModelCacheLaunch = { hits: new Map(), inFlight: new Map() };
		return providers => this.#hydrateCredentialScopedModelCaches(providers, launch);
	}

	async #hydrateCredentialScopedModelCaches(
		providers?: ReadonlySet<string>,
		launch?: StartupModelCacheLaunch,
	): Promise<void> {
		if (providers?.size === 0) return;
		if (this.#owner) {
			const owner = this.#owner;
			return launch
				? logger.time("hydrateCredentialScopedModelCaches", () =>
						owner.hydrateCredentialScopedModelCaches(providers),
					)
				: owner.hydrateCredentialScopedModelCaches(providers);
		}
		const filter = providers && new Set(Array.from(providers, provider => provider.toLowerCase()));
		const disabledProviders = getDisabledProviderIdsFromSettings(this.#settings);
		const configuredDiscoveryProviders = new Set(this.#discoverableProviders.map(p => p.provider));
		const pending = new Set<string>();
		const hydrations = new Set<Promise<void>>();
		// A plain call must not join a launch pass that may skip a model-cache read.
		const inFlight = launch?.inFlight ?? this.#credentialScopedCacheHydrations;
		for (const providerId of STARTUP_MODEL_CACHE_PROVIDER_IDS) {
			if (filter && !filter.has(providerId)) continue;
			// A list its credential names, or an extension fetcher's list in place of one: an offline pass reads either.
			const plan = this.rosterPlan(providerId);
			const readable =
				plan.some(source => source.kind === "credential") ||
				(isCredentialScopedModelCacheProvider(providerId) &&
					plan.some(source => source.kind === "extension" && !source.unstored));
			if (!readable) continue;
			if (
				disabledProviders.has(providerId) ||
				configuredDiscoveryProviders.has(providerId) ||
				(providerId !== STENCIL_PROVIDER &&
					(this.#runtimeProviderOverrides.get(providerId)?.transport ??
						this.#providerOverrides.get(providerId)?.transport) === "pi-native")
			) {
				launch?.hits.delete(providerId);
				continue;
			}
			// Only a hydration asked in the same generation, under the same binding, is the one this call would run.
			const hydration = inFlight.get(providerId);
			if (
				hydration &&
				hydration.generation === (this.#endpointGenerations.get(providerId) ?? 0) &&
				hydration.proof === proofKey(this.#bindings.get(providerId))
			) {
				hydrations.add(hydration.promise);
			} else {
				pending.add(providerId);
			}
		}
		if (pending.size > 0) {
			const authPoll = this.#pollStartupCacheCredentials();
			const refresh = () =>
				authPoll.then(() =>
					this.#refreshRuntimeDiscoveries("offline", pending, {
						startup: launch && { launch, revision: this.#startupCacheRevision(), hits: [] },
					}),
				);
			const entries = new Map<string, HydrationInFlight>();
			const hydration = (launch ? logger.time("hydrateCredentialScopedModelCaches", refresh) : refresh())
				.catch(error => {
					logger.debug("credential-scoped model cache hydration failed", {
						error: error instanceof Error ? error.message : String(error),
					});
				})
				.finally(() => {
					// A later hydration may have taken a provider's place: only this one's entries go.
					for (const [providerId, entry] of entries) {
						if (inFlight.get(providerId) === entry) inFlight.delete(providerId);
					}
				});
			for (const providerId of pending) {
				const entry: HydrationInFlight = {
					generation: this.#endpointGenerations.get(providerId) ?? 0,
					proof: proofKey(this.#bindings.get(providerId)),
					promise: hydration,
				};
				entries.set(providerId, entry);
				inFlight.set(providerId, entry);
			}
			hydrations.add(hydration);
		}
		if (hydrations.size > 0) await Promise.all(hydrations);
	}

	/** `peek` may be skipped for missing keys. Adopt external logins before checking the live pool. */
	#pollStartupCacheCredentials(): Promise<boolean | undefined> {
		return (this.#credentialScopedCacheAuthPoll ??= Promise.resolve()
			.then(() => this.authStorage.credentials.poll())
			.catch(error => {
				logger.debug("External credential poll failed", { error: String(error) });
				return undefined;
			})
			.finally(() => {
				this.#credentialScopedCacheAuthPoll = undefined;
			}));
	}

	/**
	 * Rebuild the catalog after a policy-affecting setting change (e.g.
	 * `extendedContext`). Forces the static reload past the models.yml mtime
	 * gate, then restores runtime-discovered models from the SQLite cache —
	 * offline, a settings flip must never hit the network. Concurrent calls
	 * coalesce onto one rebuild.
	 */
	reapplyModelPolicies(): Promise<void> {
		if (this.#owner) return this.#owner.reapplyModelPolicies();
		this.#policyReapply ??= this.#runPolicyReapply();
		return this.#policyReapply;
	}

	async #runPolicyReapply(): Promise<void> {
		try {
			this.#lastStaticLoadMtime = undefined;
			await this.refresh("offline");
		} finally {
			this.#policyReapply = undefined;
		}
	}

	refreshInBackground(strategy: ModelRefreshStrategy = "online-if-uncached"): void {
		if (this.#owner) {
			this.#owner.refreshInBackground(strategy);
			return;
		}
		this.#startBackgroundRefresh(() => this.refresh(strategy));
	}

	/** Track the local CLI's deferred offline replay together with its normal background refresh. */
	refreshInBackgroundAfterStartup(hydrateOffline: () => Promise<void>): void {
		if (this.#owner) throw new Error("Deferred startup cache hydration belongs to the catalog owner");
		this.#startBackgroundRefresh(() => this.refresh("online-if-uncached"), hydrateOffline);
	}

	/**
	 * Runs `refresh` as the background refresh. Only a startup refresh (`settlesInitial`) settles
	 * `awaitInitialBackgroundRefresh`: the session's one startup refinement waits on it, and a later
	 * pass, such as the endpoint roster's periodic refresh, must not release it into a running session.
	 */
	#startBackgroundRefresh(
		refresh: () => Promise<void>,
		hydrateOffline?: () => Promise<void>,
		settlesInitial = true,
	): void {
		const previousRefresh = this.#backgroundRefresh;
		if (previousRefresh && !hydrateOffline) return;
		// `refresh()` synchronously reloads static config, which can reset startup
		// discovery states. Start it on a microtask so a caller can validate
		// against the hydrated startup catalog right after kicking the refresh off.
		const refreshPromise = (previousRefresh ?? Promise.resolve())
			.then(
				hydrateOffline
					? async () => {
							try {
								await hydrateOffline();
							} catch (error) {
								logger.debug("Deferred startup model cache hydration failed", { error: String(error) });
							}
							await refresh();
						}
					: refresh,
			)
			.catch(error => {
				logger.warn("background model refresh failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			})
			.finally(() => {
				if (this.#backgroundRefresh === refreshPromise) {
					this.#backgroundRefresh = undefined;
					if (settlesInitial) this.#markInitialRefreshSettled();
				}
			});
		this.#backgroundRefresh = refreshPromise;
	}

	/** Whether background discovery started by {@link refreshInBackground} is still running and may add models. */
	isBackgroundRefreshPending(): boolean {
		if (this.#owner) return this.#owner.isBackgroundRefreshPending();
		return this.#backgroundRefresh !== undefined;
	}

	/**
	 * Wait for any in-flight background model discovery to settle.
	 *
	 * Background discovery started by {@link refreshInBackground} is
	 * fire-and-forget; RPC consumers (e.g. `get_available_models`,
	 * `set_model`) and deferred `--model` resolution that read the registry
	 * immediately after session creation can otherwise observe a partial
	 * catalog before discovery-backed providers have populated `#models`.
	 * Awaiting the tracked promise ensures the response reflects every
	 * configured provider once the initial background refresh resolves.
	 *
	 * No-op when no refresh is in flight (`#backgroundRefresh` cleared in the
	 * `finally` of `refreshInBackground` on completion). Resolves immediately
	 * in that case so already-warm sessions are unaffected. Discovery errors
	 * remain swallowed by `refreshInBackground`'s existing `.catch`.
	 */
	async awaitBackgroundRefresh(): Promise<void> {
		if (this.#owner) return this.#owner.awaitBackgroundRefresh();
		if (this.#backgroundRefresh) {
			await this.#backgroundRefresh;
		}
	}

	/**
	 * Catch the catalog up for a view that just read it, rebuilding only when it
	 * is actually stale: waits out an in-flight background refresh, runs an
	 * offline {@link refresh} if models.yml changed on disk since the last load,
	 * then re-runs discovery once the last online refresh is older than the
	 * built-in discovery cache TTL (keeping {@link suppressSelector}
	 * cooldowns; providers on a longer TTL replay rows another process
	 * refreshed). Before that TTL, only signed-in providers whose list is
	 * {@link VIEW_REVALIDATE_MS} old or whose last fetch failed are refetched.
	 * A registry that never refreshed online stays offline. Resolves `true` when
	 * any of these may have changed the catalog (the view should re-read it),
	 * `false` without any rebuild when the in-memory catalog is already current.
	 * This can take as long as the slowest provider: views follow
	 * {@link onCatalogLanded} meanwhile. Rejects when the offline rebuild or the
	 * refetch fails.
	 */
	async refreshIfStale(): Promise<boolean> {
		if (this.#owner) return this.#owner.refreshIfStale();
		let changed = false;
		if (this.#backgroundRefresh) {
			await this.#backgroundRefresh;
			changed = true;
		}
		// Ahead of any fetch: a models.yml edit shows without waiting for the network.
		if (this.#modelsConfigFile.getMtimeMs() !== this.#lastStaticLoadMtime) {
			await this.refresh("offline");
			this.#queueCatalogLanded();
			changed = true;
		}
		if (this.#lastOnlineRefreshAt === undefined) return changed;
		if (Date.now() - this.#lastOnlineRefreshAt >= DEFAULT_CACHE_TTL_MS) {
			// Providers whose cache is still fresh (another process refreshed them)
			// replay it; only expired ones fetch.
			this.#startBackgroundRefresh(() => this.refresh("online-if-uncached"));
			await this.#backgroundRefresh;
			return true;
		}
		const revalidation = this.#revalidateForView();
		if (!revalidation) return changed;
		await revalidation;
		return true;
	}

	/**
	 * Refetch the lists a model view would show outdated: a cached row stays
	 * fresh for hours, so models a provider added since would otherwise need a
	 * manual refresh. Single-flight, and spaced by {@link DISCOVERY_RETRY_INTERVAL_MS}
	 * per provider, so reopening a view does not hammer one that keeps failing.
	 * Returns `undefined` when no list is due.
	 */
	#revalidateForView(): Promise<void> | undefined {
		if (this.#viewRevalidation) return this.#viewRevalidation;
		const now = Date.now();
		const isAvailable = this.#createProviderAvailabilityCheck();
		const due: string[] = [];
		for (const { provider, status, stale, fetchedAt = 0 } of this.#providerDiscoveryStates.values()) {
			// Idle and stale: an offline pass found no cached list, so only bundled models show.
			if (status === "unauthenticated" || (status === "idle" && !stale)) continue;
			if (status !== "unavailable" && now - fetchedAt < VIEW_REVALIDATE_MS) continue;
			if (now - (this.#viewRefetchedAt.get(provider) ?? 0) < DISCOVERY_RETRY_INTERVAL_MS) continue;
			if (isAvailable(provider)) due.push(provider);
		}
		if (due.length === 0) return undefined;
		for (const provider of due) this.#viewRefetchedAt.set(provider, now);
		this.#viewRevalidation = this.refreshDiscoverableProviders(due, "online").finally(() => {
			this.#viewRevalidation = undefined;
		});
		return this.#viewRevalidation;
	}

	/**
	 * Resolve once the initial background discovery has settled, arming a waiter
	 * even when the refresh has not started yet. In the CLI path
	 * {@link refreshInBackground} runs after the session is constructed
	 * (`main.ts`; interactive mode waits for the first frame), so a consumer
	 * created in the constructor cannot rely on an
	 * in-flight snapshot — it must observe the settle whenever it happens.
	 * Resolves immediately once any background refresh has completed; never
	 * rejects (discovery errors are swallowed by `refreshInBackground`). Stays
	 * pending when no background refresh is ever started (e.g. an embedder that
	 * manages discovery itself), which leaves startup suppression in place.
	 * An optional abort signal releases a waiter when its owning session is
	 * disposed before an embedder starts discovery.
	 */
	awaitInitialBackgroundRefresh(signal?: AbortSignal): Promise<void> {
		if (this.#owner) return this.#owner.awaitInitialBackgroundRefresh(signal);
		if (this.#initialRefreshSettled) return Promise.resolve();
		if (signal?.aborted) return Promise.resolve();
		const { promise, resolve } = Promise.withResolvers<void>();
		const settle = () => {
			signal?.removeEventListener("abort", settle);
			this.#initialRefreshWaiters.delete(settle);
			resolve();
		};
		this.#initialRefreshWaiters.add(settle);
		signal?.addEventListener("abort", settle, { once: true });
		// Close the race with a refresh or abort settling between the guards
		// above and listener registration.
		if (this.#initialRefreshSettled || signal?.aborted) settle();
		return promise;
	}

	#markInitialRefreshSettled(): void {
		if (this.#initialRefreshSettled) return;
		this.#initialRefreshSettled = true;
		for (const settle of this.#initialRefreshWaiters) settle();
	}

	async refreshProvider(
		providerId: string,
		strategy: ModelRefreshStrategy = "online",
		options?: ModelRegistryRefreshOptions,
	): Promise<void> {
		if (this.#owner) return this.#owner.refreshProvider(providerId, strategy, options);
		// Hover / auto-refresh uses `"online"` for a live catalog. Only F5 (and
		// other explicit callers) pass refreshCommandCredentials to re-mint
		// `!command` keys and headers for this provider.
		this.#reloadStaticModelsForRefresh(options, providerId);
		this.#dropExpiredSuppressedSelectors(providerId);
		await this.#refreshRuntimeDiscoveries(
			strategy,
			new Set([providerId]),
			undefined,
			options?.refreshCommandCredentials === true,
		);
		// #reloadStaticModels above may have rebuilt #models from static sources,
		// dropping models previously discovered by OTHER runtime providers (their
		// fetchDynamicModels results live only in #models + the SQLite cache, not
		// in #loadModels' static inputs). Restore them from cache with the default
		// online-if-uncached strategy: no network while their cached row is
		// fresh, so the scoped refresh above stays the only forced fetch.
		const otherRuntimeProviderIds = new Set(
			[...this.#runtimeModelManagers.keys()].filter(runtimeId => runtimeId !== providerId),
		);
		if (otherRuntimeProviderIds.size > 0) {
			await this.#refreshRuntimeDiscoveries("online-if-uncached", otherRuntimeProviderIds);
		}
	}

	/**
	 * Refresh only named discovery providers (built-in managers, configured
	 * `models.yml` providers, or extension `fetchDynamicModels` managers). Unlike
	 * {@link refreshProvider}, this avoids a static reload and leaves unrelated
	 * runtime discovery alone. Unknown ids have no effect.
	 */
	async refreshDiscoverableProviders(
		providerIds: Iterable<string>,
		strategy: ModelRefreshStrategy = "online-if-uncached",
	): Promise<void> {
		if (this.#owner) return this.#owner.refreshDiscoverableProviders([...providerIds], strategy);
		const filter = new Set(providerIds);
		if (filter.size === 0) return;
		await this.#refreshRuntimeDiscoveries(strategy, filter);
	}

	/**
	 * Re-run discovery for providers whose last attempt left them `unavailable`,
	 * and for signed-in ones an offline rebuild found no cached list for, so a
	 * long-lived session recovers discovered models (Codex rosters, local
	 * servers) instead of serving the bundled catalog until restart. A registry
	 * that never refreshed online only retries the former. Views that list
	 * models (`^` mentions) call this as they
	 * read the catalog. Single-flight and spaced by
	 * {@link DISCOVERY_RETRY_INTERVAL_MS}; while the initial background refresh
	 * runs it stands in for the retry.
	 *
	 * Returns the pass to wait for before re-reading the catalog, or `undefined`
	 * when none is due. The pass never rejects.
	 */
	retryUnavailableDiscovery(): Promise<void> | undefined {
		if (this.#discoveryRetry) return this.#discoveryRetry;
		const now = Date.now();
		if (now - this.#lastDiscoveryRetryAt < DISCOVERY_RETRY_INTERVAL_MS) return undefined;
		const providers: string[] = [];
		const refreshedOnline = this.#lastOnlineRefreshAt !== undefined;
		let isAvailable: ((provider: string) => boolean) | undefined;
		for (const { provider, status, stale } of this.#providerDiscoveryStates.values()) {
			if (status === "unavailable") {
				providers.push(provider);
			} else if (refreshedOnline && status === "idle" && stale) {
				isAvailable ??= this.#createProviderAvailabilityCheck();
				if (isAvailable(provider)) providers.push(provider);
			}
		}
		if (providers.length === 0) return undefined;
		this.#lastDiscoveryRetryAt = now;
		const pass = this.isBackgroundRefreshPending()
			? this.awaitBackgroundRefresh()
			: this.refreshDiscoverableProviders(providers);
		const retry = pass
			.catch(error => {
				logger.debug("model discovery retry failed", {
					providers,
					error: error instanceof Error ? error.message : String(error),
				});
			})
			.finally(() => {
				this.#discoveryRetry = undefined;
			});
		this.#discoveryRetry = retry;
		return retry;
	}

	/**
	 * True when the provider's models expose context metadata that only appears
	 * after a lazy load — llama.cpp's `meta.n_ctx` once a cold instance spins up
	 * (#3310/#3311), LM Studio's `loaded_context_length` once it JIT-loads the
	 * model on the first inference (#9001). Callers use this to decide whether a
	 * post-first-response refresh is worth a native probe.
	 */
	hasLazyRuntimeMetadata(provider: string): boolean {
		return this.#findLazyRuntimeDiscovery(provider) !== undefined;
	}

	#findLazyRuntimeDiscovery(provider: string): DiscoveryProviderConfig | undefined {
		return this.#discoverableProviders.find(
			providerConfig =>
				providerConfig.provider === provider &&
				(providerConfig.discovery.type === "llama.cpp" || providerConfig.discovery.type === "lm-studio"),
		);
	}

	/**
	 * Refresh dynamic metadata that can appear only after a local model loads.
	 *
	 * llama.cpp exposes `meta.n_ctx` once a lazy-loaded instance is up
	 * (#3310/#3311); LM Studio exposes `loaded_context_length` once it JIT-loads
	 * the model on first inference (#9001). Both are captured only as a snapshot
	 * at discovery time, so re-probe the selected model's native runtime metadata
	 * and patch its context window to what the backend actually serves.
	 */
	async refreshSelectedModelMetadata(model: Model<Api>): Promise<Model<Api>> {
		const discoveryConfig = this.#findLazyRuntimeDiscovery(model.provider);
		if (!discoveryConfig) {
			return model;
		}
		this.#ensureFullSnapshot();
		const headers = await this.resolveModelHeaders(model);
		const { resolveHeaders: _resolveHeaders, ...plainModel } = model;
		const requestModel = { ...plainModel, headers };
		const runtimeMetadata =
			discoveryConfig.discovery.type === "lm-studio"
				? await discoverLmStudioModelRuntimeMetadata(
						requestModel,
						this.#nonResolvingDiscoveryContext(model.provider),
						discoveryConfig.discovery.timeoutMs,
					)
				: await discoverLlamaCppModelRuntimeMetadata(
						requestModel,
						this.#nonResolvingDiscoveryContext(model.provider),
						discoveryConfig.discovery.timeoutMs,
					);
		if (runtimeMetadata === undefined) {
			return this.find(model.provider, model.id) ?? model;
		}
		const { contextWindow, maxTokens, input } = runtimeMetadata;
		const current = this.find(model.provider, model.id) ?? model;
		const override = this.#resolveLiveModelOverride(current);
		const customModel = this.#resolveLiveCustomModelOverlay(current);
		const patch: ModelPatch = {};
		if (
			contextWindow !== undefined &&
			override?.contextWindow === undefined &&
			customModel?.contextWindow === undefined &&
			current.contextWindow !== contextWindow
		) {
			patch.contextWindow = contextWindow;
		}
		const effectiveContextWindow =
			override?.contextWindow ??
			customModel?.contextWindow ??
			patch.contextWindow ??
			current.contextWindow ??
			contextWindow;
		if (maxTokens !== undefined && effectiveContextWindow !== undefined) {
			const effectiveMaxTokens = Math.min(maxTokens, effectiveContextWindow);
			if (
				override?.maxTokens === undefined &&
				customModel?.maxTokens === undefined &&
				current.maxTokens !== effectiveMaxTokens
			) {
				patch.maxTokens = effectiveMaxTokens;
			}
		}
		if (
			input !== undefined &&
			override?.input === undefined &&
			customModel?.input === undefined &&
			(current.input.length !== input.length || current.input.some((value, index) => value !== input[index]))
		) {
			patch.input = input;
		}
		if (patch.contextWindow === undefined && patch.maxTokens === undefined && patch.input === undefined) {
			return current;
		}
		const unprojected = resolveProviderModelReference(current.provider, current.id, this.#unprojectedModels);
		if (unprojected) {
			const patchedBase = applyModelPatch(unprojected, patch, "merge");
			this.#unprojectedModels = this.#unprojectedModels.map(candidate =>
				candidate.provider === unprojected.provider && candidate.id === unprojected.id ? patchedBase : candidate,
			);
			// Later refreshes rebuild from the base snapshot; carry the patch there too.
			const base = resolveProviderModelReference(current.provider, current.id, this.#baseModels);
			if (base) {
				const patchedResolved = applyModelPatch(base, patch, "merge");
				this.#baseModels = this.#baseModels.map(candidate =>
					candidate.provider === base.provider && candidate.id === base.id ? patchedResolved : candidate,
				);
			}
			this.#models = this.#finalizeModels(this.#applyRuntimeModelModifiers(this.#unprojectedModels));
			return resolveProviderModelReference(current.provider, current.id, this.#models) ?? patchedBase;
		}
		const patched = applyModelPatch(current, patch, "merge");
		this.#models = this.#models.map(candidate =>
			candidate.provider === current.provider && candidate.id === current.id ? patched : candidate,
		);
		return patched;
	}

	/**
	 * Discover models for providers registered at runtime via `fetchDynamicModels`
	 * (extension providers). Merges the discovered catalog into the existing model
	 * set without reloading static models, so dynamically-discovered models from
	 * other providers are preserved. No-op when no runtime providers are registered.
	 *
	 * Drives the same SQLite model cache as built-in providers, so under the default
	 * `online-if-uncached` strategy a fresh authoritative roster is reused for the
	 * cache TTL (2 h); a non-authoritative one is retried after five minutes.
	 */
	async refreshRuntimeProviders(strategy: ModelRefreshStrategy = "online-if-uncached"): Promise<void> {
		if (this.#owner) return this.#owner.refreshRuntimeProviders(strategy);
		if (this.#runtimeModelManagers.size === 0) {
			return;
		}
		await this.#refreshRuntimeDiscoveries(strategy, new Set(this.#runtimeModelManagers.keys()));
	}

	#reloadStaticModels(options?: { force?: boolean; preserveRuntimeDiscovery?: boolean }): void {
		const currentMtime = this.#modelsConfigFile.getMtimeMs();
		const staticConfigUnchanged = currentMtime === this.#lastStaticLoadMtime;
		if (!options?.force && staticConfigUnchanged) {
			// The loaded inputs still hold, but whole-catalog modifiers read live OAuth
			// credentials (a login since the last composition, a rotated account).
			// Recompose lazily so the next lookup reruns them, as a reload would.
			if (this.#runtimeModelModifiers.size > 0) {
				this.#dropComposedCatalog();
				this.#recordMirrorChange({ kind: "invalidateProjections" });
			}
			return;
		}
		// Inside a runtime-change entry point the mirror replays the reload with the change itself.
		if (this.#mirrorChangeDepth === 0) this.#recordMirrorChange({ kind: "reload" });
		this.#followCatalogRules();
		// A reload can move a provider to another endpoint, key reference or namespace for its stored list, or to
		// another binding of it (`#supersedeMovedOwners`). Every roster a discovery layer names is checked against the
		// binding this registry followed.
		const owners = new Map(this.#bindings);
		let preservedRuntimeState:
			| {
					models: Model<Api>[];
					authoritativeProviders: Set<string>;
					discoveryStates: Map<string, ProviderDiscoveryState>;
					landed: Map<string, RosterProof>;
					runtimeProviderIds: Set<string>;
					configuredProviders: Map<string, DiscoveryProviderConfig>;
					providerOverrides: Map<string, ProviderOverride>;
					modelOverrides: Map<string, Map<string, ModelOverride>>;
					keylessProviders: Set<string>;
			  }
			| undefined;
		if (options?.preserveRuntimeDiscovery) {
			preservedRuntimeState = {
				models: this.#runtimeDiscoveredModels,
				authoritativeProviders: new Set(this.#runtimeAuthoritativeProviders),
				discoveryStates: new Map(this.#providerDiscoveryStates),
				landed: new Map(this.#landedRosters),
				runtimeProviderIds: new Set(this.#runtimeModelManagers.keys()),
				configuredProviders: new Map(this.#discoverableProviders.map(config => [config.provider, config])),
				providerOverrides: new Map(this.#providerOverrides),
				modelOverrides: new Map(this.#modelOverrides),
				keylessProviders: new Set(this.#keylessProviders),
			};
		}
		this.#modelsConfigFile.invalidate();
		this.#customProviderApiKeys.clear();
		this.#keylessProviders.clear();
		this.#discoverableProviders = [];
		// Drop config-sourced apiKeys from AuthStorage before reload; entries
		// removed from models.yml must actually disappear from the resolver, not
		// linger from the previous parse. The post-load setters below repopulate.
		if (!this.#owner) this.#writeKeys(() => this.authStorage.keys.clearConfig());
		// Restore runtime API keys before #loadModels — survives because
		// #loadModels only calls .set() on #customProviderApiKeys, never reassigns it.
		for (const [provider, { keyConfig, fallback }] of this.#runtimeProviderApiKeys) {
			this.#installProviderApiKey(provider, keyConfig, { fallback });
		}
		this.#providerOverrides.clear();
		this.#modelOverrides.clear();
		this.#configError = undefined;
		this.#providerDiscoveryStates.clear();
		this.#landedRosters = new Map();
		this.#loadModels();
		// A stored list a key event hid stays unread until its key resolves again, in a mirror too.
		for (const providerId of this.#maskedSlices.keys()) this.#pendingStandardCacheProviders.delete(providerId);
		for (const providerId of this.#ownerPendingProviders) this.#pendingStandardCacheProviders.delete(providerId);
		if (!preservedRuntimeState) {
			this.#supersedeMovedOwners(owners);
			return;
		}

		const preservedProviderIds = preservedRuntimeState.runtimeProviderIds;
		const candidateProviderIds = new Set(preservedRuntimeState.models.map(model => model.provider));
		for (const providerId of preservedRuntimeState.authoritativeProviders) candidateProviderIds.add(providerId);
		for (const providerId of preservedRuntimeState.discoveryStates.keys()) candidateProviderIds.add(providerId);
		if (staticConfigUnchanged) {
			for (const providerId of candidateProviderIds) preservedProviderIds.add(providerId);
		} else {
			const configuredProviders = new Map(this.#discoverableProviders.map(config => [config.provider, config]));
			const startupProviderIds = new Set(STARTUP_MODEL_CACHE_PROVIDER_IDS);
			for (const providerId of candidateProviderIds) {
				const previousConfig = preservedRuntimeState.configuredProviders.get(providerId);
				const currentConfig = configuredProviders.get(providerId);
				const providerSettingsUnchanged =
					Bun.deepEquals(
						preservedRuntimeState.providerOverrides.get(providerId),
						this.#providerOverrides.get(providerId),
					) &&
					Bun.deepEquals(
						preservedRuntimeState.modelOverrides.get(providerId),
						this.#modelOverrides.get(providerId),
					) &&
					preservedRuntimeState.keylessProviders.has(providerId) === this.#keylessProviders.has(providerId);
				const discoveryIdentityUnchanged =
					(previousConfig !== undefined &&
						currentConfig !== undefined &&
						Bun.deepEquals(previousConfig, currentConfig)) ||
					(previousConfig === undefined && currentConfig === undefined && startupProviderIds.has(providerId));
				if (providerSettingsUnchanged && discoveryIdentityUnchanged) {
					preservedProviderIds.add(providerId);
				}
			}
		}
		this.#runtimeDiscoveredModels = preservedRuntimeState.models.filter(model =>
			preservedProviderIds.has(model.provider),
		);
		this.#runtimeAuthoritativeProviders = new Set(
			[...preservedRuntimeState.authoritativeProviders].filter(providerId => preservedProviderIds.has(providerId)),
		);
		// Each kept slice keeps the proof it landed under: a binding the reload moved drops it below, and none is
		// relabeled with the binding in force after the reload.
		for (const [providerId, state] of preservedRuntimeState.discoveryStates) {
			if (!preservedProviderIds.has(providerId)) continue;
			const proof = preservedRuntimeState.landed.get(providerId);
			if (proof === undefined) {
				this.#setDiscoveryState(state);
				continue;
			}
			this.#providerDiscoveryStates.set(providerId, state);
			this.#landedRosters.set(providerId, proof);
		}
		this.#supersedeMovedOwners(owners);
	}

	/**
	 * After a static load: each provider whose roster owner or binding changed (another endpoint, key reference,
	 * gateway, namespace for its stored list, or key for a list its key names) moves to a new discovery generation, so
	 * a pass still running for the old owner asks, writes and lands nothing, and forgets the roster it held, the
	 * preserved one included, so the new owner's row is read.
	 */
	#supersedeMovedOwners(before: ReadonlyMap<string, RosterBinding>): void {
		for (const [providerId, owner] of before) {
			if (this.#supersedeMovedDiscovery(providerId, owner)) this.#dropDiscoveredRoster(providerId);
		}
		this.#abortMovedConfiguredPasses();
		this.#resumeEndpointRosterRefresh();
	}

	/**
	 * Get any error from loading custom models config (undefined if no error).
	 */
	getError(): ConfigError | undefined {
		return this.#configError;
	}

	/**
	 * Drain non-fatal diagnostics: models.yml key problems (once per key path)
	 * and discovery failures of env-redirected built-in providers (once per
	 * distinct error).
	 */
	drainConfigWarnings(): string[] {
		const warnings = this.#configWarnings;
		this.#configWarnings = [];
		return warnings;
	}

	#publishModelsFileWarnings(result: LoadResult<ModelsConfig>): void {
		// The same cached load is what every registry in the process reads.
		// Publish when that object changes, and replace the findings copied
		// from the previous one: `omp models refresh` force-reparses before
		// anything drains #configWarnings, and a second registry must still
		// see the modality warning the first one already published.
		if (result === this.#publishedModelsLoad) return;
		this.#publishedModelsLoad = result;
		if (this.#publishedModelsFileWarnings.length > 0) {
			const published = new Set(this.#publishedModelsFileWarnings);
			this.#configWarnings = this.#configWarnings.filter(warning => !published.has(warning));
			this.#publishedModelsFileWarnings = [];
		}
		if (result.status !== "ok") return;
		const prefix = `${this.#modelsConfigFile.path()}: `;
		for (const warning of result.warnings) {
			const message = `${prefix}${warning}`;
			this.#publishedModelsFileWarnings.push(message);
			this.#configWarnings.push(message);
		}
	}

	#loadModels() {
		this.#compositionEpoch++;
		this.#resetStaticComposition();
		// Load custom config first (to know which providers to override).
		const {
			models: customModels = [],
			overrides = new Map(),
			modelOverrides = new Map(),
			keylessProviders = new Set<string>(),
			discoverableProviders = [],
			configuredProviders = new Set<string>(),
			error: configError,
		} = logger.time("modelRegistry:loadCustomModels", () => this.#loadCustomModels());
		this.#configError = configError;
		this.#keylessProviders = keylessProviders;
		this.#discoverableProviders = discoverableProviders;
		this.#customModelOverlays = customModels;
		// Cold startup can select bundled rows before Stencil discovery runs.
		const stencilOrigin = stencilCloudOriginOverride();
		const stencilOverride = overrides.get(STENCIL_PROVIDER);
		if (stencilOrigin && !stencilOverride?.baseUrl) {
			overrides.set(STENCIL_PROVIDER, { ...stencilOverride, baseUrl: stencilOrigin, baseUrlApis: undefined });
		}
		this.#providerOverrides = this.#internProviderOverrides(overrides);
		this.#modelOverrides = modelOverrides;

		this.#addImplicitDiscoverableProviders(configuredProviders);
		const configuredDiscoveryProviders = new Set(
			this.#activeConfiguredDiscoveries().map(provider => provider.provider),
		);
		this.#pendingStandardCacheProviders = new Set(
			STARTUP_MODEL_CACHE_PROVIDER_IDS.filter(
				providerId => !configuredDiscoveryProviders.has(providerId) && this.#keepsStoredList(providerId),
			),
		);
		this.#cachedDiscoverableModels = logger.time("modelRegistry:loadDiscoverableModels", () =>
			this.#applyHardcodedModelPolicies(this.#loadCachedDiscoverableModels()),
		);
		this.#loadDetectedEndpointTypes();
		this.#lastStaticLoadMtime = this.#modelsConfigFile.getMtimeMs();
		this.#syncLiteLLMUsage();
		// Each provider a built-in manager, a configured entry or a stored list answers for has a roster from the start,
		// which a move must carry (`#registerProvider`). A provider only an extension supplies has one from its first
		// registration. A reload keeps what a pass resolved while its credential inputs hold ({@link #rosterBinding}).
		for (const providerId of new Set([...STARTUP_MODEL_CACHE_PROVIDER_IDS, ...configuredDiscoveryProviders])) {
			this.#bindings.set(providerId, this.#rosterBinding(providerId, this.#bindings.get(providerId)));
		}
		if (!this.#owner) this.#prepareCommandKeys();
	}

	/**
	 * Owner only: starts the run of each configured `!command` key with no stored output that names a list: a list its
	 * credential names (OpenCode Go), or a configured entry's keyed list (decision D1(a)). Until the command prints, a
	 * read finds that list pending and proves nothing; this registry, not a later caller, then reads the list the
	 * printed value names, with no request: a hydration, or an offline pass of the entry. A provider whose key or pass
	 * generation moved while the command ran reads nothing here: the binding in force is read when a read or pass asks
	 * for it.
	 */
	#prepareCommandKeys(): void {
		const configured = new Map(this.#activeConfiguredDiscoveries().map(config => [config.provider, config]));
		for (const providerId of new Set([...STARTUP_MODEL_CACHE_PROVIDER_IDS, ...configured.keys()])) {
			const keyConfig = this.#customProviderApiKeys.get(providerId);
			if (keyConfig === undefined || !this.#commandKeyPending(providerId)) continue;
			const config = configured.get(providerId);
			const scope = new Set([providerId]);
			let read: () => Promise<void>;
			if (config) {
				if (this.#configuredListName(config)?.named === undefined) continue;
				read = () => this.#refreshRuntimeDiscoveries("offline", scope);
			} else {
				if (!this.rosterPlan(providerId).some(source => source.kind === "credential")) continue;
				read = () => this.#hydrateCredentialScopedModelCaches(scope);
			}
			const generation = this.#endpointGenerations.get(providerId) ?? 0;
			void resolveConfigValue(keyConfig)
				.then(value => {
					if (value === undefined || this.#disposed) return;
					if (this.#customProviderApiKeys.get(providerId) !== keyConfig) return;
					if ((this.#endpointGenerations.get(providerId) ?? 0) !== generation) return;
					return read();
				})
				.catch(error => {
					const detail = { provider: providerId, error: String(error) };
					logger.debug("configured command key preparation failed", detail);
				});
		}
	}

	/** Whether `providerId`'s key in force is a configured `!command` that has printed nothing yet this session. */
	#commandKeyPending(providerId: string): boolean {
		const keyConfig = this.#customProviderApiKeys.get(providerId);
		return (
			isCommandConfigValue(keyConfig) &&
			resolveConfigValueCached(keyConfig) === undefined &&
			this.authStorage.keys.source(providerId)?.kind === "config"
		);
	}

	/**
	 * Swap each loaded provider override that reads the same as the previous
	 * load's for that object: rows built under an override are memoized on its
	 * identity, and a reload that left the entry alone must not rebuild them.
	 */
	#internProviderOverrides(overrides: Map<string, ProviderOverride>): Map<string, ProviderOverride> {
		for (const [provider, override] of overrides) {
			const previous = this.#loadedProviderOverrides.get(provider);
			if (previous !== undefined && Bun.deepEquals(previous, override, true)) overrides.set(provider, previous);
		}
		this.#loadedProviderOverrides = new Map(overrides);
		return overrides;
	}

	/**
	 * Register LiteLLM budget usage for `litellm` and every `discovery.type: litellm`
	 * provider not in `disabledProviders`. A mirror's owner already did this.
	 */
	#syncLiteLLMUsage(): void {
		if (this.#owner) return;
		const disabled = getDisabledProviderIdsFromSettings(this.#settings);
		const providers = new Map<string, UsageProvider>();
		for (const provider of [
			"litellm",
			...this.#discoverableProviders.filter(c => c.discovery.type === "litellm").map(c => c.provider),
		]) {
			if (!disabled.has(provider)) providers.set(provider, litellmUsageProvider);
		}
		this.authStorage.usage.replaceConfiguredProviders(providers);
	}

	/** Discard the composed catalog and its lookup memos; the next reader recomposes from the loaded inputs. */
	#dropComposedCatalog(): void {
		this.#mirrorFullSnapshotPending = false;
		this.#knownProviderNames = undefined;
		this.#staticProjection = undefined;
		this.#models = [];
		this.#unprojectedModels = [];
		this.#baseModels = [];
		this.#hasFullSnapshot = false;
		this.#internedStaticModels.clear();
		this.#providerLookupSnapshots.clear();
	}

	#resetStaticComposition(): void {
		this.#startupCatalog = undefined;
		this.#dropComposedCatalog();
		this.#cachedStandardModelsByProvider.clear();
		this.#pendingStandardCacheProviders.clear();
		this.#cachedAuthoritativeProviders.clear();
		this.#replacedCacheProviders.clear();
		this.#runtimeDiscoveredModels = [];
		this.#runtimeAuthoritativeProviders.clear();
		this.#commandConfigsByProvider.clear();
		this.#startupCacheResetEpoch++;
	}

	#knownStaticProviders(): readonly string[] {
		if (this.#knownProviderNames) return this.#knownProviderNames;
		const providers = new Set<string>(getBundledProviders());
		for (const provider of this.#pendingStandardCacheProviders) providers.add(provider);
		for (const provider of this.#cachedStandardModelsByProvider.keys()) providers.add(provider);
		for (const model of this.#cachedDiscoverableModels) providers.add(model.provider);
		for (const model of this.#runtimeDiscoveredModels) providers.add(model.provider);
		for (const model of this.#customModelOverlays) providers.add(model.provider);
		for (const model of this.#runtimeModelOverlays) providers.add(model.provider);
		this.#knownProviderNames = [...providers];
		return this.#knownProviderNames;
	}

	#internStaticModels(models: Model<Api>[]): Model<Api>[] {
		return models.map(model => {
			const key = `${model.provider}\u0000${model.id}`;
			const interned = this.#internedStaticModels.get(key);
			if (interned) return interned;
			this.#internedStaticModels.set(key, model);
			return model;
		});
	}

	#invalidateProviderModelCache(providerName: string): void {
		this.#knownProviderNames = undefined;
		if (this.#staticProjection?.providers?.has(providerName) !== false) this.#staticProjection = undefined;
		const prefix = `${providerName}\u0000`;
		for (const key of this.#internedStaticModels.keys()) {
			if (key.startsWith(prefix)) {
				this.#internedStaticModels.delete(key);
			}
		}
		this.#providerLookupSnapshots.delete(providerName);
	}

	/** A modifier runs only for a provider holding OAuth credentials; without one it cannot touch the catalog. */
	#modelModifierCanApply(): boolean {
		for (const providerName of this.#runtimeModelModifiers.keys()) {
			if (this.authStorage.credentials.getOAuth(providerName)) return true;
		}
		return false;
	}

	/**
	 * Whether a modifier's live OAuth credential is another than the one it last ran with
	 * ({@link #modifierCredentials}). A credential object the store rebuilt with the same contents counts as the same
	 * one.
	 */
	#modifierCredentialChanged(): boolean {
		for (const providerName of this.#runtimeModelModifiers.keys()) {
			const live = this.authStorage.credentials.getOAuth(providerName);
			const seen = this.#modifierCredentials.get(providerName);
			if (live === seen) continue;
			if (live === undefined || seen === undefined || JSON.stringify(live) !== JSON.stringify(seen)) return true;
			this.#modifierCredentials.set(providerName, live);
		}
		return false;
	}

	/**
	 * Re-apply the credential-aware projections registered by extension providers.
	 *
	 * Runtime overlays hold the pre-projection definitions, so the registry keeps
	 * those definitions separate from `#models` and reruns the ordered hooks after
	 * every catalog rebuild. Otherwise an offline refresh silently restores the
	 * provider's placeholder catalog.
	 *
	 * A throwing hook falls back to the catalog produced by earlier hooks instead
	 * of failing the whole composition; one bad extension must not empty the
	 * registry. The failure is logged (deduped per provider) so it is not silent.
	 * Each hook receives a deep clone because the public contract permits
	 * mutation of both the array and its model records before returning, and the
	 * rows it returns for its own provider are re-materialized through
	 * `buildModel` so the registry keeps its "every model is built" invariant.
	 */
	#applyRuntimeModelModifiers(models: Model<Api>[]): Model<Api>[] {
		if (this.#runtimeModelModifiers.size === 0) return models;
		let projected = models;
		this.#modifierCredentials = new Map();
		for (const [providerName, modifyModels] of this.#runtimeModelModifiers) {
			const credential = this.authStorage.credentials.getOAuth(providerName);
			this.#modifierCredentials.set(providerName, credential);
			if (!credential) continue;
			try {
				// Clone mutable catalog data, retaining resolver functions as opaque
				// capabilities. Hooks can then rename models without losing their
				// request-time credentials or resolving them during catalog reads.
				const snapshot: Model<Api>[] = structuredClone(
					projected.map(({ resolveHeaders: _resolveHeaders, ...model }) => model),
				);
				for (let index = 0; index < snapshot.length; index++) {
					if (projected[index].resolveHeaders) snapshot[index].resolveHeaders = projected[index].resolveHeaders;
				}
				// A hook owns its provider's rows and may synthesize them outright
				// (a credential-scoped catalog replacing the registered bootstrap)
				// or respell the ones it was handed. Extensions author `ModelSpec`s
				// — `identity`, `compat`, `thinking` and the rest of the resolved
				// surface are `Omit`ted from that type and only `buildModel`
				// produces them — so those rows are rebuilt rather than trusted:
				// otherwise the registry serves half-built models whose first
				// reader crashes, or an identity left over from a different id.
				// Rows of other providers pass through untouched; rebuilding a
				// full catalog on every projection costs more than it can fix.
				projected = modifyModels(snapshot, credential).map(model => {
					const withHeaders =
						model.resolveHeaders && model.headers
							? {
									...model,
									headers: undefined,
									resolveHeaders: createConfigHeaderResolver([model.resolveHeaders, model.headers]),
								}
							: model;
					if (withHeaders.provider !== providerName) return withHeaders as Model<Api>;
					// `identity` exists only on built rows. Without it the hook
					// authored a spec, where `compat` already is the sparse
					// override `toModelSpec` would drop while reading the absent
					// `compatConfig`; built rows keep resolving from that field
					// instead of feeding the resolved view back in as an override.
					return buildModel(
						withHeaders.identity === undefined
							? (withHeaders as ModelSpec<Api>)
							: toModelSpec(withHeaders as Model<Api>),
					);
				});
			} catch (error) {
				this.#warnModelModifierFailure(providerName, error instanceof Error ? error.message : String(error));
			}
		}
		return projected;
	}

	/**
	 * Dedup key is separate from `#lastDiscoveryWarnings` so a repeated modifier
	 * failure cannot mask a subsequent discovery failure for the same provider.
	 */
	#warnModelModifierFailure(provider: string, error: string): void {
		if (this.#lastModelModifierWarnings.get(provider) === error) return;
		this.#lastModelModifierWarnings.set(provider, error);
		logger.warn("extension model projection failed; serving unprojected catalog", { provider, error });
	}

	/** Built-in and cached models, before runtime discoveries and every projection. */
	#composeCachedBaseModels(providerFilter?: ReadonlySet<string>): Model<Api>[] {
		const startup = providerFilter ? undefined : this.#startupCatalog;
		const standard =
			(startup && this.#startupStandardBase(startup, false)) ?? this.#composeStandardBase(providerFilter);
		return this.#mergeResolvedModels(standard, selectProviderModels(this.#cachedDiscoverableModels, providerFilter));
	}

	#composeStandardBase(providerFilter?: ReadonlySet<string>): Model<Api>[] {
		const cachedStandardModels = this.#getCachedStandardModels(providerFilter);
		let bundled = this.#applyHardcodedModelPolicies(this.#loadBuiltInModels(this.#providerOverrides, providerFilter));
		if (this.#cachedAuthoritativeProviders.size > 0) {
			bundled = dropProviderModels(
				bundled,
				this.#dropsUnlistedChatRows(this.#cachedAuthoritativeProviders),
				"roster",
			);
		}
		return this.#mergeResolvedModels(bundled, cachedStandardModels);
	}

	/**
	 * Keep lazy, provider-only lookups cheap. The constructor reads the descriptor;
	 * the first full reader validates it and consumes the blob. All later runtime
	 * projections/refreshes use the ordinary layers, not a saved final getAll().
	 */
	#startupStandardBase(startup: StartupCatalog, hitOnly: boolean): Model<Api>[] | undefined {
		try {
			if (hasRuntimeProviderRules() || this.#runtimeRegistrations.length) return undefined;
			// A configured entry whose keyed list waits for its key names a list nobody can name yet: a stored catalog
			// read or written now would be keyed as if the entry had no list.
			if (
				this.#discoverableProviders.some(config => {
					const list = this.#configuredListName(config);
					return list?.named !== undefined && listNameNow(list) === undefined;
				})
			) {
				return undefined;
			}
			using _connection = retainModelCacheConnection(this.#cacheDbPath);
			const namespaces = startup.providers.map(provider => this.#resolveStartupModelCacheProviderId(provider));
			const now = Date.now();
			const sources = staticCatalogSources(
				namespaces
					.filter(namespace => namespace !== undefined)
					.concat(
						this.#discoverableProviders.flatMap(config => this.#configuredDiscoveryCacheProviderId(config) ?? []),
					),
				STANDARD_MODEL_CACHE_TTL_MS,
				now,
				this.#cacheDbPath,
			);
			if (!sources) return undefined;
			const policyInputs = this.#staticPolicyKey();
			const disabled = getDisabledProviderIdsFromSettings(this.#settings);
			const auth = startup.providers.map((provider, index) =>
				this.#startupDiscoveryHasKey(
					provider,
					namespaces[index] !== undefined && sources.members.has(namespaces[index]),
					disabled,
				),
			);
			const inputs = [
				"base-v1",
				sources.identity,
				`bundle-${getBundledCatalogHash()}`,
				`config-${startup.configHash}`,
				`settings-${Bun.hash(policyInputs).toString(36)}`,
				`providers-${Bun.hash(JSON.stringify([startup.providers, auth])).toString(36)}`,
			].join("/");
			const observedMatch = () => {
				if (
					this.#startupCatalog !== startup ||
					(startup.policyInputs !== undefined && startup.policyInputs !== policyInputs)
				)
					return false;
				for (let index = 0; index < namespaces.length; index++) {
					const observed = startup.observed.get(startup.providers[index]);
					if (observed === undefined) continue;
					// A provider read under a list it no longer names (it keeps none now, or waits for its key) moved.
					const namespace = namespaces[index];
					if (namespace === undefined) return false;
					if (observed !== `${namespace}:${sources.members.get(namespace)}:${auth[index]}`) return false;
				}
				return true;
			};
			const descriptor = startup.descriptor;
			if (
				descriptor?.inputs === inputs &&
				descriptor.created_at <= now &&
				now < descriptor.expires_at &&
				observedMatch()
			) {
				const payload = readComposedCatalog(inputs, now, this.#cacheDbPath);
				if (payload) {
					const stored = decodeStaticBase(payload);
					if (stored)
						return this.#restoreStandardBase(
							stored,
							startup.providers,
							namespaces,
							sources.updatedAt,
							observedMatch,
						);
				}
			}
			if (hitOnly) return undefined;
			const rows = this.#composeStandardBase();
			// Scoped readers may have observed older payloads. Never publish a mixed
			// snapshot as if it came from the metadata we just read.
			if (observedMatch()) this.#storeStandardBase(rows, startup, inputs);
			return rows;
		} finally {
			if (!hitOnly) this.#startupCatalog = undefined;
		}
	}

	#staticPolicyKey(): string {
		const { extendedContext, compactionPoints } = this.#hardcodedPolicyInputs();
		return JSON.stringify([
			extendedContext,
			compactionPoints,
			[...getDisabledProviderIdsFromSettings(this.#settings)].sort(),
		]);
	}

	#storeStandardBase(rows: Model<Api>[], startup: StartupCatalog, inputs: string): void {
		// Never serialize transport-bearing/configured providers. An arbitrary header,
		// request metadata field or custom base URL can contain credentials.
		const live = new Set([...this.#providerOverrides.keys(), ...this.#modelOverrides.keys()]);
		let expires = startup.nextPriceChange;
		const inspect = (row: Model<Api>) => {
			if (row.headers || row.resolveHeaders) live.add(row.provider);
			expires = Math.min(expires, nextBuildPriceChange(row.cost, startup.startedAt));
		};
		for (const row of rows) inspect(row);
		for (const models of this.#cachedStandardModelsByProvider.values()) for (const row of models) inspect(row);
		if (expires <= Date.now()) return;
		const cache = [...this.#cachedStandardModelsByProvider].filter(([provider]) => !live.has(provider));
		const tiers = new Map<Model<Api>, ContextWindowTiers>();
		const recordTiers = (model: Model<Api>) => {
			const pair = this.#policyWindowTiers.get(model);
			if (pair) tiers.set(model, pair);
		};
		for (const [, models] of cache) for (const model of models) recordTiers(model);
		const stored: StoredStaticBase = {
			cache,
			rows: rows.map(model => {
				if (live.has(model.provider)) return model.provider;
				recordTiers(model);
				return model;
			}),
			tiers: [...tiers],
			authoritative: [...this.#cachedAuthoritativeProviders].filter(provider => !live.has(provider)),
			states: startup.providers.flatMap(provider => {
				const state = this.#providerDiscoveryStates.get(provider);
				return !live.has(provider) && state ? [state] : [];
			}),
		};
		try {
			writeComposedCatalog(
				inputs,
				startup.startedAt,
				expires,
				serialize(stored, { binaryType: "nodebuffer" }),
				this.#cacheDbPath,
			);
		} catch {
			// A model supplied by an embedder may not be structured-cloneable.
		}
	}

	#restoreStandardBase(
		stored: StoredStaticBase,
		providers: string[],
		namespaces: readonly (string | undefined)[],
		updatedAt: Map<string, number>,
		observedMatch: () => boolean,
	): Model<Api>[] {
		const live = new Set([...this.#providerOverrides.keys(), ...this.#modelOverrides.keys()]);
		for (const row of stored.rows) if (typeof row === "string") live.add(row);
		const byProvider = new Map<string, Model<Api>[]>();
		for (const model of this.#composeStandardBase(live)) {
			const group = byProvider.get(model.provider);
			if (group) group.push(model);
			else byProvider.set(model.provider, [model]);
		}
		if (!observedMatch()) return this.#composeStandardBase();
		const offsets = new Map<string, number>();
		const base: Model<Api>[] = [];
		for (const row of stored.rows) {
			if (typeof row !== "string") {
				base.push(row);
				continue;
			}
			const offset = offsets.get(row) ?? 0;
			const model = byProvider.get(row)?.[offset];
			if (!model) return this.#composeStandardBase();
			base.push(model);
			offsets.set(row, offset + 1);
		}
		for (const [provider, group] of byProvider) {
			if (group.length !== offsets.get(provider)) return this.#composeStandardBase();
		}
		this.#knownProviderNames = undefined;
		for (const [provider, models] of stored.cache) this.#cachedStandardModelsByProvider.set(provider, models);
		for (const provider of providers) this.#pendingStandardCacheProviders.delete(provider);
		for (const provider of stored.authoritative) this.#cachedAuthoritativeProviders.add(provider);
		for (const [model, tiers] of stored.tiers) this.#policyWindowTiers.set(model, tiers);
		for (const state of stored.states) {
			if (state.fetchedAt !== undefined) {
				const namespace = namespaces[providers.indexOf(state.provider)];
				state.fetchedAt = namespace === undefined ? undefined : updatedAt.get(namespace);
			}
			this.#setDiscoveryState(state);
		}
		return base;
	}

	/** The `#baseModels` stage: cached base models plus runtime discoveries. */
	#composeBaseModels(providerFilter?: ReadonlySet<string>, prewarmedStandard?: Model<Api>[]): Model<Api>[] {
		let resolvedDefaults = prewarmedStandard
			? this.#mergeResolvedModels(prewarmedStandard, this.#cachedDiscoverableModels)
			: this.#composeCachedBaseModels(providerFilter);
		if (this.#runtimeAuthoritativeProviders.size > 0) {
			resolvedDefaults = dropProviderModels(
				resolvedDefaults,
				this.#dropsUnlistedChatRows(this.#runtimeAuthoritativeProviders),
				"roster",
			);
		}
		return this.#mergeResolvedModels(
			resolvedDefaults,
			selectProviderModels(this.#runtimeDiscoveredModels, providerFilter),
		);
	}

	/**
	 * Entries a discovered model inherits headers and transport from: cached
	 * base models with custom overlays, without earlier discoveries or override
	 * projections. Referencing a projected or previously discovered row would
	 * nest its header resolver one level deeper on every refresh.
	 */
	#composeDiscoveryReferencePools(providerFilter: ReadonlySet<string>): Map<string, Model<Api>[]> {
		const rows = this.#mergeCustomModels(
			this.#mergeCustomModels(
				this.#composeCachedBaseModels(providerFilter),
				selectProviderModels(this.#customModelOverlays, providerFilter),
			),
			selectProviderModels(this.#runtimeModelOverlays, providerFilter),
		);
		return groupModelCandidates(rows, "provider");
	}

	/** Applies custom overlays and every override projection to a `#baseModels` stage. */
	#projectBaseModels(baseModels: Model<Api>[], providerFilter?: ReadonlySet<string>): Model<Api>[] {
		const withConfigModels = this.#mergeCustomModels(
			baseModels,
			selectProviderModels(this.#customModelOverlays, providerFilter),
		);
		const combined = this.#mergeCustomModels(
			withConfigModels,
			selectProviderModels(this.#runtimeModelOverlays, providerFilter),
		);
		const withModelOverrides = this.#applyModelOverrides(collapseBuiltVariants(combined), this.#modelOverrides);
		const withProviderBedrock = this.#applyProviderBedrockOverrides(withModelOverrides);
		return this.#applyDiscoveryPolicies(this.#applyRuntimeProviderOverrides(withProviderBedrock));
	}

	#staticProjectionFor(providers: Set<string> | undefined): Model<Api>[] {
		// Singleton lookups have their own provider snapshots. Don't evict the hot
		// multi-provider projection just because find() visited another provider.
		if (providers && providers.size <= 1) {
			return this.#projectBaseModels(this.#composeBaseModels(providers), providers);
		}
		const now = Date.now();
		const rulesRevision = cascadeRulesRevision();
		const policyKey = this.#staticPolicyKey();
		const snapshot = this.#staticProjection;
		if (
			snapshot &&
			now < snapshot.validUntil &&
			policyKey === snapshot.policyKey &&
			rulesRevision === snapshot.rulesRevision &&
			collapsedVariantAliasRevision() === snapshot.aliasRevision &&
			(snapshot.providers === providers ||
				(providers && snapshot.providers && sameMembers(providers, snapshot.providers)))
		) {
			return snapshot.models;
		}
		const base = this.#composeBaseModels(providers);
		const models = this.#projectBaseModels(base, providers);
		let validUntil = Number.POSITIVE_INFINITY;
		for (const row of base) validUntil = Math.min(validUntil, nextBuildPriceChange(row.cost, now));
		for (const row of models) validUntil = Math.min(validUntil, nextBuildPriceChange(row.cost, now));
		// A collapsed overlay may carry a dated price that the surviving row does
		// not. Different prices can make the pair ineligible for collapse.
		for (const overlays of [this.#customModelOverlays, this.#runtimeModelOverlays]) {
			for (const overlay of overlays) {
				if (overlay.cost?.timeBased?.effectiveRates && (!providers || providers.has(overlay.provider))) {
					validUntil = Math.min(validUntil, nextBuildPriceChange(overlay.cost, now));
				}
			}
		}
		this.#staticProjection = {
			providers,
			models,
			policyKey,
			rulesRevision,
			aliasRevision: collapsedVariantAliasRevision(),
			validUntil,
		};
		return models;
	}

	#composeStaticModels(providerFilter: Set<string>): Model<Api>[] {
		// A modifier is a whole-catalog transform. Build and project the full catalog
		// before narrowing a lazy lookup, matching getAll() followed by filtering.
		const projectFullCatalog = this.#modelModifierCanApply();
		// Finalization reads learned thinking capabilities and Vertex environment,
		// and extension hooks can read live credentials. Cache only their static input.
		const unprojected = this.#staticProjectionFor(projectFullCatalog ? undefined : providerFilter);
		const projected = this.#finalizeModels(this.#applyRuntimeModelModifiers(unprojected));
		const selected = projectFullCatalog ? projected.filter(model => providerFilter.has(model.provider)) : projected;
		return this.#internStaticModels(selected);
	}

	#ensureFullSnapshot(prewarmedStandard?: Model<Api>[]): Model<Api>[] {
		this.#followCompositionInputs();
		this.#mirrorFullSnapshotPending = false;
		if (!this.#hasFullSnapshot) {
			this.#baseModels = this.#composeBaseModels(undefined, prewarmedStandard);
			this.#unprojectedModels = this.#projectBaseModels(this.#baseModels);
			this.#models = this.#internStaticModels(
				this.#finalizeModels(this.#applyRuntimeModelModifiers(this.#unprojectedModels)),
			);
			this.#hasFullSnapshot = true;
			this.#staticProjection = undefined;
			this.#providerLookupSnapshots.clear();
		}
		return this.#models;
	}

	/** Load built-in models, applying provider-level overrides only.
	 *  Per-model overrides are applied later by #applyModelOverrides. */
	#loadBuiltInModels(overrides: Map<string, ProviderOverride>, providerFilter?: ReadonlySet<string>): Model<Api>[] {
		const now = Date.now();
		return getBundledProviders().flatMap(provider => {
			if (providerFilter && !providerFilter.has(provider)) return [];
			const models = getBundledModels(provider as Parameters<typeof getBundledModels>[0]) as Model<Api>[];
			const providerOverride = overrides.get(provider);
			if (!providerOverride) return models;
			return models.map(model => this.#overriddenBuiltInModel(model, providerOverride, now));
		});
	}

	/** `model`, a bundled row, rebuilt under its provider's models.yml override; memoized on the row. */
	#overriddenBuiltInModel(model: Model<Api>, providerOverride: ProviderOverride, now: number): Model<Api> {
		const ruleRevision = cascadeRulesRevision();
		const memo = (model as TaggedModel)[kProviderOverrideBuild];
		if (memo && memo.override === providerOverride && memo.ruleRevision === ruleRevision && now < memo.validUntil) {
			return memo.built;
		}
		// Measured before the build: a card falling due mid-build expires the memo at once.
		const validUntil = nextBuildPriceChange(model.cost, now);
		const spec = toModelSpec(model);
		this.#setProviderTransportOverride(spec, providerOverride);
		spec.compat = mergeCompat(spec.compat, providerOverride.compat);
		const built = buildModel(spec);
		tagModel(model, kProviderOverrideBuild, { override: providerOverride, built, ruleRevision, validUntil });
		return built;
	}

	#mergeResolvedModels(baseModels: Model<Api>[], replacementModels: Model<Api>[]): Model<Api>[] {
		return mergeByModelKey(baseModels, replacementModels, (existing, replacementModel) => {
			if (!existing) return replacementModel;
			const contextWindow = replacementModel.contextWindow ?? existing.contextWindow;
			const maxTokens = replacementModel.maxTokens ?? existing.maxTokens;
			const omitMaxOutputTokens = replacementModel.omitMaxOutputTokens ?? existing.omitMaxOutputTokens;
			const supportsTools = replacementModel.supportsTools ?? existing.supportsTools;
			if (
				contextWindow === replacementModel.contextWindow &&
				maxTokens === replacementModel.maxTokens &&
				omitMaxOutputTokens === replacementModel.omitMaxOutputTokens &&
				supportsTools === replacementModel.supportsTools
			) {
				return replacementModel;
			}
			// Same pair, same row: a recomposition hands it on unchanged.
			const memo = (replacementModel as TaggedModel)[kCapacityMerge];
			if (memo?.existing === existing) return memo.merged;
			const merged: Model<Api> = {
				...replacementModel,
				contextWindow,
				maxTokens,
				omitMaxOutputTokens,
				...(supportsTools !== undefined ? { supportsTools } : {}),
			};
			return tagModel(replacementModel, kCapacityMerge, { existing, merged }).merged;
		});
	}

	/** Merge custom models with built-in, replacing by provider+id match */
	#mergeCustomModels(builtInModels: Model<Api>[], customModels: CustomModelOverlay[]): Model<Api>[] {
		return mergeByModelKey(builtInModels, customModels, (existingModel, customModel) => {
			// Same-id custom definitions replace bundled transport behavior, so the
			// patch is applied with the `replace` transport policy.
			const model = existingModel
				? applyModelPatch(
						{
							...existingModel,
							id: customModel.id,
							provider: customModel.provider,
							providerType: customModel.providerType ?? existingModel.providerType,
							api: customModel.api,
							baseUrl: customModel.baseUrl,
						},
						customModel,
						"replace",
					)
				: finalizeCustomModel(customModel, { useDefaults: true });
			const override = this.#providerOverrides.get(model.provider);
			// Custom composition already resolved headers and metadata. Reapply only
			// the provider transport and its gateway URL, without rebuilding the model.
			if (override?.transport) {
				this.#setProviderTransportOverride(model, { baseUrl: override.baseUrl, transport: override.transport });
			}
			// An overlay that authors no window keeps the bundled row's window, so it
			// keeps that row's policy tiers too; one that authors a window owns its own.
			const inheritedTiers =
				existingModel && customModel.contextWindow === undefined && customModel.maxContextWindow === undefined
					? this.#policyWindowTiers.get(existingModel)
					: undefined;
			if (inheritedTiers) this.#policyWindowTiers.set(model, inheritedTiers);
			return model;
		});
	}

	#descriptorBaseUrl(providerId: string): string | undefined {
		return (
			this.#runtimeProviderOverrides.get(providerId)?.baseUrl ??
			this.#providerOverrides.get(providerId)?.baseUrl ??
			(this.#hasFullSnapshot ? this.getProviderBaseUrl(providerId) : undefined)
		);
	}

	/**
	 * The APIs whose requests `provider`'s configured URL moves, as `resolveProviderBaseUrl`
	 * applies it; undefined when it moves every API. A runtime registration's URL and the
	 * `pi-native` transport move every API; a models.yml `api` scope moves only its own.
	 */
	#endpointApis(provider: string, override: ProviderOverride | undefined): readonly Api[] | undefined {
		if (this.#runtimeProviderOverrides.get(provider)?.baseUrl !== undefined) return undefined;
		return override?.transport === "pi-native" ? undefined : override?.baseUrlApis;
	}

	/**
	 * The authored seeds `providerId`'s current scope leaves at their vendor root while its
	 * configured URL moves other APIs to another endpoint (`vendorSeedIds`). A scope change alone
	 * does not change the cache key, so a row cached while that API went to the endpoint still
	 * holds the endpoint's root: the bundled vendor row wins over it until a list lands.
	 */
	#vendorRootSeedIds(providerId: string): ReadonlySet<string> | undefined {
		const providerOverride = this.#providerOverrides.get(providerId);
		return vendorSeedIds(
			providerId,
			this.#runtimeProviderOverrides.get(providerId)?.baseUrl ?? providerOverride?.baseUrl,
			this.#endpointApis(providerId, providerOverride),
		);
	}

	/**
	 * Whether `providerId`'s stored list is named by its resolved key, so that only its model manager
	 * can load it. At a redirected endpoint the name holds the configured key reference instead. GitLab Duo's
	 * manager names its list by the key with the namespace or project and the working directory in force, which
	 * only the manager's own locator tells.
	 */
	#listNamedByCredential(providerId: string): boolean {
		return (
			(isCredentialScopedModelCacheProvider(providerId) || providerId === "gitlab-duo-agent") &&
			!this.#takesRosterFromEndpoint(providerId)
		);
	}

	/**
	 * Credential-less cache namespace; undefined where the source a read takes keeps no stored list (`unstored`) or its
	 * keyed name waits for its key (`pending`, {@link ListName}). Wrong where {@link #listNamedByCredential} holds.
	 */
	#resolveStartupModelCacheProviderId(providerId: string): string | undefined {
		// The list of the source a read takes (`#storedRosterSource`); at the provider's own address the vendor's
		// namespace there, whose address comes from the composed rows and so names no input of the plan.
		const stored = this.#storedRosterSource(providerId);
		if (stored?.unstored) return undefined;
		if (stored?.keyed) {
			const list = this.#storedKeyedList(providerId);
			return list && listNameNow(list);
		}
		return (
			stored?.list ??
			resolveModelCacheProviderId(providerId, {
				baseUrl: this.#hasFullSnapshot ? this.getProviderBaseUrl(providerId) : undefined,
			})
		);
	}

	/**
	 * Where the built-in manager keeps `providerId`'s stored list at its configured address, if one is configured.
	 * The rules decide whether that address is the vendor's, which scopes the namespace. A mirror in another thread
	 * has its own copy of the rules, so it takes the namespace its owner published (`#ownerRosters`).
	 */
	#configuredCacheList(providerId: string): ListName | undefined {
		const baseUrl =
			this.#runtimeProviderOverrides.get(providerId)?.baseUrl ?? this.#providerOverrides.get(providerId)?.baseUrl;
		if (baseUrl === undefined) return undefined;
		// A published keyed identity stores nothing: the mirror reads none under it; its owner's slices give the rows.
		const published = publishedBuiltIn(this.#ownerRosters?.get(providerId))?.list;
		if (published !== undefined) return { identity: published };
		const namespace = resolveModelCacheProviderId(providerId, { baseUrl });
		return this.#takesRosterFromEndpoint(providerId)
			? this.#endpointListName(providerId, namespace)
			: { identity: namespace };
	}

	/**
	 * Whether `providerId` is a built-in provider configured at an endpoint that
	 * is not its vendor's. That endpoint's model list, once it answers, is the
	 * provider's roster: the endpoint serves what it lists, whatever the vendor's
	 * catalog holds. At the vendor's endpoint, or before the endpoint has ever
	 * answered, the catalog stays as before.
	 */
	#takesRosterFromEndpoint(providerId: string): boolean {
		return this.#atRedirectedEndpoint(providerId) && !this.#runtimeModelManagers.has(providerId);
	}

	/**
	 * Whether `providerId` is a built-in provider configured at an endpoint that
	 * is not its vendor's, whoever supplies its model list. A pi-native gateway, a
	 * `discovery:` entry and a provider whose own discovery is authoritative
	 * (TypeSafe; {@link ENDPOINT_ROSTER_PROVIDER_IDS}) never count.
	 */
	#atRedirectedEndpoint(providerId: string): boolean {
		if (ENDPOINT_ROSTER_PROVIDER_IDS[providerId] !== true) return false;
		const runtime = this.#runtimeProviderOverrides.get(providerId);
		const config = this.#providerOverrides.get(providerId);
		const baseUrl = runtime?.baseUrl ?? config?.baseUrl;
		// A pi-native gateway and a `discovery:` entry have their own roster rules.
		if (!baseUrl || (runtime?.transport ?? config?.transport) === "pi-native") return false;
		if (this.#discoverableProviders.some(discovery => discovery.provider === providerId)) return false;
		// What the rules make of the endpoint, as the owner in another thread read them (`#ownerRosters`).
		const roster = publishedBuiltIn(this.#ownerRosters?.get(providerId))?.kind;
		if (roster === "vendor") return false;
		if (roster === "endpoint") return true;
		return isVendorEndpoint(providerId, baseUrl) === false;
	}

	/**
	 * The route decisions of `providerId`'s configured address ({@link RouteDecisions}); no configured address is the
	 * vendor's own endpoint and a catalog host. A mirror in another thread takes the ones its owner published
	 * (`#ownerRosters`), as it takes the owner's roster kinds; one in the owner's thread takes them itself.
	 */
	#routeDecisions(providerId: string): RouteDecisions {
		const published = this.#ownerRosters?.get(providerId)?.[0];
		if (published) return { vendorEndpoint: published.vendorEndpoint, catalogHost: published.catalogHost };
		const baseUrl =
			this.#runtimeProviderOverrides.get(providerId)?.baseUrl ?? this.#providerOverrides.get(providerId)?.baseUrl;
		if (baseUrl === undefined) return { vendorEndpoint: true, catalogHost: true };
		return {
			vendorEndpoint: isVendorEndpoint(providerId, baseUrl) === true,
			catalogHost: isProviderCatalogEndpointUrl(providerId, baseUrl),
		};
	}

	/**
	 * Cache namespace of a provider that takes its roster from its endpoint, or undefined when it keeps no stored list
	 * (decision D1(b), {@link #referenceListScope}). Its discovery is authoritative, so a fresh roster answers for the
	 * whole cache lifetime without a new request; the namespace therefore follows the endpoint, the literal headers
	 * configured for it and the key part D1 allows, never the configured key's reference text. `endpoint-v4`: the
	 * reference class, whose `endpoint-v3` lists (named by that text) a successful write retires
	 * ({@link #endpointSupersedes}).
	 */
	#endpointListName(providerId: string, namespace: string): ListName | undefined {
		// A Google row's root follows the scope (`fetchGeminiModels`' `apis`), so a scope change reads none
		// of the rows an earlier scope stored.
		const apis =
			providerId === "google" ? this.#endpointApis(providerId, this.#providerOverrides.get(providerId)) : undefined;
		const baseUrl = this.#endpointBaseUrl(providerId);
		return this.#referenceListName(
			providerId,
			namespace,
			"endpoint-v4",
			{ route: baseUrl, apis: apis === undefined ? undefined : [...apis] },
			this.#configuredApiKey(providerId),
			this.#endpointListHeaders(providerId, endpointAddress(baseUrl)),
		);
	}

	/** The address `providerId` is configured at, a registration's first. */
	#endpointBaseUrl(providerId: string): string {
		return (
			this.#runtimeProviderOverrides.get(providerId)?.baseUrl ??
			this.#providerOverrides.get(providerId)?.baseUrl ??
			""
		);
	}

	/** The exact `endpoint-v3` list the earlier builder named for `providerId`'s endpoint (`supersedes`). */
	#endpointSupersedes(providerId: string): string[] {
		const baseUrl = this.#endpointBaseUrl(providerId);
		const apis =
			providerId === "google" ? this.#endpointApis(providerId, this.#providerOverrides.get(providerId)) : undefined;
		return legacyReferenceClassCacheProviderIds({
			kind: "endpoint",
			namespace: resolveModelCacheProviderId(providerId, { baseUrl }),
			baseUrl,
			configuredKey: this.#configuredApiKey(providerId),
			apis: apis === undefined ? undefined : [...apis],
			headers: this.#endpointListHeaders(providerId, endpointAddress(baseUrl)),
		});
	}

	/** The key `providerId` is configured with (a literal, env name or `!command`, never resolved). */
	#configuredApiKey(providerId: string): string {
		return (
			this.#runtimeProviderApiKeys.get(providerId)?.keyConfig ??
			this.#providerOverrides.get(providerId)?.apiKey ??
			""
		);
	}

	/**
	 * Decision D1 for a non-native listing of `providerId` that sends the key in force (`keyConfig` when the
	 * configured key is in force) to `route` with `headers`: the key part of its stored list's name, or undefined when
	 * it keeps none (`none`). A listing with a dynamic header keeps none. One that sends no key is named by its route
	 * and literal headers alone. A literal key that is the configured key in force keeps its literal scope. Any other
	 * key in force (an environment variable, a `!command`, a runtime or login key) borrows the provider's full-key
	 * scope of its value where the provider has one: the value completes the name (`keyed`, {@link ListName}), so a key
	 * whose value is not known yet is `pending`, not `none`. Without that helper the listing keeps none: no reference
	 * text, subject or login scope names a non-native list.
	 */
	#referenceListScope(
		providerId: string,
		keyConfig: string,
		headers: Readonly<Record<string, string>> | undefined,
	): StoredListScope | undefined {
		const headerScope = literalHeaderScope(headers);
		if (headerScope === undefined) return undefined;
		const source = this.authStorage.keys.source(providerId);
		if (this.#keylessProviders.has(providerId) || source === undefined) return { headerScope };
		if (source.kind === "config" && keyConfig !== "" && configValueKind(keyConfig) === "literal") {
			return { headerScope, pinnedLiteral: keyConfig };
		}
		return hasFullKeyCredentialScope(providerId) ? { headerScope, keyed: true } : undefined;
	}

	/**
	 * The name of a reference class's stored list (`tag` in `namespace`) for a listing of `providerId` that sends
	 * `keyConfig`'s key to `inputs.route` with `headers`, or undefined when it keeps none ({@link #referenceListScope}).
	 */
	#referenceListName(
		providerId: string,
		namespace: string,
		tag: ReferenceClassTag,
		inputs: Pick<ReferenceClassScope, "route" | "source" | "apis">,
		keyConfig: string,
		headers: Readonly<Record<string, string>> | undefined,
	): ListName | undefined {
		const scope = this.#referenceListScope(providerId, keyConfig, headers);
		if (scope === undefined) return undefined;
		const { keyed, ...fixed } = scope;
		const name = (credentialScope?: string) =>
			referenceClassCacheProviderId(namespace, tag, { ...inputs, ...fixed, credentialScope });
		if (!keyed) return { identity: name() };
		return {
			identity: name(KEYED_LIST_IDENTITY),
			named: value => {
				const credentialScope = fullKeyCredentialScope(providerId, value, inputs.route);
				return credentialScope === undefined ? undefined : name(credentialScope);
			},
			...this.#listKeyReaders(providerId, keyConfig),
		};
	}

	/**
	 * Decision D1 for a configured non-vendor entry's list: false for a listing that sends no key (named by its listing
	 * inputs alone), true for the key in force, of any kind, that a provider with a full-key helper sends (D1(a),
	 * {@link ListName}), and null for a key sent with no scope that proves it (D1(b), `none`: the entry reads and
	 * writes no stored list). A provider without a full-key helper has no such scope.
	 */
	#configuredListKeyed(providerId: string): boolean | null {
		if (this.#keylessProviders.has(providerId)) return false;
		if (this.authStorage.keys.source(providerId) === undefined) return false;
		return hasFullKeyCredentialScope(providerId) ? true : null;
	}

	/**
	 * A keyed list's readers of the key in force that a listing of `providerId` sends ({@link ListName}): a read that
	 * runs nothing knows a configured key's stored output (`keyConfig`, when the configured key is in force), and the
	 * write check compares it. Both read the kind in force when asked, so a runtime key set later is pending.
	 */
	#listKeyReaders(providerId: string, keyConfig: string): Pick<ListName, "keyNow" | "holds"> {
		const configured = () => keyConfig !== "" && this.authStorage.keys.source(providerId)?.kind === "config";
		return {
			keyNow: () => (configured() ? resolveConfigValueCached(keyConfig) : undefined),
			holds: sent => !configured() || resolveConfigValueCached(keyConfig) === sent,
		};
	}

	/**
	 * The value of the key in force that a listing of `providerId` sends, to name its keyed list: the configured key's
	 * value (`keyConfig`, running a `!command` with no stored output) when it is in force, else the key a peek gives.
	 */
	async #sentListKey(providerId: string, keyConfig: string): Promise<string | undefined> {
		const apiKey =
			keyConfig !== "" && this.authStorage.keys.source(providerId)?.kind === "config"
				? await resolveConfigValue(keyConfig)
				: await this.#peekApiKeyForProvider(providerId);
		return isAuthenticated(apiKey) ? apiKey : undefined;
	}

	/**
	 * The providers among `authoritative` whose unlisted bundled chat rows leave
	 * the catalog. A provider that takes its roster from its endpoint keeps them,
	 * so an exact selector that a person types or a saved session names still
	 * resolves and reaches that endpoint; `getAvailableForProviders` does not
	 * offer them.
	 */
	#dropsUnlistedChatRows(authoritative: ReadonlySet<string>): ReadonlySet<string> {
		let dropping: Set<string> | undefined;
		for (const providerId of authoritative) {
			if (!this.#takesRosterFromEndpoint(providerId)) continue;
			dropping ??= new Set(authoritative);
			dropping.delete(providerId);
		}
		return dropping ?? authoritative;
	}

	/**
	 * Ids offered by a provider that takes its roster from its endpoint, of every
	 * kind: the ids its endpoint listed in the discovery pass or fresh cache that
	 * made it authoritative, plus every model that models config or an extension
	 * declares for it. Undefined while no such answer stands, so the catalog is
	 * offered.
	 */
	#endpointRoster(providerId: string): ReadonlySet<string> | undefined {
		const listed = this.#runtimeAuthoritativeProviders.has(providerId)
			? this.#runtimeDiscoveredModels
			: this.#cachedAuthoritativeProviders.has(providerId)
				? this.#cachedStandardModelsByProvider.get(providerId)
				: undefined;
		if (!listed || this.#storedRosterSource(providerId)?.kind !== "endpoint") return undefined;
		const ids = new Set<string>();
		for (const rows of [listed, this.#customModelOverlays, this.#runtimeModelOverlays]) {
			for (const row of rows) if (row.provider === providerId) ids.add(row.id);
		}
		return ids;
	}

	/**
	 * Keeps the rows of `kind` that are offered, dropping rows of any kind that
	 * an endpoint roster does not hold: the endpoint's list is the authority for
	 * every kind it serves. A row of an API that an override scoped to other APIs
	 * (`baseUrlApis`) leaves at its own root is not sent there, so that list does
	 * not decide it. Undefined when it would keep every row. Build it after the
	 * composition it filters, which loads the cached rosters it reads.
	 */
	#createAvailabilityFilter(kind: ModelKind | "all"): ((model: Model<Api>) => boolean) | undefined {
		let found: Map<string, { roster: ReadonlySet<string>; apis: readonly Api[] | undefined }> | undefined;
		for (const overrides of [this.#providerOverrides, this.#runtimeProviderOverrides]) {
			for (const providerId of overrides.keys()) {
				const roster = this.#endpointRoster(providerId);
				if (!roster) continue;
				const apis = this.#endpointApis(providerId, this.#providerOverrides.get(providerId));
				(found ??= new Map()).set(providerId, { roster, apis });
			}
		}
		if (!found) return kind === "all" ? undefined : model => modelKind(model) === kind;
		const endpoints = found;
		return model => {
			if (kind !== "all" && modelKind(model) !== kind) return false;
			const endpoint = endpoints.get(model.provider);
			return (
				endpoint === undefined ||
				endpoint.roster.has(model.id) ||
				(endpoint.apis !== undefined && !endpoint.apis.includes(model.api))
			);
		};
	}

	/**
	 * Explicit discovery wins over extensions; inferred vendor discovery does not: it yields to an
	 * extension that supplies the provider's models, by its own `fetchDynamicModels` or as a list, and
	 * to a runtime registration that moves the provider to another address (`#vendorEntryMoved`). A
	 * registration that only sets the key keeps it: the entry then lists its own address with that key,
	 * as its model requests do.
	 */
	#activeConfiguredDiscoveries(): DiscoveryProviderConfig[] {
		return this.#discoverableProviders.filter(provider => {
			if (!provider.vendorProtocol) return true;
			return (
				!this.#vendorEntryMoved(provider) &&
				!this.#runtimeModelManagers.has(provider.provider) &&
				!this.#runtimeModelOverlays.some(overlay => overlay.provider === provider.provider)
			);
		});
	}

	/**
	 * Whether a runtime registration moved a vendor-protocol entry away from its models.yml address. Its
	 * list asks that address with the provider's current key, so after such a move it would send the
	 * registration's key to the old address.
	 */
	#vendorEntryMoved(provider: DiscoveryProviderConfig): boolean {
		const runtimeAddress = this.#runtimeProviderOverrides.get(provider.provider)?.baseUrl;
		return (
			provider.vendorProtocol !== undefined &&
			runtimeAddress !== undefined &&
			endpointAddress(runtimeAddress) !== endpointAddress(provider.baseUrl ?? "")
		);
	}

	/**
	 * Providers whose roster is their endpoint's list: built-in providers at
	 * another endpoint, and models.yml entries that name a vendor protocol and an
	 * address but no list (`vendorProtocol`). Only those discovery asks count: a
	 * disabled provider, or an entry that needs a key and has none, is never fetched,
	 * so counting it would keep every pass from moving the refresh deadline.
	 */
	#endpointRosterProviders(): string[] {
		const disabled = getDisabledProviderIdsFromSettings(this.#settings);
		const providers = new Set([...this.#providerOverrides.keys(), ...this.#runtimeProviderOverrides.keys()]);
		const rosters = [...providers].filter(
			providerId => !disabled.has(providerId) && this.#takesRosterFromEndpoint(providerId),
		);
		for (const discovery of this.#activeConfiguredDiscoveries()) {
			if (!discovery.vendorProtocol || disabled.has(discovery.provider)) continue;
			const keyed =
				this.#keylessProviders.has(discovery.provider) ||
				this.authStorage.keys.source(discovery.provider) !== undefined;
			if (keyed) rosters.push(discovery.provider);
		}
		return rosters;
	}

	/** Whether `provider` offers what its configured endpoint lists, which a running registry asks for again. */
	followsEndpointList(provider: string): boolean {
		return (
			this.#takesRosterFromEndpoint(provider) ||
			this.#activeConfiguredDiscoveries().some(entry => entry.vendorProtocol && entry.provider === provider)
		);
	}

	/**
	 * Ask every endpoint roster again one period after this online pass, so a
	 * running session follows each endpoint's list and descriptions without a restart.
	 * Only a pass that got every endpoint roster's list from its
	 * endpoint (`fetched`) moves the deadline already set; a pass that left one
	 * out (one provider's refresh, a model mention's retry of an unavailable
	 * local server, a fresh cache that answered, a failed request) keeps it. It
	 * never holds the process open.
	 */
	#scheduleEndpointRosterRefresh(fetched?: ReadonlySet<string>): void {
		if (this.#disposed) return;
		const rosters = this.#endpointRosterProviders();
		// A pass that fetched a roster answers that roster's refresh if it came due while the pass ran.
		for (const providerId of fetched ?? []) this.#answeredSinceDue?.add(providerId);
		if (this.#endpointRosterRefreshTimer && fetched && rosters.some(providerId => !fetched.has(providerId))) return;
		clearTimeout(this.#endpointRosterRefreshTimer);
		this.#endpointRosterRefreshTimer = undefined;
		if (rosters.length === 0) return;
		this.#endpointRosterRefreshTimer = setTimeout(() => {
			this.#endpointRosterRefreshTimer = undefined;
			this.#answeredSinceDue = new Set();
			this.#refreshEndpointRosters();
		}, ENDPOINT_ROSTER_CACHE_TTL_MS);
		this.#endpointRosterRefreshTimer.unref();
	}

	/**
	 * Ask the endpoint rosters whose refresh is due now or, while another
	 * background pass runs, as soon as it ends: the rosters configured then that
	 * have not answered since, so a roster that pass fetched is not asked again
	 * and one added meanwhile is. That pass may answer them from their cache,
	 * and `#startBackgroundRefresh` would decline this one beside it.
	 */
	#refreshEndpointRosters(): void {
		const answered = this.#answeredSinceDue;
		if (this.#disposed || answered === undefined) return;
		const running = this.#backgroundRefresh;
		if (running) {
			void running.then(() => this.#refreshEndpointRosters());
			return;
		}
		this.#answeredSinceDue = undefined;
		const providers = this.#endpointRosterProviders().filter(providerId => !answered.has(providerId));
		if (providers.length > 0) {
			// Not a startup refresh: it must not release the session's startup refinement (`settlesInitial`).
			this.#startBackgroundRefresh(() => this.refreshDiscoverableProviders(providers, "online"), undefined, false);
		}
	}

	/**
	 * Arm the endpoint-roster refresh when an online pass has run and none is pending:
	 * after a reload or a registration adds the first roster, or after an extension stops
	 * supplying a provider's list. A pending refresh keeps its deadline. A mirror runs no
	 * discovery.
	 */
	#resumeEndpointRosterRefresh(): void {
		if (this.#owner || !this.#onlineDiscoverySeen || this.#endpointRosterRefreshTimer) return;
		this.#scheduleEndpointRosterRefresh();
	}

	/**
	 * The auth gateway `providerId` rides under `transport: "pi-native"`, with its
	 * configured (unresolved) bearer; undefined for a provider called directly.
	 */
	#piNativeGateway(providerId: string): { baseUrl: string; apiKey?: string } | undefined {
		const runtime = this.#runtimeProviderOverrides.get(providerId);
		const config = this.#providerOverrides.get(providerId);
		if ((runtime?.transport ?? config?.transport) !== "pi-native") return undefined;
		const baseUrl = runtime?.baseUrl ?? config?.baseUrl;
		return baseUrl
			? { baseUrl, apiKey: this.#runtimeProviderApiKeys.get(providerId)?.keyConfig ?? config?.apiKey }
			: undefined;
	}

	/**
	 * The stored list of a pi-native gateway other than Stencil's (`pi-native-v2`), or undefined when its listing keeps
	 * none (decision D1(b), {@link #referenceListScope}). Stencil's gateway list is named by its credential.
	 */
	#gatewayList(providerId: string, gateway: { baseUrl: string; apiKey?: string }): ListName | undefined {
		return this.#referenceListName(
			providerId,
			providerId,
			"pi-native-v2",
			{ route: gateway.baseUrl },
			gateway.apiKey ?? "",
			undefined,
		);
	}

	/** Only probe auth when it contributes to a startup discovery state, not for every cache hit. */
	#startupDiscoveryHasKey(provider: string, cached: boolean, disabled: ReadonlySet<string>): boolean {
		return (
			!disabled.has(provider) &&
			(SPECIAL_MODEL_MANAGER_PROVIDER_ID_LOOKUP[provider] === true ||
				(!cached &&
					MODELS_DEV_CATALOG_PROVIDER_ID_LOOKUP[provider] !== true &&
					BUILT_IN_MODEL_MANAGER_PROVIDER_IDS[provider] === true)) &&
			this.authStorage.keys.source(provider) !== undefined
		);
	}

	#loadCachedStandardProviderModels(providerIds: readonly string[]): {
		modelsByProvider: Map<string, Model<Api>[]>;
		authoritativeProviders: Set<string>;
	} {
		const modelsByProvider = new Map<string, Model<Api>[]>();
		const authoritativeProviders = new Set<string>();
		const disabledProviders = getDisabledProviderIdsFromSettings(this.#settings);
		using _cacheConnection = retainModelCacheConnection(this.#cacheDbPath);
		const startup = this.#startupCatalog;
		if (startup) {
			const policy = this.#staticPolicyKey();
			if (startup.policyInputs !== undefined && startup.policyInputs !== policy) this.#startupCatalog = undefined;
			else startup.policyInputs = policy;
		}
		const namespaces = providerIds.map(id => this.#resolveStartupModelCacheProviderId(id));
		const caches = readModelCaches<Api>(
			namespaces.filter(namespace => namespace !== undefined),
			STANDARD_MODEL_CACHE_TTL_MS,
			Date.now,
			this.#cacheDbPath,
		);
		for (const [index, providerId] of providerIds.entries()) {
			const cacheProviderId = namespaces[index];
			const cache = cacheProviderId === undefined ? undefined : caches.get(cacheProviderId);
			const hasKey = this.#startupDiscoveryHasKey(providerId, cache !== undefined, disabledProviders);
			if (startup) {
				for (const model of cache?.models ?? []) {
					if (model.cost.timeBased?.effectiveRates?.length) {
						startup.nextPriceChange = Math.min(
							startup.nextPriceChange,
							nextBuildPriceChange(model.cost, startup.startedAt),
						);
					}
				}
				const member = cache ? `${cache.payloadIdentity}:${cache.authoritative}:${cache.fresh}` : undefined;
				startup.observed.set(providerId, `${cacheProviderId}:${member}:${hasKey}`);
			}
			const sharedCatalogProvider = MODELS_DEV_CATALOG_PROVIDER_ID_LOOKUP[providerId] === true;
			// A pi-native provider's cache holds its gateway's authoritative roster
			// (`piNativeModelManagerOptions`), and a redirected endpoint's cache its own
			// (`#collectBuiltInModelManagerOptions`), never an additive models.dev layer.
			const piNativeGateway = this.#piNativeGateway(providerId) !== undefined;
			const additiveSharedCatalogProvider =
				!piNativeGateway &&
				!this.#takesRosterFromEndpoint(providerId) &&
				ADDITIVE_MODELS_DEV_CATALOG_PROVIDER_ID_LOOKUP[providerId] === true;
			// An enabled, authenticated special provider runs its own discovery after startup.
			const specialDiscovery =
				SPECIAL_MODEL_MANAGER_PROVIDER_ID_LOOKUP[providerId] === true &&
				!disabledProviders.has(providerId) &&
				hasKey;
			if (!cache) {
				const descriptor = PROVIDER_DESCRIPTORS.find(candidate => candidate.providerId === providerId);
				const discoveryExpected =
					!disabledProviders.has(providerId) &&
					(sharedCatalogProvider ||
						(descriptor !== undefined &&
							(hasKey || descriptor.allowUnauthenticated === true || this.#keylessProviders.has(providerId))) ||
						specialDiscovery);
				if (discoveryExpected && !this.#providerDiscoveryStates.has(providerId)) {
					this.#setDiscoveryState({
						provider: providerId,
						status: "idle",
						optional: false,
						stale: false,
						source: "bundled",
						models: [],
					});
				}
				continue;
			}
			// A redirected endpoint's last listed roster stands, however old, until the
			// endpoint answers again (`ModelResolutionResult.retainedRoster`).
			if (
				this.#storedRosterSource(providerId)?.kind === "endpoint"
					? cache.payloadAuthoritative
					: cache.fresh && cache.authoritative
			) {
				authoritativeProviders.add(providerId);
			}
			// The model cache never persists request headers (#5780): restore
			// them from the bundled static catalog, and drop cached rows whose
			// headers cannot be rebuilt so the bundled fallback (which still
			// carries its headers) wins the startup merge instead of a cached
			// model with required transport headers missing.
			const omittedHeaderIds = new Set(cache.headerOmittedModelIds);
			const unrestorableHeaderIds = new Set(cache.unrestorableHeaderModelIds);
			const bundledModels =
				omittedHeaderIds.size > 0 || sharedCatalogProvider ? getBundledModelSlice(providerId) : undefined;
			// The fingerprint is read as it was written: no part of it records where a seed's requests went.
			const vendorRootSeeds = this.#vendorRootSeedIds(providerId);
			// Mirror the writer's cache policy: a direct shared-catalog manager
			// layers the catalog additively (`#collectBuiltInModelManagerOptions`),
			// authoritative or not; a pi-native gateway manager is authoritative
			// without a models.dev layer. Only compute the bundled fingerprint for
			// shared-catalog providers (not header-only restoration, which never reads it).
			const bundledFingerprint =
				sharedCatalogProvider && bundledModels
					? fingerprintStaticModels(bundledModels, {
							authoritative: !additiveSharedCatalogProvider,
							additive: !piNativeGateway,
						})
					: undefined;
			// A matching cache may contain provider-endpoint overrides. Strip
			// same-id rows only across a bundled-catalog upgrade, where the
			// additive shared catalog must not replace the new bundled metadata.
			const additiveCacheStaticMismatch =
				additiveSharedCatalogProvider &&
				bundledFingerprint !== undefined &&
				cache.staticFingerprint !== bundledFingerprint &&
				!cache.staticFingerprint.startsWith(`${bundledFingerprint}:drop:`);
			const bundledById =
				bundledModels && (omittedHeaderIds.size > 0 || additiveSharedCatalogProvider)
					? new Map(bundledModels.map(bundledModel => [bundledModel.id, bundledModel]))
					: undefined;
			const models: Model<Api>[] = [];
			for (const cachedModel of cache.models) {
				// A seed whose API this provider's scope no longer sends to the endpoint is served at its
				// vendor root, while its cached row still holds the endpoint's: the bundled row wins.
				if (vendorRootSeeds?.has(cachedModel.id)) continue;
				// Shared catalog rows can be projected under another provider id.
				// That changes policy inputs, so only this projection is rebuilt;
				// same-provider materialized cache rows stay on the zero-build path.
				const model =
					cachedModel.provider === providerId
						? cachedModel
						: buildModel({ ...toModelSpec(cachedModel), provider: providerId });
				if (additiveCacheStaticMismatch && bundledById?.has(model.id)) continue;
				if (!omittedHeaderIds.has(model.id)) {
					models.push(model);
					continue;
				}
				// Current unrestorable markers prove that neither same-id nor
				// request-model bundled headers matched the live model. Only markers
				// from the old id-only writer may recover through `requestModelId`.
				const unrestorable = unrestorableHeaderIds.has(model.id);
				const bundledHeaders = (
					unrestorable
						? cache.legacyHeaderRestoreMarkers && model.requestModelId
							? bundledById?.get(model.requestModelId)
							: undefined
						: (bundledById?.get(model.id) ??
							(model.requestModelId ? bundledById?.get(model.requestModelId) : undefined))
				)?.headers;
				if (!bundledHeaders) continue;
				models.push({ ...model, headers: bundledHeaders });
			}
			const providerOverride = this.#providerOverrides.get(providerId);
			const withCompat = providerOverride
				? models.map(model => {
						const spec = toModelSpec(model);
						this.#setProviderTransportOverride(spec, providerOverride);
						spec.compat = mergeCompat(spec.compat, providerOverride.compat);
						return buildModel(spec);
					})
				: models;
			const resolved = this.#applyProviderModelOverrides(providerId, withCompat);
			const cachedModels = this.#applyHardcodedModelPolicies(resolved);
			modelsByProvider.set(providerId, cachedModels);
			if (sharedCatalogProvider) {
				let cacheContributed: boolean;
				if (additiveSharedCatalogProvider) {
					cacheContributed = cachedModels.some(model => bundledById?.has(model.id) !== true);
				} else {
					const cacheMatchesBundledFingerprint =
						bundledFingerprint !== undefined &&
						(cache.staticFingerprint === bundledFingerprint ||
							cache.staticFingerprint.startsWith(`${bundledFingerprint}:drop:`));
					const cachedSnapshotMatchesBundled =
						cacheMatchesBundledFingerprint &&
						bundledModels !== undefined &&
						cache.models.length === bundledModels.length &&
						fingerprintStaticModels(cache.models) === fingerprintStaticModels(bundledModels);
					cacheContributed = !(cacheMatchesBundledFingerprint && cachedSnapshotMatchesBundled);
				}
				// A redirected endpoint's list goes stale after its own, shorter period.
				const fresh = this.#takesRosterFromEndpoint(providerId)
					? Date.now() - cache.updatedAt <= ENDPOINT_ROSTER_CACHE_TTL_MS
					: cache.fresh;
				const stale = !fresh || !cache.authoritative;
				this.#setDiscoveryState({
					provider: providerId,
					status: cacheContributed ? "cached" : stale ? "unavailable" : "idle",
					optional: false,
					stale,
					...(cacheContributed ? { fetchedAt: cache.updatedAt } : {}),
					source: cacheContributed ? "cache" : "bundled",
					models: cachedModels.map(model => model.id),
				});
			} else if (specialDiscovery && !this.#providerDiscoveryStates.has(providerId)) {
				const hasCachedModels = cachedModels.length > 0;
				const stale = !cache.fresh || !cache.authoritative || !hasCachedModels;
				this.#setDiscoveryState({
					provider: providerId,
					status: hasCachedModels ? "cached" : "unavailable",
					optional: false,
					stale,
					...(hasCachedModels ? { fetchedAt: cache.updatedAt } : {}),
					source: hasCachedModels ? "cache" : "bundled",
					models: cachedModels.map(model => model.id),
				});
			}
		}
		return { modelsByProvider, authoritativeProviders };
	}

	/**
	 * Materialize only the cached provider slices needed by this composition.
	 * A full snapshot (`providerFilter` omitted) drains every pending provider in
	 * descriptor order; provider-scoped lookups leave unrelated JSON rows
	 * unparsed until their own first read.
	 */
	#getCachedStandardModels(providerFilter?: ReadonlySet<string>): Model<Api>[] {
		// A provider whose required auth is paused binds its sources `absent`, which read no list: its mark stays, so
		// the list is read once it is resumed. A mirror in another thread leaves a private list unread, with its mark:
		// it takes its owner's read ({@link #readsOwnStoredList}).
		const providerIds = STARTUP_MODEL_CACHE_PROVIDER_IDS.filter(
			providerId =>
				this.#pendingStandardCacheProviders.has(providerId) &&
				(providerFilter === undefined || providerFilter.has(providerId)) &&
				!this.#authPaused(providerId) &&
				this.#readsOwnStoredList(providerId),
		);
		if (providerIds.length > 0) {
			this.#knownProviderNames = undefined;
			for (const providerId of providerIds) this.#pendingStandardCacheProviders.delete(providerId);
			const loaded = logger.time("modelRegistry:loadCachedStandardModels", () =>
				this.#loadCachedStandardProviderModels(providerIds),
			);
			for (const [providerId, models] of loaded.modelsByProvider) {
				this.#cachedStandardModelsByProvider.set(providerId, models);
			}
			for (const providerId of loaded.authoritativeProviders) {
				const models = loaded.modelsByProvider.get(providerId) ?? [];
				// An extension's own fetcher, a gateway and a redirected endpoint list the whole roster (their managers'
				// `dynamicModelsAuthoritative`), so the stored list of such a source prunes the catalog as its pass does.
				const kind = this.#storedRosterSource(providerId)?.kind;
				if (
					providersWithAuthoritativeProjectCatalog(models).has(providerId) ||
					AUTHORITATIVE_RUNTIME_CATALOG_PROVIDERS.has(providerId) ||
					kind === "extension" ||
					kind === "gateway" ||
					kind === "endpoint"
				) {
					this.#cachedAuthoritativeProviders.add(providerId);
				}
			}
			// A mirror in another thread learns what an owner read from a private list only from a published layer.
			if (!this.#owner && providerIds.some(providerId => !this.#storedListWorkerReadable(providerId))) {
				this.#scheduleMirrorFlush();
			}
		}

		const models: Model<Api>[] = [];
		for (const providerId of STARTUP_MODEL_CACHE_PROVIDER_IDS) {
			if (providerFilter && !providerFilter.has(providerId)) continue;
			const providerModels = this.#cachedStandardModelsByProvider.get(providerId);
			if (providerModels) models.push(...providerModels);
		}
		return models;
	}

	/**
	 * Whether the stored rows of `providerId`'s configured entry, which keep no headers, get their headers back at read
	 * time: a configured authHeader, derived again at the request boundary, or headers that are all literal text. A
	 * list under a name that carries a literal header scope was listed with exactly those headers, and the override
	 * sets them on each row; a dynamic header names no list at all.
	 */
	#canRestoreConfiguredDiscoveryHeaders(providerId: string): boolean {
		const override = this.#providerOverrides.get(providerId);
		if (override?.authHeader === true && override.apiKey !== undefined) return true;
		const headers = override?.headers;
		return headers !== undefined && Object.keys(headers).length > 0 && literalHeaderScope(headers) !== undefined;
	}

	#loadCachedDiscoverableModels(): Model<Api>[] {
		const cachedModels: Model<Api>[] = [];
		using _cacheConnection = retainModelCacheConnection(this.#cacheDbPath);
		const configs = this.#activeConfiguredDiscoveries();
		// An entry that keeps no stored list (`unstored`) reads none: only its pass gives its rows. A keyed list is the
		// one the value of its key names now, and none while that key waits (`pending`, {@link ListName}).
		const namespaces = configs.map(config => {
			const source = this.rosterPlan(config.provider).find(candidate => candidate.kind === "configured");
			if (!source?.keyed) return source?.list;
			const list = this.#configuredListName(config);
			return list && listNameNow(list);
		});
		const caches = readModelCaches<Api>(
			namespaces.filter(namespace => namespace !== undefined),
			STANDARD_MODEL_CACHE_TTL_MS,
			Date.now,
			this.#cacheDbPath,
		);
		for (const [index, providerConfig] of configs.entries()) {
			const namespace = namespaces[index];
			const cache = namespace === undefined ? undefined : caches.get(namespace);
			if (!cache) {
				this.#setDiscoveryState({
					provider: providerConfig.provider,
					status: "idle",
					optional: providerConfig.optional ?? false,
					stale: false,
					models: [],
				});
				continue;
			}
			const configStale = this.#isDiscoveryCacheOlderThanModelsConfig(cache.updatedAt);
			// Cached rows never persist headers (#5780). A configured authHeader is re-derived asynchronously at the
			// request boundary, and literal headers are set again by the override, so such rows are safe to retain
			// without baking a credential snapshot into the cache ({@link #canRestoreConfiguredDiscoveryHeaders}).
			const canRestoreHeaders = this.#canRestoreConfiguredDiscoveryHeaders(providerConfig.provider);
			const omittedHeaderIds = new Set(cache.headerOmittedModelIds);
			const hasUnrestoredHeaders = omittedHeaderIds.size > 0 && !canRestoreHeaders;
			const usableCacheModels =
				omittedHeaderIds.size === 0 || canRestoreHeaders
					? cache.models
					: cache.models.filter(model => !omittedHeaderIds.has(model.id));
			const providerOverride = this.#providerOverrides.get(providerConfig.provider);
			const restoredCacheModels = providerOverride
				? usableCacheModels.map(model => this.#applyProviderTransportOverrideToModel(model, providerOverride))
				: usableCacheModels;
			const models = this.#applyProviderModelOverrides(
				providerConfig.provider,
				this.#normalizeDiscoverableModels(
					providerConfig,
					this.#applyProviderCompat(providerConfig.compat, restoredCacheModels),
				),
			);
			cachedModels.push(...models);
			this.#setDiscoveryState({
				provider: providerConfig.provider,
				status: "cached",
				optional: providerConfig.optional ?? false,
				stale:
					providerConfig.discovery.type === "llama.cpp" ||
					!cache.fresh ||
					!cache.authoritative ||
					configStale ||
					hasUnrestoredHeaders,
				fetchedAt: cache.updatedAt,
				models: models.map(model => model.id),
			});
		}
		return cachedModels;
	}

	#applyProviderCompat(compat: ModelSpec<Api>["compat"] | undefined, models: Model<Api>[]): Model<Api>[] {
		if (!compat) return models;
		return models.map(model =>
			buildModel({ ...model, compat: mergeCompat(model.compatConfig, compat) } as ModelSpec<Api>),
		);
	}

	#normalizeDiscoverableModels(providerConfig: DiscoveryProviderConfig, models: Model<Api>[]): Model<Api>[] {
		const withDecoderMetadata =
			providerConfig.discovery.type === "ollama" ||
			providerConfig.discovery.type === "llama.cpp" ||
			providerConfig.discovery.type === "lm-studio"
				? models.map(model =>
						buildModel({ ...model, imageInputDecoder: "stb", compat: model.compatConfig } as ModelSpec<Api>),
					)
				: models;

		const withRemoteCompaction = providerConfig.remoteCompaction
			? withDecoderMetadata.map(model =>
					buildModel({
						...model,
						remoteCompaction: mergeProviderRemoteCompactionConfig(
							model.remoteCompaction,
							providerConfig.remoteCompaction,
						),
						compat: model.compatConfig,
					} as ModelSpec<Api>),
				)
			: withDecoderMetadata;

		// User config plumbing, not catalog policy: an ollama provider configured
		// for Responses moves its completions-discovered rows onto that API.
		// KDL `api-routes` key on model ids and cannot see the provider config.
		if (providerConfig.provider !== "ollama" || providerConfig.api !== "openai-responses") {
			return withRemoteCompaction;
		}

		const contextLengthOverride = getOllamaContextLengthOverride();
		return withRemoteCompaction.map(model => {
			const normalized =
				model.api === "openai-completions"
					? buildModel({
							...model,
							api: "openai-responses" as const,
							compat: model.compatConfig,
						} as ModelSpec<Api>)
					: model;
			if (contextLengthOverride === undefined) {
				return normalized;
			}
			return {
				...normalized,
				contextWindow: contextLengthOverride,
				maxTokens: Math.min(contextLengthOverride, DISCOVERY_DEFAULT_MAX_TOKENS),
			};
		});
	}

	#addImplicitDiscoverableProviders(configuredProviders: Set<string>): void {
		const disabledProviders = getDisabledProviderIdsFromSettings(this.#settings);
		this.#implicitLocalProviders.clear();
		this.#implicitProviderEndpointEnv.clear();
		for (const provider of ["local", "web"]) {
			if (!disabledProviders.has(provider)) this.#keylessProviders.add(provider);
		}
		const ollamaEndpointEnv = Bun.env.OLLAMA_BASE_URL?.trim()
			? "OLLAMA_BASE_URL"
			: Bun.env.OLLAMA_HOST?.trim()
				? "OLLAMA_HOST"
				: undefined;
		if (!configuredProviders.has("ollama") && !disabledProviders.has("ollama")) {
			this.#discoverableProviders.push({
				provider: "ollama",
				api: "openai-responses",
				baseUrl: getImplicitOllamaBaseUrl(),
				discovery: { type: "ollama" },
				optional: ollamaEndpointEnv === undefined,
			});
			this.#keylessProviders.add("ollama");
			this.#implicitLocalProviders.add("ollama");
			if (ollamaEndpointEnv) this.#implicitProviderEndpointEnv.set("ollama", ollamaEndpointEnv);
		}
		if (!configuredProviders.has("llama.cpp") && !disabledProviders.has("llama.cpp")) {
			this.#discoverableProviders.push({
				provider: "llama.cpp",
				api: "openai-responses",
				baseUrl: Bun.env.LLAMA_CPP_BASE_URL || LLAMA_CPP_DEFAULT_BASE_URLS[0],
				discovery: { type: "llama.cpp" },
				optional: !Bun.env.LLAMA_CPP_BASE_URL,
				fallbackBaseUrls: Bun.env.LLAMA_CPP_BASE_URL ? undefined : LLAMA_CPP_DEFAULT_BASE_URLS.slice(1),
			});
			// Only mark as keyless if no API key is configured
			if (this.authStorage.keys.source("llama.cpp") === undefined) {
				this.#keylessProviders.add("llama.cpp");
			}
			this.#implicitLocalProviders.add("llama.cpp");
			if (Bun.env.LLAMA_CPP_BASE_URL) this.#implicitProviderEndpointEnv.set("llama.cpp", "LLAMA_CPP_BASE_URL");
		}
		if (
			process.platform === "darwin" &&
			process.arch === "arm64" &&
			!configuredProviders.has("apple") &&
			!disabledProviders.has("apple")
		) {
			this.#discoverableProviders.push({
				provider: "apple",
				api: "apple-foundation-models",
				baseUrl: "local://apple-foundation-models",
				discovery: { type: "apple-foundation-models" },
				optional: true,
			});
			this.#keylessProviders.add("apple");
			this.#implicitLocalProviders.add("apple");
		}
		if (!configuredProviders.has("lm-studio") && !disabledProviders.has("lm-studio")) {
			this.#discoverableProviders.push({
				provider: "lm-studio",
				api: "openai-completions",
				baseUrl: Bun.env.LM_STUDIO_BASE_URL || "http://127.0.0.1:1234/v1",
				discovery: { type: "lm-studio" },
				optional: !Bun.env.LM_STUDIO_BASE_URL,
			});
			this.#keylessProviders.add("lm-studio");
			this.#implicitLocalProviders.add("lm-studio");
			if (Bun.env.LM_STUDIO_BASE_URL) this.#implicitProviderEndpointEnv.set("lm-studio", "LM_STUDIO_BASE_URL");
		}
	}

	#loadCustomModels(): CustomModelsResult {
		this.#configEndpointProbes = new Map();
		// Gateway mode: serve bundled + broker-discovered catalog metadata only.
		// Local models.yml provider overrides (baseUrl/apiKey/headers/transport),
		// custom models, custom discovery, and config API keys are all client-side
		// routing that MUST NOT reach a broker-backed gateway — applying them would
		// send broker bearers to a configured endpoint, install config keys that
		// shadow broker credentials (bypassing account pooling/refresh/accounting),
		// or route a pi-native gateway back into itself.
		if (this.#ignoreLocalModelConfig) {
			return {
				models: [],
				overrides: new Map(),
				modelOverrides: new Map(),
				keylessProviders: new Set(),
				discoverableProviders: [],
				configuredProviders: new Set(),
				found: false,
			};
		}
		const loaded = this.#modelsConfigFile.tryLoad();
		this.#publishModelsFileWarnings(loaded);
		if (loaded.status === "not-found") {
			this.#lastLoadedModelsConfig = undefined;
			setConfiguredProviderIcons(this.#modelsConfigFile.path(), {});
			setFallbackProviderImageBudget(undefined);
			return {
				models: [],
				overrides: new Map(),
				modelOverrides: new Map(),
				keylessProviders: new Set(),
				discoverableProviders: [],
				configuredProviders: new Set(),
				found: false,
			};
		}
		let value: ModelsConfig;
		let loadError: ConfigError | undefined;
		if (loaded.status === "ok") {
			value = loaded.value;
			this.#lastLoadedModelsConfig = value;
		} else if (this.#lastLoadedModelsConfig) {
			// A models config that stops loading mid-session (typically a
			// half-saved edit) keeps serving the last config that loaded, so its
			// providers, overrides and API keys survive until the file loads
			// again. The error is still reported through getError().
			value = this.#lastLoadedModelsConfig;
			loadError = loaded.error;
			logger.warn("Models config failed to load; keeping the last config that loaded", {
				path: this.#modelsConfigFile.path(),
				error: String(loaded.error),
			});
		} else {
			return {
				models: [],
				overrides: new Map(),
				modelOverrides: new Map(),
				keylessProviders: new Set(),
				discoverableProviders: [],
				configuredProviders: new Set(),
				error: loaded.error,
				found: true,
			};
		}

		for (const keyPath of getUnknownCompatKeys(value)) {
			if (this.#warnedCompatKeys.has(keyPath)) continue;
			this.#warnedCompatKeys.add(keyPath);
			this.#configWarnings.push(
				`Unknown compat key in ${this.#modelsConfigFile.path()}: ${keyPath} (configuration still loaded).`,
			);
		}

		const overrides = new Map<string, ProviderOverride>();
		const allModelOverrides = new Map<string, Map<string, ModelOverride>>();
		const keylessProviders = new Set<string>();
		const discoverableProviders: DiscoveryProviderConfig[] = [];
		setConfiguredProviderIcons(this.#modelsConfigFile.path(), value.providerIcons ?? {});
		setFallbackProviderImageBudget(value.fallbackImageCountBudget);
		const providerEntries = Object.entries(value.providers ?? {});
		const configuredProviders = new Set(Object.keys(value.providers ?? {}));
		for (const [providerName, providerConfig] of providerEntries) {
			const commandConfigs = new Set<string>();
			this.#collectCommandConfigValues(commandConfigs, providerConfig.apiKey, providerConfig.headers);
			for (const modelDef of providerConfig.models ?? []) {
				this.#collectCommandConfigValues(commandConfigs, undefined, modelDef.headers);
			}
			// Scope: effective APIs of models inheriting the provider URL; a
			// provider-level api covers the override-only case; none is wide.
			const providerApi = resolveProviderApi(providerConfig);
			const baseUrlApis = new Set<Api>();
			for (const modelDef of providerConfig.models ?? []) {
				if (modelDef.baseUrl) continue;
				const modelApi = modelDef.api ?? providerApi;
				if (modelApi) baseUrlApis.add(modelApi);
			}
			if (providerApi && (providerConfig.models?.length ?? 0) === 0) {
				baseUrlApis.add(providerApi);
			}
			const baseUrlScope = baseUrlApis.size > 0 ? [...baseUrlApis] : undefined;
			// Always set overrides when baseUrl/headers/apiKey/authHeader/compat/disableStrictTools/guardrail*/transport are present
			if (
				providerConfig.baseUrl ||
				providerConfig.headers ||
				providerConfig.apiKey ||
				providerConfig.authHeader !== undefined ||
				providerConfig.compat ||
				providerConfig.disableStrictTools ||
				providerConfig.guardrailIdentifier ||
				providerConfig.requestMetadata ||
				providerConfig.remoteCompaction ||
				providerConfig.transport
			) {
				const disableStrictCompat = providerConfig.disableStrictTools ? { disableStrictTools: true } : undefined;
				overrides.set(providerName, {
					baseUrlApis: baseUrlScope,
					baseUrl:
						providerConfig.discovery?.type === "litellm"
							? normalizeLiteLLMDiscoveryBaseUrl(providerConfig.baseUrl)
							: providerConfig.discovery?.type === "openai-models-list" &&
								  providerConfig.discovery.injectV1 === false
								? normalizeBareDiscoveryBaseUrl(providerConfig.baseUrl)
								: providerConfig.baseUrl,
					headers: providerConfig.headers,
					apiKey: providerConfig.apiKey,
					authHeader: providerConfig.authHeader,
					compat: mergeCompat(providerConfig.compat, disableStrictCompat),
					remoteCompaction: providerConfig.remoteCompaction,
					transport: providerConfig.transport,
					guardrailIdentifier: providerConfig.guardrailIdentifier,
					guardrailVersion: providerConfig.guardrailVersion,
					guardrailTrace: providerConfig.guardrailTrace,
					requestMetadata: providerConfig.requestMetadata,
				});
			}

			const authMode = (providerConfig.auth ?? "apiKey") as ProviderAuthMode;
			if (authMode === "none") {
				keylessProviders.add(providerName);
			}

			const probeBaseUrl =
				providerConfig.models?.length || providerConfig.discovery
					? endpointTypeProbeBaseUrl(providerName, providerConfig)
					: undefined;
			if (probeBaseUrl) {
				this.#configEndpointProbes.set(providerName, {
					baseUrl: probeBaseUrl,
					headers: providerConfig.headers,
					config: providerConfig,
				});
			}

			// An entry that names a vendor protocol and an address but no list of its
			// own lists as that protocol's built-in provider does (`vendorProtocol`).
			const vendorProtocol =
				!providerConfig.discovery &&
				!providerConfig.models?.length &&
				providerConfig.transport !== "pi-native" &&
				providerConfig.baseUrl &&
				providerEntry(providerName) === undefined
					? VENDOR_LIST_PROTOCOLS.find(protocol => protocol === providerConfig.api)
					: undefined;
			// Anthropic's list is `{baseUrl}/v1/models`; OpenAI's is `{baseUrl}/models`, as the built-in manager asks it.
			const discovery =
				providerConfig.discovery ??
				(vendorProtocol && {
					type: "openai-models-list" as const,
					...(vendorProtocol === "anthropic-messages" ? {} : { injectV1: false }),
				});
			if (discovery && (providerApi || discovery.type === "proxy")) {
				const disableStrictCompat = providerConfig.disableStrictTools ? { disableStrictTools: true } : undefined;
				discoverableProviders.push({
					provider: providerName,
					// Proxy discovery derives per-model api from /v1/models's
					// supported_endpoint_types; the provider-level api is only a
					// fallback for entries that don't advertise one.
					api: providerApi ?? "openai-completions",
					baseUrl: providerConfig.baseUrl,
					headers: providerConfig.headers,
					compat: mergeCompat(providerConfig.compat, disableStrictCompat),
					remoteCompaction: providerConfig.remoteCompaction,
					discovery,
					type: providerConfig.type,
					optional: false,
					...(vendorProtocol && { vendorProtocol: vendorProtocol satisfies VendorListProtocol }),
				});
			}

			// Store API key for fallback resolver AND register as config override
			// so it wins over OAuth tokens from the broker — when the user pins a
			// bearer in models.yml (e.g. for an auth-gateway baseUrl), that bearer
			// must authenticate the outbound request.
			if (providerConfig.apiKey) {
				this.#installProviderApiKey(providerName, providerConfig.apiKey);
			}

			// Parse per-model overrides. Header values stay raw (`!cmd` intact)
			// until the async request boundary, letting a 401 refresh reach
			// header-carried credentials (#9760).
			if (providerConfig.modelOverrides) {
				const perModel = new Map<string, ModelOverride>();
				for (const [modelId, override] of Object.entries(providerConfig.modelOverrides)) {
					this.#collectCommandConfigValues(commandConfigs, undefined, override.headers);
					perModel.set(modelId, override);
				}
				allModelOverrides.set(providerName, perModel);
			}
			if (commandConfigs.size > 0) this.#commandConfigsByProvider.set(providerName, commandConfigs);
		}

		// Skipped entries stay an error, so it reaches the user where a rejected file's does;
		// the entries that passed still load.
		const skipped = skippedModelsConfigEntries(value);
		let skippedError: ConfigError | undefined;
		if (skipped.length > 0) {
			const err = new Error(skipped.join("\n"));
			const stage = SKIPPED_MODELS_CONFIG_ENTRIES_STAGE;
			skippedError = new ConfigError(this.#modelsConfigFile.id, undefined, { err, stage });
		}
		return {
			models: this.#parseModels(value),
			overrides,
			modelOverrides: allModelOverrides,
			keylessProviders,
			discoverableProviders,
			configuredProviders,
			error: loadError ?? skippedError,
			found: true,
		};
	}

	async #refreshRuntimeDiscoveries(
		strategy: ModelRefreshStrategy,
		providerFilter?: ReadonlySet<string>,
		credentialScoped?: CredentialScopedCacheDiscovery,
		forceLocalProbe = false,
	): Promise<void> {
		// A pass that throws got no list it could land.
		let fetched: ReadonlySet<string> = new Set();
		try {
			fetched = await this.#runRuntimeDiscoveries(strategy, providerFilter, credentialScoped, forceLocalProbe);
		} finally {
			// Mirrors follow every discovery-layer change the pass made, including failure states.
			this.#scheduleMirrorFlush();
			// A pass may land a roster that misses accounts the pool already holds.
			this.#queueAccountCoverageCheck();
			if (strategy !== "offline") {
				this.#onlineDiscoverySeen = true;
				this.#scheduleEndpointRosterRefresh(fetched);
			}
		}
	}

	#queueAccountCoverageCheck(): void {
		if (this.#accountCoverageCheckQueued || this.#disposed) return;
		this.#accountCoverageCheckQueued = true;
		queueMicrotask(() => {
			this.#accountCoverageCheckQueued = false;
			if (this.#disposed) return;
			try {
				this.#checkDiscoveryAccountCoverage();
			} catch (error) {
				// It composes the catalog, which an extension's `modifyModels` can break; nothing awaits this task.
				logger.warn("Discovery account coverage check failed", { error: String(error) });
			}
		});
	}

	/**
	 * Re-discover each account-scoped provider (Codex, Kiro) whose OAuth pool
	 * holds accounts its landed roster does not tag. Their discovery lists every
	 * account's own catalog into `Model.accountAccess`, and credential selection
	 * prefers the tagged accounts for a model and judges service tiers
	 * (Ultrafast) by their tags, so an untagged account only serves once every
	 * tagged one is blocked. Each account is fetched once per process: one that
	 * discovery still does not tag afterwards (denied, listing nothing) stays
	 * untagged until the next regular refresh.
	 */
	#checkDiscoveryAccountCoverage(): void {
		const accountsByProvider = new Map<string, Set<string>>();
		for (const { provider, credential } of this.authStorage.credentials.list()) {
			const key = credential.type === "oauth" ? oauthAccountKey(credential) : undefined;
			if (key === undefined) continue;
			const accounts = accountsByProvider.get(provider);
			if (accounts) accounts.add(key);
			else accountsByProvider.set(provider, new Set([key]));
		}
		for (const [provider, accounts] of accountsByProvider) {
			if (this.#accountCoveragePasses.has(provider)) continue;
			// Only a landed discovery tags this machine's accounts; bundled rows carry none of them.
			const source = this.#providerDiscoveryStates.get(provider)?.source;
			if (source !== "provider" && source !== "cache") continue;
			const undiscoverable = this.#undiscoverableAccounts.get(provider);
			const missing = this.#untaggedAccounts(provider, accounts).filter(key => !undiscoverable?.has(key));
			if (missing.length === 0) continue;
			const warn = (error: unknown) =>
				logger.warn("Discovery for newly pooled accounts failed", { provider, error: String(error) });
			const pass = (async () => {
				// A refresh still fetching without these accounts would land after this pass and untag them again.
				await this.awaitBackgroundRefresh();
				if (this.#disposed) return;
				if (this.#untaggedAccounts(provider, missing).length === 0) return;
				await this.refreshDiscoverableProviders([provider], "online");
			})()
				.catch(warn)
				.then(() => {
					this.#accountCoveragePasses.delete(provider);
					const untagged = this.#untaggedAccounts(provider, missing);
					if (untagged.length > 0) {
						const skipped = this.#undiscoverableAccounts.get(provider) ?? new Set<string>();
						for (const key of untagged) skipped.add(key);
						this.#undiscoverableAccounts.set(provider, skipped);
					}
					// Accounts pooled while this pass ran were skipped above.
					this.#queueAccountCoverageCheck();
				})
				.catch(warn);
			this.#accountCoveragePasses.set(provider, pass);
		}
	}

	/**
	 * The `accounts` no model of `provider` tags in `accountAccess`; none when no
	 * model carries tags, as discovery for that provider is not account-scoped.
	 */
	#untaggedAccounts(provider: string, accounts: Iterable<string>): string[] {
		const tagged = new Set<string>();
		for (const model of this.getProviderModels(provider)) {
			for (const key in model.accountAccess) tagged.add(key);
		}
		if (tagged.size === 0) return [];
		return Array.from(accounts).filter(key => !tagged.has(key));
	}

	/** Runs one discovery pass and lands it. Returns the providers whose endpoint gave this pass their list. */
	async #runRuntimeDiscoveries(
		strategy: ModelRefreshStrategy,
		providerFilter: ReadonlySet<string> | undefined,
		credentialScoped: CredentialScopedCacheDiscovery | undefined,
		forceLocalProbe: boolean,
	): Promise<ReadonlySet<string>> {
		// Credential-scoped hydration composes a separate runtime layer. It may
		// precede getAll(), but cannot replace a synchronous standard-cache input.
		if (!providerFilter || this.#startupCatalog?.providers.some(provider => providerFilter.has(provider))) {
			this.#startupCatalog = undefined;
		}
		// One cache connection for the whole pass: every provider manager reads
		// (and may write) its row, which would otherwise reopen the database each time.
		using _cacheConnection = retainModelCacheConnection(this.#cacheDbPath);
		const disabledProviders = getDisabledProviderIdsFromSettings(this.#settings);
		const selectedDiscoverableProviders = this.#activeConfiguredDiscoveries().filter(
			provider =>
				(!providerFilter || providerFilter.has(provider.provider)) && !disabledProviders.has(provider.provider),
		);
		// A pass lands only for the roster owners of the generations it starts in: follow a rule change first, so a
		// read during the pass does not move the owner under it.
		this.#followCatalogRules();
		this.#followLiveSources();
		const ledger: DiscoveryPassLedger = {
			generations: new Map(this.#endpointGenerations),
			proofs: new Map([...this.#bindings].map(([provider, binding]) => [provider, proofKey(binding)])),
			states: new Map(),
		};
		// Offline passes only read the cache, so nothing in them is worth landing early.
		using partial =
			strategy === "offline"
				? undefined
				: new PartialDiscoveryLandings(async (configured, builtIn) => {
						await this.#landDiscoveryPass(
							configured,
							builtIn,
							ledger,
							{ rows: builtIn.models, replace: false },
							undefined,
							false,
						);
						this.#scheduleMirrorFlush();
					});
		const startup = credentialScoped?.startup;
		const [allConfiguredResults, allBuiltIn] = await Promise.all([
			Promise.all(
				selectedDiscoverableProviders.map(async provider => {
					const { stamp, ...answer } = await this.#discoverProviderModelsCoalesced(
						provider,
						strategy,
						forceLocalProbe,
					);
					const result: ConfiguredDiscoveryPassResult = { provider, ...answer };
					this.#configuredResultStamps.set(result, stamp);
					partial?.addConfigured(result);
					return result;
				}),
			),
			this.#discoverBuiltInProviderModels(strategy, providerFilter, credentialScoped, partial, ledger),
		]);
		const landing = partial?.close();
		if (landing) await landing;
		// A provider's list came from its endpoint, not its cache, when its manager's source is `provider`; read when
		// the pass ends, so an answer from an endpoint that moved meanwhile, or under a binding that moved, is not one.
		const fetched = () => {
			const providers = new Set(this.#withoutSupersededProviders(allBuiltIn, ledger).replaceRuntimeProviders);
			for (const result of this.#currentConfiguredResults(allConfiguredResults)) {
				if (result.replaceRuntimeModels) providers.add(result.provider.provider);
			}
			return providers;
		};
		// What landed early stays as it is: a newer pass may have replaced it since.
		let configuredDiscoveryResults = allConfiguredResults;
		let builtInDiscovery = this.#withoutSupersededProviders(allBuiltIn, ledger);
		const landed = partial?.landed;
		if (landed && landed.size > 0) {
			const pending = (provider: string) => !landed.has(provider);
			configuredDiscoveryResults = allConfiguredResults.filter(result => pending(result.provider.provider));
			builtInDiscovery = keepDiscoveredProviders(builtInDiscovery, pending);
		}
		if (
			startup &&
			configuredDiscoveryResults.length === 0 &&
			builtInDiscovery.models.length === 0 &&
			builtInDiscovery.authoritativeProviders.size === 0 &&
			builtInDiscovery.replaceRuntimeProviders.size === 0
		) {
			// Nothing to land but the states the pass read, which land with nothing else.
			this.#commitPassStates(ledger, undefined);
			return fetched();
		}
		await this.#landDiscoveryPass(
			configuredDiscoveryResults,
			builtInDiscovery,
			ledger,
			{ rows: allBuiltIn.models, replace: providerFilter === undefined },
			startup,
			true,
		);
		return fetched();
	}

	/**
	 * Prepares and lands discovery results, after every landing already under way. `final` marks the pass's last
	 * landing, which also sets the discovery states it read for providers it lands nothing for.
	 */
	async #landDiscoveryPass(
		configuredDiscoveryResults: readonly ConfiguredDiscoveryPassResult[],
		builtInDiscovery: BuiltInDiscoveryResult,
		ledger: DiscoveryPassLedger,
		metrics: { rows: readonly Model<Api>[]; replace: boolean },
		startup: StartupModelCachePass | undefined,
		final: boolean,
	): Promise<void> {
		// A pass whose fetch finished while an earlier one still prepares lands after it,
		// preserving the land order of fetch completion.
		const precedingLanding = this.#discoveryLandingTail;
		const references: PreparedDiscoveryReferences = { ruleRevision: -1, pools: new Map(), matches: new Map() };
		const preparing = precedingLanding
			? undefined
			: this.#prepareRuntimeDiscoveryLanding(configuredDiscoveryResults, builtInDiscovery, references);
		const land = () =>
			this.#landRuntimeDiscoveries(
				configuredDiscoveryResults,
				builtInDiscovery,
				ledger,
				metrics,
				references,
				startup,
				final,
			);
		if (!precedingLanding && !preparing) {
			land();
			return;
		}
		const { promise: landing, resolve: landed } = Promise.withResolvers<void>();
		this.#discoveryLandingTail = landing;
		try {
			if (precedingLanding) {
				await precedingLanding;
				await this.#prepareRuntimeDiscoveryLanding(configuredDiscoveryResults, builtInDiscovery, references);
			} else {
				await preparing;
			}
			land();
		} finally {
			if (this.#discoveryLandingTail === landing) this.#discoveryLandingTail = undefined;
			landed();
		}
	}

	/**
	 * The configured results that may land now: of an entry still configured, asked in the generation its provider is
	 * in, under the binding it follows (`#configuredResultStamps`). A result asked before the key went to another and
	 * back is left out, though the binding is the same again. A result asked before the registry followed a binding
	 * for its provider is held to its generation alone, as in {@link #passIsCurrent}.
	 */
	#currentConfiguredResults(
		configuredDiscoveryResults: readonly ConfiguredDiscoveryPassResult[],
	): ConfiguredDiscoveryPassResult[] {
		const currentDiscoverableProviders = new Set(this.#activeConfiguredDiscoveries());
		return configuredDiscoveryResults.filter(result => {
			const stamp = this.#configuredResultStamps.get(result);
			const provider = result.provider.provider;
			return (
				currentDiscoverableProviders.has(result.provider) &&
				stamp !== undefined &&
				stamp.generation === (this.#endpointGenerations.get(provider) ?? 0) &&
				(stamp.proof === undefined || stamp.proof === proofKey(this.#bindings.get(provider)))
			);
		});
	}

	/**
	 * What a discovery pass lands against the current configuration and bindings ({@link #currentConfiguredResults}).
	 * Results of configured providers dropped from models.yml while the pass ran are left out.
	 */
	#runtimeDiscoveryLanding(
		configuredDiscoveryResults: readonly ConfiguredDiscoveryPassResult[],
		builtInDiscovery: BuiltInDiscoveryResult,
	): RuntimeDiscoveryLanding {
		const currentConfiguredDiscoveryResults = this.#currentConfiguredResults(configuredDiscoveryResults);
		const configuredDiscovered = currentConfiguredDiscoveryResults.flatMap(result => result.models);
		const replacedConfiguredProviders = currentConfiguredDiscoveryResults.flatMap(result =>
			result.replaceRuntimeModels ? [result.provider.provider] : [],
		);
		const discovered = [...configuredDiscovered, ...builtInDiscovery.models];
		const touchedProviders = new Set(discovered.map(model => model.provider));
		for (const provider of replacedConfiguredProviders) touchedProviders.add(provider);
		for (const provider of builtInDiscovery.replaceRuntimeProviders) touchedProviders.add(provider);
		for (const provider of builtInDiscovery.authoritativeProviders) touchedProviders.add(provider);
		return { discovered, replacedConfiguredProviders, touchedProviders };
	}

	/**
	 * Builds, ahead of a discovery pass's land, everything the land would: the
	 * touched providers' cached slices, their bundled rows with window policies,
	 * and every discovered row merged onto its reference. The results stay in
	 * the row memos, so the land repeats none of it while its inputs hold and
	 * runs as one short synchronous step. The work runs in slices
	 * ({@link runSlicedWork}) without touching the composed catalog: until the
	 * pass lands, readers get the last landed catalog, as while the pass
	 * fetched. Returns undefined when the work fit in the first slice.
	 */
	#prepareRuntimeDiscoveryLanding(
		configuredDiscoveryResults: readonly ConfiguredDiscoveryPassResult[],
		builtInDiscovery: BuiltInDiscoveryResult,
		references: PreparedDiscoveryReferences,
	): Promise<void> | undefined {
		const { discovered, touchedProviders } = this.#runtimeDiscoveryLanding(
			configuredDiscoveryResults,
			builtInDiscovery,
		);
		if (touchedProviders.size === 0) return undefined;
		return runSlicedWork(this.#runtimeDiscoveryMergeWork(discovered, touchedProviders, references));
	}

	/** The work of {@link #prepareRuntimeDiscoveryLanding}; it may pause at every `yield`. */
	*#runtimeDiscoveryMergeWork(
		discovered: readonly Model<Api>[],
		touchedProviders: ReadonlySet<string>,
		references: PreparedDiscoveryReferences,
	): Generator<void, void, undefined> {
		// Loaded before the first pause, where the unsliced land loaded them: loading
		// a slice records its provider's discovery state, which must not overwrite a
		// state another pass records while this one is paused.
		this.#getCachedStandardModels(touchedProviders);
		yield;
		const now = Date.now();
		for (const provider of getBundledProviders()) {
			if (!touchedProviders.has(provider)) continue;
			const providerOverride = this.#providerOverrides.get(provider);
			for (const bundled of getBundledModels(provider as Parameters<typeof getBundledModels>[0]) as Model<Api>[]) {
				const model = providerOverride ? this.#overriddenBuiltInModel(bundled, providerOverride, now) : bundled;
				if (!model.contextWindowAuthoritative) this.#contextWindowResolution(model, now);
				yield;
			}
		}
		references.pools = this.#composeDiscoveryReferencePools(touchedProviders);
		references.ruleRevision = cascadeRulesRevision();
		yield;
		for (const model of discovered) {
			const pool = references.pools.get(model.provider.trim().toLowerCase()) ?? emptyReferencePool;
			const reference = resolveProviderModelReference(model.provider, model.id, pool);
			references.matches.set(model, reference);
			const merged = this.#mergeDiscoveredModelMemoized(
				model,
				reference,
				this.#providerOverrides.get(model.provider),
			);
			if (!merged.contextWindowAuthoritative) this.#contextWindowResolution(merged, now);
			yield;
		}
	}

	/**
	 * Lands discovery results: replaces the runtime layer of every provider they
	 * touch and recomposes the catalog, in one synchronous step. `metrics` are the
	 * rows to read catalog metrics from; a full pass replaces the known ones. The
	 * pass may have waited for its preparation or an earlier landing since it read
	 * its ledger: a provider whose discovery moved meanwhile, or whose binding is no
	 * longer the one the pass prepared with, lands nothing, its discovery state
	 * included; a move by a rule change nobody has followed yet counts too. Rows,
	 * state, authority and marks of a provider land together, under that one check.
	 */
	#landRuntimeDiscoveries(
		configuredDiscoveryResults: readonly ConfiguredDiscoveryPassResult[],
		passBuiltInDiscovery: BuiltInDiscoveryResult,
		ledger: DiscoveryPassLedger,
		metrics: { rows: readonly Model<Api>[]; replace: boolean },
		references: PreparedDiscoveryReferences,
		startup: StartupModelCachePass | undefined,
		final: boolean,
	): void {
		this.#followCatalogRules();
		this.#followLiveSources();
		const builtInDiscovery = this.#withoutSupersededProviders(passBuiltInDiscovery, ledger);
		this.#captureCatalogMetrics(metrics.rows, metrics.replace);
		const { discovered, replacedConfiguredProviders, touchedProviders } = this.#runtimeDiscoveryLanding(
			configuredDiscoveryResults,
			builtInDiscovery,
		);
		for (const result of this.#currentConfiguredResults(configuredDiscoveryResults)) {
			const state = this.#configuredResultStamps.get(result)?.state;
			if (state) this.#setDiscoveryState(state);
		}
		this.#commitPassStates(ledger, final ? undefined : touchedProviders);
		if (
			discovered.length === 0 &&
			builtInDiscovery.authoritativeProviders.size === 0 &&
			builtInDiscovery.replaceRuntimeProviders.size === 0 &&
			replacedConfiguredProviders.length === 0
		) {
			return;
		}
		// Recomposition sees live overrides, settings and dated price cards after a
		// yield. Only providers whose ordered candidate rows changed need fresh lookups.
		const pools = this.#composeDiscoveryReferencePools(touchedProviders);
		const reusable = new Set<string>();
		if (references.ruleRevision === cascadeRulesRevision()) {
			for (const provider of touchedProviders) {
				const key = provider.trim().toLowerCase();
				const before = references.pools.get(key) ?? emptyReferencePool;
				const after = pools.get(key) ?? emptyReferencePool;
				if (before.length === after.length && before.every((model, i) => model === after[i])) reusable.add(key);
			}
		}
		const discoveredModels = this.#applyHardcodedModelPolicies(
			discovered.map(model => {
				const key = model.provider.trim().toLowerCase();
				const reference =
					reusable.has(key) && references.matches.has(model)
						? references.matches.get(model)
						: resolveProviderModelReference(model.provider, model.id, pools.get(key) ?? emptyReferencePool);
				return this.#mergeDiscoveredModelMemoized(model, reference, this.#providerOverrides.get(model.provider));
			}),
		);
		const authoritativeProviders = providersWithAuthoritativeProjectCatalog(discoveredModels);
		for (const provider of builtInDiscovery.authoritativeProviders) {
			authoritativeProviders.add(provider);
		}

		const replacedProviderSet = new Set(replacedConfiguredProviders);
		// A configured entry's pass that replaces its stored list marks it, so a mirror drops the stored rows it read.
		for (const provider of replacedConfiguredProviders) this.#replacedCacheProviders.add(provider);
		for (const provider of builtInDiscovery.replaceRuntimeProviders) {
			replacedProviderSet.add(provider);
			this.#replacedCacheProviders.add(provider);
			this.#cachedStandardModelsByProvider.delete(provider);
			this.#pendingStandardCacheProviders.delete(provider);
			this.#cachedAuthoritativeProviders.delete(provider);
		}
		if (replacedProviderSet.size > 0) {
			this.#cachedDiscoverableModels = this.#cachedDiscoverableModels.filter(
				model => !replacedProviderSet.has(model.provider),
			);
		}
		this.#runtimeDiscoveredModels = this.#runtimeDiscoveredModels.filter(
			model => !touchedProviders.has(model.provider),
		);
		this.#runtimeDiscoveredModels.push(...discoveredModels);
		for (const provider of touchedProviders) {
			// An older pass can land after a newer pass recorded its discovery
			// state. Invalidate the state's landing witness even in that order.
			const state = this.#providerDiscoveryStates.get(provider);
			if (state) this.#landedStartupCacheStates.delete(state);
			if (authoritativeProviders.has(provider)) {
				this.#runtimeAuthoritativeProviders.add(provider);
			} else {
				this.#runtimeAuthoritativeProviders.delete(provider);
			}
			this.#invalidateProviderModelCache(provider);
		}
		this.#queueCatalogLanded();
		if (!this.#hasFullSnapshot) {
			this.#rememberStartupCacheHits(startup);
			return;
		}

		let baseModels = this.#baseModels;
		if (replacedProviderSet.size > 0) {
			baseModels = this.#mergeResolvedModels(
				dropProviderModels(baseModels, replacedProviderSet),
				this.#composeBaseModels(replacedProviderSet),
			);
		}
		if (authoritativeProviders.size > 0) {
			baseModels = dropProviderModels(baseModels, this.#dropsUnlistedChatRows(authoritativeProviders), "roster");
		}
		this.#baseModels = this.#mergeResolvedModels(baseModels, discoveredModels);
		this.#unprojectedModels = this.#projectBaseModels(this.#baseModels);
		this.#models = this.#finalizeModels(this.#applyRuntimeModelModifiers(this.#unprojectedModels));
		this.#rememberStartupCacheHits(startup);
	}

	/**
	 * `discovery` without the providers whose endpoint, key or binding changed since the pass prepared them
	 * ({@link #passIsCurrent}): their answers are their old roster's.
	 */
	#withoutSupersededProviders(discovery: BuiltInDiscoveryResult, ledger: DiscoveryPassLedger): BuiltInDiscoveryResult {
		const providers = new Set(discovery.models.map(model => model.provider));
		for (const provider of discovery.authoritativeProviders) providers.add(provider);
		for (const provider of discovery.replaceRuntimeProviders) providers.add(provider);
		const superseded = new Set([...providers].filter(provider => !this.#passIsCurrent(ledger, provider)));
		if (superseded.size === 0) return discovery;
		return keepDiscoveredProviders(discovery, provider => !superseded.has(provider));
	}

	/**
	 * Whether `provider` is still in the generation and under the binding a pass's ledger prepared it with. A provider
	 * the registry followed no binding for when the pass started is held to its generation alone: a binding first
	 * followed since names the roster the pass asked, and a move of it moves the generation. A slot pending when the
	 * pass started admits the binding a key re-check resolved it to since ({@link proofAdmits}).
	 */
	#passIsCurrent(ledger: DiscoveryPassLedger, provider: string): boolean {
		return (
			(ledger.generations.get(provider) ?? 0) === (this.#endpointGenerations.get(provider) ?? 0) &&
			(!ledger.proofs.has(provider) || proofAdmits(ledger.proofs.get(provider), this.#bindings.get(provider)))
		);
	}

	/**
	 * Sets the discovery states a pass's built-in managers read, for `providers` (every one the pass still holds when
	 * undefined), each only while the pass is current for its provider ({@link #passIsCurrent}). A state the pass
	 * clears (Stencil's once its last credential goes) is cleared with the slice it withdraws.
	 */
	#commitPassStates(ledger: DiscoveryPassLedger, providers: ReadonlySet<string> | undefined): void {
		for (const [provider, state] of ledger.states) {
			if (providers && !providers.has(provider)) continue;
			ledger.states.delete(provider);
			if (!this.#passIsCurrent(ledger, provider)) continue;
			if (state) {
				this.#setDiscoveryState(state);
			} else {
				this.#providerDiscoveryStates.delete(provider);
				this.#landedRosters.delete(provider);
			}
		}
	}

	#startupCacheRevision(): string {
		return JSON.stringify([
			this.#startupCacheResetEpoch,
			this.#mirrorSeq,
			cascadeRulesRevision(),
			isExtendedContextEnabledFromSettings(this.#settings),
			getModelCompactionPointsFromSettings(this.#settings),
		]);
	}

	#rememberStartupCacheHits(startup: StartupModelCachePass | undefined): void {
		if (!startup?.hits.length || startup.revision !== this.#startupCacheRevision()) return;
		for (const hit of startup.hits) {
			if (this.#providerDiscoveryStates.get(hit.state.provider) !== hit.state) continue;
			this.#landedStartupCacheStates.add(hit.state);
			startup.launch.hits.set(hit.state.provider, hit);
		}
	}

	/**
	 * `mergeDiscoveredModel`, memoized on the discovered row. Every refresh
	 * re-resolves each built-in provider, and offline (or unchanged online)
	 * passes hand back the same bundled/cached row objects against the same
	 * references, so re-running the full model build for thousands of rows is
	 * pure repetition. A changed reference or provider override misses, and so
	 * does reaching the next dated price card the build would select.
	 *
	 * Tagged on the row rather than held per registry, so every registry in the
	 * process reading the same bundled rows or the same cache payload (parsed
	 * once per payload hash in `model-cache.ts`) shares the build. The cost: a
	 * row pins its latest merge, reference and override for as long as it lives,
	 * which for a bundled row is the process.
	 */
	#mergeDiscoveredModelMemoized(
		model: Model<Api>,
		reference: Model<Api> | undefined,
		override: ProviderOverride | undefined,
	): Model<Api> {
		const now = Date.now();
		const ruleRevision = cascadeRulesRevision();
		const memo = (model as TaggedModel)[kDiscoveredMerge];
		if (
			memo &&
			memo.reference === reference &&
			memo.override === override &&
			memo.ruleRevision === ruleRevision &&
			now < memo.validUntil
		) {
			return memo.merged;
		}
		const merged = mergeDiscoveredModel(model, reference, override);
		// Measured before the build: a card falling due mid-build expires the memo at once.
		const validUntil = nextBuildPriceChange(model.cost, now);
		return tagModel(model, kDiscoveredMerge, { reference, override, merged, ruleRevision, validUntil }).merged;
	}

	/**
	 * Share a configured provider's discovery request between concurrent full and provider-scoped refreshes using the
	 * same cache/network strategy, in the same generation of the provider. A request asked in an earlier generation is
	 * fenced: it answers for the roster it was asked under, also when the key went to another and back, so a refresh
	 * asked now never joins it, and it leaves the map at once. Each request's cleanup removes only its own entry.
	 */
	#discoverProviderModelsCoalesced(
		providerConfig: DiscoveryProviderConfig,
		strategy: ModelRefreshStrategy,
		forceLocalProbe: boolean,
	): Promise<ConfiguredPassAnswer> {
		const force = forceLocalProbe && strategy === "online" && providerConfig.optional === true;
		const mode = force ? "forced-online" : strategy;
		const generation = this.#endpointGenerations.get(providerConfig.provider) ?? 0;
		const key = `${mode}\n${generation}`;
		let providerInFlight = this.#configuredDiscoveryInFlight.get(providerConfig);
		if (providerInFlight) {
			for (const entry of providerInFlight.keys()) {
				if (!entry.endsWith(`\n${generation}`)) providerInFlight.delete(entry);
			}
		}
		const inFlight = providerInFlight?.get(key);
		if (inFlight) return inFlight;

		providerInFlight ??= new Map();
		const discovery = this.#discoverProviderModels(providerConfig, strategy, force).finally(() => {
			if (providerInFlight.get(key) === discovery) providerInFlight.delete(key);
			if (
				providerInFlight.size === 0 &&
				this.#configuredDiscoveryInFlight.get(providerConfig) === providerInFlight
			) {
				this.#configuredDiscoveryInFlight.delete(providerConfig);
			}
		});
		providerInFlight.set(key, discovery);
		this.#configuredDiscoveryInFlight.set(providerConfig, providerInFlight);
		return discovery;
	}

	/**
	 * The name of a configured entry's stored list (a `discovery:` entry or an inferred vendor-protocol entry), or
	 * undefined when its listing keeps none (decision D1(b): a dynamic header, or a key sent with no scope that proves
	 * it). A non-vendor entry's list is `cfg-v1` within its adapter's namespace ({@link #configuredAdapterNamespace}):
	 * the routes its adapter asks, in order, the serving base its rows carry, the API and endpoint type they are built
	 * with, and its literal headers; a provider with a full-key helper adds the scope of the key it sends (keyed,
	 * {@link ListName}), and an entry that sends a key without one keeps none. Ollama keeps its address-only list,
	 * which literal headers or a full-key scope move to `ollama-models-v2`; Apple's on-device model keeps its own.
	 * A vendor-protocol entry's list is its reference class, `vendor-<protocol>-v2` (D1 as {@link #referenceListScope}).
	 */
	#configuredListName(providerConfig: DiscoveryProviderConfig): ListName | undefined {
		const { provider, discovery } = providerConfig;
		const headerScope = literalHeaderScope(providerConfig.headers);
		if (headerScope === undefined) return undefined;
		if (discovery.type === "apple-foundation-models") return { identity: provider };
		const { routes, servingBase } = configuredListingRoutes(providerConfig);
		const namespace = this.#configuredAdapterNamespace(providerConfig);
		const keyConfig = this.#configuredApiKey(provider);
		const route = routes[0] ?? "";
		if (providerConfig.vendorProtocol) {
			const tag = `vendor-${providerConfig.vendorProtocol}-v2` as const;
			return this.#referenceListName(provider, namespace, tag, { route }, keyConfig, providerConfig.headers);
		}
		const keyed = this.#configuredListKeyed(provider);
		if (keyed === null) return undefined;
		const endpointType = resolveProviderEndpointType(provider, providerConfig) ?? "";
		const name = (credentialScope?: string) =>
			discovery.type === "ollama"
				? resolveOllamaModelCacheProviderId(provider, providerConfig.baseUrl, { headerScope, credentialScope })
				: resolveConfiguredListCacheProviderId(namespace, {
						routes,
						servingBase,
						api: `${providerConfig.api ?? ""}|${endpointType}`,
						headerScope,
						credentialScope,
					});
		if (!keyed) return { identity: name() };
		return {
			identity: name(KEYED_LIST_IDENTITY),
			named: value => {
				const credentialScope = fullKeyCredentialScope(provider, value, route);
				return credentialScope === undefined ? undefined : name(credentialScope);
			},
			...this.#listKeyReaders(provider, keyConfig),
		};
	}

	/** A configured entry's stored list now ({@link #configuredListName}): undefined for `none` and while `pending`. */
	#configuredDiscoveryCacheProviderId(providerConfig: DiscoveryProviderConfig): string | undefined {
		const list = this.#configuredListName(providerConfig);
		return list && listNameNow(list);
	}

	/**
	 * The namespace a configured entry's adapter keeps its lists in. The versions move when the adapter's rows change
	 * shape; `cfg-v1` ({@link #configuredDiscoveryCacheProviderId}) then names one entry's list within it.
	 */
	#configuredAdapterNamespace(providerConfig: DiscoveryProviderConfig): string {
		const { provider, discovery } = providerConfig;
		const reasoning = discovery.advertisedReasoning === false ? "advertised-off-" : "";
		switch (discovery.type) {
			case "openai-models-list": {
				// context-v3 invalidates rows cached before server-advertised input
				// modalities were parsed from `/v1/models`; warm v2 rows pinned
				// vision-capable ids at `input: ["text"]` until a forced refresh.
				// context-v4 invalidates rows cached before
				// `top_provider.max_completion_tokens` was read; warm v3 rows kept
				// the bundled reference's larger output limit and the provider
				// rejected every request.
				// context-v5 invalidates rows cached before a row's advertised
				// reasoning ladder outranked the bundled reference; warm v4 rows kept
				// `reasoning: false` (ids absent from the catalog) or an inherited
				// `omitReasoningEffort`, so no effort dial appeared until a refresh.
				// context-v6 invalidates rows cached before a row's advertised
				// `reasoning_effort_map` / `reasoning_required` were kept on the
				// model; warm v5 rows stayed without the aliases, so an unsupported
				// requested effort kept clamping to the tier below and a thinking-off
				// request could reach a route that rejects it.
				// context-v7 invalidates rows cached before a row's OpenRouter-style
				// `pricing` was read; warm v6 rows reported $0 cost (issue #15655).
				// context-v8 respects explicit price units and embedding input rates.
				// context-v9 invalidates rows cached before the OpenRouter-style
				// `reasoning: { supported_efforts, default_effort, mandatory }` object
				// was read; warm v8 rows kept the guessed ladder and no `none` off-switch.
				// context-v10 invalidates rows cached before a row's flat `context_window`
				// was read (warm v9 rows kept the 128K default for ids absent from the
				// bundled catalog) and rows that borrowed another provider's
				// `supportsReasoningEffort` pin.
				// `injectV1: false` additionally splits off its own namespace: rows
				// cached from the `/v1`-injected URL can hold a different (smaller)
				// model set and must never satisfy a bare provider's cache read.
				const bare = discovery.injectV1 === false ? "bare-" : "";
				return `${provider}:openai-models-list-${bare}${reasoning}context-v10`;
			}
			case "proxy":
				// proxy-v2 invalidates rows cached before a proxy row's advertised
				// reasoning ladder was read; warm v1 rows (stored under the bare
				// provider id) pinned gateway ids at `reasoning: false`. The opt-out
				// gets its own namespace for the same reason it does above: under the
				// `offline` strategy nothing else would refetch the other mode's rows.
				// context-v7 invalidates rows cached before the `reasoning` object
				// ladder was read, as context-v9 does for openai-models-list above.
				// context-v8 invalidates rows cached before a row's flat
				// `context_window` was read or that borrowed another provider's
				// effort pin, as context-v10 does for openai-models-list above.
				return `${provider}:proxy-v2-${reasoning}context-v8`;
			case "lm-studio":
				// LM Studio rows go through the openai-models-list parser. context-v2
				// invalidates rows cached before a row's flat `context_window` was
				// read or that borrowed another provider's effort pin; the opt-out
				// splits off as above.
				return `${provider}:lm-studio-${reasoning}context-v2`;
			case "litellm":
				// rich-v11 invalidates rows that borrowed another provider's
				// reasoning-effort pin, and `/v1/models` fallback rows cached before a
				// flat `context_window` was read or that borrowed its effort map.
				// rich-v10 invalidates rows that took `/model_group/info`'s defaulted
				// `supports_function_calling: false` as `supportsTools: false` (#21061).
				// rich-v9 invalidates rows cached before `reasoning_effort_levels` was
				// read from per-deployment `model_info`.
				// rich-v8 invalidates rosters the `/v1/models` fallback cached before the
				// `reasoning` object ladder was read. The namespace follows the config,
				// not the path that answered, so rich rosters refetch once as well.
				// rich-v7 invalidates incomplete /v2/model/info rosters cached before
				// pagination. rich-v6 moved decisions-mode groups to the Decisions
				// runner; rich-v5 filtered known non-conversational modes. Bump this
				// namespace alongside the catalog package's `litellm:rich-vN` when
				// discovery behavior changes.
				return `${provider}:litellm-rich-v13`;
			default:
				return `${provider}:${discovery.type}`;
		}
	}

	/**
	 * The exact lists a configured entry's earlier builder named, which a successful write of its current list retires
	 * (`supersedes`): the old adapter namespace of a non-vendor entry, the `vendor-<protocol>-v1` list of a
	 * vendor-protocol entry. Never the bare provider id or an Ollama id, which other readers share.
	 */
	#configuredSupersedes(providerConfig: DiscoveryProviderConfig): string[] {
		const { provider, discovery } = providerConfig;
		if (!providerConfig.vendorProtocol) {
			return legacyConfiguredCacheProviderIds({
				provider,
				discoveryType: discovery.type,
				injectV1: discovery.injectV1,
				advertisedReasoning: discovery.advertisedReasoning,
			});
		}
		return legacyReferenceClassCacheProviderIds({
			kind: "vendor",
			provider,
			vendorProtocol: providerConfig.vendorProtocol,
			baseUrl: providerConfig.baseUrl ?? "",
			configuredKey: this.#configuredApiKey(provider),
			injectV1: discovery.injectV1,
			advertisedReasoning: discovery.advertisedReasoning,
			headers: providerConfig.headers,
		});
	}

	#isDiscoveryCacheOlderThanModelsConfig(cacheUpdatedAt: number): boolean {
		const configMtime = this.#modelsConfigFile.getMtimeMs();
		return configMtime !== null && cacheUpdatedAt < Math.floor(configMtime);
	}

	async #discoverProviderModels(
		providerConfig: DiscoveryProviderConfig,
		strategy: ModelRefreshStrategy,
		forceLocalProbe: boolean,
	): Promise<ConfiguredPassAnswer> {
		const providerId = providerConfig.provider;
		// The pass's guard, captured before it awaits anything: the generation it is asked in and the binding it is
		// asked under. A move of either fences the pass, also when the key goes to another and back; its answer and its
		// state land only under both (`#currentConfiguredResults`).
		const generation = this.#endpointGenerations.get(providerId) ?? 0;
		const proof = proofKey(this.#bindings.get(providerId));
		const stamped = (
			answer: ConfiguredModelDiscoveryResult,
			state?: ProviderDiscoveryState,
		): ConfiguredPassAnswer => ({
			...answer,
			stamp: { generation, proof, state },
		});
		// An entry that keeps no stored list (decision D1(b)) reads and writes none: its manager asks the endpoint. A
		// keyed list is the one the value of the key the pass sends names: the pass resolves that key first, which runs
		// a `!command` with no stored output, so a first pass reads and writes the list its key names.
		const list = this.#configuredListName(providerConfig);
		const listKey =
			list?.named === undefined
				? undefined
				: await this.#sentListKey(providerId, this.#configuredApiKey(providerId));
		const storedList = list && listNameFor(list, listKey);
		const listHolds = listNameHolds(list, listKey);
		const cacheProviderId = storedList ?? this.#configuredAdapterNamespace(providerConfig);
		// A vendor-protocol entry's list stands as long as a redirected built-in provider's does.
		const cacheTtlMs = providerConfig.vendorProtocol ? ENDPOINT_ROSTER_CACHE_TTL_MS : DEFAULT_CACHE_TTL_MS;
		const cached =
			storedList === undefined ? null : readModelCache<Api>(storedList, cacheTtlMs, Date.now, this.#cacheDbPath);
		const cacheOlderThanConfig = cached !== null && this.#isDiscoveryCacheOlderThanModelsConfig(cached.updatedAt);
		const bypassFreshCache = strategy === "online-if-uncached" && providerConfig.discovery.type === "llama.cpp";
		let effectiveStrategy =
			strategy === "online-if-uncached" && (cacheOlderThanConfig || bypassFreshCache) ? "online" : strategy;
		// The manager's own rule: an expired row, or a non-authoritative one past its retry interval, is refetched.
		const willFetch = shouldFetchRemoteSources(
			effectiveStrategy,
			cached?.fresh === true,
			cached?.authoritative === true,
			cached ? Date.now() - cached.updatedAt : Number.POSITIVE_INFINITY,
		);
		// The entry's configured key, address and headers, with the values its key and headers read now: another value
		// (an environment variable that changed) is another list, which this pass never asks with.
		const startKey = this.#configuredDiscriminator(providerConfig.provider);
		// The pass registers its address and key before the auth preflight. If either changes,
		// #abortMovedConfiguredPasses aborts the pass, including its fetch and pending cache write; a move of its
		// generation aborts it through the owner's signal. Aborting does not undo a request already sent or a cache
		// write already committed.
		const startRoster = rosterKey(this.rosterPlan(providerId));
		const owner = this.#ownerSignal(providerId, generation);
		const pass = {
			onRoute: () =>
				(this.#endpointGenerations.get(providerId) ?? 0) === generation &&
				this.#discoverableProviders.some(p => p.provider === providerId && p.baseUrl === providerConfig.baseUrl) &&
				!this.#vendorEntryMoved(providerConfig) &&
				this.#configuredDiscriminator(providerId) === startKey &&
				rosterKey(this.rosterPlan(providerId)) === startRoster,
			route: new AbortController(),
		};
		const signal = AbortSignal.any([pass.route.signal, owner]);
		this.#configuredPasses.add(pass);
		// The key the pass prepared with, which every page of its list sends (`#discoveryContext`).
		let preparedKey: Promise<string | undefined> | undefined;
		const requiresAuth = !this.#keylessProviders.has(providerConfig.provider);
		if (requiresAuth && willFetch) {
			let apiKey: string | undefined;
			try {
				apiKey = await this.#peekApiKeyForProvider(providerConfig.provider);
			} catch (error) {
				this.#configuredPasses.delete(pass);
				throw error;
			}
			// The guard moved while the key resolved: the preparation is stale, and the pass asks nothing.
			if (signal.aborted || !pass.onRoute()) {
				this.#configuredPasses.delete(pass);
				return stamped({ models: [], replaceRuntimeModels: false });
			}
			if (!isAuthenticated(apiKey)) {
				this.#lastDiscoveryWarnings.delete(providerConfig.provider);
				this.#configuredPasses.delete(pass);
				return stamped(
					{
						models: cached ? this.#normalizeDiscoverableModels(providerConfig, cached.models) : [],
						replaceRuntimeModels: false,
					},
					{
						provider: providerConfig.provider,
						status: "unauthenticated",
						optional: providerConfig.optional ?? false,
						stale: cached !== null,
						fetchedAt: cached?.updatedAt,
						models: cached?.models.map(model => model.id) ?? [],
					},
				);
			}
			preparedKey = Promise.resolve(apiKey);
		}

		const discoveryType = providerConfig.discovery.type;
		const optionalLocal =
			providerConfig.optional &&
			(discoveryType === "ollama" || discoveryType === "llama.cpp" || discoveryType === "lm-studio");
		let finishLocalProbe: ((cooldownMs: number) => void) | undefined;
		let skipLocalProbe = false;
		if (optionalLocal && willFetch) {
			const key = JSON.stringify([
				providerId,
				discoveryType,
				providerConfig.baseUrl,
				providerConfig.fallbackBaseUrls,
			]);
			let reservation = claimLocalModelDiscoveryProbe(key, forceLocalProbe, this.#cacheDbPath);
			if (reservation === "running") {
				const deadline = performance.now() + LOCAL_PROBE_JOIN_MS;
				do {
					await Bun.sleep(LOCAL_PROBE_POLL_MS);
					reservation = claimLocalModelDiscoveryProbe(key, false, this.#cacheDbPath);
				} while (reservation === "running" && performance.now() < deadline);

				if (typeof reservation === "function" && storedList !== undefined) {
					// The leader releases only after the positive row lands. Replay it
					// even for llama.cpp, whose normal refresh rechecks a warm roster.
					const latest = readModelCache<Api>(storedList, DEFAULT_CACHE_TTL_MS, Date.now, this.#cacheDbPath);
					if (
						latest?.fresh &&
						latest.authoritative &&
						!this.#isDiscoveryCacheOlderThanModelsConfig(latest.updatedAt)
					) {
						effectiveStrategy = "online-if-uncached";
					}
				}
			}
			if (typeof reservation === "function") finishLocalProbe = reservation;
			else skipLocalProbe = reservation !== undefined;
		}
		let localProbeUnavailable = false;
		let discoveryError: string | undefined;
		let discoveryAuthRejected = false;
		const discoveryContext = this.#discoveryContext(
			providerId,
			() => (preparedKey ??= this.getApiKeyForProvider(providerId)),
		);
		// A vendor-protocol entry checks its route before each list request. Redirect hops
		// share that request's abort signal and carry no headers to another origin.
		const routed = this.#sendForOwner(
			providerConfig.vendorProtocol ? withCredentialBoundary(discoveryContext.fetch) : discoveryContext.fetch,
			signal,
		);
		const sendOnRoute: FetchImpl = Object.assign(
			async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
				if (!pass.onRoute()) pass.route.abort(new DOMException("the provider entry moved", "AbortError"));
				if (!this.#owner) this.#requestEvidence.add(providerId);
				return routed(input, init);
			},
			{ preconnect: routed.preconnect },
		);
		const fetchDynamicModels = async (): Promise<readonly ModelSpec<Api>[] | null> => {
			try {
				// A vendor entry's list carries only the entry's own configured headers, as before: a
				// registration's headers are bound to no address there, so they never reach it.
				const resolvedHeaders = await withConfigDependencySink(this.#dependencySink(providerId), () =>
					resolveConfigHeaders(providerConfig.headers),
				);
				const requestConfig = { ...providerConfig, headers: resolvedHeaders };
				// The manager caches what the endpoint said; `modelOverrides` apply to the
				// rows it returns, so a removed override leaves nothing behind in the cache.
				const models = await discoverModelsByProviderType(requestConfig, {
					...discoveryContext,
					fetch: sendOnRoute,
				});
				this.#lastDiscoveryWarnings.delete(providerId);
				return models.map(toModelSpec);
			} catch (error) {
				// An entry that moved is no failure of its new route's.
				if (signal.aborted) return null;
				if (optionalLocal && error instanceof DiscoveryEndpointUnavailableError) {
					localProbeUnavailable = true;
					this.#lastDiscoveryWarnings.delete(providerId);
					return null;
				}
				discoveryError = error instanceof Error ? error.message : String(error);
				// A 401/403 means the endpoint is reachable but rejected the
				// request's credentials (or the keyless assumption). Surface it
				// as an auth failure instead of a generic outage so the hub can
				// tell the user to sign in (issue #12281).
				discoveryAuthRejected = isDiscoveryAuthRejection(error);
				return null;
			}
		};

		const providerOverride = this.#providerOverrides.get(providerId);
		const cachedHeaderResolver = this.#canRestoreConfiguredDiscoveryHeaders(providerId)
			? createConfigHeaderResolver([providerOverride?.headers], {
					authHeader: providerOverride?.authHeader,
					apiKeyConfig: providerOverride?.apiKey,
				})
			: undefined;
		const manager = createModelManager<Api>({
			providerId,
			staticModels: [],
			restoreCachedHeaders: cachedHeaderResolver ? () => ({ resolveHeaders: cachedHeaderResolver }) : undefined,
			cacheDbPath: this.#cacheDbPath,
			cacheProviderId,
			reuse: storedList === undefined ? "none" : "scoped",
			// Only this list's successful write retires the lists the entry's earlier builder named.
			supersedes: storedList === undefined ? undefined : this.#configuredSupersedes(providerConfig),
			cacheTtlMs,
			fetchDynamicModels,
			shouldWriteCache: pass.onRoute,
			// Checked again inside the write transaction: a write admitted before the entry, its key, the value its list
			// is named by or the binding it was asked under moved stores nothing after.
			proof: () => pass.onRoute() && proofKey(this.#bindings.get(providerId)) === proof && listHolds(),
		});
		let result: ModelResolutionResult<Api>;
		try {
			result = await manager.refresh(skipLocalProbe ? "offline" : effectiveStrategy, signal);
		} catch (error) {
			// An aborted pass returns no models. Landing checks that the entry is still active and that the pass is
			// in its provider's generation and binding (`#currentConfiguredResults`).
			if (signal.aborted) return stamped({ models: [], replaceRuntimeModels: false });
			throw error;
		} finally {
			this.#configuredPasses.delete(pass);
			finishLocalProbe?.(localProbeUnavailable ? DISCOVERY_RETRY_INTERVAL_MS : 0);
		}
		if (signal.aborted) return stamped({ models: [], replaceRuntimeModels: false });
		const status =
			discoveryError || localProbeUnavailable || skipLocalProbe
				? result.models.length > 0
					? "cached"
					: discoveryAuthRejected
						? "unauthenticated"
						: "unavailable"
				: effectiveStrategy === "offline"
					? cached
						? "cached"
						: "idle"
					: result.models.length > 0
						? "ok"
						: "empty";
		if (discoveryError) {
			this.#warnProviderDiscoveryFailure(providerConfig, discoveryError);
		}
		// The state lands with the answer, only under the pass's guard (`#landRuntimeDiscoveries`).
		return stamped(
			{
				models: this.#applyProviderModelOverrides(
					providerId,
					this.#normalizeDiscoverableModels(
						providerConfig,
						this.#applyProviderCompat(providerConfig.compat, result.models),
					),
				),
				replaceRuntimeModels: result.source === "provider",
			},
			{
				provider: providerId,
				status,
				optional: providerConfig.optional ?? false,
				stale:
					result.stale || status === "cached" || ((cacheOlderThanConfig || bypassFreshCache) && status !== "ok"),
				fetchedAt: result.updatedAt ?? cached?.updatedAt,
				models: result.models.map(model => model.id),
				error: discoveryError,
			},
		);
	}

	/**
	 * Fetch for one provider's discovery requests: honors `PI_PROXY_<PROVIDER>` (then
	 * `PI_PROXY`) the same way the provider's inference transport does.
	 */
	#discoveryFetch(provider: string): FetchImpl {
		return wrapFetchForProxy(this.#fetch, provider);
	}

	/**
	 * The context of `provider`'s configured discovery pass. `preparedKey` gives the key the pass prepared with,
	 * resolved once: every request of one listing, each page included, sends that key, and no later lookup can put
	 * another key's answer under it. When the endpoint refuses that key (a 401 or 403), the pass prepares again
	 * through the provider's rotating resolver (the key read again, else another of its keys) and lists again from
	 * the first page with the new key alone, so no answer mixes pages of two keys.
	 */
	#discoveryContext(provider: string, preparedKey: () => Promise<string | undefined>): DiscoveryContext {
		return {
			fetch: this.#discoveryFetch(provider),
			getBearerApiKeyResolver: async requested => {
				if (requested !== provider) {
					const apiKey = await this.getApiKeyForProvider(requested);
					return isDiscoveryBearerApiKey(apiKey) ? this.resolver(requested) : undefined;
				}
				const apiKey = await preparedKey();
				if (!isDiscoveryBearerApiKey(apiKey)) return undefined;
				const retry = this.resolver(provider);
				// The retry's forced refresh drops the key's `!command` result, which is not a key event: the pass
				// follows the key it resolves itself, and is not fenced by its own refresh.
				const resolve: ApiKeyResolver = context =>
					context.error === undefined ? apiKey : this.#writeKeys(() => retry(context));
				return resolve;
			},
		};
	}

	#nonResolvingDiscoveryContext(provider: string): DiscoveryContext {
		return {
			fetch: this.#discoveryFetch(provider),
			getBearerApiKeyResolver: async () => undefined,
		};
	}

	#warnProviderDiscoveryFailure(providerConfig: DiscoveryProviderConfig, error: string): void {
		const previous = this.#lastDiscoveryWarnings.get(providerConfig.provider);
		if (previous === error) {
			return;
		}
		this.#lastDiscoveryWarnings.set(providerConfig.provider, error);
		const { baseUrl } = providerConfig;
		const url = baseUrl && redactUrlForLog(baseUrl);
		logger.warn("model discovery failed for provider", {
			provider: providerConfig.provider,
			url,
			error,
		});
		// An env var silently redirected a built-in provider the user never
		// configured; a log line alone leaves its failures untraceable.
		const endpointEnv = this.#implicitProviderEndpointEnv.get(providerConfig.provider);
		if (endpointEnv && baseUrl && url) {
			const provider = providerConfig.provider;
			// The endpoint env var may embed `user:pass@`, and fetch errors can echo it.
			const detail = error.replaceAll(baseUrl, url).replace(URL_USERINFO_RE, "$1").replace(/\s+/g, " ").trim();
			this.#configWarnings.push(
				`Built-in ${provider} provider: model discovery at ${url} (from ${endpointEnv}) failed. Fix or unset ${endpointEnv}, or add "${provider}" to disabledProviders. Error: ${detail}`,
			);
		}
	}

	async #discoverBuiltInProviderModels(
		strategy: ModelRefreshStrategy,
		providerFilter: ReadonlySet<string> | undefined,
		credentialScoped: CredentialScopedCacheDiscovery | undefined,
		partial: PartialDiscoveryLandings | undefined,
		ledger: DiscoveryPassLedger,
	): Promise<BuiltInDiscoveryResult> {
		// Skip providers already handled by configured discovery (e.g. user-configured ollama with discovery.type)
		const configuredDiscoveryProviders = new Set(this.#activeConfiguredDiscoveries().map(p => p.provider));
		const sources = this.#builtInDiscoverySources(
			strategy,
			providerFilter,
			configuredDiscoveryProviders,
			credentialScoped,
			ledger,
		);
		const writesBefore = getModelCacheWriteStats();
		// Online, each provider fetches as soon as its own key resolves: an OAuth
		// refresh can take many seconds and must not hold the others back.
		const online = partial && (await this.#discoverBuiltInSourcesOnline(sources, strategy, partial, ledger));
		const managerOptions = (await Promise.all(sources.map(source => source.options))).filter(
			options => options !== undefined,
		);
		const replaceRuntimeProviders = new Set<string>();
		// With the last pass credential gone, there is no manager to return a
		// replacement roster. Drop the old workspace's layer rather than keeping Max;
		// its state goes with it when the pass lands (`#commitPassStates`).
		if (
			(!providerFilter || providerFilter.has(STENCIL_PROVIDER)) &&
			!configuredDiscoveryProviders.has(STENCIL_PROVIDER) &&
			this.#providerDiscoveryStates.has(STENCIL_PROVIDER) &&
			!managerOptions.some(options => options.providerId === STENCIL_PROVIDER)
		) {
			ledger.states.set(STENCIL_PROVIDER, undefined);
			replaceRuntimeProviders.add(STENCIL_PROVIDER);
		}
		if (managerOptions.length === 0) {
			return { models: [], authoritativeProviders: new Set(), replaceRuntimeProviders };
		}
		const discoveries =
			online ?? (await this.#discoverBuiltInSourcesOffline(managerOptions, strategy, credentialScoped, ledger));
		const writesAfter = getModelCacheWriteStats();
		const rewrittenRows = writesAfter.payloadWrites - writesBefore.payloadWrites;
		if (rewrittenRows > MODEL_CACHE_REWRITE_LOG_THRESHOLD) {
			// Unchanged snapshots only advance a small freshness row; a burst of
			// full payload rewrites means catalogs really changed (or a cache
			// policy switch replaced them) and is worth seeing in debug logs.
			// A stored list's name can hold what names a private route, so only its provider, its first part, is logged.
			const rewritten = writesAfter.recentPayloadProviders.slice(-rewrittenRows);
			logger.debug("model refresh rewrote many model cache rows", {
				rows: rewrittenRows,
				bytes: writesAfter.payloadBytes - writesBefore.payloadBytes,
				providers: [...new Set(rewritten.map(list => list.split(":", 1)[0]))],
				strategy,
			});
		}
		const authoritativeProviders = new Set<string>();
		const models: Model<Api>[] = [];
		for (const discovery of discoveries) {
			models.push(...discovery.models);
			for (const provider of discovery.authoritativeProviders) {
				authoritativeProviders.add(provider);
			}
			for (const provider of discovery.replaceRuntimeProviders) {
				replaceRuntimeProviders.add(provider);
			}
		}
		return { models, authoritativeProviders, replaceRuntimeProviders };
	}

	/** Discovers every source concurrently, handing each provider's result to `partial` as it settles. */
	async #discoverBuiltInSourcesOnline(
		sources: readonly BuiltInDiscoverySource[],
		strategy: ModelRefreshStrategy,
		partial: PartialDiscoveryLandings,
		ledger: DiscoveryPassLedger,
	): Promise<BuiltInDiscoveryResult[]> {
		const managerCounts = new Map<string, number>();
		for (const { providerId } of sources) managerCounts.set(providerId, (managerCounts.get(providerId) ?? 0) + 1);
		const discoveries = await Promise.all(
			sources.map(async ({ providerId, options }) => {
				const managerOptions = await options;
				if (!managerOptions) return undefined;
				const discovery = await this.#discoverWithModelManager(
					managerOptions,
					strategy,
					ledger,
					undefined,
					undefined,
				);
				// Several managers of one provider form one composite, which only lands whole.
				if (managerCounts.get(providerId) === 1) partial.addBuiltIn(providerId, discovery);
				return discovery;
			}),
		);
		return discoveries.filter(discovery => discovery !== undefined);
	}

	/** Reads every manager's cached rows, reusing the launch's hits where nothing changed since. */
	#discoverBuiltInSourcesOffline(
		managerOptions: readonly ModelManagerOptions<Api>[],
		strategy: ModelRefreshStrategy,
		credentialScoped: CredentialScopedCacheDiscovery | undefined,
		ledger: DiscoveryPassLedger,
	): Promise<BuiltInDiscoveryResult[]> {
		// A provider with multiple managers (e.g. special discovery plus an
		// extension override) lands a composite; no single cache hit proves it.
		const startup = credentialScoped?.startup;
		const launchPass = startup && startup.revision === this.#startupCacheRevision() ? startup : undefined;
		const managerCounts = launchPass ? new Map<string, number>() : undefined;
		if (managerCounts) {
			for (const { providerId } of managerOptions) {
				managerCounts.set(providerId, (managerCounts.get(providerId) ?? 0) + 1);
			}
		}
		const tracksLaunchHit = (options: ModelManagerOptions<Api>) =>
			Boolean(options.cacheProviderId) &&
			managerCounts?.get(options.providerId) === 1 &&
			!options.restoreCachedHeaders;
		const pending = launchPass
			? managerOptions.filter(
					options => !tracksLaunchHit(options) || !this.#reuseStartupModelCache(options, launchPass),
				)
			: managerOptions;
		// Read this pass's exact credential namespaces together. An absent member is a
		// confirmed miss, not an instruction for its manager to query SQLite again.
		const snapshots =
			strategy === "offline" && pending.length > 1
				? readModelCaches<Api>(
						pending.map(options => options.cacheProviderId ?? options.providerId),
						DEFAULT_CACHE_TTL_MS,
						Date.now,
						this.#cacheDbPath,
					)
				: undefined;
		return Promise.all(
			pending.map(options =>
				this.#discoverWithModelManager(
					options,
					strategy,
					ledger,
					snapshots,
					launchPass && tracksLaunchHit(options) ? launchPass : undefined,
				),
			),
		);
	}

	/**
	 * Resolve the key built-in discovery uses for `providerId`. `cacheProviderId`
	 * is the namespace probed to skip an OAuth refresh while its cache is fresh;
	 * `undefined` for a credential-scoped catalog, whose namespace only the
	 * account's credential determines (the write side hashes it in).
	 */
	async #resolveBuiltInDiscoveryApiKey(
		providerId: string,
		strategy: ModelRefreshStrategy,
		cacheProviderId: string | undefined,
		authoritative: boolean,
	): Promise<string | undefined> {
		const peekedKey = await this.#peekApiKeyForProvider(providerId);
		if (isAuthenticated(peekedKey)) {
			return peekedKey;
		}
		if (strategy === "offline") {
			// Offline discovery only reads the cache. An expired access token still
			// names its account (Cursor scopes rows on the JWT subject), so it keys
			// the same row the last online pass wrote with the then-live token.
			if (cacheProviderId !== undefined) return peekedKey;
			return (await this.#peekApiKeyForProvider(providerId, { includeExpired: true })) ?? peekedKey;
		}
		const oauthCredentials = getOAuthCredentialsForProvider(this.authStorage, providerId);
		if (oauthCredentials.length === 0) {
			return peekedKey;
		}
		// Authoritative providers prune bundled models only when their manager is
		// actually constructed, which needs an authenticated key. A fresh cache does
		// not let us skip the refresh here: with an expired OAuth token peekedKey is
		// undefined, the manager is never added, and stale bundled models survive the
		// full cache TTL. So only take the no-refresh shortcut for non-authoritative
		// providers, whose bundled models stay visible regardless.
		// A credential-scoped catalog has no credential-less namespace to probe,
		// and only its manager can load the account's rows, so it always refreshes.
		if (strategy === "online-if-uncached" && !authoritative && cacheProviderId !== undefined) {
			// Built-in managers use the catalog's default TTL: only refresh when the manager will actually fetch.
			const cache = readModelCache<Api>(cacheProviderId, DEFAULT_CACHE_TTL_MS, Date.now, this.#cacheDbPath);
			const cacheAgeMs = cache ? Date.now() - cache.updatedAt : Number.POSITIVE_INFINITY;
			if (!shouldFetchRemoteSources(strategy, cache?.fresh === true, cache?.authoritative === true, cacheAgeMs)) {
				return peekedKey;
			}
		}
		try {
			return await this.getApiKeyForProvider(providerId);
		} catch (error) {
			logger.debug("OAuth refresh failed during model discovery preflight", {
				provider: providerId,
				error: error instanceof Error ? error.message : String(error),
			});
			return peekedKey;
		}
	}

	#hasStartupDiscoveryAuth(provider: string): boolean {
		return (
			this.#keylessProviders.has(provider) ||
			this.authStorage.keys.source(provider, { env: "aliases" }) !== undefined ||
			this.authStorage.keys.keyless(provider) ||
			this.authStorage.credentials.hasOAuth(provider)
		);
	}

	#canUseDescriptorWithoutAuth(descriptor: ProviderDescriptor): boolean {
		const { providerId } = descriptor;
		return (
			descriptor.allowUnauthenticated === true ||
			(MODELS_DEV_CATALOG_PROVIDER_ID_LOOKUP[providerId] === true && !descriptor.dynamicModelsAuthoritative) ||
			(providerId === "vllm" &&
				(this.#runtimeProviderOverrides.has(providerId) ||
					this.#providerOverrides.has(providerId) ||
					this.#keylessProviders.has(providerId)))
		);
	}

	/**
	 * `generation`: the discovery generation of the pass these options serve
	 * (`#endpointGenerations`); the current one when no pass will run them.
	 */
	#createDescriptorModelManagerOptions(
		descriptor: ProviderDescriptor,
		apiKey: string | undefined,
		generation = this.#endpointGenerations.get(descriptor.providerId) ?? 0,
	): ModelManagerOptions<Api> {
		const providerBaseUrl = this.#descriptorBaseUrl(descriptor.providerId);
		const redirected = this.#takesRosterFromEndpoint(descriptor.providerId);
		// Check the owner before each list request (including pages and retries). An owner
		// change aborts the transport but cannot undo a request it already sent.
		const owner = this.#ownerSignal(descriptor.providerId, generation);
		const discoveryConfig = {
			apiKey: isDiscoveryBearerApiKey(apiKey) ? apiKey : undefined,
			baseUrl: providerBaseUrl,
			baseUrlApis: this.#endpointApis(descriptor.providerId, this.#providerOverrides.get(descriptor.providerId)),
			fetch: this.#sendForOwner(
				redirected
					? this.#withEndpointHeaders(descriptor.providerId, providerBaseUrl)
					: this.#discoveryFetch(descriptor.providerId),
				owner,
			),
			// The models.dev catalog is shared across providers: one provider's proxy must not carry it.
			catalogFetch: this.#fetch,
			redirected,
		};
		const preparedConfig =
			getProviderDefinition(descriptor.providerId)?.prepareModelDiscovery?.(discoveryConfig) ?? discoveryConfig;
		let managerOptions = this.#withRuntimeDiscovery(descriptor.createModelManagerOptions(preparedConfig), apiKey);
		// A list another key named is never read for this one: no prefix fallback (another key's list says nothing of
		// what this endpoint serves the key in force).
		const { cacheProviderId: ownCacheProviderId } = managerOptions;
		const fetchVendorModels = managerOptions.fetchDynamicModels;
		// A redirected built-in caches under the endpoint-scoped id the startup read names
		// (`#resolveStartupModelCacheProviderId`), whether its rows come from a dynamic fetch
		// or only from the shared catalog. Managers with an explicit namespace (aggregators and
		// local servers) keep their own. A redirected vendor that lists the endpoint's models
		// keeps only its own model classes, by the endpoint test the roster uses
		// (`isVendorEndpoint`); an endpoint whose list is the provider's roster
		// (`#takesRosterFromEndpoint`) also keeps an id in no known class.
		const ownsCacheScope =
			providerBaseUrl !== undefined &&
			ownCacheProviderId === undefined &&
			isGeneratedProvider(descriptor.providerId);
		const scopesCache = ownsCacheScope && !isProviderCatalogEndpointUrl(descriptor.providerId, providerBaseUrl);
		const filtersFamilies =
			ownsCacheScope &&
			MULTI_VENDOR_HOST_PROVIDER_IDS[descriptor.providerId] !== true &&
			descriptor.listsEndpointModels !== false &&
			isVendorEndpoint(descriptor.providerId, providerBaseUrl) === false;
		if (scopesCache || filtersFamilies) {
			managerOptions = {
				...managerOptions,
				...(scopesCache && {
					cacheProviderId: resolveModelCacheProviderId(descriptor.providerId, { baseUrl: providerBaseUrl }),
				}),
				...(filtersFamilies &&
					fetchVendorModels && {
						fetchDynamicModels: async (signal?: AbortSignal) => {
							const models = await fetchVendorModels(signal);
							if (!models) return null;
							// An id of another vendor's family is never offered, also where the endpoint's
							// list is the roster.
							return models.filter(
								model =>
									providerOwnsModelId(descriptor.providerId, model.id) ||
									(redirected &&
										classifyModel(descriptor.providerId, model.id, { lenient: true }).class === "unknown"),
							);
						},
					}),
			};
		}
		const modelsDev = managerOptions.modelsDev
			? { ...managerOptions.modelsDev, additiveOnly: true }
			: modelsDevCatalogFallback(descriptor.providerId, this.#fetch);
		const shouldWriteCache = managerOptions.shouldWriteCache;
		const withModelsDev: ModelManagerOptions<Api> = {
			...managerOptions,
			...(modelsDev && { modelsDev }),
			// Skip starting a cache write if the provider has changed owners.
			shouldWriteCache: () =>
				!owner.aborted &&
				(this.#endpointGenerations.get(descriptor.providerId) ?? 0) === generation &&
				(shouldWriteCache?.() ?? true),
		};
		if (!redirected) return withModelsDev;
		// A redirected endpoint's model list is the roster: a successful fetch prunes
		// the bundled slice to what it listed, of every kind, in its own namespace
		// (the one startup reads), and what it says about a listed model replaces the
		// catalog's. Every built-in manager that lists models records each row's
		// description there (`"described"`), so a field the endpoint omits keeps the
		// catalog's value, the shared catalog's included; other managers replace the catalog's rows.
		// An endpoint that keeps no stored list (decision D1(b)) reads and writes none; only its own list's write
		// retires the `endpoint-v3` list the earlier builder named. A keyed list is the one the key it sends names.
		const keyed = this.#storedRosterSource(descriptor.providerId)?.keyed
			? this.#storedKeyedList(descriptor.providerId)
			: undefined;
		const storedList = keyed
			? listNameFor(keyed, isAuthenticated(apiKey) ? apiKey : undefined)
			: this.#resolveStartupModelCacheProviderId(descriptor.providerId);
		const listHolds = listNameHolds(keyed, apiKey);
		return {
			...withModelsDev,
			cacheProviderId:
				storedList ?? resolveModelCacheProviderId(descriptor.providerId, { baseUrl: providerBaseUrl }),
			reuse: storedList === undefined ? "none" : "scoped",
			supersedes: storedList === undefined ? undefined : this.#endpointSupersedes(descriptor.providerId),
			proof: keyed ? () => (withModelsDev.proof?.() ?? true) && listHolds() : withModelsDev.proof,
			dynamicModelsAuthoritative:
				withModelsDev.dynamicModelsAuthoritative || withModelsDev.fetchDynamicModels !== undefined,
			dynamicInputAuthoritative: withModelsDev.dynamicInputAuthoritative === "described" ? "described" : true,
			dynamicReasoningAuthoritative:
				withModelsDev.dynamicReasoningAuthoritative === "described" ? "described" : true,
			retainedRowsAuthoritative: true,
			dynamicKindsAuthoritative: true,
			cacheTtlMs: ENDPOINT_ROSTER_CACHE_TTL_MS,
		};
	}

	/**
	 * `#discoveryFetch`, adding to each request bound for the origin of `baseUrl` the headers
	 * configured **for that address**: that endpoint may answer its model list by
	 * them (an account tag), as it answers the model requests that carry them. A layer configured for
	 * another address, such as a models.yml entry a runtime registration moved away from, contributes
	 * none of its headers. A header the request sets itself (its credential) wins.
	 *
	 * Every request, with configured headers or none, follows its redirects through
	 * `withCredentialBoundary`.
	 */
	#withEndpointHeaders(providerId: string, baseUrl: string | undefined): FetchImpl {
		const address = baseUrl === undefined ? undefined : endpointAddress(baseUrl);
		const origin = address ? URL.parse(address)?.origin : undefined;
		const fetchImpl = this.#discoveryFetch(providerId);
		if (!address || !origin) return withCredentialBoundary(fetchImpl);
		const bounded = withCredentialBoundary(fetchImpl);
		const withHeaders = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const url = input instanceof Request ? input.url : String(input);
			if (URL.parse(url)?.origin !== origin) return bounded(input, init);
			const headers = new Headers(input instanceof Request ? input.headers : undefined);
			for (const [name, value] of new Headers(init?.headers)) headers.set(name, value);
			// The request records which configured header commands it used: one it shadows with a header of its own
			// (its credential) is not run, and is no dependency of what it lists.
			if (!this.#owner) this.#requestEvidence.add(providerId);
			await withConfigDependencySink(this.#dependencySink(providerId), () =>
				resolveModelListHeaders(headers, this.#endpointListHeaders(providerId, address), init?.signal ?? undefined),
			);
			return await bounded(url, { ...init, headers });
		};
		return Object.assign(withHeaders, { preconnect: fetchImpl.preconnect });
	}

	/**
	 * The configured headers of every layer whose address is `address` (compared as configured, path
	 * included, so `/team-a/v1` and `/team-b/v1` on one host are two addresses): the models.yml
	 * override's when it names that address, the runtime registrations' when they do, and both when
	 * both do. Registrations that set no address of their own add their headers to the override's, as
	 * before. A later layer's value wins over an earlier one's whatever the name's case.
	 */
	#endpointListHeaders(providerId: string, address: string): Record<string, string> | undefined {
		const file = this.#providerOverrides.get(providerId);
		const at = (candidate: string | undefined): boolean =>
			candidate !== undefined && endpointAddress(candidate) === address;
		const recorded = this.#runtimeAddressHeaders.get(providerId);
		const sources =
			recorded?.baseUrl === undefined
				? [file?.headers, recorded?.headers]
				: [at(file?.baseUrl) ? file?.headers : undefined, at(recorded.baseUrl) ? recorded.headers : undefined];
		let headers: Record<string, string> | undefined;
		for (const source of sources) {
			if (!source) continue;
			for (const [name, value] of Object.entries(source)) {
				(headers ??= Object.create(null))[name.toLowerCase()] = value;
			}
		}
		return headers;
	}

	/**
	 * Every configured value a list request of `providerId` can carry as a header, at any address it lists: the
	 * file's and a registration's provider headers ({@link #endpointListHeaders}) and a configured discovery entry's.
	 * A model's own headers go only on requests for that model, never on a list request.
	 */
	#listHeaderValues(providerId: string): string[] {
		const entry = this.#discoverableProviders.find(candidate => candidate.provider === providerId);
		return [
			this.#providerOverrides.get(providerId)?.headers,
			this.#runtimeAddressHeaders.get(providerId)?.headers,
			entry?.headers,
		].flatMap(headers => Object.values(headers ?? {}));
	}

	/** The model managers a discovery pass asks, each resolving its own credential. */
	#builtInDiscoverySources(
		strategy: ModelRefreshStrategy,
		providerFilter: ReadonlySet<string> | undefined,
		configuredDiscoveryProviders: ReadonlySet<string>,
		credentialScoped: CredentialScopedCacheDiscovery | undefined,
		ledger: DiscoveryPassLedger,
	): BuiltInDiscoverySource[] {
		// Codex's and Kiro's own managers list each account or login and union the lists. A pass resolves that ordered
		// cohort once, when it prepares the manager: the manager lists exactly it, and the binding names it
		// (`cohort`), each account by its id, each login by its login, profile and region, and a key with no account
		// by a memory-only digest.
		const specialProviderDescriptors: Array<{
			providerId: string;
			prepare: (key: string) => Promise<{ cohort: string; options: ModelManagerOptions<Api> } | undefined>;
		}> = [
			{
				providerId: "kiro",
				prepare: async apiKey => {
					const accounts = await resolveOAuthDiscoveryAccounts(this.authStorage, "kiro", apiKey);
					if (!accounts) return undefined;
					const listed = accounts.map(account => ({
						apiKey: account.apiKey,
						accountKey: oauthAccountKey(account),
					}));
					return {
						cohort: JSON.stringify(
							accounts.map(account => resolveModelCacheProviderId("kiro", { apiKey: account.apiKey })),
						),
						options: kiroModelManagerOptions({
							apiKey,
							resolveAccounts: async () => listed,
							fetch: this.#discoveryFetch("kiro"),
						}),
					};
				},
			},
			{
				providerId: "openai-codex",
				prepare: async accessToken => {
					// A custom endpoint (models.yml `baseUrl`) receives only a configured,
					// runtime, or command key. Official credentials (stored ChatGPT OAuth or
					// the provider env token) keep discovering against chatgpt.com, as on a
					// relay setup chat still works with them. The check looks at the token
					// actually being sent: a runtime provider's command key is only a
					// fallback behind a live OAuth token, which `peek` returns first.
					const configuredBaseUrl = this.#descriptorBaseUrl("openai-codex");
					const officialCredential =
						accessToken === getEnvApiKey("openai-codex") ||
						getOAuthCredentialsForProvider(this.authStorage, "openai-codex").some(
							credential => credential.access === accessToken,
						);
					const keyScope = (key: string) => `key:${Bun.hash(key).toString(36)}`;
					if (officialCredential || isOfficialCodexApiUrl(configuredBaseUrl)) {
						const baseUrl = officialCredential ? undefined : configuredBaseUrl;
						const accounts = await resolveOAuthDiscoveryAccounts(this.authStorage, "openai-codex", accessToken);
						if (!accounts) return undefined;
						return {
							// The route names the address and the client version the backend filters the list by.
							cohort: JSON.stringify([
								resolveModelCacheProviderId("openai-codex", { baseUrl }),
								...accounts.map(account =>
									account.accountId ? `account:${account.accountId}` : keyScope(account.apiKey),
								),
							]),
							options: openaiCodexModelManagerOptions({
								baseUrl,
								resolveAccounts: async () => accounts,
								fetch: this.#discoveryFetch("openai-codex"),
							}),
						};
					}
					return {
						cohort: JSON.stringify([
							resolveModelCacheProviderId("openai-codex", { baseUrl: configuredBaseUrl }),
							keyScope(accessToken),
						]),
						options: openaiCodexModelManagerOptions({
							baseUrl: configuredBaseUrl,
							resolveAccounts: async () => [{ accessToken }],
							fetch: this.#discoveryFetch("openai-codex"),
						}),
					};
				},
			},
		];
		const disabledProviders = getDisabledProviderIdsFromSettings(this.#settings);
		// A pi-native override routes the provider through a gateway, which is not
		// the provider's listing API. Descriptors that ignore the override's base
		// URL would also send the gateway key to the provider itself.
		const discoverable = (providerId: string): boolean =>
			!disabledProviders.has(providerId) &&
			(this.#runtimeProviderOverrides.get(providerId)?.transport ??
				this.#providerOverrides.get(providerId)?.transport) !== "pi-native" &&
			!configuredDiscoveryProviders.has(providerId) &&
			(providerFilter?.has(providerId) ?? true);
		const standardProviderDescriptors = PROVIDER_DESCRIPTORS.filter(
			descriptor =>
				discoverable(descriptor.providerId) && this.rosterPlan(descriptor.providerId)[0]?.kind !== "extension",
		);
		const enabledSpecialProviderDescriptors = specialProviderDescriptors.filter(descriptor =>
			discoverable(descriptor.providerId),
		);
		const resolveKey = (provider: string, cacheProviderId: string | undefined, authoritative: boolean) => {
			// No credential-scoped key to look up. Still let unauthenticated
			// descriptors and shared/runtime catalogs build their offline options.
			if (credentialScoped && !this.#hasStartupDiscoveryAuth(provider)) return undefined;
			return this.#resolveBuiltInDiscoveryApiKey(provider, strategy, cacheProviderId, authoritative);
		};
		/**
		 * The generation a preparation of `providerId` runs in, once its key resolved: `guard` when the plan names no
		 * list by its credential, else the one {@link #reconcilePreparedSlot} gives for the list `locator` names (no
		 * credential when null; unknown, so the slot stays, when undefined). Undefined when the guard moved.
		 */
		const preparedGeneration = (
			providerId: string,
			guard: number,
			locator: () => string | null | undefined,
		): number | undefined => {
			// The provider moved to another endpoint or key while its key resolved: asking now would send the old
			// owner's key. Inputs no event tells of (an environment key set ahead of a stored one, a pause) are
			// followed first, so a key resolved under inputs that no longer hold fences the preparation too.
			this.#followLiveSources([providerId]);
			if ((this.#endpointGenerations.get(providerId) ?? 0) !== guard) return undefined;
			if (!this.#followedPlan(providerId).some(preparedSlot)) return guard;
			return this.#reconcilePreparedSlot(providerId, guard, locator(), ledger);
		};
		const standardOptions = async (descriptor: ProviderDescriptor) => {
			const { providerId } = descriptor;
			const guard = ledger.generations.get(providerId) ?? 0;
			// An endpoint that keeps no stored list (decision D1(b)): an offline pass has nothing to read.
			if (strategy === "offline" && this.#storedRosterSource(providerId)?.unstored) return undefined;
			const cacheProviderId = this.rosterPlan(providerId).some(source => source.kind === "credential")
				? undefined
				: this.#resolveStartupModelCacheProviderId(providerId);
			const apiKey = await resolveKey(
				providerId,
				cacheProviderId,
				// A redirected endpoint's discovery is authoritative: its manager must be built to prune.
				descriptor.dynamicModelsAuthoritative === true || this.#takesRosterFromEndpoint(providerId),
			);
			const usable = isAuthenticated(apiKey) || this.#canUseDescriptorWithoutAuth(descriptor);
			let options = usable ? this.#createDescriptorModelManagerOptions(descriptor, apiKey, guard) : undefined;
			const generation = preparedGeneration(providerId, guard, () => {
				if (options && isAuthenticated(apiKey)) return options.cacheProviderId ?? options.providerId;
				return this.#hasStartupDiscoveryAuth(providerId) ? undefined : null;
			});
			if (generation === undefined) return undefined;
			// A move found in preparation: the pass runs in the new generation, whose owner signal the options carry.
			if (generation !== guard && usable) {
				options = this.#createDescriptorModelManagerOptions(descriptor, apiKey, generation);
			}
			return options;
		};
		const specialOptions = async (descriptor: (typeof specialProviderDescriptors)[number]) => {
			const { providerId } = descriptor;
			const guard = ledger.generations.get(providerId) ?? 0;
			const cohort = this.#followedPlan(providerId).some(source => source.cohort === true);
			// A cohort keeps no stored list: an offline pass has nothing to read, and the live composite stays.
			if (cohort && strategy === "offline") return undefined;
			const key = await resolveKey(
				providerId,
				isCredentialScopedModelCacheProvider(providerId) ? undefined : providerId,
				AUTHORITATIVE_RUNTIME_CATALOG_PROVIDERS.has(providerId),
			);
			if (!isAuthenticated(key)) {
				preparedGeneration(providerId, guard, () => (this.#hasStartupDiscoveryAuth(providerId) ? undefined : null));
				return undefined;
			}
			const prepared = await descriptor.prepare(key);
			if (!prepared) return undefined;
			const generation = preparedGeneration(providerId, guard, () => prepared.cohort);
			if (generation === undefined) return undefined;
			const options = this.#withRuntimeDiscovery(prepared.options, key);
			if (!cohort) return options;
			// The live composite of the same cohort answers until an online pass asks again.
			const landed = this.#landedRosters.get(providerId);
			if (
				strategy !== "online" &&
				landed !== undefined &&
				proofKey(landed) === proofKey(this.#bindings.get(providerId))
			) {
				return undefined;
			}
			return { ...options, reuse: "none" as const };
		};
		const sources: BuiltInDiscoverySource[] = [];
		for (const descriptor of standardProviderDescriptors) {
			sources.push({ providerId: descriptor.providerId, options: standardOptions(descriptor) });
		}
		for (const descriptor of enabledSpecialProviderDescriptors) {
			sources.push({ providerId: descriptor.providerId, options: specialOptions(descriptor) });
		}

		// A pi-native provider's roster is its gateway's: the gateway lists what it
		// routes, including models it discovered that this install does not bundle.
		for (const providerId of new Set([...this.#providerOverrides.keys(), ...this.#runtimeProviderOverrides.keys()])) {
			const gateway = this.#piNativeGateway(providerId);
			if (!gateway || disabledProviders.has(providerId) || configuredDiscoveryProviders.has(providerId)) continue;
			if (
				(providerFilter && !providerFilter.has(providerId)) ||
				this.rosterPlan(providerId)[0]?.kind === "extension"
			)
				continue;
			const gatewayOptions = async () => {
				const guard = ledger.generations.get(providerId) ?? 0;
				// A gateway that keeps no stored list (decision D1(b)): an offline pass has nothing to read.
				if (strategy === "offline" && this.#storedRosterSource(providerId)?.unstored) return undefined;
				const stencil = providerId === STENCIL_PROVIDER;
				const list = stencil ? undefined : this.#gatewayList(providerId, gateway);
				// Stencil's gateway roster includes workspace entitlements. Resolve the
				// bearer before naming its cache, just like direct pass discovery.
				const apiKey = await this.#resolveBuiltInDiscoveryApiKey(providerId, strategy, list?.identity, true);
				// Another gateway whose listing keeps no stored list (decision D1(b)) reads and writes none; a keyed list
				// is the one the key the gateway is sent names.
				const sent = isAuthenticated(apiKey) ? apiKey : undefined;
				const configuredScope = list && listNameFor(list, sent);
				const unstored = !stencil && configuredScope === undefined;
				const listHolds = listNameHolds(list, sent);
				const cacheProviderId =
					configuredScope ??
					(stencil
						? resolvePiNativeModelCacheProviderId(providerId, { baseUrl: gateway.baseUrl, apiKey })
						: `${providerId}:pi-native-v2`);
				const generation = preparedGeneration(providerId, guard, () => {
					if (isAuthenticated(apiKey)) return cacheProviderId;
					return this.#hasStartupDiscoveryAuth(providerId) ? undefined : null;
				});
				if (generation === undefined) return undefined;
				return {
					...piNativeModelManagerOptions({
						providerId,
						baseUrl: gateway.baseUrl,
						apiKey: isAuthenticated(apiKey) ? apiKey : undefined,
						cacheProviderId,
						fetch: this.#discoveryFetch(providerId),
					}),
					reuse: unstored ? "none" : "scoped",
					proof: listHolds,
					// Only this list's write retires the `pi-native-v1` list the earlier builder named.
					supersedes:
						stencil || unstored
							? undefined
							: legacyReferenceClassCacheProviderIds({
									kind: "pi-native",
									provider: providerId,
									baseUrl: gateway.baseUrl,
									configuredKey: gateway.apiKey,
								}),
				} satisfies ModelManagerOptions<Api>;
			};
			sources.push({ providerId, options: gatewayOptions() });
		}

		// Catalog-only providers have no endpoint manager. Give their bundled
		// slices the same shared remote layer without requiring credentials.
		const bundledProviderIds: Record<string, true> = Object.create(null);
		for (const providerId of getBundledProviders()) bundledProviderIds[providerId] = true;
		for (const providerId of MODELS_DEV_CATALOG_PROVIDER_IDS) {
			if (BUILT_IN_MODEL_MANAGER_PROVIDER_IDS[providerId] === true) continue;
			if (bundledProviderIds[providerId] !== true) continue;
			if (!discoverable(providerId) || this.#runtimeModelManagers.has(providerId)) continue;
			const modelsDev = modelsDevCatalogFallback(providerId, this.#fetch);
			if (!modelsDev) continue;
			sources.push({
				providerId,
				options: {
					providerId,
					cacheProviderId: resolveModelCacheProviderId(providerId, {
						baseUrl: this.#descriptorBaseUrl(providerId),
					}),
					modelsDev,
				},
			});
		}

		// Append runtime model managers registered by extensions via fetchDynamicModels.
		for (const { options: managerOpts } of this.#runtimeModelManagers.values()) {
			const listing = this.#fetcherListings.get(managerOpts);
			// A fetcher that keeps no stored list (decision D1(b)): an offline pass has nothing to read.
			if (strategy === "offline" && listing !== undefined && listing.list() === undefined) continue;
			if (
				this.rosterPlan(managerOpts.providerId).some(source => source.kind === "extension") &&
				(!providerFilter || providerFilter.has(managerOpts.providerId))
			) {
				sources.push({
					providerId: managerOpts.providerId,
					options: listing === undefined ? managerOpts : this.#fetcherPass(managerOpts, listing, ledger),
				});
			}
		}
		return sources;
	}

	/**
	 * A built-in provider's discovery with an extension's `discoverModels` in place of its
	 * roster fetch; caching, merging, and authority stay the built-in manager's.
	 */
	#withRuntimeDiscovery(options: ModelManagerOptions<Api>, apiKey: string | undefined): ModelManagerOptions<Api> {
		const discover = this.#runtimeDiscoveries.get(options.providerId);
		if (!discover) return options;
		const providerId = options.providerId;
		return {
			...options,
			fetchDynamicModels: async () => {
				const accounts = isAuthenticated(apiKey)
					? await resolveOAuthDiscoveryAccounts(this.authStorage, providerId, apiKey)
					: [];
				if (!accounts) return null;
				const models = await discover({
					accounts,
					baseUrl: this.#descriptorBaseUrl(providerId),
					fetch: this.#discoveryFetch(providerId),
				});
				return models && [...models];
			},
		};
	}

	#reuseStartupModelCache(options: ModelManagerOptions<Api>, startup: StartupModelCachePass): boolean {
		const { providerId } = options;
		const runtimeManager = this.#runtimeModelManagers.get(providerId)?.options;
		const previous = startup.launch.hits.get(providerId);
		if (
			previous &&
			previous.revision === startup.revision &&
			previous.runtimeManager === runtimeManager &&
			this.#providerDiscoveryStates.get(providerId) === previous.state &&
			this.#landedStartupCacheStates.has(previous.state) &&
			previous.fresh === startupModelCacheFresh(previous.state, options) &&
			previous.input === startupModelCacheInput(options)
		)
			return true;
		startup.launch.hits.delete(providerId);
		return false;
	}

	/**
	 * Runs one built-in manager of a discovery pass, in the generation `ledger` records for its provider once its
	 * preparation reconciled the binding ({@link #reconcilePreparedSlot}). The state it reads goes in the ledger and
	 * lands with the provider's slice (`#commitPassStates`).
	 */
	async #discoverWithModelManager(
		options: ModelManagerOptions<Api>,
		strategy: ModelRefreshStrategy,
		ledger: DiscoveryPassLedger,
		snapshots: ReadonlyMap<string, CacheEntry<Api>> | undefined,
		startup: StartupModelCachePass | undefined,
	): Promise<BuiltInDiscoveryResult> {
		const generation = ledger.generations.get(options.providerId) ?? 0;
		const runtimeManager = startup ? this.#runtimeModelManagers.get(options.providerId)?.options : undefined;
		// The provider moved to another endpoint or key while this pass ran: its answer is the old endpoint's.
		const superseded = () => {
			this.#followLiveSources([options.providerId]);
			return (this.#endpointGenerations.get(options.providerId) ?? 0) !== generation;
		};
		const nothing: BuiltInDiscoveryResult = {
			models: [],
			authoritativeProviders: new Set(),
			replaceRuntimeProviders: new Set(),
		};
		let failure: string | undefined;
		try {
			// The owner's abort reaches the pass's cache write too: a write still serializing or queued
			// behind another connection's lock is never stored once the provider has moved.
			const owner = this.#ownerSignal(options.providerId, generation);
			const result = await withModelDiscoveryTimeout(RUNTIME_DYNAMIC_MODEL_FETCH_TIMEOUT_MS, signal =>
				resolveProviderModels(
					{
						...options,
						cacheDbPath: this.#cacheDbPath,
						shouldWriteCache: () => !superseded() && (options.shouldWriteCache?.() ?? true),
						// Checked inside the write transaction: a write admitted before a key event stores nothing after it.
						proof: () =>
							(this.#endpointGenerations.get(options.providerId) ?? 0) === generation &&
							(options.proof?.() ?? true),
					},
					strategy,
					snapshots,
					AbortSignal.any([signal, owner]),
				),
			);
			const models = result.models.map(model =>
				model.provider === options.providerId ? model : { ...model, provider: options.providerId },
			);
			// A pass whose proof no longer holds (a keyed list's key gives another value, the fetcher was installed
			// anew) answers for a list this provider no longer names: it lands nothing, as its write stores nothing.
			if (superseded() || options.proof?.() === false) return nothing;
			// An offline pass only reads the cache: a missing row means "not fetched
			// yet" (a cold, credential-scoped namespace), not an unreachable provider.
			const status =
				result.source === "cache"
					? "cached"
					: result.source === "bundled" && result.stale && strategy !== "offline"
						? "unavailable"
						: result.source === "bundled"
							? "idle"
							: models.length > 0
								? "ok"
								: "empty";
			// A throwing fetcher still resolves (cache or bundled), but the failure must reach the state and the log.
			failure = result.fetchError;
			const state: ProviderDiscoveryState = {
				provider: options.providerId,
				status,
				optional: false,
				stale: result.stale,
				fetchedAt: result.updatedAt,
				source: result.source,
				models: models.map(model => model.id),
				...(failure !== undefined ? { error: failure } : {}),
			};
			ledger.states.set(options.providerId, state);
			const authoritativeProviders = new Set<string>();
			// A redirected endpoint that did not answer keeps offering the roster it last listed.
			const listed =
				!result.stale || (result.retainedRoster === true && this.#takesRosterFromEndpoint(options.providerId));
			if (options.dynamicModelsAuthoritative && listed) {
				authoritativeProviders.add(options.providerId);
			}
			const replaceRuntimeProviders = new Set<string>();
			if (result.source === "provider") {
				replaceRuntimeProviders.add(options.providerId);
			}
			if (startup && result.source === "cache" && failure === undefined) {
				startup.hits.push({
					state,
					input: startupModelCacheInput(options),
					revision: startup.revision,
					runtimeManager,
					fresh: startupModelCacheFresh(state, options),
				});
			}
			return { models, authoritativeProviders, replaceRuntimeProviders };
		} catch (error) {
			// A pass the owner's move aborted is no failure of the new owner's.
			if (superseded()) return nothing;
			failure = error instanceof Error ? error.message : String(error);
			const previous =
				ledger.states.get(options.providerId) ?? this.#providerDiscoveryStates.get(options.providerId);
			// Same auth-rejection surfacing as the configured-discovery path: a
			// 401/403 with nothing to serve is a credential problem, not an
			// outage (issue #12281).
			const authRejected = (previous?.models.length ?? 0) === 0 && isDiscoveryAuthRejection(error);
			ledger.states.set(options.providerId, {
				provider: options.providerId,
				status: authRejected ? "unauthenticated" : "unavailable",
				optional: previous?.optional ?? false,
				stale: true,
				...(previous?.fetchedAt !== undefined ? { fetchedAt: previous.fetchedAt } : {}),
				...(previous?.source !== undefined ? { source: previous.source } : {}),
				models: previous?.models ?? [],
				error: failure,
			});
			return { models: [], authoritativeProviders: new Set(), replaceRuntimeProviders: new Set() };
		} finally {
			if (failure !== undefined) {
				logger.warn("model discovery failed for provider", { provider: options.providerId, error: failure });
			}
		}
	}

	#applyProviderModelOverrides(provider: string, models: Model<Api>[]): Model<Api>[] {
		const overrides = this.#modelOverrides.get(provider);
		if (!overrides || overrides.size === 0) return models;
		let liveIds: Set<string> | null = null;
		const hasLiveModel = (_provider: string, id: string) => {
			liveIds ??= new Set(models.map(m => m.id));
			return liveIds.has(id);
		};
		return models.map(model => {
			const override = resolveModelOverrideWithAliases(overrides, model, hasLiveModel);
			if (!override) return model;
			return this.#applyModelOverrideWithClamp(model, override);
		});
	}

	// Reapply backend policy after cache/config merges so discovery roots do not
	// overwrite the URLs required by each transport.
	#applyDiscoveryPolicies(models: Model<Api>[]): Model<Api>[] {
		const providers = new Map<string, { providerType: string; llamaCpp: boolean }>();
		for (const config of this.#discoverableProviders) {
			const providerType = resolveProviderEndpointType(
				config.provider,
				config,
				this.#detectedEndpointTypes.get(config.provider),
			);
			if (providerType === undefined) continue;
			providers.set(config.provider, { providerType, llamaCpp: config.discovery.type === "llama.cpp" });
		}
		// Detected types also re-type rows fetched or cached before the detection (e.g. `fetchDynamicModels`).
		for (const [provider, providerType] of this.#detectedEndpointTypes) {
			if (!providers.has(provider)) providers.set(provider, { providerType, llamaCpp: false });
		}
		if (providers.size === 0) return models;
		return models.map(model => {
			const policy = providers.get(model.provider);
			if (!policy) return model;
			// llama.cpp discovery also owns its request URL shape, so it rebuilds every time.
			if (policy.llamaCpp) return buildLlamaCppModel(toModelSpec(model));
			if (model.providerType === policy.providerType) return model;
			return buildDiscoveredModel(toModelSpec(model), policy.providerType);
		});
	}

	#mergeProviderOverride(baseOverride: ProviderOverride | undefined, override: ProviderOverride): ProviderOverride {
		return {
			baseUrl: override.baseUrl ?? baseOverride?.baseUrl,
			baseUrlApis: override.baseUrlApis ?? baseOverride?.baseUrlApis,
			apiKey: override.apiKey ?? baseOverride?.apiKey,
			authHeader: override.authHeader ?? baseOverride?.authHeader,
			headers:
				override.headers || baseOverride?.headers ? { ...baseOverride?.headers, ...override.headers } : undefined,
			compat: override.compat ? mergeCompat(baseOverride?.compat, override.compat) : baseOverride?.compat,
			remoteCompaction: mergeRemoteCompactionConfig(baseOverride?.remoteCompaction, override.remoteCompaction),
			transport: override.transport ?? baseOverride?.transport,
		};
	}

	/** Apply to a fresh spec or custom row owned by this composition, never its source model. */
	#setProviderTransportOverride(
		entry: ModelSpec<Api> | Model<Api>,
		override: Pick<
			ProviderOverride,
			"baseUrl" | "baseUrlApis" | "headers" | "authHeader" | "apiKey" | "remoteCompaction" | "transport"
		>,
	): void {
		const changesHeaders =
			override.headers !== undefined || (override.authHeader === true && override.apiKey !== undefined);
		const resolveHeaders = changesHeaders
			? mergeAuthHeaderSources(
					override.headers
						? [entry.resolveHeaders ?? entry.headers, override.headers]
						: [entry.resolveHeaders ?? entry.headers],
					override.authHeader,
					override.apiKey,
				)
			: entry.resolveHeaders;
		entry.baseUrl = resolveProviderBaseUrl(entry, entry.baseUrl, override);
		entry.headers = changesHeaders || entry.resolveHeaders ? undefined : entry.headers;
		entry.resolveHeaders = resolveHeaders;
		if (override.transport !== undefined) entry.transport = override.transport;
		entry.remoteCompaction = mergeProviderRemoteCompactionConfig(entry.remoteCompaction, override.remoteCompaction);
	}
	#applyProviderTransportOverrideToModel(
		model: Model<Api>,
		override: Pick<
			ProviderOverride,
			"baseUrl" | "baseUrlApis" | "headers" | "authHeader" | "apiKey" | "remoteCompaction" | "transport"
		>,
	): Model<Api> {
		// Every projection rebuilds the rows of runtime-overridden providers; an
		// unchanged row under the same override object reuses its last build.
		const now = Date.now();
		const ruleRevision = cascadeRulesRevision();
		const memo = (model as TaggedModel)[kTransportOverrideBuild];
		if (memo && memo.override === override && memo.ruleRevision === ruleRevision && now < memo.validUntil) {
			return memo.built;
		}
		// Measured before the build: a card falling due mid-build expires the memo at once.
		const validUntil = nextBuildPriceChange(model.cost, now);
		const spec = toModelSpec(model);
		this.#setProviderTransportOverride(spec, override);
		const built = buildModel(spec);
		tagModel(model, kTransportOverrideBuild, { override, built, ruleRevision, validUntil });
		return built;
	}

	#applyProviderBedrockOverrides(models: Model<Api>[]): Model<Api>[] {
		if (this.#providerOverrides.size === 0) return models;
		return models.map(model => {
			const override = this.#providerOverrides.get(model.provider);
			if (!override) return model;
			const bedrockFields = bedrockProviderFields(override);
			if (
				bedrockFields.guardrailIdentifier === undefined &&
				bedrockFields.guardrailVersion === undefined &&
				bedrockFields.guardrailTrace === undefined &&
				bedrockFields.requestMetadata === undefined
			) {
				return model;
			}
			return buildModel({ ...toModelSpec(model), ...bedrockFields } as ModelSpec<Api>);
		});
	}

	#applyRuntimeProviderOverrides(models: Model<Api>[]): Model<Api>[] {
		if (this.#runtimeProviderOverrides.size === 0) return models;
		return models.map(model => {
			const override = this.#runtimeProviderOverrides.get(model.provider);
			if (!override) return model;
			return this.#applyProviderTransportOverrideToModel(model, override);
		});
	}
	#resolveLiveModelOverride(model: Model<Api>): ModelOverride | undefined {
		const providerOverrides = this.#modelOverrides.get(model.provider);
		if (!providerOverrides) return undefined;
		return resolveModelOverrideWithAliases(
			providerOverrides,
			model,
			(provider, id) => this.find(provider, id) !== undefined,
		);
	}

	#resolveLiveCustomModelOverlay(model: Model<Api>): CustomModelOverlay | undefined {
		return (
			this.#customModelOverlays.find(overlay => overlay.provider === model.provider && overlay.id === model.id) ??
			this.#runtimeModelOverlays.find(overlay => overlay.provider === model.provider && overlay.id === model.id)
		);
	}

	#applyModelOverrides(models: Model<Api>[], overrides: Map<string, Map<string, ModelOverride>>): Model<Api>[] {
		const customWindows = new Map<string, number>();
		for (const overlays of [this.#customModelOverlays, this.#runtimeModelOverlays]) {
			for (const overlay of overlays) {
				if (overlay.maxContextWindow !== undefined) {
					customWindows.set(`${overlay.provider}\u0000${overlay.id}`, overlay.maxContextWindow);
				}
			}
		}
		if (overrides.size === 0 && customWindows.size === 0) {
			for (const model of models) this.#recordWindowTiers(model, this.#policyWindowTiers.get(model));
			return models;
		}
		const extendedContext = isExtendedContextEnabledFromSettings(this.#settings);
		const compactionPoints = getModelCompactionPointsFromSettings(this.#settings);
		let liveKeys: Set<string> | null = null;
		const hasLiveModel = (provider: string, id: string) => {
			liveKeys ??= new Set(models.map(m => `${m.provider}\u0000${m.id}`));
			return liveKeys.has(`${provider}\u0000${id}`);
		};
		return models.map(model => {
			const providerOverrides = overrides.get(model.provider);
			const override = providerOverrides
				? resolveModelOverrideWithAliases(providerOverrides, model, hasLiveModel)
				: undefined;
			const overridden = override ? this.#applyModelOverrideWithClamp(model, override) : model;
			// Resolve configuration before selecting a window. A context-only
			// override remains fixed; an unrelated override preserves the custom pair.
			const maximum =
				override?.maxContextWindow ??
				(override?.contextWindow === undefined ? customWindows.get(contextWindowKey(model)) : undefined);
			if (override?.contextWindow === undefined && maximum === undefined) {
				this.#recordWindowTiers(model, this.#policyWindowTiers.get(model));
				return overridden;
			}
			return this.#applyConfiguredExtendedWindow(overridden, maximum, model, {
				pinned: override?.contextWindow !== undefined,
				extendedContext,
				compactionPoints,
			});
		});
	}

	#recordWindowTiers(model: Model<Api>, tiers: ContextWindowTiers | undefined): void {
		if (tiers) this.#windowTiers.set(contextWindowKey(model), tiers);
		else this.#windowTiers.delete(contextWindowKey(model));
	}

	/**
	 * Finalizes the window of a row carrying an explicit `contextWindow` override
	 * (`pinned`: the policy tiers no longer apply) and/or a configured maximum,
	 * which extends from the policy's standard window when extended context is
	 * on or the model's compaction point reaches past that window. Policy tiers
	 * apply only to the row the hardcoded policies produced (`baseline`); a
	 * custom overlay replacing it never went through them.
	 */
	#applyConfiguredExtendedWindow(
		model: Model<Api>,
		maximum: number | undefined,
		baseline: Model<Api>,
		options: { pinned: boolean; extendedContext: boolean; compactionPoints: unknown },
	): Model<Api> {
		const current = model.contextWindow;
		const policy = options.pinned ? undefined : this.#policyWindowTiers.get(baseline);
		const standard = policy?.standard ?? current;
		if (current === null || standard === null) {
			this.#recordWindowTiers(baseline, undefined);
			return model;
		}
		const window =
			maximum === undefined
				? undefined
				: clampsContextOverride(baseline)
					? clampCodexContextWindow(baseline, maximum)
					: maximum;
		// The window an opt-in actually runs with: the policy's extended row
		// (already applied upstream when opted in), widened by the configured maximum.
		const extended = Math.max(policy?.extended ?? current, window ?? 0);
		this.#recordWindowTiers(baseline, extended > standard ? { standard, extended } : undefined);
		if (window === undefined || window <= current) return model;
		if (!options.extendedContext && !compactionPointReaches(options.compactionPoints, baseline, standard)) {
			return model;
		}
		return applyModelOverride(model, { contextWindow: window });
	}

	/**
	 * Standard and extended windows of `model` when opting it into extended
	 * context (globally, or through a compaction point past its standard window)
	 * widens it; undefined when no larger window exists or an explicit
	 * `contextWindow` override pins it.
	 */
	contextWindowTiers(model: { provider: string; id: string }): ContextWindowTiers | undefined {
		// Tiers are recorded as the provider's rows compose; compose them first.
		this.#modelsForProviderLookup(model.provider);
		return this.#windowTiers.get(contextWindowKey(model));
	}

	/**
	 * `model` with the tier `scope`'s own settings select: extended when its
	 * `extendedContext` is on or its `compaction.modelThresholds` entry for the
	 * model reaches past the standard window, else standard. Catalog rows follow
	 * the registry's settings; a session whose settings differ (a subagent with a
	 * `task.agentCompactionThresholdOverrides` entry runs with model entries off)
	 * adopts rows through this so it never inherits another scope's opt-in.
	 * Returns `model` itself when it already has that window.
	 */
	fitContextWindow(model: Model<Api>, scope: Settings): Model<Api> {
		const tiers = this.contextWindowTiers(model);
		if (!tiers || (model.contextWindow !== tiers.standard && model.contextWindow !== tiers.extended)) return model;
		const window =
			isExtendedContextEnabledFromSettings(scope) ||
			compactionPointReaches(getModelCompactionPointsFromSettings(scope), model, tiers.standard)
				? tiers.extended
				: tiers.standard;
		if (model.contextWindow === window) return model;
		const cached = this.#refittedRows.get(model);
		if (cached?.contextWindow === window) return cached;
		const refitted = applyModelOverride(model, { contextWindow: window });
		this.#refittedRows.set(model, refitted);
		return refitted;
	}

	/**
	 * Applies one explicit model override, clamping KDL-governed
	 * (`clamp-context-override`) context windows to the server-honored maximum
	 * instead of widening without bound — mirroring openai/codex
	 * `with_config_overrides`. `model` is the pre-override row, so the ceiling
	 * never shrinks the request below the window that already works. Shared by
	 * every override pass (cache load and composition): overrides apply on
	 * both, so the clamp must hold on both.
	 */
	#applyModelOverrideWithClamp(model: Model<Api>, override: ModelOverride): Model<Api> {
		this.#warnUnservedOverrideKind(model, override);
		const overridden = applyModelOverride(model, override);
		if (
			override.contextWindow === undefined ||
			overridden.contextWindow === null ||
			!clampsContextOverride(overridden)
		) {
			return overridden;
		}
		const clamped = clampCodexContextWindow(model, overridden.contextWindow);
		if (clamped === overridden.contextWindow) return overridden;
		return applyModelOverride(overridden, { contextWindow: clamped });
	}

	/** Logs, once per model and kind, a `modelOverrides` kind that `applyModelOverride` ignores. */
	#warnUnservedOverrideKind(model: Model<Api>, override: ModelOverride): void {
		const unservedKind = unservedOverrideKind(model, override);
		if (unservedKind === undefined) return;
		const warningKey = `${model.provider}/${model.id}:${unservedKind}`;
		if (this.#warnedUnservedOverrideKinds.has(warningKey)) return;
		this.#warnedUnservedOverrideKinds.add(warningKey);
		logger.warn("modelOverrides kind ignored: the model's api does not serve it", {
			provider: model.provider,
			model: model.id,
			kind: unservedKind,
			api: override.api ?? model.api,
		});
	}

	#applyHardcodedModelPolicies(models: Model<Api>[]): Model<Api>[] {
		const inputs = this.#hardcodedPolicyInputs();
		return models.map(model => this.#applyHardcodedModelPolicy(model, inputs));
	}

	/** The settings and clock {@link #applyHardcodedModelPolicy} reads, captured once per composition. */
	#hardcodedPolicyInputs(): HardcodedPolicyInputs {
		return {
			extendedContext: isExtendedContextEnabledFromSettings(this.#settings),
			compactionPoints: getModelCompactionPointsFromSettings(this.#settings),
			now: Date.now(),
		};
	}

	/**
	 * Picks one of the row's window tiers: extended when the setting is on or
	 * the model's own compaction point reaches past its standard window (an
	 * explicit per-model opt-in, confirmed in the model hub). Records the tiers
	 * of the picked row when a larger window exists.
	 */
	#applyHardcodedModelPolicy(model: Model<Api>, inputs: HardcodedPolicyInputs): Model<Api> {
		// Hosts whose context window is authoritative (subscription limits that
		// carry public price tiers only as estimates) skip every inferred
		// window policy.
		if (model.contextWindowAuthoritative) return model;
		const { standard, extended, tiers } = this.#contextWindowResolution(model, inputs.now);
		if (!tiers) return inputs.extendedContext ? extended : standard;
		const optedIn = inputs.extendedContext || compactionPointReaches(inputs.compactionPoints, model, tiers.standard);
		const resolved = optedIn ? extended : standard;
		this.#policyWindowTiers.set(resolved, tiers);
		return resolved;
	}

	/**
	 * Both window resolutions of `model` and its tiers (absent when no larger
	 * window exists), memoized on the row: they depend on the row alone, so a
	 * recomposition re-resolves catalog policy only for rows that changed.
	 * Expires when a rebuild could select another dated price card.
	 */
	#contextWindowResolution(model: Model<Api>, now: number): ContextWindowResolution {
		const memo = (model as TaggedModel)[kContextWindowResolution];
		if (memo && now < memo.validUntil) return memo;
		// Without a maximum or a long-context tier both resolutions are the row
		// itself; nothing is built, so the resolution never expires.
		const maximum = resolveMaxContextWindow(model);
		const longContextThreshold = model.cost.longContext?.inputThreshold;
		if (maximum === undefined && longContextThreshold === undefined) {
			return tagModel(model, kContextWindowResolution, {
				standard: model,
				extended: model,
				tiers: undefined,
				validUntil: Number.POSITIVE_INFINITY,
			});
		}
		// Measured before the builds: a card falling due mid-build expires the memo at once.
		const validUntil = nextBuildPriceChange(model.cost, now);
		const standardBaseline =
			maximum !== undefined && model.contextWindow !== null
				? (buildModel(toModelSpec(model)).contextWindow ?? model.contextWindow)
				: undefined;
		const standard = this.#resolveContextWindowPolicies(model, false, maximum, standardBaseline);
		const extended = this.#resolveContextWindowPolicies(model, true, maximum, standardBaseline);
		const standardWindow = standard.contextWindow;
		const extendedWindow = extended.contextWindow;
		const tiers =
			standardWindow === null || extendedWindow === null || extendedWindow <= standardWindow
				? undefined
				: { standard: standardWindow, extended: extendedWindow };
		return tagModel(model, kContextWindowResolution, { standard, extended, tiers, validUntil });
	}

	#resolveContextWindowPolicies(
		model: Model<Api>,
		extendedContext: boolean,
		maximum = resolveMaxContextWindow(model),
		standardBaseline?: number,
	): Model<Api> {
		if (maximum !== undefined && model.contextWindow !== null) {
			// Only extended-window models need a fresh policy baseline: a
			// materialized cache row may carry an earlier applied window.
			// Preserve valid standard capacity when an advertised maximum is
			// smaller, without retaining an obsolete extended window.
			const standardWindow = standardBaseline ?? buildModel(toModelSpec(model)).contextWindow ?? model.contextWindow;
			if (extendedContext) {
				const window = Math.max(standardWindow, maximum);
				if (window !== model.contextWindow) {
					model = applyModelOverride(model, { contextWindow: window });
				}
			} else if (standardWindow < model.contextWindow) {
				model = withContextWindow(model, standardWindow);
			}
		}
		// Extended context off: cap models with a premium long-context price
		// tier (e.g. GPT-5.6 bills 2x input above 272K) at the standard-pricing
		// threshold so compaction fires before a request crosses into the tier.
		// Rows flagged `longContextWindowUncapped` (catalog
		// `long-context-window-uncapped`, e.g. subscription-backed hosts whose
		// tier prices are estimates) keep their full window. Explicit per-model
		// `contextWindow` overrides reapply later in composition and win over
		// this cap.
		if (!extendedContext && model.longContextWindowUncapped !== true) {
			const threshold = model.cost.longContext?.inputThreshold;
			if (threshold !== undefined && model.contextWindow !== null && model.contextWindow > threshold) {
				model = applyModelOverride(model, { contextWindow: threshold });
			}
		}
		return model;
	}

	#parseModels(config: ModelsConfig): CustomModelOverlay[] {
		const models: CustomModelOverlay[] = [];
		for (const [providerName, providerConfig] of Object.entries(config.providers ?? {})) {
			const modelDefs = providerConfig.models ?? [];
			if (modelDefs.length === 0) continue; // Override-only, no custom models
			if (providerConfig.apiKey) {
				this.#installProviderApiKey(providerName, providerConfig.apiKey);
			}
			for (const modelDef of modelDefs) {
				const providerCompat = providerConfig.disableStrictTools
					? mergeCompat(providerConfig.compat, { disableStrictTools: true })
					: providerConfig.compat;
				const model = buildCustomModelOverlay(
					providerName,
					providerConfig.baseUrl!,
					resolveProviderApi(providerConfig),
					providerConfig.headers,
					providerConfig.apiKey,
					providerConfig.authHeader,
					providerCompat,
					(providerConfig.auth as ProviderAuthMode | undefined) ?? undefined,
					providerConfig.remoteCompaction,
					modelDef as CustomModelDefinitionLike,
					resolveProviderEndpointType(providerName, providerConfig),
				);
				if (!model) continue;
				models.push(model);
			}
		}
		return models;
	}

	#modelsForProviderLookup(provider: string): Model<Api>[] {
		const full = this.#fullSnapshotForRead();
		if (full) return full;
		const normalizedProvider = provider.trim().toLowerCase();
		if (!normalizedProvider) return [];
		const cached = this.#providerLookupSnapshots.get(normalizedProvider);
		if (cached) return cached;
		const matchingProviders = new Set(
			this.#knownStaticProviders().filter(candidate => candidate.toLowerCase() === normalizedProvider),
		);
		const models = this.#composeStaticModels(matchingProviders);
		this.#providerLookupSnapshots.set(normalizedProvider, models);
		return models;
	}

	/**
	 * Composes the full catalog ahead of its first reader (the model picker),
	 * in slices ({@link runSlicedWork}) that yield the event loop: the cached
	 * provider slices, then every bundled row's window policies (memoized on
	 * the row), then the snapshot itself, which then reuses all of it. A reader
	 * arriving first just does the rest. Undefined when the catalog is already
	 * composed or the work fit in the first slice.
	 */
	prewarmCatalog(): Promise<void> | undefined {
		if (this.#hasFullSnapshot) return undefined;
		return runSlicedWork(this.#catalogPrewarmWork());
	}

	/** The work of {@link prewarmCatalog}; it may pause at every `yield` and stops once a reader composed the catalog. */
	*#catalogPrewarmWork(): Generator<void | typeof END_SLICE, void, undefined> {
		if (this.#startupCatalog?.descriptor) {
			yield END_SLICE;
			if (this.#hasFullSnapshot) return;
			const standard = this.#startupCatalog && this.#startupStandardBase(this.#startupCatalog, true);
			if (standard) {
				this.#startupCatalog = undefined;
				this.#ensureFullSnapshot(standard);
				return;
			}
		}
		const now = Date.now();
		for (const providerId of STARTUP_MODEL_CACHE_PROVIDER_IDS) {
			if (!this.#pendingStandardCacheProviders.has(providerId)) continue;
			// The parse is memoized per payload, so the slice load below reads the same
			// rows: their window policies are resolved here a row per step.
			const namespace = this.#resolveStartupModelCacheProviderId(providerId);
			const cache =
				namespace === undefined
					? null
					: readModelCache<Api>(namespace, STANDARD_MODEL_CACHE_TTL_MS, Date.now, this.#cacheDbPath);
			yield;
			for (const row of cache?.models ?? []) {
				if (row.provider !== providerId) continue;
				this.#prewarmModel(row, now);
				yield;
			}
			if (this.#hasFullSnapshot) return;
			if (this.#pendingStandardCacheProviders.has(providerId)) this.#getCachedStandardModels(new Set([providerId]));
			yield;
		}
		for (const provider of getBundledProviders()) {
			const providerOverride = this.#providerOverrides.get(provider);
			for (const bundled of getBundledModels(provider as Parameters<typeof getBundledModels>[0]) as Model<Api>[]) {
				this.#prewarmModel(
					providerOverride ? this.#overriddenBuiltInModel(bundled, providerOverride, now) : bundled,
					now,
				);
				yield;
			}
		}
		for (const discovered of [...this.#cachedDiscoverableModels, ...this.#runtimeDiscoveredModels]) {
			this.#prewarmModel(discovered, now);
			yield;
		}
		getBundledModelReferenceIndex();
		// The composition reuses all of the above but still runs as one step: let it start a slice.
		yield END_SLICE;
		if (!this.#hasFullSnapshot) this.#ensureFullSnapshot();
	}

	/** The memoized per-row work a composition does for `model`: its window policies and metric lookup keys. */
	#prewarmModel(model: Model<Api>, now: number): void {
		if (!model.contextWindowAuthoritative) this.#contextWindowResolution(model, now);
		if (!this.#catalogMetrics.isEmpty) this.#catalogMetrics.resolve(model);
	}

	/** Identity of the current full catalog snapshot. Credential availability is checked separately. */
	get catalogRevision(): object {
		return this.#models;
	}

	/**
	 * Identity of the full snapshot's available rows, including live credential, environment,
	 * keyless and disabled-provider state. Lazy projections can run arbitrary model modifiers;
	 * readers must compare the actual available rows there.
	 */
	get availableCatalogRevision(): object | undefined {
		if (!this.#hasFullSnapshot) return undefined;
		const known = this.#knownStaticProviders();
		const available = this.#createProviderAvailabilityCheck();
		const previous = this.#models[kAvailability];
		let providers: Map<string, boolean>;
		if (previous && previous.known === known) {
			providers = previous.providers;
			let changed = false;
			for (const [provider, wasAvailable] of providers) {
				const nowAvailable = available(provider);
				if (wasAvailable === nowAvailable) continue;
				providers.set(provider, nowAvailable);
				changed = true;
			}
			if (!changed) return previous;
		} else {
			// getAvailableForProviders matches requested names case-insensitively, but
			// checks credentials against the spelling on each model, including projected rows.
			const requested = new Set(known.map(provider => provider.trim().toLowerCase()).filter(Boolean));
			providers = new Map();
			for (const { provider } of this.#models) {
				if (!providers.has(provider) && requested.has(provider.toLowerCase())) {
					providers.set(provider, available(provider));
				}
			}
		}
		return (this.#models[kAvailability] = { known, providers });
	}

	/** The models.yml this registry reads (its YAML fallback when only that exists). */
	modelsConfigPath(): string {
		return this.#modelsConfigFile.path();
	}

	/**
	 * Get all models (built-in + custom) of one catalog kind.
	 * If custom config had errors, returns only built-in models. The default
	 * excludes role-specific runners so existing session callers remain chat-only.
	 * Pass `"all"` to retrieve the complete catalog.
	 */
	getAll(kind: ModelKind | "all" = "chat"): Model<Api>[] {
		this.#followModifierCredentials();
		const models = this.#ensureFullSnapshot();
		if (kind === "all") return models;
		let snapshots = this.#fullKindSnapshots.get(models);
		if (!snapshots) {
			snapshots = {};
			this.#fullKindSnapshots.set(models, snapshots);
		}
		const cached = snapshots[kind];
		if (cached) return cached;
		const filtered = models.filter(model => modelKind(model) === kind);
		snapshots[kind] = filtered;
		return filtered;
	}

	/**
	 * Availability predicate with per-provider memoization. Auth lookups
	 * (`authStorage.hasAuth`) and the disabled-provider set are resolved once
	 * per provider instead of once per model, which matters when filtering the
	 * full bundled catalog (thousands of models, ~50 providers).
	 */
	#createProviderAvailabilityCheck(): (provider: string) => boolean {
		const disabledProviders = getDisabledProviderIdsFromSettings(this.#settings);
		const byProvider = new Map<string, boolean>();
		return provider => {
			let available = byProvider.get(provider);
			if (available === undefined) {
				// A provider whose only credential is a keyless-fallback marker
				// (empty paste at an optional-key login, e.g. `vllm-local`) is
				// configured-but-keyless: `hasAuth` no longer counts it, but its
				// models stay usable exactly like an `auth: none` endpoint's
				// (issue #12281). Implicit local providers are already covered
				// by `#keylessProviders`.
				available =
					!disabledProviders.has(provider) &&
					(this.#keylessProviders.has(provider) ||
						this.authStorage.keys.source(provider) !== undefined ||
						this.authStorage.keys.keyless(provider));
				byProvider.set(provider, available);
			}
			return available;
		};
	}

	/**
	 * True only if the offline startup catalog cannot contain an available
	 * native judge. An uninspected cache, opaque projection, or possible
	 * native row needs the authoritative startup matcher instead.
	 * @internal
	 */
	async canRuleOutNativeJudgeAtStartup(isNativeApi: (api: Api) => boolean): Promise<boolean> {
		if (
			this.#owner ||
			(await this.#pollStartupCacheCredentials()) !== false ||
			this.#backgroundRefresh ||
			this.#configuredDiscoveryInFlight.size > 0 ||
			this.#discoveryLandingTail ||
			this.#configError ||
			hasRuntimeProviderRules() ||
			this.#modelModifierCanApply()
		) {
			return false;
		}

		const isAvailable = this.#createProviderAvailabilityCheck();
		const foldedAvailable = new Set<string>();
		for (const provider of this.#knownStaticProviders()) {
			if (isAvailable(provider)) foldedAvailable.add(provider.toLowerCase());
		}
		// A single-provider lookup can group differently cased provider names.
		// Including them here can only make us fall back to the real matcher.
		const mayBeAvailable = (provider: string) => isAvailable(provider) || foldedAvailable.has(provider.toLowerCase());
		const pending: string[] = [];
		const configured = new Set<string>();
		const apiProjections = new Set<string>();
		const discoveryApiProviders = catalogAxisProviders("discoveryApi");
		for (const config of this.#discoverableProviders) {
			const { provider } = config;
			configured.add(provider);
			if (!mayBeAvailable(provider)) continue;
			if (discoveryApiProviders === null || discoveryApiProviders.has(config.discovery.type)) {
				apiProjections.add(provider);
			}
			// A configured cache already loaded by the constructor is covered
			// by the rows below. An unread (including failed) load isn't proof
			// of an absent payload.
			if (this.#providerDiscoveryStates.get(provider)?.status !== "cached") {
				const list = this.#configuredListName(config);
				const namespace = list && listNameNow(list);
				// A keyed list whose key has not resolved (`pending`) proves no absence.
				if (list?.named !== undefined && namespace === undefined) return false;
				if (namespace !== undefined) pending.push(namespace);
			}
		}
		for (const provider of STARTUP_MODEL_CACHE_PROVIDER_IDS) {
			if (!mayBeAvailable(provider) || configured.has(provider)) continue;
			if (this.#storedRosterSource(provider) === undefined) {
				// The provider can be absent from #knownStaticProviders until
				// its current account's roster lands. Without peeking the key
				// we cannot name that namespace or prove it has no judge.
				const transport =
					this.#runtimeProviderOverrides.get(provider)?.transport ??
					this.#providerOverrides.get(provider)?.transport;
				if (transport !== "pi-native") return false;
			} else if (
				!this.#hasFullSnapshot &&
				!this.#cachedStandardModelsByProvider.has(provider) &&
				!this.#replacedCacheProviders.has(provider)
			) {
				const namespace = this.#resolveStartupModelCacheProviderId(provider);
				// A keyed list whose key has not resolved (`pending`) proves no absence.
				if (namespace === undefined && this.#storedRosterSource(provider)?.keyed) return false;
				if (namespace !== undefined) pending.push(namespace);
			}
		}
		for (const provider of this.#runtimeModelManagers.keys()) {
			if (mayBeAvailable(provider)) return false;
		}
		for (const [provider, overrides] of this.#modelOverrides) {
			if (!mayBeAvailable(provider)) continue;
			for (const { api } of overrides.values()) if (api !== undefined && isNativeApi(api)) return false;
		}
		if (!areModelCacheRowsAbsent(pending, this.#cacheDbPath)) return false;

		if (this.#hasFullSnapshot) {
			return !this.#models.some(model => isNativeApi(model.api) && mayBeAvailable(model.provider));
		}

		const couldBeNative = ({ provider, api }: Pick<Model<Api>, "provider" | "api">) =>
			(isNativeApi(api) || apiProjections.has(provider)) && mayBeAvailable(provider);
		// Over-approximate: merges, header restoration, kind checks and
		// authoritative rosters can remove candidates but cannot invent a
		// native API outside the overrides and projections checked above.
		for (const rows of [
			this.#cachedDiscoverableModels,
			this.#runtimeDiscoveredModels,
			this.#customModelOverlays,
			this.#runtimeModelOverlays,
		]) {
			if (rows.some(couldBeNative)) return false;
		}
		for (const [provider, rows] of this.#cachedStandardModelsByProvider) {
			if (mayBeAvailable(provider) && rows.some(couldBeNative)) return false;
		}
		for (const provider of getBundledProviders()) {
			if (mayBeAvailable(provider) && getBundledModelSlice(provider).some(couldBeNative)) return false;
		}
		return true;
	}

	/**
	 * Read a startup role's provider-local pool when no other available roster
	 * can contribute a literal ID. Even an unavailable roster can register a
	 * global bare variant alias; inspect its unkeyed sources without composing
	 * them. A string identifies the first check requiring broader hydration.
	 * @internal
	 */
	async withStartupModelRoleCatalog<T extends object>(
		provider: string,
		selectorIds: ReadonlySet<string>,
		resolve: (models: Model<Api>[]) => T,
	): Promise<T | string> {
		// A newly adopted login could also have invalidated the startup cache
		// scope that landed the named provider; let the full pass revalidate it.
		if (this.#owner) return "conservative:mirror";
		const changed = await this.#pollStartupCacheCredentials();
		if (changed !== false)
			return changed ? "conservative:credentials-changed" : "conservative:credential-poll-failed";
		if (this.#runtimeRegistrations.length) return `conservative:registration:${this.#runtimeRegistrations[0].name}`;
		if (this.#hasFullSnapshot) return "conservative:full-snapshot";
		const isAvailable = this.#createProviderAvailabilityCheck();
		const otherAvailable = new Set<string>();
		for (const other of this.#knownStaticProviders()) {
			if (other.toLowerCase() === provider || !isAvailable(other)) continue;
			if (getBundledModelSlice(other).some(model => modelKind(model) === "chat")) {
				return `conservative:available-roster:${other}`;
			}
			otherAvailable.add(other);
		}

		const disabled = getDisabledProviderIdsFromSettings(this.#settings);
		using _cacheConnection = retainModelCacheConnection(this.#cacheDbPath);
		for (const other of STARTUP_MODEL_CACHE_PROVIDER_IDS) {
			if (other === provider || !this.#listNamedByCredential(other) || disabled.has(other)) continue;
			if (
				this.#providerOverrides.get(other)?.transport === "pi-native" ||
				this.#discoverableProviders.some(config => config.provider === other)
			) {
				continue;
			}
			if (isAvailable(other) || this.#hasStartupDiscoveryAuth(other))
				return `conservative:credential-scoped:${other}`;
			const descriptor = PROVIDER_DESCRIPTORS.find(candidate => candidate.providerId === other);
			if (!descriptor) {
				// Special managers require a key. Catalog-only managers may
				// still have an offline source.
				if (!BUILT_IN_MODEL_MANAGER_PROVIDER_IDS[other] && MODELS_DEV_CATALOG_PROVIDER_ID_LOOKUP[other]) {
					return `conservative:offline-catalog:${other}`;
				}
				continue;
			}
			if (!this.#canUseDescriptorWithoutAuth(descriptor)) continue;
			const table = reviewedCollapseTable(other);
			if (table && (table.families.length > 0 || table.templates?.length))
				return `conservative:reviewed-table:${other}`;
			const options = this.#createDescriptorModelManagerOptions(descriptor, undefined);
			// Without a reviewed collapse table the offline roster contributes
			// only input IDs and recorded wire IDs as aliases. Read persisted
			// rows directly, not the manager's merge, policies, or landing.
			const staticCollision = startupRoleRowCollision(
				options.staticModels ?? getBundledModelSlice(other),
				selectorIds,
			);
			if (staticCollision) return staticCollision;
			// A listing that keeps no stored list (decision D1(b)) has none to read.
			const cache =
				options.reuse === "none"
					? null
					: readModelCache(
							options.cacheProviderId ?? other,
							options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS,
							Date.now,
							this.#cacheDbPath,
						);
			const cachedCollision = cache && startupRoleRowCollision(cache.models, selectorIds);
			if (cachedCollision) return cachedCollision;
		}

		// Keyless built-ins include runners and optional local endpoints with
		// no bundled chat rows. Their cached/configured rows can still be chat.
		const other = otherAvailable.size ? this.getAvailableForProviders(otherAvailable)[0] : undefined;
		if (other) return `conservative:available-roster:${other.provider}`;
		return resolve(this.getAvailableForProviders(new Set([provider])));
	}

	/**
	 * After full credential-cache hydration, unavailable providers have already
	 * contributed their discovery aliases. Check the inputs of the *available*
	 * composition for remaining literal/alias shadows without projecting their
	 * windows, overrides and metrics merely to select a role in another provider.
	 * Undefined proves absence; otherwise return the first collision or conservative
	 * rejection for the startup trace. Never log a selector, cache namespace or key.
	 * @internal
	 */
	hydratedStartupRoleBlocker(provider: string, selectors: ReadonlySet<string>): string | undefined {
		if (this.#owner) return "conservative:mirror";
		if (this.#runtimeRegistrations.length) return `conservative:registration:${this.#runtimeRegistrations[0].name}`;
		if (this.#hasFullSnapshot) return "conservative:full-snapshot";
		if (hasRuntimeProviderRules()) return "conservative:runtime-provider-rules";
		const isAvailable = this.#createProviderAvailabilityCheck();
		const competes = (other: string) => other.toLowerCase() !== provider && isAvailable(other);
		for (const rows of [
			this.#customModelOverlays,
			this.#runtimeModelOverlays,
			this.#cachedDiscoverableModels,
			this.#runtimeDiscoveredModels,
		]) {
			const collision = startupRoleRowCollision(rows, selectors, competes);
			if (collision) return collision;
		}
		const pending: string[] = [];
		for (const other of this.#knownStaticProviders()) {
			if (other.toLowerCase() === provider) {
				// A lookup snapshot groups case variants, while availability is
				// keyed by the registered spelling. Let the full pool separate them.
				if (!isAvailable(other)) return `conservative:provider-spelling:${other}`;
				continue;
			}
			if (!isAvailable(other)) continue;
			// A list its credential names is unknown while its configured `!command` key has printed nothing: the
			// pending slot proves no absence. A slot pending only because no pass bound it yet reads its list below.
			const proof = this.#followedProof(other);
			if (
				this.#commandKeyPending(other) &&
				proof.plan.some(
					(source, index) => source.kind === "credential" && bindingName(proof.sources[index]) === "pending",
				)
			) {
				return `conservative:pending-key:${other}`;
			}
			// Reviewed renames, Cursor's synthesized families and per-model
			// overrides can contribute spellings beyond those on the input rows.
			// Ordinary derived thinking pairs only combine two existing IDs.
			const table = reviewedCollapseTable(other);
			if (
				other === "cursor" ||
				table?.families.length ||
				table?.templates?.length ||
				this.#modelOverrides.has(other)
			) {
				const collision = startupRoleRowCollision(this.#modelsForProviderLookup(other), selectors);
				if (collision) return collision;
				continue;
			}
			const bundledCollision = startupRoleRowCollision(getBundledModelSlice(other), selectors);
			if (bundledCollision) return bundledCollision;
			const cached = this.#cachedStandardModelsByProvider.get(other);
			const cachedCollision = cached && startupRoleRowCollision(cached, selectors);
			if (cachedCollision) return cachedCollision;
			if (this.#pendingStandardCacheProviders.has(other)) {
				const namespace = this.#resolveStartupModelCacheProviderId(other);
				if (namespace !== undefined) pending.push(namespace);
			}
		}
		const caches = readModelCaches<Api>(pending, STANDARD_MODEL_CACHE_TTL_MS, Date.now, this.#cacheDbPath);
		for (const cache of caches.values()) {
			const collision = startupRoleRowCollision(cache.models, selectors);
			if (collision) return collision;
		}
	}

	/**
	 * Get available models for an explicit provider set without materializing
	 * unrelated cached catalogs. Startup role resolution uses this before the
	 * full model picker is needed. The default excludes role-specific runners;
	 * pass `"all"` when the caller is intentionally selecting across kinds.
	 */
	getAvailableForProviders(providers: ReadonlySet<string>, kind: ModelKind | "all" = "chat"): Model<Api>[] {
		const requested = new Set([...providers].map(provider => provider.trim().toLowerCase()).filter(Boolean));
		const isProviderAvailable = this.#createProviderAvailabilityCheck();
		const full = this.#fullSnapshotForRead();
		if (full) {
			// Both provider checks once per provider, not per model.
			const listed = new Map<string, boolean>();
			const include = this.#createAvailabilityFilter(kind);
			return full.filter(model => {
				let keep = listed.get(model.provider);
				if (keep === undefined) {
					keep = requested.has(model.provider.toLowerCase()) && isProviderAvailable(model.provider);
					listed.set(model.provider, keep);
				}
				return keep && (include?.(model) ?? true);
			});
		}
		const availableProviders = new Set(
			this.#knownStaticProviders().filter(
				provider => requested.has(provider.toLowerCase()) && isProviderAvailable(provider),
			),
		);
		// Reuse the same provider snapshot as find()/getProviderModels(). The
		// availability gate above stays live, while catalog invalidation remains
		// owned by refresh, discovery and runtime provider registration. Whole-
		// catalog modifiers can inspect live credentials, so keep reprojecting
		// those rather than extending the lifetime of their output.
		if (availableProviders.size <= 1 && !this.#modelModifierCanApply()) {
			if (!availableProviders.size) return [];
			const models = this.#modelsForProviderLookup(availableProviders.values().next().value!);
			const include = this.#createAvailabilityFilter(kind);
			return include ? models.filter(include) : models.slice();
		}
		const models = this.#composeStaticModels(availableProviders);
		const include = this.#createAvailabilityFilter(kind);
		return include ? models.filter(include) : models;
	}

	/**
	 * Advances on every static load and every runtime registration change (a provider registered, unregistered or
	 * dropped with its extension source), a discovery-only provider with no model included. A caller caching what it
	 * derived from the catalog's providers keys on it together with {@link getAvailable}'s array: {@link hasProvider}
	 * answers for a discovery-only provider that adds no available model.
	 */
	get compositionEpoch(): number {
		return this.#compositionEpoch;
	}

	/**
	 * Get available models of one catalog kind.
	 * This is a fast auth check that doesn't refresh OAuth tokens. The default
	 * is chat-only; pass `"all"` to include authenticated and keyless runners.
	 *
	 * The first call composes the full catalog, as {@link getAll} does, unless it is composed already: a lazy
	 * composition answers the same models in the same order, but builds them again on every call, and sessions call
	 * this on every model resolution. The exception is a registry with whole-catalog modifiers (an extension's
	 * `oauth.modifyModels`) that is not composed yet: its lazy composition reruns the modifiers with the live
	 * credentials on every call. Once composed, a modifier's OAuth credential that changed since the modifiers ran (a
	 * login nobody refreshed the registry for) recomposes the catalog first. While the catalog array stays the same,
	 * the same array comes back until its available rows change ({@link availableCatalogRevision}: the catalog array,
	 * the known providers, and each one's credentials, keyless markers and `disabledProviders`). A runtime registration
	 * that keeps the catalog array (a new composition epoch) can change what the roster filter keeps, so after one the
	 * rows are filtered again, and the same array comes back, with the new stamp, if they are the same rows in the
	 * same order. A catalog composed again (after a static load, or a change to the process-wide catalog rules, a
	 * modifier's OAuth credential or the Vertex project and location) is a new catalog array, and its first call
	 * returns a new array. Model
	 * resolution caches its indexes on this array, so a stable array is what keeps a resolve from refiltering the
	 * catalog and rebuilding those indexes. Treat the result as read-only: a mutated array is detected and
	 * recomputed, but other holders of it see the change.
	 */
	getAvailable(kind: ModelKind | "all" = "chat"): Model<Api>[] {
		if (!this.#hasFullSnapshot && !this.#mirrorFullSnapshotPending && this.#runtimeModelModifiers.size > 0) {
			return this.getAvailableForProviders(new Set(this.#knownStaticProviders()), kind);
		}
		this.#followModifierCredentials();
		this.#ensureFullSnapshot();
		const revision = this.availableCatalogRevision;
		if (revision === undefined) return this.getAvailableForProviders(new Set(this.#knownStaticProviders()), kind);
		let entry = this.#availableSnapshots.get(this.#models);
		if (entry?.revision !== revision) {
			entry = { revision, byKind: {} };
			this.#availableSnapshots.set(this.#models, entry);
		}
		const epoch = this.#compositionEpoch;
		const rules = cascadeRulesRevision();
		const cached = entry.byKind[kind];
		const intact = cached !== undefined && sameModels(cached.models, cached.members);
		if (intact && cached.epoch === epoch && cached.rules === rules) return cached.models;
		const models = this.getAvailableForProviders(new Set(this.#knownStaticProviders()), kind);
		if (intact && sameModels(models, cached.members)) {
			cached.epoch = epoch;
			cached.rules = rules;
			return cached.models;
		}
		entry.byKind[kind] = { models, members: models.slice(), epoch, rules };
		return models;
	}

	/**
	 * Check whether auth is configured for a model's provider.
	 *
	 * Mirrors the upstream `@mariozechner/pi-coding-agent` API surface so that
	 * external plugins/extensions and downstream wrappers (e.g. subagent launch
	 * paths that pre-flight auth before model resolution) can probe a model
	 * without resolving an API key. Returns true for keyless providers as well
	 * as providers with stored credentials. See issue #993.
	 *
	 * Side-effect-free and synchronous: a command-backed key (`!cmd`) counts as
	 * configured by its presence alone — the program is NOT executed — and OAuth
	 * tokens are NOT refreshed (`authStorage.hasResolvableAuth`). This is what keeps the
	 * model-switch pre-flight off the event loop's hot path; the real key
	 * (command execution + OAuth refresh) is resolved lazily per request via
	 * {@link ModelRegistry.resolver}.
	 *
	 * Cross-provider env aliases count here (`xai-oauth` can borrow `XAI_API_KEY`)
	 * so an explicit `xai-oauth/…` selector does not fail with "No API key".
	 * Default-model availability still uses {@link AuthStorage.keys.source}, which
	 * ignores that alias so SuperGrok is not auto-selected from a paid key.
	 */
	hasConfiguredAuth(model: Model<Api>): boolean {
		const keyConfig = this.#customProviderApiKeys.get(model.provider);
		return (
			keyConfig !== undefined ||
			this.#keylessProviders.has(model.provider) ||
			this.authStorage.keys.source(model.provider, { env: "aliases" }) !== undefined ||
			this.authStorage.keys.keyless(model.provider)
		);
	}

	/**
	 * Whether `provider` has a *concrete* credential — a stored login, a
	 * command/config/runtime key, or a keyless local endpoint — as opposed to a
	 * self-resolving AWS/Vertex sentinel that only signals an ambient credential
	 * *source* exists. Default-model auto-selection prefers concretely-authed
	 * providers so an ambiently-available Bedrock/Vertex provider never displaces
	 * the provider the user actually signed into. See {@link AuthStorage.keys.source}
	 * and issue #9967.
	 */
	hasConcreteAuth(provider: string): boolean {
		const keyConfig = this.#customProviderApiKeys.get(provider);
		return (
			keyConfig !== undefined ||
			this.#keylessProviders.has(provider) ||
			this.authStorage.keys.source(provider)?.concrete === true ||
			this.authStorage.keys.keyless(provider)
		);
	}

	/**
	 * Whether the provider's configured API key is resolved from a command.
	 *
	 * Callers use this to distinguish the registry's command-first resolver
	 * path from lower-priority credentials in {@link authStorage}.
	 */
	hasCommandBackedApiKey(provider: string): boolean {
		const keyConfig = this.#customProviderApiKeys.get(provider);
		return isCommandConfigValue(keyConfig);
	}

	/**
	 * Whether a missing key for the provider means that its `!command` apiKey produced none, which a turn waits out
	 * (`createTurnApiKeyResolver`). False for a provider that is turned off and for one that is asked without a key.
	 */
	retriesFailedCommandKey(provider: string): boolean {
		return (
			this.hasCommandBackedApiKey(provider) &&
			!this.#isProviderDisabled(provider) &&
			providerPauseReason(provider) === undefined &&
			!getProviderDefinition(provider)?.allowsMissingApiKey
		);
	}

	/**
	 * What is left of the failure backoff of the provider's `!command` apiKey. A mirror asks its owner, whose thread
	 * runs the command and keeps its failures.
	 */
	async commandKeyRetryAfterMs(provider: string): Promise<number | undefined> {
		if (this.#owner) return this.#owner.commandKeyRetryAfterMs(provider);
		return commandFailureRetryAfterMs(this.#customProviderApiKeys.get(provider));
	}

	getDiscoverableProviders(): string[] {
		const disabledProviders = getDisabledProviderIdsFromSettings(this.#settings);
		return this.#discoverableProviders
			.filter(provider => !disabledProviders.has(provider.provider))
			.map(provider => provider.provider);
	}

	/** Canonical id of a configured or extension-backed discovery provider. */
	getDiscoveryProviderId(requestedId: string): string | undefined {
		const normalized = requestedId.toLowerCase();
		for (const { provider } of this.#discoverableProviders) {
			if (provider.toLowerCase() === normalized) return provider;
		}
		for (const provider of this.#runtimeModelManagers.keys()) {
			if (provider.toLowerCase() === normalized) return provider;
		}
		return undefined;
	}

	/**
	 * Whether `providerId` is known to the registry: it has at least one live
	 * model, or it is configured for dynamic discovery (models.yml `discovery:`
	 * or a runtime extension provider) and is not disabled. Discovery-only
	 * providers can hold zero models at startup — cached rows never persist
	 * live auth headers (#5780), so a provider whose discovered models all
	 * carry config headers (`authHeader: true`) only materializes models after
	 * the online refresh completes.
	 */
	hasProvider(providerId: string): boolean {
		const providerModels = this.#fullSnapshotForRead() ?? this.#composeStaticModels(new Set([providerId]));
		if (providerModels.some(model => model.provider === providerId)) return true;
		if (getDisabledProviderIdsFromSettings(this.#settings).has(providerId)) return false;
		return (
			this.#discoverableProviders.some(provider => provider.provider === providerId) ||
			this.#runtimeModelManagers.has(providerId)
		);
	}

	getProviderDiscoveryState(provider: string): ProviderDiscoveryState | undefined {
		return this.#providerDiscoveryStates.get(provider);
	}

	/**
	 * Failed discovery attempts. Regular model listings report extension provider
	 * errors; an explicit refresh also reports built-in and configured providers.
	 */
	getDiscoveryFailures({ runtimeOnly }: { runtimeOnly: boolean }): ProviderDiscoveryState[] {
		const failures: ProviderDiscoveryState[] = [];
		for (const state of this.#providerDiscoveryStates.values()) {
			if (state.error !== undefined && (!runtimeOnly || this.#runtimeModelManagers.has(state.provider))) {
				failures.push(state);
			}
		}
		return failures;
	}

	/**
	 * Whether an unresolved selector on `provider` may still be supplied by
	 * discovery this process has not finished. Two states qualify:
	 * - `idle`: a config-declared provider with a cold cache has no catalog yet
	 *   (e.g. after `omp update` bumps the cache namespace, #10048).
	 * - `cached`/`unavailable` while the initial background refresh is in
	 *   flight: startup replayed a cache row or fell back to the bundled
	 *   catalog, and that refresh may still add ids (a cold namespace after an
	 *   upgrade, or a cache row keyed to another credential). With no refresh
	 *   running (an embedder that manages discovery itself) these states are
	 *   final, so unresolved selectors warn immediately.
	 */
	isProviderDiscoveryPending(provider: string): boolean {
		const status = this.#providerDiscoveryStates.get(provider)?.status;
		if (status === "idle") return true;
		if (status !== "cached" && status !== "unavailable") return false;
		return this.#backgroundRefresh !== undefined && !this.#initialRefreshSettled;
	}

	/**
	 * Find a model by provider and ID. A provider disabled in settings has no
	 * models to find: every caller that falls back to a literal lookup when
	 * availability-filtered resolution misses (retry fallback candidates,
	 * advisors, restored and CLI models) would otherwise reach it anyway.
	 */
	find(provider: string, modelId: string): Model<Api> | undefined {
		if (this.#isProviderDisabled(provider)) return undefined;
		return resolveProviderModelReference(provider, modelId, this.#modelsForProviderLookup(provider));
	}

	/** Whether settings disable `provider` (`disabledProviders`). */
	#isProviderDisabled(provider: string): boolean {
		return getDisabledProviderIdsFromSettings(this.#settings).has(provider);
	}

	/**
	 * One provider's full catalog (every kind, credentials ignored) without
	 * materializing the whole bundled catalog. Startup validation of
	 * provider-qualified selectors uses this: `getAll()` composes ~5k models
	 * through the compat classifier, which costs ~80ms on the first paint path.
	 */
	getProviderModels(provider: string, kind: ModelKind | "all" = "all"): Model<Api>[] {
		const normalizedProvider = provider.trim().toLowerCase();
		return this.#modelsForProviderLookup(provider).filter(
			model => model.provider.toLowerCase() === normalizedProvider && (kind === "all" || modelKind(model) === kind),
		);
	}

	/**
	 * Provider-level base URL: explicit runtime/config overrides first, then the
	 * first chat model that defines one, then any model that does.
	 *
	 * The overrides lead because a model-derived answer is only available once
	 * discovery has populated the registry. `omp usage` builds a `ModelRegistry`
	 * and probes credentials immediately, and providers whose roster is
	 * discovery-only (no bundled rows) have no model to read a URL from at that
	 * point — so deriving solely from models returned `undefined` cache-cold and
	 * let a usage probe send a proxy-scoped key to the provider's canonical host.
	 *
	 * Chat rows lead the model fallback because non-chat rows may live on their
	 * own endpoint: OpenCode Go seeds its Jev judge on `/inference/systemone`,
	 * which serves no `/v1/usage` (#20581). Judge-only providers still resolve
	 * through their judge rows.
	 */
	getProviderBaseUrl(provider: string): string | undefined {
		const override =
			this.#runtimeProviderOverrides.get(provider)?.baseUrl ?? this.#providerOverrides.get(provider)?.baseUrl;
		if (override !== undefined) return override;
		let fallback: string | undefined;
		for (const model of this.#modelsForProviderLookup(provider)) {
			if (model.provider !== provider || !model.baseUrl) continue;
			if (modelKind(model) === "chat") return model.baseUrl;
			fallback ??= model.baseUrl;
		}
		return fallback;
	}

	/**
	 * Materialize provider-level config headers for one outbound request.
	 * Catalog inspection never executes command-backed values.
	 */
	async getProviderHeaders(provider: string): Promise<Record<string, string> | undefined> {
		const resolver = createConfigHeaderResolver([
			this.#providerOverrides.get(provider)?.headers,
			this.#runtimeProviderOverrides.get(provider)?.headers,
		]);
		return await resolver?.();
	}

	/** Materialize a model's complete configured header chain for one request. */
	async resolveModelHeaders(model: Model<Api>, signal?: AbortSignal): Promise<Record<string, string> | undefined> {
		if (model.resolveHeaders) return await model.resolveHeaders(signal);
		return model.headers ? { ...model.headers } : undefined;
	}

	#isKeylessProvider(provider: string): boolean {
		return (
			(this.#keylessProviders.has(provider) || this.authStorage.keys.keyless(provider)) &&
			this.authStorage.keys.source(provider) === undefined
		);
	}

	/** Resolve a model's request credential or the no-auth sentinel. */
	async getApiKey(
		model: Model<Api>,
		sessionId?: string,
		options?: { signal?: AbortSignal },
	): Promise<string | undefined> {
		// A disabled provider gets no credential, so no request reaches it however
		// its model was obtained.
		if (this.#isProviderDisabled(model.provider)) return undefined;
		if (this.#isKeylessProvider(model.provider)) {
			return kNoAuth;
		}
		return this.authStorage.keys.get(model.provider, sessionId, {
			baseUrl: model.baseUrl,
			modelId: model.id,
			accountIds: model.accountAccess && Object.keys(model.accountAccess),
			signal: options?.signal,
		});
	}

	/** Resolve request authentication through the historical Pi extension facade. */
	async getApiKeyAndHeaders(model: Model<Api>): Promise<ResolvedRequestAuth> {
		try {
			const apiKey = await this.getApiKey(model);
			if (apiKey === undefined) {
				return { ok: false, error: `No API key found for "${model.provider}"` };
			}
			const headers = await this.getProviderHeaders(model.provider);
			return { ok: true, apiKey, headers };
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
	}

	/**
	 * Resolve a provider's credential or the no-auth sentinel, for availability
	 * checks. A transient OAuth refresh failure or a login that cannot be
	 * decrypted resolves `undefined` (like `authStorage.keys.get`); request paths
	 * use {@link getApiKeyWithCredentialForProvider}, which surfaces it.
	 *
	 * `options.forceRefresh` re-mints the session-sticky OAuth token even when
	 * the cached copy still looks valid. `options.signal` is threaded into any
	 * broker-bound refresh.
	 */
	async getApiKeyForProvider(
		provider: string,
		sessionId?: string,
		options?: AuthApiKeyOptions,
	): Promise<string | undefined> {
		try {
			return (await this.getApiKeyWithCredentialForProvider(provider, sessionId, options))?.apiKey;
		} catch (error) {
			if (error instanceof OAuthRefreshUnavailableError || error instanceof SealedCredentialError) return undefined;
			throw error;
		}
	}

	/**
	 * Resolve a provider's request credential or the no-auth sentinel.
	 *
	 * `options.forceRefresh` powers step (b) of the auth-retry policy. Rejects
	 * with `OAuthRefreshUnavailableError` (transient, retryable) when OAuth
	 * refresh failed with a retryable error and nothing else can serve, and with
	 * `SealedCredentialError` when the only stored login cannot be decrypted.
	 */
	async getApiKeyWithCredentialForProvider(
		provider: string,
		sessionId?: string,
		options?: AuthApiKeyOptions,
	): Promise<ResolvedApiKey | undefined> {
		if (this.#isProviderDisabled(provider)) return undefined;
		if (options?.forceRefresh) this.#invalidateProviderCommandConfigs(provider);
		if (this.#isKeylessProvider(provider)) {
			return { apiKey: kNoAuth };
		}
		const model = options?.modelId ? this.find(provider, options.modelId) : undefined;
		const accountAccess = model?.accountAccess;
		return withConfigDependencySink(this.#dependencySink(provider), () =>
			this.authStorage.keys.getWithCredential(provider, sessionId, {
				baseUrl: options?.baseUrl,
				modelId: options?.modelId,
				accountIds: accountAccess && Object.keys(accountAccess),
				serviceTier: options?.serviceTier,
				serviceTierAccounts: model && serviceTierOffersByAccount(model, options?.serviceTier),
				forceRefresh: options?.forceRefresh,
				refreshReason: options?.refreshReason,
				rejectedAccessToken: options?.rejectedAccessToken,
				signal: options?.signal,
			}),
		);
	}

	/**
	 * Build an {@link ApiKeyResolver} implementing the central a/b/c auth-retry
	 * policy. Accepts a provider id with options, or a model with an optional
	 * session id (`resolver(model, sessionId)`) which derives `baseUrl`/`modelId`
	 * from the model. Callers that need the initial key for a guard can call
	 * `resolveApiKeyOnce(resolver)`.
	 */
	resolver(provider: string, options?: ApiKeyResolverOptions): ApiKeyResolver;
	resolver(model: ApiKeyResolverModel, sessionId?: string): ApiKeyResolver;
	resolver(target: string | ApiKeyResolverModel, optionsOrSessionId?: ApiKeyResolverOptions | string): ApiKeyResolver {
		const options = typeof optionsOrSessionId === "string" ? { sessionId: optionsOrSessionId } : optionsOrSessionId;
		if (typeof target === "string") {
			return createApiKeyResolver(this, target, options);
		}
		return createApiKeyResolver(this, target.provider, {
			...options,
			baseUrl: target.baseUrl,
			modelId: target.id,
		});
	}

	async #peekApiKeyForProvider(provider: string, options?: AuthPeekOptions): Promise<string | undefined> {
		if (this.#keylessProviders.has(provider) && this.authStorage.keys.source(provider) === undefined) {
			return kNoAuth;
		}
		return withConfigDependencySink(this.#dependencySink(provider), () =>
			this.authStorage.keys.peek(provider, options),
		);
	}

	/**
	 * Owner only: records each config value a resolution for `providerId` reads in {@link #valueDependencies}, the
	 * latest per kind and name. A mirror records nothing: its owner follows the keys.
	 */
	#dependencySink(providerId: string): (dependency: ConfigValueDependency) => void {
		return dependency => {
			if (this.#owner || this.#disposed) return;
			let dependencies = this.#valueDependencies.get(providerId);
			if (!dependencies) {
				dependencies = new Map();
				this.#valueDependencies.set(providerId, dependencies);
			}
			dependencies.set(`${dependency.kind}:${dependency.name}`, dependency);
		};
	}

	/** The extension web search registered for `provider`'s models, which the web search tool runs in place of their grounding backend. */
	getProviderWebSearch(provider: string): ProviderConfigInput["webSearch"] {
		return this.#runtimeWebSearches.get(provider);
	}

	/** Whether a model uses OAuth credentials. Kept separate from subscription billing for cache-tier decisions. */
	isUsingOAuth(model: Model<Api>): boolean {
		return this.authStorage.credentials.hasOAuth(model.provider);
	}

	/** Whether a model's credentials represent subscription billing. */
	isUsingSubscription(model: Model<Api>): boolean {
		return this.authStorage.credentials.hasSubscription(model.provider);
	}

	#clearRuntimeProviderState(providerName: string): void {
		const before = this.#bindings.get(providerName) ?? this.#rosterBinding(providerName);
		// Read before the manager goes: the plan and binding the provider's discovered slice landed under.
		const landed = this.#landedRosters.get(providerName);
		this.#runtimeProviderApiKeys.delete(providerName);
		this.#runtimeProviderOverrides.delete(providerName);
		this.#runtimeAddressHeaders.delete(providerName);
		this.#independentRuntimeRoutes.delete(providerName);
		this.#runtimeCommandConfigsByProvider.delete(providerName);
		this.#runtimeModelOverlays = this.#runtimeModelOverlays.filter(overlay => overlay.provider !== providerName);
		this.#runtimeEndpointProbes.delete(providerName);
		if (!this.#configEndpointProbes.has(providerName)) this.#detectedEndpointTypes.delete(providerName);
		this.#runtimeModelManagers.delete(providerName);
		this.#runtimeModelModifiers.delete(providerName);
		this.#lastModelModifierWarnings.delete(providerName);
		this.#runtimeRegistrations = this.#runtimeRegistrations.filter(change => change.name !== providerName);
		// Hooks and rules are per-thread module state: a mirror drops its own copies too. A mirror in its owner's
		// thread leaves the rules alone: a replay that reaches it late would drop a rule its owner set since.
		setProviderHooks(providerName, undefined);
		this.#runtimeWebSearches.delete(providerName);
		this.#runtimeDiscoveries.delete(providerName);
		if (!this.#sharesOwnerRules()) setRuntimeProviderRule(providerName, undefined);
		this.#extensionKeyScopes.delete(providerName);
		// The keys go first: the binding after the removal reads the credential the removal leaves in force.
		if (!this.#owner) {
			this.#writeKeys(() => {
				this.authStorage.keys.removeConfig(providerName);
				this.authStorage.usage.removeProvider(providerName);
				this.authStorage.credentials.removeSource(providerName);
			});
		}
		// A pass still running for the removed fetcher, gateway, endpoint, namespace or live source lands nothing.
		this.#supersedeMovedDiscovery(providerName, before);
		this.#abortMovedConfiguredPasses();
		this.#settleRemovedSlice(providerName, before, landed);
		this.#invalidateProviderModelCache(providerName);
	}

	/**
	 * Keeps, hides or drops a removed registration's provider slice. It stays only where its provenance proves it is
	 * the roster the provider reads now: a credential-scoped built-in provider's hydrated list (e.g. opencode-go),
	 * which neither #reloadStaticModels nor a refresh of the registered managers restores, landed under the plan and
	 * binding it reads after the removal. Where only a key resolve can tell (the credential left in force is a stored
	 * or runtime key, or a login), the owner hides it while the key resolves again, as after a key event. Rows an
	 * extension's fetcher listed, and a slice with no recorded proof, go with their authority, state and mark, and the
	 * owner reads the credential's list again, as at launch.
	 */
	#settleRemovedSlice(providerName: string, before: RosterBinding, landed: RosterProof | undefined): void {
		const after = this.#bindings.get(providerName) ?? this.#rosterBinding(providerName);
		const slice = this.#maskedSlices.get(providerName);
		const proof = slice?.landed ?? landed;
		const base = slice?.binding ?? before;
		const credential = after.plan.some(source => source.kind === "credential");
		if (credential && proof !== undefined && proofKey(proof) === proofKey(after)) {
			if (slice) this.#restoreRoster(providerName, slice, after);
			return;
		}
		const pending = after.plan.some(
			(source, index) => source.kind === "credential" && after.sources[index]?.state === "pending",
		);
		if (
			!this.#owner &&
			pending &&
			proof !== undefined &&
			rosterKey(after.plan) === rosterKey(base.plan) &&
			proofKey(base) === proofKey(proof)
		) {
			if (!slice) this.#maskRoster(providerName, base);
			const epoch = (this.#selectionEpochs.get(providerName) ?? 0) + 1;
			this.#selectionEpochs.set(providerName, epoch);
			this.#scheduleMirrorFlush();
			this.#startKeyRecheck(providerName, epoch);
			return;
		}
		const held =
			proof !== undefined ||
			(slice?.models.length ?? 0) > 0 ||
			this.#runtimeDiscoveredModels.some(m => m.provider === providerName);
		this.#maskedSlices.delete(providerName);
		this.#dropDiscoveredRoster(providerName);
		if (credential && held && !this.#owner) void this.#hydrateCredentialScopedModelCaches(new Set([providerName]));
	}

	/**
	 * Remove custom API/OAuth registrations for one or more extension sources.
	 * The model catalog is rebuilt once, however many sources are cleared.
	 */
	clearSourceRegistrations(sourceIds: string | Iterable<string>): void {
		if (this.#ignoreMirrorLocalChange("clearSourceRegistrations")) return;
		const ids = typeof sourceIds === "string" ? [sourceIds] : [...sourceIds];
		this.#runtimeChange({ kind: "clearSources", sourceIds: ids }, () => this.#clearSourceRegistrations(ids));
	}

	#clearSourceRegistrations(sourceIds: readonly string[]): void {
		let cleared = false;
		for (const sourceId of sourceIds) {
			unregisterCustomApis(sourceId);
			unregisterOAuthProviders(sourceId);
			const sourceProviders = this.#runtimeProvidersBySource.get(sourceId);
			if (!sourceProviders || sourceProviders.size === 0) {
				continue;
			}
			// A mirror restores the owner's already-landed discovery layer after replay.
			// Don't read every startup cache (and ask main for keys) just to discard it.
			if (!this.#owner) this.#ensureFullSnapshot();
			this.#runtimeProvidersBySource.delete(sourceId);
			for (const providerName of sourceProviders) {
				if (this.#runtimeProviderSourceByName.get(providerName) !== sourceId) {
					continue;
				}
				this.#runtimeProviderSourceByName.delete(providerName);
				this.#clearRuntimeProviderState(providerName);
			}
			cleared = true;
		}
		if (cleared) {
			this.#reloadStaticModels({ force: true, preserveRuntimeDiscovery: true });
			this.#resumeEndpointRosterRefresh();
		}
	}

	/**
	 * Remove one extension-registered provider and restore its static models.
	 */
	unregisterProvider(providerName: string): void {
		if (this.#ignoreMirrorLocalChange("unregisterProvider")) return;
		this.#runtimeChange({ kind: "unregister", name: providerName }, () => this.#unregisterProvider(providerName));
	}

	#unregisterProvider(providerName: string): void {
		const sourceId = this.#runtimeProviderSourceByName.get(providerName);
		if (sourceId) {
			const sourceProviders = this.#runtimeProvidersBySource.get(sourceId);
			sourceProviders?.delete(providerName);
			if (sourceProviders?.size === 0) {
				this.#runtimeProvidersBySource.delete(sourceId);
			}
			this.#runtimeProviderSourceByName.delete(providerName);
		}
		unregisterOAuthProvider(providerName);
		if (!this.#owner) this.#ensureFullSnapshot();
		this.#clearRuntimeProviderState(providerName);
		this.#reloadStaticModels({ force: true, preserveRuntimeDiscovery: true });
		this.#resumeEndpointRosterRefresh();
	}

	/**
	 * Remove registrations for extension sources that are no longer active.
	 */
	syncExtensionSources(activeSourceIds: string[]): void {
		if (this.#ignoreMirrorLocalChange("syncExtensionSources")) return;
		const ids = [...activeSourceIds];
		this.#runtimeChange({ kind: "syncSources", activeSourceIds: ids }, () => this.#syncExtensionSources(ids));
	}

	#syncExtensionSources(activeSourceIds: readonly string[]): void {
		const activeSources = new Set(activeSourceIds);
		const inactiveSources = [...this.#registeredProviderSources].filter(sourceId => !activeSources.has(sourceId));
		this.#clearSourceRegistrations(inactiveSources);
		for (const sourceId of inactiveSources) {
			this.#registeredProviderSources.delete(sourceId);
		}
	}

	/**
	 * Register a provider dynamically (from extensions).
	 *
	 * If provider has models: replaces all existing models for this provider.
	 * If provider has only baseUrl/headers: overrides existing models' URLs.
	 * If provider has streamSimple: registers a custom API streaming function.
	 * If provider has oauth: registers OAuth provider for /login support.
	 */
	registerProvider(providerName: string, config: ProviderConfigInput, sourceId?: string): void {
		if (this.#ignoreMirrorLocalChange("registerProvider")) return;
		this.#runtimeChange({ kind: "register", name: providerName, config, sourceId }, () =>
			this.#registerProvider(providerName, config, sourceId),
		);
	}

	/**
	 * Whether a runtime registration call on this registry is dropped because it
	 * is a mirror: its owner holds every runtime registration (worker-side
	 * extension instances re-bound from the owner's prepared extensions repeat
	 * what the owner already registered) and pushes them through
	 * {@link applyMirrorBatch}, so the owner stays the single source of truth.
	 */
	#ignoreMirrorLocalChange(method: string): boolean {
		if (!this.#owner) return false;
		logger.debug(`ModelRegistry.${method} ignored on a mirror registry; its owner holds runtime registrations`);
		return true;
	}

	/**
	 * Whether this is a mirror in its owner's thread. The catalog rules are per-thread module state, so such a mirror
	 * reads the rules its owner sets, and replaying the owner's rule changes would overwrite newer ones.
	 */
	#sharesOwnerRules(): boolean {
		return this.#owner instanceof ModelRegistry;
	}

	#registerProvider(providerName: string, config: ProviderConfigInput, sourceId: string | undefined): void {
		this.#followCompositionInputs();
		// Whether a discovery layer names a roster for the provider yet (`#discoveryLayer`).
		const named = this.#bindings.has(providerName);
		const before = this.#bindings.get(providerName) ?? this.#rosterBinding(providerName);
		this.#applyProviderRegistration(providerName, config, sourceId);
		this.#resumeEndpointRosterRefresh();
		const moved = this.#supersedeMovedDiscovery(providerName, before);
		this.#abortMovedConfiguredPasses();
		// A registration that gives the provider another plan or binding moves its roster as a new endpoint does: a
		// fetcher that takes over the list of the built-in manager, a gateway, or a configured or inferred entry, or
		// gives it back; a fetcher from another source, at another address or with another key; a gateway at another
		// address or key; another namespace for the vendor's stored list; another key for a list its key names. An
		// identical registration keeps the binding and the rows; a registration with a fetcher builds its manager
		// anew, so a pass the old one runs lands nothing (`#liveSources`). A provider only an extension supplies has
		// no roster to move before its first registration (`#loadModels`).
		if (named && moved) this.#withdrawRoster(providerName);
	}

	/**
	 * Moves `providerId` off the roster it had ({@link #moveRoster}), and drops that roster's slice from a composed
	 * catalog at once: the provider offers what a registry built now offers.
	 */
	#withdrawRoster(providerId: string): void {
		this.#moveRoster(providerId);
		this.#recomposeProvider(providerId);
	}

	/** Composes `providerId`'s slice of a composed catalog again, and drops its lookup memos. */
	#recomposeProvider(providerId: string): void {
		this.#knownProviderNames = undefined;
		if (this.#hasFullSnapshot) {
			const providers = new Set([providerId]);
			this.#baseModels = this.#mergeResolvedModels(
				dropProviderModels(this.#baseModels, providers),
				this.#composeBaseModels(providers),
			);
			this.#unprojectedModels = this.#projectBaseModels(this.#baseModels);
			this.#models = this.#finalizeModels(this.#applyRuntimeModelModifiers(this.#unprojectedModels));
		}
		this.#invalidateProviderModelCache(providerId);
	}

	/**
	 * Owner only: follows a key event for `providerId`: a key set, removed or replaced outside registration, or a pool
	 * change. Before anything resolves, the provider moves to a new pass generation,
	 * so a request, page, cache write, join or landing of the old one does nothing more. Then the plan is bound again
	 * as the event leaves it ({@link #rosterBinding} with `observed`), against the binding of the slice in force (the
	 * hidden one's, when an earlier event hid it):
	 * - the same binding keeps the slice, or gives back the hidden one;
	 * - a binding that resolves now to another list, or to none, or another cohort of accounts, moves the roster: its
	 *   slice goes at once;
	 * - a binding only a key resolve can name may have moved: a slice it offers, or a stored list armed and not read
	 *   yet, is hidden ({@link #maskRoster}) and the key is checked again ({@link #recheckKey}). With neither, nothing
	 *   the key could move is shown: the binding stays as the event leaves it, and the next pass or read resolves the
	 *   key; no key resolves now.
	 */
	#onSelectionChange(providerId: string): void {
		if (this.#owner || this.#disposed || this.#ownKeyWrites > 0) return;
		const epoch = (this.#selectionEpochs.get(providerId) ?? 0) + 1;
		this.#selectionEpochs.set(providerId, epoch);
		this.#bumpGeneration(providerId);
		this.#abortMovedConfiguredPasses();
		const slice = this.#maskedSlices.get(providerId);
		const base = slice?.binding ?? this.#bindings.get(providerId) ?? this.#rosterBinding(providerId);
		const after = this.#rosterBinding(providerId, base, true);
		const verdict = observedVerdict(base, after);
		if (verdict === "moved") {
			this.#maskedSlices.delete(providerId);
			this.#bindings.set(providerId, this.#rosterBinding(providerId, base, true));
			this.#withdrawRoster(providerId);
			this.#scheduleMirrorFlush();
			return;
		}
		if (verdict === "same") {
			if (slice) this.#restoreRoster(providerId, slice, after);
			else this.#bindings.set(providerId, after);
			return;
		}
		if (!slice && !this.#heldSlice(providerId) && !this.#pendingStandardCacheProviders.has(providerId)) {
			this.#bindings.set(providerId, after);
			this.#scheduleMirrorFlush();
			return;
		}
		if (!slice) this.#maskRoster(providerId, base);
		this.#bindings.set(providerId, this.#rosterBinding(providerId, base, true));
		this.#scheduleMirrorFlush();
		this.#startKeyRecheck(providerId, epoch);
	}

	/**
	 * Owner only: follows the invalidation of a `!command`'s value (`command` undefined: every command's), which may
	 * now print another value though no selection event tells of it. Each provider whose key or list headers the
	 * command gave ({@link #valueDependencies}), or whose key is the command, is checked again
	 * ({@link #observeDependencies}); so is one that holds a slice read with no request of its own while a header a
	 * list request can carry is the command ({@link #listHeaderValues}), as nothing tells whether its requests would
	 * have used it. A model's own header is not one: no list request carries it.
	 */
	#onCommandInvalidated(command: string | undefined): void {
		if (this.#owner || this.#disposed || this.#ownKeyWrites > 0) return;
		const names = (value: string | undefined): boolean =>
			isCommandConfigValue(value) && (command === undefined || commandConfigText(value) === command);
		const providers = new Map<string, boolean>();
		for (const [providerId, dependencies] of this.#valueDependencies) {
			for (const dependency of dependencies.values()) {
				if (dependency.kind === "command" && (command === undefined || dependency.name === command)) {
					providers.set(providerId, false);
					break;
				}
			}
		}
		for (const [providerId, keyConfig] of this.#customProviderApiKeys) {
			if (names(keyConfig) && !providers.has(providerId)) providers.set(providerId, false);
		}
		for (const providerId of new Set([
			...this.#commandConfigsByProvider.keys(),
			...this.#runtimeCommandConfigsByProvider.keys(),
		])) {
			if (providers.has(providerId) || this.#requestEvidence.has(providerId)) continue;
			if (this.#listHeaderValues(providerId).some(names) && this.#heldSlice(providerId)) {
				providers.set(providerId, true);
			}
		}
		for (const [providerId, unproven] of providers) this.#observeDependencies(providerId, unproven);
	}

	/**
	 * Checks `providerId` again after a command it depends on was invalidated. A slice it offers is hidden while the
	 * command runs again ({@link #maskRoster}); with `unproven`, the command's value the slice was listed under is
	 * unknown, so it counts as moved. No pass is fenced here: a pass in flight re-runs a command invalidated during
	 * its run ({@link resolveConfigValue}), and the re-check fences it only when the value moved
	 * ({@link #settleKeyRecheck}).
	 */
	#observeDependencies(providerId: string, unproven: boolean): void {
		const epoch = (this.#selectionEpochs.get(providerId) ?? 0) + 1;
		this.#selectionEpochs.set(providerId, epoch);
		if (unproven) this.#unprovenDependencies.add(providerId);
		if (!this.#maskedSlices.has(providerId) && this.#heldSlice(providerId)) {
			const base = this.#bindings.get(providerId) ?? this.#rosterBinding(providerId);
			this.#maskRoster(providerId, base);
			this.#bindings.set(providerId, this.#rosterBinding(providerId, base, true));
			this.#scheduleMirrorFlush();
		}
		this.#startKeyRecheck(providerId, epoch);
	}

	/**
	 * Hides `providerId`'s slice while its key resolves again: its discovered rows, authority, state, replacement
	 * mark and landed proof, and its stored list as read, with its authority, all go at once, and a stored list
	 * armed and not read yet is not read meanwhile. They are kept, with the binding they were under and the settings
	 * they were projected with, for {@link #restoreRoster}.
	 */
	#maskRoster(providerId: string, binding: RosterBinding): void {
		this.#maskedSlices.set(providerId, {
			binding,
			projection: this.#projectionStamp(providerId),
			models: this.#runtimeDiscoveredModels.filter(model => model.provider === providerId),
			authoritative: this.#runtimeAuthoritativeProviders.has(providerId),
			state: this.#providerDiscoveryStates.get(providerId),
			replaced: this.#replacedCacheProviders.has(providerId),
			landed: this.#landedRosters.get(providerId),
			stored: this.#cachedStandardModelsByProvider.get(providerId),
			storedAuthoritative: this.#cachedAuthoritativeProviders.has(providerId),
			storedDiscoverable: this.#cachedDiscoverableModels.filter(model => model.provider === providerId),
			armed: this.#pendingStandardCacheProviders.has(providerId),
			dependencies: new Map(this.#valueDependencies.get(providerId)),
		});
		this.#dropDiscoveredRoster(providerId);
		this.#pendingStandardCacheProviders.delete(providerId);
		this.#recomposeProvider(providerId);
	}

	/**
	 * Gives back the slice {@link #maskRoster} hid, under `binding`, which a re-resolution found equal to the one the
	 * slice was under. Where the provider's settings changed meanwhile (a reload or an override), the old projection
	 * is not given back: the binding is installed, and a stored list the slice read is armed again, so the rows come
	 * from the current configuration.
	 */
	#restoreRoster(providerId: string, slice: MaskedSlice, binding: RosterBinding): void {
		this.#maskedSlices.delete(providerId);
		this.#bindings.set(providerId, binding);
		if (!Bun.deepEquals(slice.projection, this.#projectionStamp(providerId))) {
			if (
				(slice.armed || slice.stored !== undefined) &&
				STARTUP_MODEL_CACHE_PROVIDER_IDS.includes(providerId) &&
				this.#keepsStoredList(providerId)
			) {
				this.#pendingStandardCacheProviders.add(providerId);
			}
		} else {
			const others = (models: readonly Model<Api>[]) => models.filter(model => model.provider !== providerId);
			this.#runtimeDiscoveredModels = [...others(this.#runtimeDiscoveredModels), ...slice.models];
			if (slice.authoritative) this.#runtimeAuthoritativeProviders.add(providerId);
			if (slice.state) this.#providerDiscoveryStates.set(providerId, slice.state);
			if (slice.replaced) this.#replacedCacheProviders.add(providerId);
			if (slice.landed) this.#landedRosters.set(providerId, slice.landed);
			if (slice.stored) this.#cachedStandardModelsByProvider.set(providerId, [...slice.stored]);
			if (slice.storedAuthoritative) this.#cachedAuthoritativeProviders.add(providerId);
			this.#cachedDiscoverableModels = [...others(this.#cachedDiscoverableModels), ...slice.storedDiscoverable];
			if (slice.armed) this.#pendingStandardCacheProviders.add(providerId);
		}
		this.#recomposeProvider(providerId);
		this.#scheduleMirrorFlush();
	}

	/** The settings `providerId`'s rows are projected with: its provider and model overrides, and keyless mark. */
	#projectionStamp(providerId: string): readonly unknown[] {
		return [
			this.#providerOverrides.get(providerId),
			this.#modelOverrides.get(providerId),
			this.#keylessProviders.has(providerId),
		];
	}

	/** Starts {@link #recheckKey} for the key event `epoch`; {@link authSettled} waits for the latest one. */
	#startKeyRecheck(providerId: string, epoch: number): void {
		this.#trackKeyWork(providerId, this.#recheckKey(providerId, epoch));
	}

	/**
	 * Registers `work` as `providerId`'s latest key work, at once, so {@link authSettled} called next waits for it; it
	 * takes the place of the one before, which a newer key event made stale. Only its own entry goes when it settles.
	 */
	#trackKeyWork(providerId: string, work: Promise<void>): void {
		const tracked: Promise<void> = work
			.catch(error =>
				logger.debug("model roster key re-check failed", { provider: providerId, error: String(error) }),
			)
			.finally(() => {
				if (this.#keyRechecks.get(providerId) === tracked) this.#keyRechecks.delete(providerId);
			});
		this.#keyRechecks.set(providerId, tracked);
	}

	/** Whether `providerId` offers a discovered or stored slice, or a landed proof of one. */
	#heldSlice(providerId: string): boolean {
		return (
			this.#landedRosters.has(providerId) ||
			this.#cachedStandardModelsByProvider.has(providerId) ||
			this.#runtimeDiscoveredModels.some(model => model.provider === providerId)
		);
	}

	/**
	 * Resolves `providerId`'s key again after the key event `epoch` and binds the sources the event left pending: a
	 * list its credential names to the list the key names, and an extension's fetcher to its registration's list when
	 * the key in force is the registration's key, else to another roster named by the key in force. It installs
	 * nothing when a newer key event came, which settles itself. When the pass generation or the plan moved while the
	 * key resolved, it resolves again under the binding in force; a slice still hidden after a few tries is forgotten,
	 * and a pass under the binding in force gives the rows. A binding equal to a hidden slice's gives the slice back
	 * ({@link #restoreRoster}); another one forgets it, and a pass or read under the new binding gives the rows.
	 */
	async #recheckKey(providerId: string, epoch: number): Promise<void> {
		for (let attempt = 1; ; attempt++) {
			const settled = await this.#settleKeyRecheck(providerId, epoch);
			if (settled || this.#disposed || this.#selectionEpochs.get(providerId) !== epoch) return;
			if (attempt >= 3) {
				if (!this.#maskedSlices.delete(providerId)) return;
				this.#bindings.set(providerId, this.#rosterBinding(providerId, this.#bindings.get(providerId), true));
				this.#scheduleMirrorFlush();
				return;
			}
		}
	}

	/**
	 * One try of {@link #recheckKey}; false when the generation or the plan moved while the key resolved. Besides the
	 * key, it checks the config values the slice was resolved from ({@link #dependenciesMoved}). A binding or a value
	 * that moved from what the slice, or a pass in flight, answers for fences the provider's passes and drops the
	 * slice; a fetcher pass that resolved the value found here after the event still lands
	 * ({@link #adoptRecheckedBinding}). No list is read for the new binding here: a hydration or pass asked later
	 * reads it.
	 */
	async #settleKeyRecheck(providerId: string, epoch: number): Promise<boolean> {
		const generation = this.#endpointGenerations.get(providerId) ?? 0;
		const route = rosterKey(this.rosterPlan(providerId));
		const registration = this.#runtimeModelManagers.get(providerId)?.registration;
		// What the slice's key and headers were resolved from, read before this check resolves them again.
		const recorded =
			this.#maskedSlices.get(providerId)?.dependencies ?? new Map(this.#valueDependencies.get(providerId));
		const unproven = this.#unprovenDependencies.has(providerId);
		const key = await this.#peekApiKeyForProvider(providerId);
		const registered = registration?.keyConfig ? await resolveConfigValue(registration.keyConfig) : undefined;
		const valuesMoved = unproven || (await this.#dependenciesMoved(providerId, recorded));
		if (this.#disposed || this.#selectionEpochs.get(providerId) !== epoch) return true;
		if (
			(this.#endpointGenerations.get(providerId) ?? 0) !== generation ||
			rosterKey(this.rosterPlan(providerId)) !== route ||
			this.#runtimeModelManagers.get(providerId)?.registration !== registration
		) {
			return false;
		}
		this.#unprovenDependencies.delete(providerId);
		const binding = this.#bindings.get(providerId);
		if (!binding) return true;
		// The key the fetcher lists with (`#installRuntimeFetcher`): its registration's while the config tier is in
		// force, else the key in force. Only another key than the registration's names another roster.
		const sent =
			registration?.keyConfig && this.authStorage.keys.source(providerId)?.kind === "config" ? registered : key;
		const keyScope =
			registration?.keyConfig && isAuthenticated(sent) && sent !== registered
				? `key:${Bun.hash(sent).toString(36)}`
				: undefined;
		const sources = binding.plan.map((source, index): SourceBinding => {
			const current = binding.sources[index] ?? { state: "pending" };
			if (source.kind === "extension") {
				const list = source.list ?? providerId;
				return { state: "resolved", id: this.#rosterId([providerId, source.kind, index, list, keyScope ?? ""]) };
			}
			// A list its credential names is the one the key in force names, whatever a pass bound meanwhile.
			if (source.kind !== "credential" || !isAuthenticated(key)) return current;
			const locator = this.#credentialLocator(providerId, key);
			if (locator === undefined) return current;
			return { state: "resolved", id: this.#rosterId([providerId, source.kind, index, locator, ""]) };
		});
		const next: RosterBinding = { ...binding, sources };
		const slice = this.#maskedSlices.get(providerId);
		if (keyScope === undefined) this.#extensionKeyScopes.delete(providerId);
		else this.#extensionKeyScopes.set(providerId, keyScope);
		if (slice && !valuesMoved && proofKey(next) === proofKey(slice.binding)) {
			this.#restoreRoster(providerId, slice, next);
			return true;
		}
		const moved =
			valuesMoved ||
			binding.sources.some(
				(source, index) => source.state === "resolved" && bindingName(source) !== bindingName(next.sources[index]),
			);
		this.#maskedSlices.delete(providerId);
		this.#bindings.set(providerId, next);
		if (moved) {
			const from = this.#endpointGenerations.get(providerId) ?? 0;
			this.#bumpGeneration(providerId);
			if (registration) {
				this.#recheckedFetcherKeys.set(providerId, {
					from,
					to: this.#endpointGenerations.get(providerId) ?? 0,
					sent: configValueDigest(isAuthenticated(sent) ? sent : undefined),
				});
			}
			this.#dropDiscoveredRoster(providerId);
			this.#pendingStandardCacheProviders.delete(providerId);
			this.#recomposeProvider(providerId);
		}
		this.#scheduleMirrorFlush();
		return true;
	}

	/**
	 * Whether a config value in `recorded` gives another value now: an environment variable whose value changed, or a
	 * command invalidated since its answer ran that now prints another value (it runs again, once for every caller).
	 * A command not invalidated since keeps its answer and does not run.
	 */
	async #dependenciesMoved(
		providerId: string,
		recorded: ReadonlyMap<string, ConfigValueDependency>,
	): Promise<boolean> {
		for (const dependency of recorded.values()) {
			if (dependency.kind === "env") {
				if (environmentDigest(dependency.name) !== dependency.digest) return true;
				continue;
			}
			if (commandConfigGeneration(dependency.name) === dependency.generation) continue;
			const value = await withConfigDependencySink(this.#dependencySink(providerId), () =>
				resolveConfigValue(`!${dependency.name}`),
			);
			if (configValueDigest(value) !== dependency.digest) return true;
		}
		return false;
	}

	/**
	 * The sources that list `providerId`'s roster, in the order a discovery pass asks them (`#builtInDiscoverySources`,
	 * `#activeConfiguredDiscoveries`), each with the stored list its reader and its manager use ({@link RosterSource}):
	 * a configured or inferred entry alone; else a pi-native gateway, which an extension's fetcher replaces; else the
	 * built-in manager, which an extension's fetcher replaces, except Kiro's and Codex's special managers, which land
	 * one composite with it; the fetcher last.
	 *
	 * The one resolver of a roster's identity: every consumer that names a provider's roster or its stored list asks
	 * it. It is public only so that tests can check which consumers ask it.
	 * @internal
	 */
	rosterPlan(providerId: string): RosterSource[] {
		const configured = this.#activeConfiguredDiscoveries().find(entry => entry.provider === providerId);
		if (configured) return [planSource("configured", this.#configuredListName(configured))];
		const fetcher = this.#runtimeModelManagers.get(providerId)?.options;
		const listing = fetcher && this.#fetcherListings.get(fetcher);
		const planned = listing && planSource("extension", listing.list());
		const extension: RosterSource[] =
			fetcher === undefined ? [] : [planned ?? { kind: "extension", list: fetcher.cacheProviderId }];
		const gateway = this.#piNativeGateway(providerId);
		if (gateway) {
			if (extension.length > 0) return extension;
			if (providerId === STENCIL_PROVIDER) return [{ kind: "credential", list: undefined }];
			return [planSource("gateway", this.#gatewayList(providerId, gateway))];
		}
		if (extension.length > 0 && !SPECIAL_DISCOVERY_PROVIDER_IDS.has(providerId)) return extension;
		const builtIn: RosterSource =
			SPECIAL_DISCOVERY_PROVIDER_IDS.has(providerId) && !this.#takesRosterFromEndpoint(providerId)
				? { kind: "vendor", list: undefined, cohort: true }
				: this.#listNamedByCredential(providerId)
					? { kind: "credential", list: undefined }
					: this.#builtInRosterSource(providerId);
		return [builtIn, ...extension];
	}

	/**
	 * The built-in manager's source at the provider's own address, a configured one, or a redirected endpoint; an
	 * endpoint whose listing keeps no stored list (decision D1(b)) is `unstored`, and one whose list its key's value
	 * completes is `keyed`.
	 */
	#builtInRosterSource(providerId: string): RosterSource {
		const list = this.#configuredCacheList(providerId);
		if (!this.#takesRosterFromEndpoint(providerId)) return { kind: "vendor", list: list?.identity };
		return planSource("endpoint", list);
	}

	/**
	 * The plan of `providerId`'s roster, the binding of each of its sources, and the live sources a pass under it asks
	 * ({@link RosterBinding}). Every source is bound in this one call, so a reader, a flush and a landing see one
	 * vector. A source that names its list (an extension's fetcher, a gateway, a configured entry, the built-in
	 * manager) is resolved to it; a configured entry's list is also named by its configured key, address and headers,
	 * so another of them is another list even where the namespace holds none of them. A list named by a credential
	 * is resolved to the list the key in force names when that key can be read now (a configured literal or
	 * environment reference), `absent` with no credential, and otherwise keeps what `previous` resolved while the
	 * credential inputs it came from hold, else `pending` until a pass resolves it ({@link #reconcilePreparedSlot}).
	 * With `observed`, a key event may have moved the key, which the credential inputs need not show (a runtime or
	 * stored key, a login, a config key set outside registration, which this registry's copy of the configured key
	 * does not show): a credential source keeps nothing and is `pending` until the key resolves again, and an
	 * extension's fetcher whose slice the event hid is `pending` too. A cohort keeps its binding while its inputs
	 * (the accounts and their routes) hold. A provider whose required auth is paused binds every source `absent`: it
	 * has no usable auth, whatever key is set, so nothing is read or asked for it until it is resumed.
	 */
	#rosterBinding(providerId: string, previous?: RosterBinding, observed = false): RosterBinding {
		const plan = this.rosterPlan(providerId);
		const samePlan = previous !== undefined && rosterKey(previous.plan) === rosterKey(plan);
		const masked = this.#maskedSlices.has(providerId);
		const paused = this.#authPaused(providerId);
		const sources: SourceBinding[] = [];
		const inputs: string[] = [];
		for (const [index, source] of plan.entries()) {
			const input = this.#sourceInput(providerId, source, paused);
			inputs.push(input);
			if (paused) {
				sources.push({ state: "absent" });
				continue;
			}
			if (!preparedSlot(source)) {
				if (source.kind === "extension" && masked) {
					sources.push({ state: "pending" });
					continue;
				}
				const discriminator =
					source.kind === "configured"
						? this.#configuredDiscriminator(providerId)
						: source.kind === "extension"
							? (this.#extensionKeyScopes.get(providerId) ?? "")
							: "";
				sources.push({
					state: "resolved",
					id: this.#rosterId([providerId, source.kind, index, source.list ?? providerId, discriminator]),
				});
				continue;
			}
			if (!this.#hasStartupDiscoveryAuth(providerId)) {
				sources.push({ state: "absent" });
				continue;
			}
			const key = source.kind === "credential" && !observed ? this.#configuredKeyNow(providerId) : undefined;
			const locator = key === undefined ? undefined : this.#credentialLocator(providerId, key);
			if (locator !== undefined) {
				sources.push({ state: "resolved", id: this.#rosterId([providerId, source.kind, index, locator, ""]) });
				continue;
			}
			const keeps = samePlan && previous.inputs[index] === input && (source.cohort === true || !observed);
			sources.push((keeps ? previous.sources[index] : undefined) ?? { state: "pending" });
		}
		return { plan, sources, route: this.#routeDecisions(providerId), live: this.#liveSources(providerId), inputs };
	}

	/** The {@link RosterId} of a source's list, interned for this registry's lifetime. */
	#rosterId(inputs: readonly unknown[]): RosterId {
		const key = JSON.stringify(inputs);
		let id = this.#rosterIds.get(key);
		if (id === undefined) {
			id = `r${this.#rosterIds.size + 1}`;
			this.#rosterIds.set(key, id);
		}
		return id;
	}

	/**
	 * What besides its namespace names a configured entry's list: its configured key, address and headers, and a
	 * memory-only digest of what the key and the headers that name no command read now (an environment value), so a
	 * pass that lists under another value than the one in force lands nothing. A command's value is checked when it
	 * is invalidated ({@link #onCommandInvalidated}).
	 */
	#configuredDiscriminator(providerId: string): string {
		const entry = this.#discoverableProviders.find(candidate => candidate.provider === providerId);
		const keyConfig = this.#configuredApiKey(providerId);
		const values = [keyConfig, ...Object.values(entry?.headers ?? {})].map(value =>
			value && !isCommandConfigValue(value) ? (resolveConfigValueNow(value) ?? "") : "",
		);
		return JSON.stringify([
			keyConfig,
			entry?.baseUrl ?? "",
			configuredHeaderScope(entry?.headers),
			configValueDigest(JSON.stringify(values)),
		]);
	}

	/** The synchronous inputs of a credential source's binding: the kind of the credential in force, the key text. */
	#credentialInputs(providerId: string): string {
		return JSON.stringify([
			this.authStorage.keys.source(providerId)?.kind ?? "",
			this.#customProviderApiKeys.get(providerId) ?? "",
		]);
	}

	/**
	 * Whether `providerId`'s required auth is paused: it is paused, and not intentionally keyless. A paused provider
	 * has no usable auth, even with a runtime or stored key ({@link #rosterBinding}).
	 */
	#authPaused(providerId: string): boolean {
		return !this.#keylessProviders.has(providerId) && providerPauseReason(providerId) !== undefined;
	}

	/**
	 * The synchronous inputs a source's binding came from ({@link RosterBinding.inputs}): a cohort's accounts, a
	 * credential's kind and key text, and for every source whether the provider's auth is paused. Another input may
	 * move the binding with no key event (an environment key set ahead of a stored one, a pause), which
	 * {@link #followLiveSources} follows.
	 */
	#sourceInput(providerId: string, source: RosterSource, paused: boolean): string {
		if (paused) return "paused";
		if (!preparedSlot(source)) return "";
		return source.cohort ? this.#cohortInputs(providerId) : this.#credentialInputs(providerId);
	}

	/**
	 * The synchronous inputs of a cohort's binding: the credential inputs, the address the provider is configured at,
	 * and each stored login in order with every field but its tokens (the account, profile and region it lists
	 * under), as a memory-only digest. A refreshed token keeps them; another, added, removed or reordered login, or
	 * another profile or region of one, changes them.
	 */
	#cohortInputs(providerId: string): string {
		const logins = getOAuthCredentialsForProvider(this.authStorage, providerId).map(credential =>
			Object.entries(credential).filter(
				([field]) => field !== "access" && field !== "refresh" && field !== "expires",
			),
		);
		const digest = Bun.hash(JSON.stringify(logins)).toString(36);
		const address =
			this.#runtimeProviderOverrides.get(providerId)?.baseUrl ?? this.#providerOverrides.get(providerId)?.baseUrl;
		return JSON.stringify([this.#credentialInputs(providerId), address ?? "", digest]);
	}

	/**
	 * The key `providerId`'s discovery sends, when it can be read now: a configured key in force that is a literal or
	 * an environment reference. Undefined for any other credential (a runtime or stored key, a login, a `!command`),
	 * which only an asynchronous resolve names.
	 */
	#configuredKeyNow(providerId: string): string | undefined {
		if (this.authStorage.keys.source(providerId)?.kind !== "config") return undefined;
		const keyConfig = this.#customProviderApiKeys.get(providerId);
		return keyConfig === undefined ? undefined : resolveConfigValueNow(keyConfig);
	}

	/**
	 * The locator of the list `apiKey` names for a provider whose list its credential names: the one its discovery
	 * manager reads and writes (`options.cacheProviderId ?? options.providerId`), Stencil's gateway's included.
	 * Undefined for a provider whose manager only a pass can build (Kiro).
	 */
	#credentialLocator(providerId: string, apiKey: string): string | undefined {
		const gateway = this.#piNativeGateway(providerId);
		if (gateway) return resolvePiNativeModelCacheProviderId(providerId, { baseUrl: gateway.baseUrl, apiKey });
		const descriptor = PROVIDER_DESCRIPTORS.find(candidate => candidate.providerId === providerId);
		if (!descriptor) return undefined;
		const options = this.#createDescriptorModelManagerOptions(descriptor, apiKey);
		return options.cacheProviderId ?? options.providerId;
	}

	/**
	 * The sources a pass asks that name no stored list, so that a change of them moves the pass generation and not the
	 * roster: the `discoverModels` an extension runs in place of the built-in fetch (`#withRuntimeDiscovery`), the
	 * manager of an extension's fetcher, and the OAuth accounts a Codex or Kiro pass lists
	 * (`resolveOAuthDiscoveryAccounts`). A hook counts by identity: the same function registered again is the same
	 * source. A fetcher's manager counts by the identity of its options, which every registration builds anew, also
	 * from the same source, address, key and function, as the rows they list take that registration's api and compat;
	 * its cache write checks the same identity (`shouldWriteCache` in `#applyProviderRegistration`).
	 */
	#liveSources(providerId: string): string {
		const hook = this.#liveSourceId(this.#runtimeDiscoveries.get(providerId));
		const fetcher = this.#liveSourceId(this.#runtimeModelManagers.get(providerId)?.options);
		const accounts = SPECIAL_DISCOVERY_PROVIDER_IDS.has(providerId)
			? getOAuthCredentialsForProvider(this.authStorage, providerId)
					.map(credential => oauthAccountKey(credential) ?? "")
					.sort()
			: [];
		return JSON.stringify([hook, fetcher, accounts]);
	}

	#liveSourceId(source: object | undefined): number {
		if (!source) return 0;
		let id = this.#liveSourceIds.get(source);
		if (id === undefined) {
			id = ++this.#nextLiveSourceId;
			this.#liveSourceIds.set(source, id);
		}
		return id;
	}

	/**
	 * The source of `providerId`'s plan whose stored list a synchronous read takes: an extension's fetcher, else a
	 * gateway, else the built-in manager. Undefined for a configured entry, read with the configured layer, and for a
	 * list named by a credential, which only a pass that resolves the key can name.
	 */
	#storedRosterSource(providerId: string): RosterSource | undefined {
		const plan = this.rosterPlan(providerId);
		return (
			plan.find(source => source.kind === "extension") ??
			plan.find(source => source.kind === "gateway") ??
			builtInSource(plan)
		);
	}

	/** Whether a synchronous read of `providerId` has a stored list to take: a named source, not `unstored`. */
	#keepsStoredList(providerId: string): boolean {
		const source = this.#storedRosterSource(providerId);
		return source !== undefined && source.unstored !== true;
	}

	/** The keyed name ({@link ListName}) of the source `#storedRosterSource` gives; undefined for any other source. */
	#storedKeyedList(providerId: string): ListName | undefined {
		const source = this.#storedRosterSource(providerId);
		if (!source?.keyed) return undefined;
		if (source.kind === "extension") {
			const fetcher = this.#runtimeModelManagers.get(providerId)?.options;
			return fetcher && this.#fetcherListings.get(fetcher)?.list();
		}
		if (source.kind === "gateway") {
			const gateway = this.#piNativeGateway(providerId);
			return gateway && this.#gatewayList(providerId, gateway);
		}
		return this.#configuredCacheList(providerId);
	}

	/**
	 * Follows `providerId`'s binding after a change ({@link #rosterBinding}). Another plan, or another binding of one
	 * of its sources (another key for a list its key names, a credential gone, one not resolved yet), names another
	 * roster: the provider moves to a new pass generation under it and the caller moves the roster. Other live sources
	 * move only the generation. Either way a pass started before, the A of an A to B to A change too, asks, writes and
	 * lands nothing: its requests in flight and its queued cache writes are aborted (`#ownerSignal`). An identical
	 * binding keeps the generation and its passes. Returns whether the roster moved. A slice a key event hid belongs to
	 * the old roster: a move forgets it, and the new binding is read without it. A change of the route decisions alone
	 * keeps the roster ({@link proofKey}); the slice it keeps is then held under the new decisions, which its landed
	 * proof takes, so a mirror that compares them applies what this registry offers.
	 */
	#supersedeMovedDiscovery(providerId: string, before: RosterBinding): boolean {
		let after = this.#rosterBinding(providerId, before);
		const moved = proofKey(after) !== proofKey(before);
		if (moved && this.#maskedSlices.delete(providerId)) after = this.#rosterBinding(providerId, before);
		this.#bindings.set(providerId, after);
		const landed = this.#landedRosters.get(providerId);
		if (!moved && landed !== undefined && !sameRoute(landed, after)) {
			this.#landedRosters.set(providerId, { ...landed, route: after.route });
		}
		if (moved || after.live !== before.live) this.#bumpGeneration(providerId);
		return moved;
	}

	/**
	 * The plan this registry follows for `providerId` ({@link #bindings}), which a move or a rule follow keeps current:
	 * a pass lands only in the generation it started in, so what lands is that plan's. A provider not followed yet
	 * reads its plan now.
	 */
	#followedPlan(providerId: string): readonly RosterSource[] {
		return this.#bindings.get(providerId)?.plan ?? this.rosterPlan(providerId);
	}

	/** The plan and binding this registry follows for `providerId`; a provider not followed yet is bound now. */
	#followedProof(providerId: string): RosterProof {
		const binding = this.#bindings.get(providerId) ?? this.#rosterBinding(providerId);
		return { plan: binding.plan, sources: binding.sources, route: binding.route };
	}

	/**
	 * Moves the pass generation of each followed provider whose live sources changed ({@link #liveSources}). A
	 * binding that reads a value now (a configured entry's key and headers, a configured key that names a list), or
	 * whose inputs moved ({@link #sourceInput}: an environment key set ahead of a stored one, a pause or a resume), is
	 * bound again first, as no key event tells of these: a source bound before that is now bound to another list, or
	 * to none, moves the roster ({@link #supersedeMovedDiscovery}) and its slice goes. A slot still pending whose
	 * inputs moved is bound again under the new inputs in a new generation: a pass preparing it resolves a key that
	 * is no longer the one in force, so it asks and lands nothing. A slice a key event hid is left to its key check.
	 */
	#followLiveSources(providers: Iterable<string> = [...this.#bindings.keys()]): void {
		for (const providerId of providers) {
			let binding = this.#bindings.get(providerId);
			if (!binding) continue;
			if (this.#readsValuesNow(providerId, binding) && !this.#maskedSlices.has(providerId)) {
				const after = this.#rosterBinding(providerId, binding);
				const moved =
					rosterKey(after.plan) === rosterKey(binding.plan) &&
					binding.sources.some(
						(source, index) =>
							source.state !== "pending" && bindingName(source) !== bindingName(after.sources[index]),
					);
				if (moved) {
					this.#supersedeMovedDiscovery(providerId, binding);
					this.#withdrawRoster(providerId);
					this.#scheduleMirrorFlush();
					binding = this.#bindings.get(providerId);
					if (!binding) continue;
				} else if (pendingInputsMoved(binding, after)) {
					this.#bindings.set(providerId, after);
					this.#bumpGeneration(providerId);
					if (proofKey(after) !== proofKey(binding)) this.#scheduleMirrorFlush();
					binding = after;
				}
			}
			const live = this.#liveSources(providerId);
			if (live === binding.live) continue;
			this.#bindings.set(providerId, { ...binding, live });
			this.#bumpGeneration(providerId);
		}
	}

	/** Whether `binding` may be bound otherwise now with no key event ({@link #followLiveSources}). */
	#readsValuesNow(providerId: string, binding: RosterBinding): boolean {
		const paused = this.#authPaused(providerId);
		return binding.plan.some(
			(source, index) =>
				source.kind === "configured" ||
				binding.inputs[index] !== this.#sourceInput(providerId, source, paused) ||
				(source.kind === "credential" && this.#configuredKeyNow(providerId) !== undefined),
		);
	}

	/**
	 * Reconciles `providerId`'s credential source with the list a pass prepared its manager for, once its key
	 * resolved: `locator` names it, null when the pass found no credential, undefined when the key it found names
	 * no list it can tell (the slot stays as it is). `guard` is the generation the pass captured before it awaited
	 * the key. A guard that moved meanwhile makes the preparation stale: undefined, and the pass asks nothing. A list
	 * the binding did not resolve yet is installed; another list than the one it resolved, or none, is a move found in
	 * preparation: the old slice goes at once, and the pass runs in the new generation. Returns the generation the
	 * pass runs in, which `ledger` records with the binding's proof.
	 */
	#reconcilePreparedSlot(
		providerId: string,
		guard: number,
		locator: string | null | undefined,
		ledger: DiscoveryPassLedger,
	): number | undefined {
		if ((this.#endpointGenerations.get(providerId) ?? 0) !== guard) return undefined;
		const binding = this.#bindings.get(providerId);
		const index = binding?.plan.findIndex(preparedSlot) ?? -1;
		if (!binding || index < 0 || locator === undefined) return guard;
		const kind = binding.plan[index]?.kind;
		const slot: SourceBinding =
			locator === null
				? { state: "absent" }
				: { state: "resolved", id: this.#rosterId([providerId, kind, index, locator, ""]) };
		const current = binding.sources[index];
		if (bindingName(current) !== bindingName(slot)) {
			const next: RosterBinding = {
				...binding,
				sources: binding.sources.with(index, slot),
				// The inputs `#rosterBinding` compares for this slot: a cohort's accounts, else the credential's.
				inputs: binding.inputs.with(
					index,
					binding.plan[index]?.cohort ? this.#cohortInputs(providerId) : this.#credentialInputs(providerId),
				),
			};
			this.#bindings.set(providerId, next);
			if (current?.state !== "pending") {
				this.#bumpGeneration(providerId);
				this.#withdrawRoster(providerId);
			}
			this.#scheduleMirrorFlush();
		}
		const generation = this.#endpointGenerations.get(providerId) ?? 0;
		ledger.generations.set(providerId, generation);
		ledger.proofs.set(providerId, proofKey(this.#bindings.get(providerId)));
		return generation;
	}

	#bumpGeneration(providerId: string): void {
		const generation = (this.#endpointGenerations.get(providerId) ?? 0) + 1;
		this.#endpointGenerations.set(providerId, generation);
		this.#ownerAborts.get(providerId)?.abort(new DOMException("the provider's roster owner moved", "AbortError"));
		this.#ownerAborts.delete(providerId);
	}

	/**
	 * Aborts each configured discovery pass whose entry left the address or key it started with.
	 * The abort stops later list requests and cancels a cache write still waiting to commit.
	 */
	#abortMovedConfiguredPasses(): void {
		for (const pass of this.#configuredPasses) {
			if (!pass.onRoute()) pass.route.abort(new DOMException("the provider entry moved", "AbortError"));
		}
	}

	/**
	 * Aborts once `providerId`'s roster owner moves past `generation` (`#supersedeMovedDiscovery`).
	 * The pass shares the signal with its requests and cache writer.
	 */
	#ownerSignal(providerId: string, generation: number): AbortSignal {
		if ((this.#endpointGenerations.get(providerId) ?? 0) !== generation) {
			return AbortSignal.abort(new DOMException("the provider's roster owner moved", "AbortError"));
		}
		let controller = this.#ownerAborts.get(providerId);
		if (!controller) {
			controller = new AbortController();
			this.#ownerAborts.set(providerId, controller);
		}
		return controller.signal;
	}

	/** `fetchImpl`, sending nothing once `owner` aborts: a request for a roster owner the provider has left. */
	#sendForOwner(fetchImpl: FetchImpl, owner: AbortSignal): FetchImpl {
		const send = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			owner.throwIfAborted();
			return fetchImpl(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, owner]) : owner });
		};
		return Object.assign(send, { preconnect: fetchImpl.preconnect });
	}

	/**
	 * Reconciles a provider whose roster owner moved ({@link #supersedeMovedDiscovery}) outside a static load: a rule
	 * change ({@link #followRosterOwners}), and a registration and its replay. It forgets the old roster and marks the
	 * provider's stored list under its new owner to be read, as `#loadModels` marks it, so the provider offers what a
	 * registry built now offers. A static load, and the removal of an extension's provider that forces one, need none:
	 * `#resetStaticComposition` drops every stored list and mark and `#loadModels` marks each eligible list again. A
	 * mirror forgets only the stored part and the old roster's state: its owner's layer gives it the new roster's rows,
	 * authority and state once they apply ({@link #applyMirroredDiscovery}). A plan with a cohort of accounts lands
	 * its composite only from a pass, as no union of accounts is stored: its other slot's stored list is not read
	 * alone beside none of the cohort's rows.
	 */
	#moveRoster(providerId: string): void {
		if (this.#owner) {
			this.#forgetStoredRoster(providerId);
			this.#providerDiscoveryStates.delete(providerId);
			this.#landedRosters.delete(providerId);
		} else {
			this.#dropDiscoveredRoster(providerId);
		}
		if (
			STARTUP_MODEL_CACHE_PROVIDER_IDS.includes(providerId) &&
			this.#keepsStoredList(providerId) &&
			!this.rosterPlan(providerId).some(source => source.cohort === true)
		) {
			this.#pendingStandardCacheProviders.add(providerId);
		}
	}

	/**
	 * Sets a provider's discovery state and records the plan and binding of its slice ({@link #landedRosters}): the
	 * ones this registry follows. A stored read sets the state it reads under them; a pass's state is set only when
	 * its answer lands, which it does only in the generation and under the binding it prepared with
	 * (`#landRuntimeDiscoveries`), so those are the pass's too. The one mark a pass lands without listing, Stencil's
	 * once its last credential goes, keeps the binding its state had. A static reload restores each slice it keeps
	 * with the proof it landed under instead (`#reloadStaticModels`).
	 */
	#setDiscoveryState(state: ProviderDiscoveryState): void {
		// A slice that lands under the binding in force replaces one a key event hid.
		this.#maskedSlices.delete(state.provider);
		this.#providerDiscoveryStates.set(state.provider, state);
		this.#adoptedStates.delete(state.provider);
		this.#landedRosters.set(state.provider, this.#followedProof(state.provider));
	}

	/**
	 * Forgets the provider's discovered roster, so its catalog is offered until its discovery answers again. Its
	 * replacement mark goes too: no pass has replaced the stored list of the roster the provider reads next. A mirror
	 * takes the cleared mark from the next batch.
	 */
	#dropDiscoveredRoster(providerName: string): void {
		this.#forgetStoredRoster(providerName);
		this.#runtimeDiscoveredModels = this.#runtimeDiscoveredModels.filter(model => model.provider !== providerName);
		this.#runtimeAuthoritativeProviders.delete(providerName);
		this.#providerDiscoveryStates.delete(providerName);
		this.#replacedCacheProviders.delete(providerName);
		this.#landedRosters.delete(providerName);
	}

	/**
	 * The part of {@link #dropDiscoveredRoster} read from the provider's stored lists, which a mirror reads itself; the
	 * rest is its owner's discovery layer, which reaches a mirror through change batches.
	 */
	#forgetStoredRoster(providerName: string): void {
		if (this.#discoverableProviders.some(p => p.provider === providerName && p.vendorProtocol)) {
			this.#cachedDiscoverableModels = this.#cachedDiscoverableModels.filter(
				model => model.provider !== providerName,
			);
		}
		this.#cachedStandardModelsByProvider.delete(providerName);
		this.#cachedAuthoritativeProviders.delete(providerName);
	}

	#applyProviderRegistration(providerName: string, config: ProviderConfigInput, sourceId: string | undefined): void {
		if (config.streamSimple && !config.api) {
			throw new Error(`Provider ${providerName}: "api" is required when registering streamSimple.`);
		}

		validateProviderConfiguration(
			providerName,
			{
				baseUrl: config.baseUrl,
				headers: config.headers,
				apiKey: config.apiKey,
				api: config.api,
				type: config.type,
				oauthConfigured: Boolean(config.oauth),
				models: (config.models ?? []) as ProviderValidationModel[],
			},
			"runtime-register",
		);
		const rules = ruleDirectives(providerName, config);
		// Reject bad rules before anything changes: a failed takeover must leave the current owner intact.
		if (rules) compileRuleDirectives(rules);

		// A takeover drops everything the previous source registered, so it comes before this source's own state.
		let sourceHandoff = false;
		if (sourceId) {
			this.#registeredProviderSources.add(sourceId);
			const previousSourceId = this.#runtimeProviderSourceByName.get(providerName);
			if (previousSourceId && previousSourceId !== sourceId) {
				const previousProviders = this.#runtimeProvidersBySource.get(previousSourceId);
				previousProviders?.delete(providerName);
				if (previousProviders && previousProviders.size === 0) {
					this.#runtimeProvidersBySource.delete(previousSourceId);
				}
				this.#clearRuntimeProviderState(providerName);
				sourceHandoff = true;
			}
			const sourceProviders = this.#runtimeProvidersBySource.get(sourceId) ?? new Set<string>();
			sourceProviders.add(providerName);
			this.#runtimeProvidersBySource.set(sourceId, sourceProviders);
			this.#runtimeProviderSourceByName.set(providerName, sourceId);
		}

		if (config.streamSimple && config.api) {
			const streamSimple = config.streamSimple;
			registerCustomApi(config.api, streamSimple, sourceId, (model, context, options) =>
				streamSimple(model, context, options as SimpleStreamOptions),
			);
		}

		if (config.oauth) {
			registerOAuthProvider({
				...config.oauth,
				id: providerName,
				sourceId,
			});
		}

		if (config.stream || config.generateImage) {
			const hooks: ProviderHooks = { ...getProviderHooks(providerName) };
			if (config.stream) hooks.stream = config.stream;
			if (config.generateImage) hooks.generateImage = config.generateImage;
			setProviderHooks(providerName, hooks);
		}
		if (config.webSearch) this.#runtimeWebSearches.set(providerName, config.webSearch);
		if (config.discoverModels) this.#runtimeDiscoveries.set(providerName, config.discoverModels);
		// Rules change how every model of the provider builds; the rebuild below re-resolves them. A mirror in its
		// owner's thread reads the rules its owner set, which a late replay must not overwrite.
		if (rules && !this.#sharesOwnerRules()) setRuntimeProviderRule(providerName, rules);
		if (sourceHandoff || rules) {
			this.#reloadStaticModels({ force: true, preserveRuntimeDiscovery: true });
		}

		// Extension usage providers override built-ins/configured resolvers for the
		// provider lifetime. #clearRuntimeProviderState removes this override when
		// the owning extension is unregistered or replaced.
		if (config.usage && !this.#owner) {
			this.authStorage.usage.setProvider(providerName, config.usage, config.apiKey);
		}
		// Lent logins live in the owner's AuthStorage, which mirrors resolve keys through.
		if (config.credentials && !this.#owner) {
			this.authStorage.credentials.setSource(providerName, config.credentials);
		}
		if (config.apiKey) {
			// A provider that owns a /login flow must not let its default key
			// reference shadow the credential that login stores. Its apiKey is
			// typically an env-var name; unset, it resolves to its literal text
			// and would otherwise be sent (and passed to fetchDynamicModels)
			// instead of the saved key.
			const fallback = config.oauth !== undefined;
			this.#installProviderApiKey(providerName, config.apiKey, { fallback });
			// Persist runtime API keys so they survive #reloadStaticModels() cycles
			this.#runtimeProviderApiKeys.set(providerName, { keyConfig: config.apiKey, fallback });
		}
		this.#recordRuntimeCommandConfigs(providerName, config);
		const probeBaseUrl = endpointTypeProbeBaseUrl(providerName, config);
		if (probeBaseUrl) {
			this.#runtimeEndpointProbes.set(providerName, { baseUrl: probeBaseUrl, headers: config.headers, config });
			const detected = readEndpointTypeDetection(providerName, probeBaseUrl, this.#cacheDbPath)?.type;
			if (detected === undefined) this.#detectedEndpointTypes.delete(providerName);
			else this.#detectedEndpointTypes.set(providerName, detected);
		} else if (this.#runtimeEndpointProbes.delete(providerName) && !this.#configEndpointProbes.has(providerName)) {
			this.#detectedEndpointTypes.delete(providerName);
		}
		let { baseUrl, transport } = config;
		const independent = this.#independentRuntimeRoutes.get(providerName);
		if (config.models?.length) {
			// Keep ordinary per-model URLs on the overlays. Only a pi-native
			// transport (provider-wide), or an independent override, replaces them.
			const existing = this.#runtimeProviderOverrides.get(providerName);
			transport ??= independent?.transport;
			baseUrl = independent?.baseUrl ?? (transport ? baseUrl : undefined);
			if (existing || transport) {
				this.#runtimeProviderOverrides.set(providerName, {
					...existing,
					baseUrl,
					transport,
					apiKey: config.apiKey ?? existing?.apiKey,
				});
			}
		} else if (baseUrl !== undefined || transport !== undefined) {
			this.#independentRuntimeRoutes.set(providerName, {
				baseUrl: baseUrl ?? independent?.baseUrl,
				transport: transport ?? independent?.transport,
			});
		}

		if (config.models && config.models.length > 0) {
			// Build model overlays that persist across refresh() cycles
			const newOverlays: CustomModelOverlay[] = [];
			for (const modelDef of config.models) {
				const overlay = buildCustomModelOverlay(
					providerName,
					config.baseUrl!,
					resolveProviderApi(config),
					config.headers,
					config.apiKey,
					config.authHeader,
					config.compat,
					undefined,
					config.remoteCompaction,
					modelDef as CustomModelDefinitionLike,
					resolveProviderEndpointType(providerName, config, this.#detectedEndpointTypes.get(providerName)),
				);
				if (!overlay) {
					throw new Error(`Provider ${providerName}, model ${modelDef.id}: no "api" specified.`);
				}
				newOverlays.push(overlay);
			}
			// Store as runtime overlays so they survive #reloadStaticModels()
			this.#runtimeModelOverlays = this.#runtimeModelOverlays.filter(m => m.provider !== providerName);
			this.#runtimeModelOverlays.push(...newOverlays);

			// A modifier is explicitly a whole-catalog transform and may throw
			// based on another provider's models. Preserve registration-time
			// execution/error reporting by materializing only for this case, and
			// only once a credential lets the hook run at all.
			if (
				config.oauth?.modifyModels &&
				!this.#hasFullSnapshot &&
				!this.#mirrorFullSnapshotPending &&
				this.authStorage.credentials.getOAuth(providerName)
			) {
				if (this.#owner) this.#mirrorFullSnapshotPending = true;
				else logger.time(`modelRegistry:materializeModifier:${providerName}`, () => this.#ensureFullSnapshot());
			}
			if (config.oauth?.modifyModels) {
				this.#runtimeModelModifiers.set(providerName, config.oauth.modifyModels);
			} else {
				this.#runtimeModelModifiers.delete(providerName);
			}
			if (!this.#hasFullSnapshot) {
				// Lazy compositions read runtime overlays directly. A whole-catalog
				// modifier can affect providers beyond its owner, so discard every
				// provider slice; an ordinary overlay only invalidates its provider.
				if (config.oauth?.modifyModels) {
					this.#knownProviderNames = undefined;
					this.#staticProjection = undefined;
					this.#providerLookupSnapshots.clear();
					this.#internedStaticModels.clear();
				} else {
					this.#invalidateProviderModelCache(providerName);
				}
			} else {
				// Update the unprojected snapshot, then rerun every whole-catalog
				// projection exactly once. A hook may inspect or suppress another provider's models.
				this.#baseModels = this.#baseModels.filter(model => model.provider !== providerName);
				const nextModels = this.#unprojectedModels.filter(model => model.provider !== providerName);
				for (const overlay of newOverlays) {
					nextModels.push(finalizeCustomModel(overlay, { useDefaults: true }));
				}
				const runtimeTransportOverride = this.#runtimeProviderOverrides.get(providerName);
				const nextModelsWithTransport = runtimeTransportOverride
					? nextModels.map(model => {
							if (model.provider !== providerName) return model;
							return this.#applyProviderTransportOverrideToModel(model, runtimeTransportOverride);
						})
					: nextModels;
				this.#unprojectedModels = this.#applyProviderBedrockOverrides(nextModelsWithTransport);
				this.#models = this.#finalizeModels(this.#applyRuntimeModelModifiers(this.#unprojectedModels));
				this.#invalidateProviderModelCache(providerName);
			}
			if (!config.fetchDynamicModels) return;
		}

		if (config.fetchDynamicModels) {
			const keyConfig =
				config.apiKey ??
				this.#runtimeProviderApiKeys.get(providerName)?.keyConfig ??
				this.#providerOverrides.get(providerName)?.apiKey ??
				"";
			this.#installRuntimeFetcher(providerName, {
				fetcher: config.fetchDynamicModels,
				config,
				sourceId: sourceId ?? "",
				keyConfig,
			});
			// Discovery is driven by refreshRuntimeProviders() after the drain — not
			// here, so registration has no network side effect and callers can await.
		} else if (config.apiKey) {
			// A registration that changes only the key keeps the fetcher, which lists with the new key from now on: its
			// manager is built anew for the list that key names, so the old key's list is neither read nor written.
			const registration = this.#runtimeModelManagers.get(providerName)?.registration;
			if (registration && registration.keyConfig !== config.apiKey) {
				this.#installRuntimeFetcher(providerName, { ...registration, keyConfig: config.apiKey });
			}
		}

		if (
			config.baseUrl ||
			config.headers ||
			config.apiKey ||
			config.authHeader !== undefined ||
			config.remoteCompaction !== undefined ||
			config.transport !== undefined
		) {
			const transportOverride = {
				baseUrl,
				headers: config.headers,
				apiKey: config.apiKey,
				authHeader: config.authHeader,
				remoteCompaction: config.remoteCompaction,
				transport,
			};
			const nextRuntimeOverride = this.#mergeProviderOverride(
				this.#runtimeProviderOverrides.get(providerName),
				transportOverride,
			);
			this.#runtimeProviderOverrides.set(providerName, nextRuntimeOverride);
			// Headers belong to the address they were registered with. A registration that changes the
			// address starts a new record, so a list sent there carries none of the headers an earlier
			// registration set for the address it left; one at the same address, or one that sets no
			// address, merges into it. Values are kept as configured (a `!command` included) and resolved
			// when a list is sent, as the provider's other configured headers are.
			const recorded = this.#runtimeAddressHeaders.get(providerName);
			const sameAddress =
				recorded !== undefined &&
				(recorded.baseUrl === undefined || nextRuntimeOverride.baseUrl === undefined
					? recorded.baseUrl === nextRuntimeOverride.baseUrl
					: endpointAddress(recorded.baseUrl) === endpointAddress(nextRuntimeOverride.baseUrl));
			this.#runtimeAddressHeaders.set(providerName, {
				baseUrl: nextRuntimeOverride.baseUrl,
				headers: mergeConfiguredHeaders(sameAddress ? recorded?.headers : undefined, config.headers),
			});
			if (this.#hasFullSnapshot) {
				this.#unprojectedModels = this.#applyDiscoveryPolicies(
					this.#unprojectedModels.map(model => {
						if (model.provider !== providerName) return model;
						return this.#applyProviderTransportOverrideToModel(model, transportOverride);
					}),
				);
				this.#models = this.#finalizeModels(this.#applyRuntimeModelModifiers(this.#unprojectedModels));
			}
			this.#invalidateProviderModelCache(providerName);
		}
	}

	/**
	 * Builds and installs the manager of an extension's fetcher for the list its source, address and the key part
	 * decision D1 allows name (`runtime-v4`; {@link #referenceListScope}); with no allowed part it keeps no stored
	 * list, and a keyed list is named in each pass by the key it sends ({@link #fetcherPass}). The fetcher is
	 * given the key that names the list while the configured tier is the key in force, else (a runtime key, a login)
	 * the key in force. Only this manager may write its list: a manager built
	 * anew, by a registration with another key too, makes the old one's writes stale (`shouldWriteCache`). A manager
	 * built anew names its registration's list again, not one a key re-check found in force (`#extensionKeyScopes`).
	 */
	#installRuntimeFetcher(providerName: string, registration: RuntimeFetcherRegistration): void {
		this.#extensionKeyScopes.delete(providerName);
		const { fetcher, config, sourceId, keyConfig } = registration;
		const providerBaseUrl = config.baseUrl ?? "";
		const providerApi = resolveProviderApi(config);
		const providerCompat = config.compat;
		// A runtime discovery owns its list by extension source, endpoint and the key part decision D1 allows for the
		// key in force when a pass or a read asks, so a key set after the fetcher was installed names its own list; a
		// listing that may keep none reads and writes none.
		const list = () =>
			this.#referenceListName(
				providerName,
				providerName,
				"runtime-v4",
				{ route: providerBaseUrl, source: sourceId },
				keyConfig,
				undefined,
			);
		// Only this list's write retires the `runtime-v3` list the earlier builder named by the key's reference text.
		const supersedes = legacyReferenceClassCacheProviderIds({
			kind: "runtime",
			provider: providerName,
			baseUrl: providerBaseUrl,
			configuredKey: keyConfig,
			source: sourceId,
		});
		const sentKey = () => this.#sentListKey(providerName, keyConfig);
		const listWith = async (resolvedKey: string | undefined): Promise<ModelSpec<Api>[]> => {
			const modelDefs = await withModelDiscoveryTimeout(RUNTIME_DYNAMIC_MODEL_FETCH_TIMEOUT_MS, () =>
				fetcher(resolvedKey),
			);
			// Dynamic rows can carry `!command` headers that are not on the
			// registerProvider() config; track them so F5 / 401 can evict the cache.
			this.#recordRuntimeModelHeaderCommands(providerName, modelDefs);
			const results: Model<Api>[] = [];
			for (const modelDef of modelDefs) {
				// Provider-level headers/authHeader stay off live rows: this
				// registration's #runtimeProviderOverrides entry applies them at
				// projection. Baked in, every row would be header-bearing, which the
				// model cache cannot persist, so a failed refresh would find no
				// restorable rows and empty the catalog (#18227).
				const overlay = buildCustomModelOverlay(
					providerName,
					modelDef.baseUrl ?? providerBaseUrl,
					modelDef.api ?? providerApi,
					undefined,
					undefined,
					undefined,
					providerCompat,
					undefined,
					config.remoteCompaction,
					modelDef as CustomModelDefinitionLike,
					resolveProviderEndpointType(providerName, config, this.#detectedEndpointTypes.get(providerName)),
				);
				if (!overlay) continue;
				// Static registrations fail validation on this mismatch; a live row is dropped instead.
				if (overlay.kind !== undefined && !apiServesKind(overlay.api, overlay.kind)) {
					logger.warn("fetchDynamicModels row dropped: its api does not serve its kind", {
						provider: providerName,
						model: overlay.id,
						kind: overlay.kind,
						api: overlay.api,
					});
					continue;
				}
				results.push(finalizeCustomModel(overlay, { useDefaults: true }));
			}
			return results.map(toModelSpec);
		};
		const current = () => this.#runtimeModelManagers.get(providerName)?.options === managerOptions;
		const managerOptions: ModelManagerOptions<Api> = {
			providerId: providerName as Parameters<typeof createModelManager>[0]["providerId"],
			staticModels: [],
			cacheDbPath: this.#cacheDbPath,
			// Each pass names its list for the key in force (`#fetcherPass`); these options alone keep none.
			cacheProviderId: `${providerName}:runtime-v4`,
			reuse: "none",
			shouldWriteCache: current,
			proof: current,
			dynamicModelsAuthoritative: true,
			fetchDynamicModels: async () => listWith(await sentKey()),
		};
		this.#fetcherListings.set(managerOptions, { list, sentKey, listWith, supersedes });
		this.#runtimeModelManagers.set(providerName, { options: managerOptions, sourceId, registration });
	}

	/**
	 * A pass's manager options for the fetcher installed with `installed`: decision D1 for the key in force when the
	 * pass starts names its list ({@link ListName}). A keyed list's pass resolves the key in force that the fetcher is
	 * sent first (running a `!command` with no stored output), then reads and writes the list that value names and
	 * lists with that same value. For a value that names no list, or a listing that keeps none, it keeps none. A write
	 * stores nothing once the key gives another value or the fetcher is installed anew. A pass whose key resolved
	 * after a key event waits for the event's key re-check ({@link #adoptRecheckedBinding}).
	 */
	async #fetcherPass(
		installed: ModelManagerOptions<Api>,
		listing: FetcherListing,
		ledger: DiscoveryPassLedger,
	): Promise<ModelManagerOptions<Api>> {
		const list = listing.list();
		const key = await listing.sentKey();
		await this.#adoptRecheckedBinding(installed.providerId, key, ledger);
		const name = list && listNameFor(list, key);
		const holds = listNameHolds(list, key);
		return {
			...installed,
			cacheProviderId: name ?? installed.cacheProviderId,
			reuse: name === undefined ? "none" : "scoped",
			supersedes: name === undefined ? undefined : listing.supersedes,
			proof: () => (installed.proof?.() ?? true) && holds(),
			fetchDynamicModels: () => listing.listWith(key),
		};
	}

	/**
	 * A fetcher pass whose key resolved after a key event hid the provider's slice (its proof has the fetcher's source
	 * `pending`) waits for the key re-check in flight. When that re-check moved the generation from the pass's and
	 * bound the value the pass sends (`key`), the pass asked under the binding it installed: `ledger` takes the new
	 * generation and proof, so the pass and its cache write land. A pass started before the event, one that sends
	 * another value, or one whose provider moved again stays fenced.
	 */
	async #adoptRecheckedBinding(
		providerId: string,
		key: string | undefined,
		ledger: DiscoveryPassLedger,
	): Promise<void> {
		const proof = ledger.proofs.get(providerId);
		const index = this.#bindings.get(providerId)?.plan.findIndex(source => source.kind === "extension") ?? -1;
		if (proof === undefined || index < 0 || proofBindings(proof)[index] !== "pending") return;
		await this.#keyRechecks.get(providerId);
		const rechecked = this.#recheckedFetcherKeys.get(providerId);
		const binding = this.#bindings.get(providerId);
		if (
			!rechecked ||
			rechecked.from !== (ledger.generations.get(providerId) ?? 0) ||
			rechecked.to !== (this.#endpointGenerations.get(providerId) ?? 0) ||
			rechecked.sent !== configValueDigest(key) ||
			!proofAdmits(proof, binding)
		) {
			return;
		}
		ledger.generations.set(providerId, rechecked.to);
		ledger.proofs.set(providerId, proofKey(binding));
	}

	/**
	 * Suppress a specific model selector (e.g., "provider/id") until a specific timestamp and return the cooldown that stands
	 * for it. The model router (`model-router.ts`) is the writer. Of two cooldowns of one selector, a running one that holds every request
	 * stands over a walk-only one, of two of one kind the later deadline stands, and one that has ended replaces
	 * none, so a shorter cooldown that arrives last never shortens a longer one of its kind.
	 *
	 * Every thread of the process reads one record: a worker's mirror sends every write to its owner and keeps the
	 * owner's answer, the cooldown that stands there, and the owner sends each cooldown it keeps to every mirror. A
	 * mirror whose link to the owner closed or timed out keeps, of its own cooldown and the write, the one that stands.
	 *
	 * The end is kept as a whole millisecond a date can hold: hosts read it as an integer and show it as a date.
	 */
	suppressSelector(selector: string, untilMs: number, detail?: SelectorCooldownDetail): SelectorCooldown {
		const key = normalizeSuppressedSelector(selector, (provider, id) => this.find(provider, id) !== undefined);
		const endsAt = Math.min(Math.ceil(untilMs), MAX_DATE_MS);
		const written: SelectorCooldown = this.#owner?.suppressSelector(key, endsAt, detail) ?? {
			untilMs: endsAt,
			...detail,
		};
		const standing = this.#keepStandingCooldown(key, written);
		if (standing === written) this.#recordMirrorChange({ kind: "cooldowns", entries: [[key, standing]] });
		return standing;
	}

	/** Records `cooldown` for `key` unless a running one stands against it; returns the one that stands. */
	#keepStandingCooldown(key: string, cooldown: SelectorCooldown): SelectorCooldown {
		const existing = this.#suppressedSelectors.get(key);
		if (existing && cooldownStands(existing, cooldown)) return existing;
		this.#suppressedSelectors.set(key, cooldown);
		return cooldown;
	}

	/**
	 * Check if a model selector is currently suppressed due to rate limits.
	 */
	isSelectorSuppressed(selector: string): boolean {
		return this.selectorSuppression(selector) !== undefined;
	}

	/** The running cooldown of a selector (its deadline, cause and kind), or undefined when none runs. */
	selectorSuppression(selector: string): SelectorCooldown | undefined {
		const normalizedSelector = normalizeSuppressedSelector(
			selector,
			(provider, id) => this.find(provider, id) !== undefined,
		);
		const suppression = this.#suppressedSelectors.get(normalizedSelector);
		if (!suppression) return undefined;
		if (suppression.untilMs <= Date.now()) {
			this.#suppressedSelectors.delete(normalizedSelector);
			return undefined;
		}
		return suppression;
	}

	/**
	 * Drops the cooldowns that have ended, of `providerId` only when given. A catalog refresh calls
	 * this: a cooldown ends by its time alone, so one still running outlives the refresh.
	 */
	#dropExpiredSuppressedSelectors(providerId?: string): void {
		const now = Date.now();
		for (const [selector, { untilMs }] of this.#suppressedSelectors) {
			if (untilMs > now) continue;
			if (providerId !== undefined && !selector.startsWith(`${providerId}/`)) continue;
			this.#suppressedSelectors.delete(selector);
		}
	}

	/**
	 * Clear all cooldown suppressions recorded via {@link suppressSelector}.
	 * Used to reset retry-fallback cooldown state; a {@link refresh} keeps every unexpired one.
	 */
	clearSuppressedSelectors(): void {
		this.#suppressedSelectors.clear();
		this.#owner?.clearSuppressedSelectors();
		this.#recordMirrorChange({ kind: "clearCooldowns" });
	}
}

/** What a cooldown carries beside its end ({@link ModelRegistry.suppressSelector}). */
export interface SelectorCooldownDetail {
	/** Why the selector cools: the text a turn that cannot wait for it ends with. */
	readonly cause?: string;
	/**
	 * Only walks read it: a choice passes the selector over as a fallback of another model, and a session that
	 * serves on a fallback of it does not go back to it, but a session that asks for the selector's model and
	 * serves on it still sends to it. The model router records one for a usage limit whose end the provider stated, of
	 * a model that has no other candidate (`model-router.ts`).
	 */
	readonly walkOnly?: true;
	/**
	 * No provider stated the end: it is a guess, which steers a session to another model and never holds one that has
	 * no other.
	 */
	readonly estimated?: true;
}

/** A selector's cooldown, as {@link ModelRegistry.suppressSelector} records it. */
export interface SelectorCooldown extends SelectorCooldownDetail {
	/** When it ends (epoch ms). */
	readonly untilMs: number;
}

/**
 * Whether the cooldown `existing` stands against `written`: one that holds every request stands over a walk-only one,
 * whichever ends later, and of two of one kind the one that ends as late or later. A cooldown that has ended stands
 * against none, and a written one that has ended replaces none, so an owner batch older than the cooldown a mirror
 * kept from the owner's answer never drops that cooldown.
 */
function cooldownStands(existing: SelectorCooldown, written: SelectorCooldown): boolean {
	const now = Date.now();
	if (existing.untilMs <= now) return false;
	if (written.untilMs <= now) return true;
	if (existing.walkOnly !== written.walkOnly) return existing.walkOnly !== true;
	return existing.untilMs >= written.untilMs;
}

/**
 * The registry a mirror reflects (on another thread), as the mirror sees it:
 * it owns the shared AuthStorage's key config and runs every discovery and
 * refresh, whose results reach the mirror through change batches.
 */
export interface ModelRegistryOwner {
	/** Drop the owner's cached `!command` results for `provider` (every provider when omitted). */
	invalidateCommandConfigs(provider?: string): void;
	/** {@link ModelRegistry.authSettled} on the owner, where the owner offers it. */
	authSettled?(): Promise<void>;
	/** {@link ModelRegistry.commandKeyRetryAfterMs} on the owner. */
	commandKeyRetryAfterMs(provider: string): Promise<number | undefined>;
	/**
	 * {@link ModelRegistry.suppressSelector} on the owner: one cooldown record for every thread. Answers with the
	 * cooldown that stands there, or undefined when the owner could not answer (its link closed or timed out).
	 */
	suppressSelector(selector: string, untilMs: number, detail?: SelectorCooldownDetail): SelectorCooldown | undefined;
	/** {@link ModelRegistry.clearSuppressedSelectors} on the owner. */
	clearSuppressedSelectors(): void;
	/** {@link ModelRegistry.refresh} on the owner. */
	refresh(strategy: ModelRefreshStrategy, options?: ModelRegistryRefreshOptions): Promise<void>;
	/** {@link ModelRegistry.refreshProvider} on the owner. */
	refreshProvider(
		providerId: string,
		strategy: ModelRefreshStrategy,
		options?: ModelRegistryRefreshOptions,
	): Promise<void>;
	/** {@link ModelRegistry.refreshDiscoverableProviders} on the owner. */
	refreshDiscoverableProviders(providerIds: string[], strategy: ModelRefreshStrategy): Promise<void>;
	/** {@link ModelRegistry.refreshRuntimeProviders} on the owner. */
	refreshRuntimeProviders(strategy: ModelRefreshStrategy): Promise<void>;
	/** {@link ModelRegistry.hydrateCredentialScopedModelCaches} on the owner. */
	hydrateCredentialScopedModelCaches(providers?: ReadonlySet<string>): Promise<void>;
	/** {@link ModelRegistry.reapplyModelPolicies} on the owner. */
	reapplyModelPolicies(): Promise<void>;
	/** {@link ModelRegistry.refreshInBackground} on the owner. */
	refreshInBackground(strategy: ModelRefreshStrategy): void;
	/** {@link ModelRegistry.isBackgroundRefreshPending} on the owner. */
	isBackgroundRefreshPending(): boolean;
	/** {@link ModelRegistry.awaitBackgroundRefresh} on the owner. */
	awaitBackgroundRefresh(): Promise<void>;
	/** {@link ModelRegistry.refreshIfStale} on the owner. */
	refreshIfStale(): Promise<boolean>;
	/** {@link ModelRegistry.awaitInitialBackgroundRefresh} on the owner. */
	awaitInitialBackgroundRefresh(signal?: AbortSignal): Promise<void>;
}

/** What {@link ModelRegistry.mirrorInputs} reports: the construction inputs a mirror reuses. */
export interface ModelRegistryMirrorInputs {
	/** Explicit models.yml path, or undefined for the agent-dir default. */
	readonly modelsPath: string | undefined;
	readonly ignoreLocalModelConfig: boolean;
	/** Explicit model cache database, or undefined for the default beside `modelsPath`. */
	readonly cacheDbPath: string | undefined;
	/** Explicit settings source, or undefined for the process settings. */
	readonly settings: Settings | undefined;
}

/** A runtime change of an owner registry before it is numbered. */
type ModelRegistryMirrorChangeInput =
	| {
			readonly kind: "register";
			readonly name: string;
			readonly config: ProviderConfigInput;
			readonly sourceId: string | undefined;
	  }
	| { readonly kind: "unregister"; readonly name: string }
	| { readonly kind: "clearSources"; readonly sourceIds: readonly string[] }
	| { readonly kind: "syncSources"; readonly activeSourceIds: readonly string[] }
	/** A static (models.yml + cache) reload outside the other changes. */
	| { readonly kind: "reload" }
	/** A refresh invalidated credential-dependent projections without reloading the static or discovery inputs. */
	| { readonly kind: "invalidateProjections" }
	/** Owner dropped cached `!command` results (one provider's, or all when `provider` is undefined). */
	| { readonly kind: "invalidateCommands"; readonly provider: string | undefined }
	/** Cooldowns of the owner's record (`suppressSelector`): a mirror keeps the one that stands for each selector. */
	| { readonly kind: "cooldowns"; readonly entries: readonly (readonly [string, SelectorCooldown])[] }
	/** The owner cleared its cooldown record (`clearSuppressedSelectors`): every mirror clears its own. */
	| { readonly kind: "clearCooldowns" };

/** A runtime change of an owner registry, as {@link ModelRegistry.applyMirrorBatch} replays it. */
export type ModelRegistryMirrorChange = ModelRegistryMirrorChangeInput & { readonly seq: number };

/** A recorded `registerProvider` call. */
type ModelRegistryRegisterChange = Extract<ModelRegistryMirrorChange, { kind: "register" }>;

/** An owner registry's full discovery baseline, sent only on subscription. */
interface ModelRegistryDiscoverySnapshot {
	readonly states: readonly ProviderDiscoveryState[];
	/**
	 * The roster the owner had followed for each provider whose roster owner it tracks (`rosterScope`): the provider's
	 * states, rows, authority and replacement mark apply to a mirror only while it reads the same roster.
	 */
	readonly rosters: readonly (readonly [provider: string, plan: readonly PublishedRosterSource[]])[];
	/**
	 * The plan and bindings each provider's state, rows, authority and replacement mark landed under
	 * (`#landedRosters`), in the form of `rosters`.
	 */
	readonly landed: readonly (readonly [provider: string, plan: readonly PublishedRosterSource[]])[];
	readonly catalog: {
		/** Runtime-discovered models, merged and policy-applied. */
		readonly models: Model<Api>[];
		/** Providers whose discovered catalog replaces their cached and bundled chat models. */
		readonly authoritativeProviders: readonly string[];
		/** Providers whose cache-backed rows discovery replaced since the last static reload and roster owner move. */
		readonly replacedCacheProviders: readonly string[];
		/**
		 * Providers whose rows in `models` the owner read from a private stored list (`#publishedStoredReads`), held
		 * under the plan it follows (`rosters`): a mirror in another thread takes them, one in the owner's thread reads
		 * those lists itself.
		 */
		readonly storedProviders: readonly string[];
		/** Scored rows the catalog metrics index was built from, in order. */
		readonly metricRows: Model<Api>[];
	};
}

interface MirrorRowsDelta {
	/** Unchanged leading rows. */
	readonly prefix: number;
	/** Positions after the prefix, indexing the previous roster followed by `added`. Absent for a fresh tail. */
	readonly order?: Uint32Array;
	readonly added?: Model<Api>[];
}

interface ModelRegistryDiscoveryDelta {
	readonly states?: readonly ProviderDiscoveryState[];
	readonly models?: MirrorRowsDelta;
	readonly metricRows?: MirrorRowsDelta;
	readonly authoritativeProviders?: readonly string[];
	readonly replacedCacheProviders?: readonly string[];
	readonly storedProviders?: readonly string[];
	/** The owner's followed rosters, when one changed ({@link ModelRegistryDiscoverySnapshot.rosters}). */
	readonly rosters?: ModelRegistryDiscoverySnapshot["rosters"];
	/** The landed plans, when one changed ({@link ModelRegistryDiscoverySnapshot.landed}). */
	readonly landed?: ModelRegistryDiscoverySnapshot["landed"];
}

export type ModelRegistryDiscoveryLayer = ModelRegistryDiscoverySnapshot | ModelRegistryDiscoveryDelta;

/** One delivery to a mirror: changes in order, then the discovery layer when it moved. */
export interface ModelRegistryMirrorBatch {
	/** Owner sequence number of the latest change this batch reflects. */
	readonly seq: number;
	readonly changes: readonly ModelRegistryMirrorChange[];
	readonly discovery?: ModelRegistryDiscoveryLayer;
}

/** Same length and pairwise identical or deeply equal (functions by identity). */
function sameItems<T>(a: readonly T[], b: readonly T[]): boolean {
	return (
		a === b ||
		(a.length === b.length && a.every((item, index) => item === b[index] || Bun.deepEquals(item, b[index])))
	);
}

/** Whether two sets hold the same members. */
function sameMembers(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
	if (a.size !== b.size) return false;
	for (const member of a) if (!b.has(member)) return false;
	return true;
}

/**
 * {@link sameItems} for discovered rows, except `resolveHeaders` compares by presence: every
 * discovery pass re-merges its rows and rebuilds those closures from the same inputs (reference
 * rows and provider overrides), and what changes those inputs reaches mirrors as a change of its
 * own (`reload`, `register`). Comparing them by identity made each pass recompose every mirror.
 */
function sameDiscoveredRow(row: Model<Api>, other: Model<Api>): boolean {
	if (row === other) return true;
	if (row.resolveHeaders === other.resolveHeaders) return Bun.deepEquals(row, other);
	if ((row.resolveHeaders === undefined) !== (other.resolveHeaders === undefined)) return false;
	const { resolveHeaders: _rowResolver, ...rowData } = row;
	const { resolveHeaders: _otherResolver, ...otherData } = other;
	return Bun.deepEquals(rowData, otherData);
}

/** Keep existing row identities across additions, removals and permutations, including duplicate provider/id pairs. */
function diffMirrorRows(
	previous: Model<Api>[],
	current: Model<Api>[],
	equal: (a: Model<Api>, b: Model<Api>) => boolean,
): MirrorRowsDelta | undefined {
	if (previous === current) return undefined;
	let prefix = 0;
	while (prefix < previous.length && prefix < current.length && equal(previous[prefix], current[prefix])) prefix++;
	if (prefix === current.length) return prefix === previous.length ? undefined : { prefix };
	if (prefix === previous.length) return { prefix, added: current.slice(prefix) };

	const positions = new Map<string, number[]>();
	for (let i = prefix; i < previous.length; i++) {
		const key = contextWindowKey(previous[i]);
		const slots = positions.get(key);
		if (slots) slots.push(i);
		else positions.set(key, [i]);
	}
	let order: Uint32Array | undefined;
	let added: Model<Api>[] | undefined;
	for (let i = prefix; i < current.length; i++) {
		const row = current[i];
		const slots = positions.get(contextWindowKey(row));
		const match = slots?.findIndex(position => equal(previous[position], row)) ?? -1;
		if (slots && match >= 0) {
			if (!order) {
				order = new Uint32Array(current.length - prefix);
				for (let j = 0; j < i - prefix; j++) order[j] = previous.length + j;
			}
			order[i - prefix] = slots[match];
			slots.splice(match, 1);
		} else {
			added ??= [];
			if (order) order[i - prefix] = previous.length + added.length;
			added.push(row);
		}
	}
	return { prefix, order, added };
}

function applyMirrorRows(previous: Model<Api>[], delta?: MirrorRowsDelta): Model<Api>[] {
	if (!delta) return previous;
	if (delta.prefix === 0 && !delta.order) return delta.added ?? [];
	const rows = previous.slice(0, delta.prefix);
	if (delta.order) {
		for (const i of delta.order) rows.push(i < previous.length ? previous[i] : delta.added![i - previous.length]);
	} else if (delta.added) {
		for (const row of delta.added) rows.push(row);
	}
	return rows;
}

function diffDiscovery(
	previous: ModelRegistryDiscoverySnapshot,
	current: ModelRegistryDiscoverySnapshot,
	changes: readonly ModelRegistryMirrorChange[],
): ModelRegistryDiscoveryDelta | undefined {
	const before = previous.catalog;
	const after = current.catalog;
	// On a discovery-only pass, new header closures have the same inputs. A
	// registration or reload can change them: send the replacement capability.
	const replayedConfig = changes.some(
		change => change.kind !== "invalidateProjections" && change.kind !== "invalidateCommands",
	);
	const equal = replayedConfig ? Bun.deepEquals : sameDiscoveredRow;
	const models = diffMirrorRows(before.models, after.models, equal);
	const metricRows = diffMirrorRows(before.metricRows, after.metricRows, Bun.deepEquals);
	const states = sameItems(previous.states, current.states) ? undefined : current.states;
	const authoritativeProviders = sameItems(before.authoritativeProviders, after.authoritativeProviders)
		? undefined
		: after.authoritativeProviders;
	const replacedCacheProviders = sameItems(before.replacedCacheProviders, after.replacedCacheProviders)
		? undefined
		: after.replacedCacheProviders;
	const storedProviders = sameItems(before.storedProviders, after.storedProviders) ? undefined : after.storedProviders;
	const rosters = Bun.deepEquals(previous.rosters, current.rosters) ? undefined : current.rosters;
	const landed = Bun.deepEquals(previous.landed, current.landed) ? undefined : current.landed;
	const catalog = models || metricRows || authoritativeProviders || replacedCacheProviders || storedProviders;
	return catalog || states || rosters || landed
		? { models, metricRows, states, authoritativeProviders, replacedCacheProviders, storedProviders, rosters, landed }
		: undefined;
}

function applyDiscoveryDelta(
	previous: ModelRegistryDiscoverySnapshot | undefined,
	delta: ModelRegistryDiscoveryDelta | undefined,
): ModelRegistryDiscoverySnapshot {
	if (!previous) throw new Error("model registry mirror: discovery delta before snapshot");
	if (!delta) return previous;
	const before = previous.catalog;
	return {
		states: delta.states ?? previous.states,
		rosters: delta.rosters ?? previous.rosters,
		landed: delta.landed ?? previous.landed,
		catalog:
			delta.models ||
			delta.metricRows ||
			delta.authoritativeProviders ||
			delta.replacedCacheProviders ||
			delta.storedProviders
				? {
						models: applyMirrorRows(before.models, delta.models),
						metricRows: applyMirrorRows(before.metricRows, delta.metricRows),
						authoritativeProviders: delta.authoritativeProviders ?? before.authoritativeProviders,
						replacedCacheProviders: delta.replacedCacheProviders ?? before.replacedCacheProviders,
						storedProviders: delta.storedProviders ?? before.storedProviders,
					}
				: before,
	};
}

/** What an extension's {@link ProviderConfigInput.discoverModels} receives. */
export interface ProviderDiscoveryContext {
	/** Signed-in accounts for the provider; a configured key appears as one account. */
	accounts: OAuthDiscoveryAccount[];
	/** Base URL configured for the provider, if any. */
	baseUrl?: string;
	fetch: FetchImpl;
}

/** The config's rules as one directive record, without the optional directives this build does not know. */
function ruleDirectives(provider: string, config: ProviderConfigInput): Readonly<Record<string, unknown>> | undefined {
	if (!config.optionalRules) return config.rules;
	const directives: Record<string, unknown> = {};
	for (const name in config.optionalRules) {
		if (isRuleDirective(name)) directives[name] = config.optionalRules[name];
		else logger.debug("Skipping optional provider rule this omp does not know", { provider, directive: name });
	}
	return Object.assign(directives, config.rules);
}

/**
 * Input type for registerProvider API (from extensions).
 */
export interface ProviderConfigInput {
	baseUrl?: string;
	apiKey?: string;
	api?: Api;
	/** Serving engine or gateway whose catalog rules this provider's models resolve; `api` defaults to `openai-completions`. */
	type?: string;
	streamSimple?: (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream;
	headers?: Record<string, string>;
	compat?: ModelSpec<Api>["compat"];
	remoteCompaction?: RemoteCompactionConfig<Api>;
	authHeader?: boolean;
	/** Streaming transport override — see {@link Model.transport}. */
	transport?: Model<Api>["transport"];
	/** Optional normalized usage fetcher; takes precedence over built-in usage providers. */
	usage?: UsageProvider;
	/** Lends this provider's pool OAuth logins kept fresh elsewhere, beside the stored ones ({@link CredentialSource}). */
	credentials?: CredentialSource;
	/** Streams every request to this provider's models in place of their api's adapter ({@link ProviderHooks.stream}). */
	stream?(model: Model<Api>, context: Context, options: StreamOptions): AssistantMessageEventStream;
	/** Generates images with this provider's image models ({@link ProviderHooks.generateImage}). */
	generateImage?(
		model: Model<Api>,
		request: ImageGenerationRequest,
		options: ImageGenerationOptions,
	): Promise<ImageGenerationResult>;
	/**
	 * Fetches a built-in provider's model roster in place of its own discovery request, for every
	 * signed-in account (or the configured key as one account). Resolves `null` to keep the cached
	 * catalog. The built-in manager still caches, merges, and applies policy to the rows.
	 */
	discoverModels?(context: ProviderDiscoveryContext): Promise<readonly ModelSpec<Api>[] | null>;
	/** Runs grounded web searches for this provider's models in place of their grounding backend's request. */
	webSearch?(params: SearchParams): Promise<SearchResponse>;
	/**
	 * Rule directives for every model of this provider, as a KDL `provider` block sets them
	 * (`{ "requires-native-tools": true }`). An unknown directive fails the registration.
	 */
	rules?: Readonly<Record<string, unknown>>;
	/**
	 * Like {@link rules}, for directives an older omp may not know: unknown ones are skipped, invalid
	 * values of known ones still fail. `rules` wins where both name a directive.
	 */
	optionalRules?: Readonly<Record<string, unknown>>;
	oauth?: {
		name: string;
		login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials | string>;
		refreshToken?(credentials: OAuthCredentials): Promise<OAuthCredentials>;
		getApiKey?(credentials: OAuthCredentials): string;
		modifyModels?(models: Model<Api>[], credentials: OAuthCredentials): Model<Api>[];
	};
	/**
	 * Async factory that fetches the live model list from the provider endpoint.
	 * When present, the result is run through the same SQLite model-cache as
	 * built-in providers (keyed by provider name): a successful roster is reused
	 * for two hours, a failed or partial one is retried after five minutes.
	 * The factory receives the resolved API key (undefined when unauthenticated).
	 */
	fetchDynamicModels?: (
		apiKey: string | undefined,
	) => Promise<readonly NonNullable<ProviderConfigInput["models"]>[number][]>;
	models?: Array<{
		id: string;
		name: string;
		api?: Api;
		kind?: ModelKind;
		baseUrl?: string;
		/** Reviewed capability; omitted when request-time discovery should determine support. */
		reasoning?: boolean;
		thinking?: ThinkingConfig;
		input: InputModality[];
		supportsTools?: boolean;
		/** Snapcompact frame shape, replacing the model line's default (see `Model.snapcompactShape`). */
		snapcompactShape?: Model<Api>["snapcompactShape"];
		cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
		contextWindow: number;
		/** Optional larger window selected by the extended-context policy. */
		maxContextWindow?: number;
		maxTokens: number;
		/** Never send an output cap for this model; overrides an `omit-max-output-tokens` rule either way. */
		omitMaxOutputTokens?: boolean;
		/** When forked side turns share this model's prompt cache; overrides a `side-turn-cache` rule. */
		sideTurnCache?: Model<Api>["sideTurnCache"];
		promptCache?: Model<Api>["promptCache"];
		/** WebSocket preference within catalog policy; explicit false disables transport selection. */
		preferWebsockets?: boolean;
		headers?: Record<string, string>;
		compat?: ModelSpec<Api>["compat"];
		contextPromotionTarget?: string;
		compactionModel?: string;
		remoteCompaction?: RemoteCompactionConfig<Api>;
		premiumMultiplier?: number;
	}>;
}
