import * as path from "node:path";
import type {
	ApiKeyResolution,
	ApiKeyResolver,
	FetchImpl,
	ResolvedApiKey,
	SessionsApi,
	UsageProvider,
} from "@oh-my-pi/pi-ai";
import { resolvedApiKeyBearer } from "@oh-my-pi/pi-ai/auth-retry";
import {
	type AuthApiKeyOptions,
	type AuthPeekOptions,
	type DisabledCredentialSummary,
	isRecoverableDisabledCredential,
	oauthAccountKey,
} from "@oh-my-pi/pi-ai/auth-storage";
import { registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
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
import {
	AccountPoolUnavailableError,
	CredentialUnavailableError,
	MissingApiKeyError,
	OAuthRefreshUnavailableError,
} from "@oh-my-pi/pi-ai/error";
import type {
	Api,
	Context,
	Model,
	ModelSpec,
	RemoteCompactionConfig,
	SimpleStreamOptions,
	ThinkingConfig,
} from "@oh-my-pi/pi-ai/types";
import type { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildDiscoveredModel, buildModel, nextBuildPriceChange } from "@oh-my-pi/pi-catalog/build";
import { isLikelyOpenAIResponsesId } from "@oh-my-pi/pi-catalog/compat/behavior";
import { collapseBuiltVariantsSteps } from "@oh-my-pi/pi-catalog/compat/collapse";
import { isProviderCatalogEndpointUrl, providerOwnsModelId } from "@oh-my-pi/pi-catalog/compat/catalog-endpoint";
import {
	clampCodexContextWindow,
	clampsContextOverride,
	resolveMaxContextWindow,
} from "@oh-my-pi/pi-catalog/compat/context-window";
import { classifyModel } from "@oh-my-pi/pi-catalog/compat/taxonomy";
import { resolveAnthropicVendorBaseUrl, resolveOpenAIVendorBaseUrl } from "@oh-my-pi/pi-catalog/compat/vendor-base-url";
import { bareListingId, listedOnlySeedIds } from "@oh-my-pi/pi-catalog/discovery/own-prefix";
import { applyCatalogMetricsSteps, CatalogMetricsIndex, catalogMetricsOf } from "@oh-my-pi/pi-catalog/identity/metrics";
import {
	getModelCacheWriteStats,
	readModelCache,
	readModelCacheSteps,
	retainModelCacheConnection,
} from "@oh-my-pi/pi-catalog/model-cache";
import {
	createModelManager,
	fingerprintStaticModelsSteps,
	incompatibleSeedIds,
	type ModelManagerOptions,
	type ModelRefreshStrategy,
	withoutListedModelCacheTag,
} from "@oh-my-pi/pi-catalog/model-manager";
import {
	getBundledModel,
	getBundledModels,
	getBundledProviders,
	isGeneratedProvider,
} from "@oh-my-pi/pi-catalog/models";
import { providerEntry } from "@oh-my-pi/pi-catalog/compat/providers";
import {
	getDefaultModelDiscoveryBaseUrl,
	googleAntigravityModelManagerOptions,
	googleGeminiCliModelManagerOptions,
	isCredentialScopedModelCacheProvider,
	MODELS_DEV_CATALOG_PROVIDER_IDS,
	modelsDevCatalogFallback,
	openaiCodexModelManagerOptions,
	PROVIDER_DESCRIPTORS,
	resolveModelCacheProviderId,
	resolveOllamaModelCacheProviderId,
} from "@oh-my-pi/pi-catalog/provider-models";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import { apiServesKind, modelKind, type ModelKind } from "@oh-my-pi/pi-catalog/types";
import { isOfficialCodexApiUrl } from "@oh-my-pi/pi-catalog/wire/codex";
import {
	getAgentDir,
	isBunTestRuntime,
	logger,
	mapInSlices,
	nextSlice,
	runInSlices,
	runToCompletion,
	sliceExpired,
	untilAborted,
	wrapFetchForExtraCa,
} from "@oh-my-pi/pi-utils";
import { resolveProviderModelReference } from "../config/model-resolver";
import { generateCodexAttestation } from "../live/attestation";
import { redactUrlForLog } from "../mcp/json-rpc";
import type { AuthStorage } from "../session/auth-storage";
import {
	ApiKeyCommandError,
	type ApiKeyResolverModel,
	type ApiKeyResolverOptions,
	createApiKeyResolver,
} from "./api-key-resolver";
import type { ConfigError, ConfigFile } from "./config-file";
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
	commandFailureRetryAfterMs,
	createConfigHeaderResolver,
	invalidateAllCommandConfigs,
	invalidateCommandConfig,
	isCommandConfigValue,
	resolveConfigHeaders,
	resolveConfigValue,
} from "./resolve-config-value";
import {
	DISCOVERY_DEFAULT_MAX_TOKENS,
	type DiscoveryContext,
	type DiscoveryProviderConfig,
	discoverLlamaCppModelRuntimeMetadata,
	discoverLmStudioModelRuntimeMetadata,
	discoverModelsByProviderType,
	discoverOpenAIModelsList,
	ensureLlamaCppV1BaseUrl,
	getImplicitOllamaBaseUrl,
	getOllamaContextLengthOverride,
	isDiscoveryAuthRejection,
	LLAMA_CPP_DEFAULT_BASE_URLS,
	normalizeBareDiscoveryBaseUrl,
	normalizeLiteLLMDiscoveryBaseUrl,
	normalizeLlamaCppBaseUrl,
	VENDOR_LIST_PROTOCOLS,
	type VendorListProtocol,
} from "./model-discovery";
import {
	AUTHORITATIVE_RUNTIME_CATALOG_PROVIDERS,
	applyModelOverride,
	applyModelPatch,
	dropProviderModels,
	type ModelPatch,
	mergeByModelKeySteps,
	mergeCompat,
	mergeDiscoveredModel,
	mergeProviderRemoteCompactionConfig,
	mergeRemoteCompactionConfig,
	resolveProviderBaseUrl,
	type ProviderOverride,
	providersWithAuthoritativeProjectCatalog,
	unservedOverrideKind,
} from "./model-patch";
import {
	BUILT_IN_DISCOVERY_CACHE_TTL_MS,
	BUILT_IN_DISCOVERY_NON_AUTHORITATIVE_RETRY_MS,
	type BuiltInDiscoveryResult,
	extractGoogleOAuthProjectId,
	extractGoogleOAuthToken,
	getOAuthCredentialsForProvider,
	isAuthenticated,
	isDiscoveryBearerApiKey,
	kNoAuth,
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
	type ProviderDiscoveryState,
	type ProviderDiscoveryStatus,
} from "./model-provider-discovery";

import {
	getUnknownCompatKeys,
	ModelsConfigFile,
	type ProviderValidationModel,
	validateProviderConfiguration,
} from "./models-config";
import type { ModelOverride, ModelsConfig, ProviderAuthMode } from "./models-config-schema";
import { withTrimmedBaseUrl } from "./models-config-schema-bundle";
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
/**
 * Sliced discovery merges (and sliced rebuilds of the full snapshot after a commit) a pass runs
 * before its last one runs in one step. Three: a reload during a merge is rare, and three in a
 * row means the configuration keeps changing, so waiting for a quiet moment may never end.
 */
const MAX_SLICED_DISCOVERY_MERGES = 3;

/** What a discovery commit changes in the full snapshot, for its rebuild. */
interface CommittedSnapshotChange {
	replacedProviderSet: ReadonlySet<string>;
	authoritativeProviders: ReadonlySet<string>;
	discoveredModels: Model<Api>[];
}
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
 * Built-in providers whose catalog entry does not make discovery authoritative.
 * Such a provider configured at an endpoint that is not its vendor's takes that
 * endpoint's model list as its chat roster (`ModelRegistry#takesRosterFromEndpoint`).
 * Credential-scoped providers keep their own key- and endpoint-scoped rules.
 */
const ENDPOINT_ROSTER_PROVIDER_IDS: Readonly<Record<string, true>> = Object.freeze(
	Object.fromEntries(
		PROVIDER_DESCRIPTORS.filter(
			({ providerId }) =>
				!AUTHORITATIVE_RUNTIME_CATALOG_PROVIDERS.has(providerId) &&
				!isCredentialScopedModelCacheProvider(providerId),
		).map(({ providerId }) => [providerId, true as const]),
	),
);
const vendorOriginsByProvider = new Map<string, ReadonlySet<string>>();

/** Origins of a provider's own endpoints: its default discovery address and its bundled rows' addresses. */
function vendorOrigins(providerId: string): ReadonlySet<string> {
	const known = vendorOriginsByProvider.get(providerId);
	if (known) return known;
	const origins = new Set<string>();
	const defaultOrigin = URL.parse(getDefaultModelDiscoveryBaseUrl(providerId) ?? "")?.origin;
	if (defaultOrigin) origins.add(defaultOrigin);
	for (const model of isGeneratedProvider(providerId) ? getBundledModels(providerId) : []) {
		const origin = URL.parse(model.baseUrl)?.origin;
		if (origin) origins.add(origin);
	}
	vendorOriginsByProvider.set(providerId, origins);
	return origins;
}

const ownAuthorityByProvider = new Map<string, boolean>();

/**
 * Whether a provider's own manager factory makes its keyed discovery
 * authoritative (TypeSafe). Such a provider keeps its own cache namespace and
 * roster rules at any endpoint. Probed once per provider, with a placeholder
 * key, on first use.
 */
function declaresOwnAuthority(providerId: string): boolean {
	let declares = ownAuthorityByProvider.get(providerId);
	if (declares === undefined) {
		const descriptor = PROVIDER_DESCRIPTORS.find(candidate => candidate.providerId === providerId);
		try {
			declares =
				descriptor?.createModelManagerOptions({ apiKey: "authority-probe" }).dynamicModelsAuthoritative === true;
		} catch {
			declares = false;
		}
		ownAuthorityByProvider.set(providerId, declares);
	}
	return declares;
}

/**
 * How long a redirected endpoint's model list stands: its cache lifetime, and
 * the period at which a running registry asks the endpoint again.
 */
const ENDPOINT_ROSTER_CACHE_TTL_MS = 30 * 60 * 1000;

/** A configured address as one endpoint: spellings that differ only in surrounding space or trailing slashes are one. */
function endpointAddress(baseUrl: string): string {
	return baseUrl.trim().replace(/\/+$/, "");
}

/**
 * The built-in providers the fleet points at a gateway. At an address that is not their vendor's
 * (`ModelRegistry#atGateway`), these three read that gateway's list by the rules below; every other
 * provider, at any address, keeps the rules it has at its own endpoint. A gateway lists every
 * vendor's and every account's models in one list, which is why these three need a rule at all:
 * an aggregator built-in (together, groq, …) lists each model under its maker's namespace
 * (`meta-llama/…`), not its own, so the same rule would take its whole catalog away.
 */
const GATEWAY_PROVIDER_IDS: Readonly<Record<string, true>> = Object.freeze({
	anthropic: true,
	google: true,
	openai: true,
});

/**
 * Namespaces, besides its own id (`google/…`), under which a gateway lists a built-in provider's
 * own models. A LiteLLM gateway lists a model it serves through Google's Vertex AI as
 * `vertex_ai/…`: its `/v1/model/info` names `vertex_ai` the provider of every such row and of no
 * other (captured 2026-12-19). Any other namespace, an account's such as `pbc/`, is not a
 * provider's: a models.yml entry of its own lists it.
 */
const GATEWAY_LISTING_NAMESPACES: Readonly<Record<string, readonly string[]>> = Object.freeze({
	google: ["vertex_ai"],
});

/**
 * Families of a built-in provider's own rows that a gateway lists for its Chat Completions list
 * (`ModelRegistry#listsAsChatCompletions`) but that answer no Chat Completions turn there, so the
 * provider does not offer them there. One live Chat Completions turn through a LiteLLM gateway on
 * `medlm-large` and on `deep-research-pro-preview-12-2025` (2026-12-19) came back HTTP 200 with
 * LiteLLM's placeholder content `"None"` and no answer, where a Gemini model answered. A native
 * Gemini list that advertises `generateContent` for such a model keeps it, and so does a models
 * config declaration of its id (`offeredGatewayRows`).
 */
const CHAT_COMPLETIONS_NO_ANSWER_FAMILIES: Readonly<Record<string, readonly string[]>> = Object.freeze({
	google: ["medlm-", "deep-research-"],
});

/**
 * The one family a provider's bare rows at a gateway must be in, where it has one: anthropic
 * serves the `claude-…` family and nothing else, so a bare id of no known family at a gateway is
 * another vendor's, not a new Claude. The limit is for ids the gateway lists bare: one it lists
 * under the provider's own name (`anthropic/…`), which discovery offers under the bare name and
 * sends under the listed one, is the provider's whatever its name. A provider with no entry here
 * keeps a bare id of no known family, which is how a new model of its own first appears.
 */
const GATEWAY_BARE_FAMILY: Readonly<Record<string, string>> = Object.freeze({
	anthropic: "claude-",
});

/**
 * Whether a row from a gateway's list is `providerId`'s own, so the provider offers it. A
 * namespaced row is the provider's under one of its namespaces (its id,
 * `GATEWAY_LISTING_NAMESPACES`) or when its catalog bundles that id; an account's namespace
 * (`pbc/`) never is. A bare row is the provider's when it is in one of its families or bundled
 * ids; where `GATEWAY_BARE_FAMILY` names one family, in that family alone, unless the gateway
 * listed it under the provider's own name. Otherwise a bare id in
 * no known family (an embedding model, a new id) is the provider's too, unless the list also names
 * it under another vendor's namespace: `vertex_ai/medlm-large` makes bare `medlm-large` Google's.
 * `namespacesByName` maps the name after each listed `<namespace>/` to its namespaces.
 * `chatCompletions`: the row comes from the provider's Chat Completions list, which
 * leaves out `CHAT_COMPLETIONS_NO_ANSWER_FAMILIES`.
 */
function ownsGatewayListing(
	providerId: string,
	model: Pick<ModelSpec<Api>, "id" | "requestModelId">,
	namespacesByName: ReadonlyMap<string, readonly string[]>,
	chatCompletions: boolean,
): boolean {
	const own = [providerId, ...(GATEWAY_LISTING_NAMESPACES[providerId] ?? [])];
	const slash = model.id.indexOf("/");
	const name = model.id.slice(slash + 1);
	if (chatCompletions && CHAT_COMPLETIONS_NO_ANSWER_FAMILIES[providerId]?.some(family => name.startsWith(family))) {
		return false;
	}
	if (slash > 0) {
		return (
			own.includes(model.id.slice(0, slash)) ||
			(isGeneratedProvider(providerId) && getBundledModel(providerId, model.id) !== undefined)
		);
	}
	const bareFamily = GATEWAY_BARE_FAMILY[providerId];
	if (bareFamily !== undefined) {
		return model.id.startsWith(bareFamily) || (model.requestModelId ?? model.id).startsWith(`${providerId}/`);
	}
	if (providerOwnsModelId(providerId, model.id)) return true;
	if (classifyModel(providerId, model.id, { lenient: true }).class !== "unknown") return false;
	return !(namespacesByName.get(model.id) ?? []).some(
		namespace =>
			!own.includes(namespace) &&
			(isGeneratedProvider(namespace) ||
				Object.values(GATEWAY_LISTING_NAMESPACES).some(namespaces => namespaces.includes(namespace))),
	);
}

/**
 * Whether a built-in provider offers a row of a gateway's list by its own names for what it serves,
 * where the provider's list reader does not apply them there. OpenAI's reader keeps the ids the
 * Responses API serves, by the names in the shared rule file; at a gateway its list comes back
 * whole (`openaiModelManagerOptions`, `redirected`), so those names are applied here, with the two
 * the gateway's own account corrects: `chat-latest`, OpenAI's id that the gateway lists as
 * `openai/chat-latest` and serves over Responses (one live POST /v1/responses answered HTTP 200 on
 * 2026-12-19), which the shared prefixes miss; and `gpt-live-`, OpenAI's realtime family beside
 * `gpt-realtime`, which the gateway's /v1/model/info gives the mode `realtime` (2026-12-19) and
 * which answers no chat turn. A listed id that models config declares for the provider at that
 * endpoint is offered whatever these names say, as it is at 7cdd7604. The roster applies the
 * names again when it reads the list (`ModelRegistry#endpointRoster`), so a list an earlier build
 * cached under its own names is offered under these.
 */
const GATEWAY_LISTED_ROW_RULES: Readonly<
	Partial<Record<string, (model: Pick<ModelSpec<Api>, "id" | "kind">) => boolean>>
> = Object.freeze({
	openai: model => {
		const id = model.id.trim();
		if (id.length === 0 || id.startsWith("gpt-live-")) return false;
		if (id.startsWith("chat-latest") || model.kind !== undefined) return true;
		return getBundledModel("openai", id) !== undefined || isLikelyOpenAIResponsesId(id);
	},
});

/**
 * The built-ins whose ownership rule (`ownsGatewayListing`) the roster applies again each time it
 * reads a gateway list (`ModelRegistry#endpointRoster`), so a list an earlier build cached under
 * its own rules is offered under these: anthropic, whose rule is cheap there (a bare row ends at its
 * family check, a namespaced one at a namespace or bundled-id lookup). openai's names are applied
 * on every read too (`GATEWAY_LISTED_ROW_RULES`). google's rule would classify each bare row on
 * every read, and its Chat Completions list has a cache name no earlier build wrote.
 */
const GATEWAY_OWNERSHIP_ON_READ: Readonly<Record<string, true>> = Object.freeze({ anthropic: true });

/** The namespaces each name is listed under (`vertex_ai/medlm-large` maps `medlm-large` to `vertex_ai`), by every id a row is listed or sent as. */
function listedNamespacesByName(
	models: Iterable<Pick<ModelSpec<Api>, "id" | "requestModelId">>,
): Map<string, string[]> {
	const namespacesByName = new Map<string, string[]>();
	for (const model of models) {
		for (const id of new Set([model.id, model.requestModelId ?? model.id])) {
			const slash = id.indexOf("/");
			if (slash <= 0) continue;
			const name = id.slice(slash + 1);
			namespacesByName.set(name, [...(namespacesByName.get(name) ?? []), id.slice(0, slash)]);
		}
	}
	return namespacesByName;
}

/**
 * The built-ins whose rows at a gateway must be their own by the gateway's namespaces and families
 * (`ownsGatewayListing`): anthropic and google. openai's gateway rule is its names for what it
 * serves (`GATEWAY_LISTED_ROW_RULES`), after which it keeps 7cdd7604's rule for a row, so a row the
 * list marks as another task (an embedding model under `vertex_ai/`, say) is offered as at
 * 7cdd7604.
 */
const GATEWAY_NAMESPACE_RULE: Readonly<Record<string, true>> = Object.freeze({ anthropic: true, google: true });

/**
 * The rows of an endpoint's list that a built-in provider there offers. `gateway`: the provider is
 * one of `GATEWAY_PROVIDER_IDS` at an address that is not its vendor's. There anthropic and google
 * offer only their own rows (`ownsGatewayListing`, `GATEWAY_NAMESPACE_RULE`), and openai the rows
 * its names keep (`GATEWAY_LISTED_ROW_RULES`). Any other provider, any of the three at its own
 * endpoint, and openai after its names keep the rule they have at 7cdd7604: every id the endpoint
 * lists when it takes its roster from the endpoint (`redirected`), also one in no known family, but
 * never one of another vendor's family; otherwise only ids of its own families. Discovery already
 * maps a listing under the provider's own prefix to its bare id (`ListingRoster`). A built-in
 * provider at another endpoint keeps an unnamed prefixed listing's listed id as its name, even
 * where models.dev names the bare id: its `unnamedListing` mark is dropped here. At a gateway a row
 * whose id models config declares for the provider there (`declared`), under either spelling the
 * gateway lists it by (its id, or the listed id it is sent as), is offered: the declaration says
 * the provider serves it, as at 7cdd7604.
 */
function offeredGatewayRows(
	providerId: string,
	models: readonly ModelSpec<Api>[],
	redirected: boolean,
	gateway: boolean,
	chatCompletions: boolean,
	declared: ReadonlySet<string> = new Set(),
): ModelSpec<Api>[] {
	const listedRowRule = gateway ? GATEWAY_LISTED_ROW_RULES[providerId] : undefined;
	const namespacesByName =
		gateway && GATEWAY_NAMESPACE_RULE[providerId] === true ? listedNamespacesByName(models) : undefined;
	const offered: ModelSpec<Api>[] = [];
	for (const model of models) {
		const isDeclared =
			gateway &&
			(declared.has(model.id) || (model.requestModelId !== undefined && declared.has(model.requestModelId)));
		if (
			!isDeclared &&
			((listedRowRule !== undefined && !listedRowRule(model)) ||
				(namespacesByName
					? !ownsGatewayListing(providerId, model, namespacesByName, chatCompletions)
					: !providerOwnsModelId(providerId, model.id) &&
						!(redirected && classifyModel(providerId, model.id, { lenient: true }).class === "unknown")))
		) {
			continue;
		}
		if (model.unnamedListing !== true) {
			offered.push(model);
			continue;
		}
		const { unnamedListing: _named, ...listed } = model;
		offered.push(listed);
	}
	return offered;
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

interface ConfiguredModelDiscoveryResult {
	models: Model<Api>[];
	replaceRuntimeModels: boolean;
}

/** One built-in provider's cached catalog slice as read from the model cache. */
interface CachedStandardProviderSlice {
	/** Absent when the provider has no usable cache row. */
	models?: Model<Api>[];
	/** The authoritative row still stands: it is fresh, or an endpoint roster retained at any age. */
	authoritativeFresh: boolean;
	discoveryState?: ProviderDiscoveryState;
}

/**
 * Credential-aware model projection supplied by an extension provider. Receives
 * the fully composed catalog and returns the list the host should serve.
 */
type ModifyModelsHook = (models: Model<Api>[], credentials: OAuthCredentials) => Model<Api>[];

/**
 * Why a provider's stored credentials may give a key again: `cannot-serve`, they
 * exist but none can serve now; `unreadable`, the store could not tell, since its
 * lookup of disabled credentials failed.
 */
type StoredCredentialsOutage = "cannot-serve" | "unreadable";

/**
 * Providers {@link permitsIdentityOrWarn} already warned about. The set belongs to the
 * module, so every registry and the worker auth handler of a thread share it: one
 * warning per provider in each thread (a worker thread loads its own copy of the module).
 */
const warnedUnreadablePools = new Set<string>();

/**
 * `sessions.permitsIdentity(provider, sessionId, identityKey)`, or false when the
 * `SessionsApi` lacks that optional method (a custom implementation may): it then
 * cannot tell whether the session's account pool holds the identity. The first such
 * answer for `provider` in this thread logs a warning.
 */
export function permitsIdentityOrWarn(
	sessions: SessionsApi,
	provider: string,
	sessionId: string,
	identityKey: string | undefined,
): boolean {
	if (sessions.permitsIdentity) return sessions.permitsIdentity(provider, sessionId, identityKey);
	if (!warnedUnreadablePools.has(provider)) {
		warnedUnreadablePools.add(provider);
		logger.warn(
			"Session account pool cannot be read for disabled logins (its SessionsApi has no permitsIdentity); a missing key does not wait for them",
			{ provider, sessionId },
		);
	}
	return false;
}

/** Forget the providers {@link permitsIdentityOrWarn} warned about. Test-only. */
export function resetUnreadablePoolWarningsForTests(): void {
	warnedUnreadablePools.clear();
}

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
export interface ModelRegistryRefreshOptions {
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

/**
 * Resolve a model's credential for an *availability* check, where an
 * unavailable credential is an answer rather than a failure.
 *
 * A session restricted to an OAuth account pool (`task.agentAccountPools`)
 * rejects with {@link MissingApiKeyError} — instead of resolving `undefined` —
 * for a provider that no account the session may use can serve. Every probe
 * that only asks "can this model serve?" must read that as "no credential" and
 * move on to its next candidate, exactly as it does for an absent key.
 */
export async function probeModelApiKey(
	registry: Pick<ModelRegistry, "getApiKey">,
	model: Model<Api>,
	sessionId?: string,
	options?: { signal?: AbortSignal },
): Promise<string | undefined> {
	try {
		return await registry.getApiKey(model, sessionId, options);
	} catch (error) {
		if (!(error instanceof MissingApiKeyError)) throw error;
		// The pool's own message names why (no permitted account, or a models.yml
		// apiKey a pooled session may not send); the caller only reports that the
		// model has no working credentials.
		logger.debug("Model unavailable inside the session's account pool", {
			provider: model.provider,
			model: model.id,
			sessionId,
			error: error.message,
		});
		return undefined;
	}
}

/**
 * Model registry - loads and manages models, resolves API keys via AuthStorage.
 */
export class ModelRegistry {
	#models: Model<Api>[] = [];
	#unprojectedModels: Model<Api>[] = [];
	/**
	 * Full-snapshot input to `#projectBaseModels`: resolved built-in, cached, and
	 * discovered models before custom overlays, overrides, and transport
	 * projections. Refreshes merge onto this, never onto `#unprojectedModels`,
	 * so each projection wraps header resolvers exactly once per refresh.
	 */
	#baseModels: Model<Api>[] = [];
	#hasFullSnapshot = false;
	/** Full compositions of the snapshot from current state; a commit's rebuild stops when one ran since the commit. */
	#snapshotCompositions = 0;
	#cachedStandardModelsByProvider: Map<string, Model<Api>[]> = new Map();
	#pendingStandardCacheProviders: Set<string> = new Set();
	#cachedDiscoverableModels: Model<Api>[] = [];
	#cachedAuthoritativeProviders: Set<string> = new Set();
	#runtimeDiscoveredModels: Model<Api>[] = [];
	#runtimeAuthoritativeProviders: Set<string> = new Set();
	// Providers whose cache-backed rows a discovery pass replaced since the last static reload.
	#replacedCacheProviders: Set<string> = new Set();
	#catalogMetrics = new CatalogMetricsIndex();
	// The scored rows `#catalogMetrics` was built from, in order, so a mirror rebuilds the same index.
	// A row whose id and metrics an earlier row already carried adds nothing to the index and is skipped,
	// so repeated discovery passes neither grow the list nor change its identity.
	#catalogMetricRows: Model<Api>[] = [];
	#catalogMetricRowKeys = new Set<string>();
	#internedStaticModels: Map<string, Model<Api>> = new Map();
	#providerLookupSnapshots: Map<string, Model<Api>[]> = new Map();
	#fullKindSnapshots = new WeakMap<Model<Api>[], Partial<Record<ModelKind, Model<Api>[]>>>();
	#customProviderApiKeys: Map<string, string> = new Map();
	// Every command-backed (`!cmd`) config value a provider carries — apiKey plus
	// provider/model-override header values — keyed by provider. The 401 auth
	// retry invalidates these command caches so the request-boundary resolver
	// re-materializes refreshed headers, not just the apiKey (#9760).
	#commandConfigsByProvider: Map<string, Set<string>> = new Map();
	#keylessProviders: Set<string> = new Set();
	#discoverableProviders: DiscoveryProviderConfig[] = [];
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
	/**
	 * Last `mergeDiscoveredModel` result per discovered row. Every refresh
	 * re-resolves each built-in provider, and offline (or unchanged online)
	 * passes hand back the same bundled/cached row objects against the same
	 * references, so re-running the full model build for thousands of rows is
	 * pure repetition. A changed reference or provider override misses, and so
	 * does reaching the next dated price card the build would select. Held per
	 * registry (not tagged onto the rows): bundled rows outlive every registry,
	 * so their merges must be collected with the registry.
	 */
	#discoveredMergeMemo = new WeakMap<
		Model<Api>,
		{
			reference: Model<Api> | undefined;
			override: ProviderOverride | undefined;
			merged: Model<Api>;
			validUntil: number;
		}
	>();
	/**
	 * Advances on every static reload and runtime registration change: the
	 * inputs a discovery merge reads. A discovery pass merges in slices and
	 * commits only when no such change landed between its merge and commit.
	 */
	#compositionEpoch = 0;
	/**
	 * Settles once every discovery pass whose fetches have resolved has
	 * committed or stopped; each pass appends itself when its fetches resolve.
	 */
	#commitChain: Promise<void> = Promise.resolve();
	#modelOverrides: Map<string, Map<string, ModelOverride>> = new Map();
	// `provider/id:kind` of modelOverrides kinds already reported as unserved, so
	// every rebuild does not log the same ignored override again.
	#warnedUnservedOverrideKinds: Set<string> = new Set();
	#configError: ConfigError | undefined = undefined;
	#warnedCompatKeys = new Set<string>();
	#configWarnings: string[] = [];
	#modelsConfigFile: ConfigFile<ModelsConfig>;
	/** Last models config that loaded, served while a later edit fails to load. */
	#lastLoadedModelsConfig: ModelsConfig | undefined;
	#lastStaticLoadMtime: number | null = null;
	#registeredProviderSources: Set<string> = new Set();
	#providerDiscoveryStates: Map<string, ProviderDiscoveryState> = new Map();
	#cacheDbPath?: string;
	/** Each cooling route's cooldown ({@link SelectorCooldown}); the model router writes them (`model-router.ts`). */
	#suppressedSelectors: Map<string, SelectorCooldown> = new Map();
	#backgroundRefresh?: Promise<void>;
	/** Whether the first background discovery has settled; latches once so a late-armed waiter still resolves. */
	#initialRefreshSettled = false;
	/** Waiter armed before the initial background refresh starts (CLI kicks it off after the session is built, #10048). */
	#initialRefreshWaiters = new Set<() => void>();
	/** Next refresh of the endpoint rosters (`#scheduleEndpointRosterRefresh`). */
	#endpointRosterRefreshTimer?: NodeJS.Timeout;
	/** An online pass has run; a restored endpoint roster can resume periodic refresh. */
	#onlineDiscoverySeen = false;
	/** Called after each discovery pass lands; see {@link onDiscoveryLanded}. */
	readonly #discoveryLandedListeners = new Set<() => void>();
	/**
	 * Per provider, how many times the discovery that answers for its roster changed
	 * (`#discoveryOwner`); a pass from before lands nothing.
	 */
	readonly #endpointGenerations = new Map<string, number>();
	#credentialScopedCacheHydration?: Promise<void>;
	#configuredDiscoveryInFlight: Map<
		DiscoveryProviderConfig,
		Map<ModelRefreshStrategy, Promise<ConfiguredModelDiscoveryResult>>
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
	#lastModelModifierWarnings: Map<string, string> = new Map();
	#runtimeProvidersBySource: Map<string, Set<string>> = new Map();
	#runtimeProviderSourceByName: Map<string, string> = new Map();
	// Runtime model managers registered by extensions via fetchDynamicModels.
	// Keyed by provider name; use the same SQLite cache path as builtins.
	#runtimeModelManagers: Map<string, { options: ModelManagerOptions<Api>; sourceId: string }> = new Map();
	// The options of every extension manager: its rows, fetched or restored from its cache, take
	// their root from `#runtimeRowBaseUrl`.
	readonly #runtimeManagerOptions = new WeakSet<ModelManagerOptions<Api>>();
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
	#pendingMirrorChanges: ModelRegistryMirrorChange[] = [];
	#mirrorFlushQueued = false;
	// Sequence number of the latest runtime change (owner) or the latest applied one (mirror).
	#mirrorSeq = 0;
	// Nesting depth of runtime-change entry points; only the outermost records a change.
	#mirrorChangeDepth = 0;
	// Discovery layer as last sent to mirrors; a flush resends it only when it moved.
	#mirroredDiscovery: ModelRegistryDiscoveryLayer | undefined;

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
			const key = `${model.id.toLowerCase()}\u0000${model.int}\u0000${model.tps}`;
			if (this.#catalogMetricRowKeys.has(key)) return false;
			this.#catalogMetricRowKeys.add(key);
			return true;
		});
		if (fresh.length > 0) this.#catalogMetricRows = [...this.#catalogMetricRows, ...fresh];
	}

	/** Final pass over every published model list: catalog metrics, then implicit local providers last. */
	#finalizeModels(models: Model<Api>[]): Model<Api>[] {
		return runToCompletion(this.#finalizeModelSteps(models));
	}

	*#finalizeModelSteps(models: Model<Api>[]): Generator<void, Model<Api>[], undefined> {
		const scored = yield* applyCatalogMetricsSteps(models, this.#catalogMetrics);
		yield;
		return this.#orderImplicitProvidersLast(scored);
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

	/** Drop only this process's cached results for `provider`'s command-backed values. */
	#invalidateLocalProviderCommandConfigs(provider: string): void {
		invalidateCommandConfig(this.#customProviderApiKeys.get(provider));
		const configs = this.#commandConfigsByProvider.get(provider);
		if (configs) {
			for (const config of configs) invalidateCommandConfig(config);
		}
		const runtimeConfigs = this.#runtimeCommandConfigsByProvider.get(provider);
		if (!runtimeConfigs) return;
		for (const config of runtimeConfigs) invalidateCommandConfig(config);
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
		if (!this.#owner) this.authStorage.keys.setConfig(provider, keyConfig, options);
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
		if (!this.#owner) this.authStorage.keys.setResolver(resolveConfigValue);
		// Load config and cache-backed layers synchronously in the constructor.
		this.#loadModels();
	}

	/**
	 * Construction inputs another thread needs to build an equivalent registry
	 * over the same {@link authStorage} (catalog read from the same disk sources).
	 */
	mirrorInputs(): ModelRegistryMirrorInputs {
		return this.#mirrorInputs;
	}

	/**
	 * Follow this registry's runtime state from a mirror: `snapshot` reproduces
	 * it now (every live runtime registration plus the discovery layer), and
	 * `listener` then receives each later change batch in order, coalesced per
	 * microtask, until `unsubscribe`.
	 */
	subscribeMirror(listener: (batch: ModelRegistryMirrorBatch) => void): {
		snapshot: ModelRegistryMirrorBatch;
		unsubscribe: () => void;
	} {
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
		for (const change of batch.changes) {
			if (change.seq <= this.#mirrorSeq) continue;
			try {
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
		if (batch.discovery) this.#installDiscoveryLayer(batch.discovery);
	}

	#applyMirrorChange(change: ModelRegistryMirrorChange): void {
		switch (change.kind) {
			case "register":
				this.#registerProvider(change.name, change.config, change.sourceId);
				return;
			case "unregister":
				this.#unregisterProvider(change.name);
				return;
			case "clearSources":
				this.#clearSourceRegistrations(change.sourceIds);
				return;
			case "syncSources":
				this.#syncExtensionSources(change.activeSourceIds);
				return;
			case "reload":
				this.#reloadStaticModels({ force: true });
				return;
			case "invalidateCommands":
				// Local caches only: forwarding to the owner would echo the invalidation back.
				if (change.provider === undefined) invalidateAllCommandConfigs();
				else this.#invalidateLocalProviderCommandConfigs(change.provider);
				return;
			case "cooldowns":
				// The owner's cooldowns beside this mirror's own: one this mirror recorded that has not reached the
				// owner yet stands until a cooldown of the owner's replaces it.
				for (const [key, entry] of change.entries) this.#adoptOwnerCooldown(key, entry);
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
		this.#mirrorChangeDepth++;
		try {
			apply();
		} finally {
			this.#mirrorChangeDepth--;
			this.#compositionEpoch++;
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
		let discovery: ModelRegistryDiscoveryLayer | undefined = current;
		// A replayed change resets the mirror's layer (static reloads do), so it always gets the full layer.
		// Otherwise only what moved crosses: re-running discovery over unchanged caches rebuilds equal
		// states and rows, which must not cost every mirror a recompose.
		if (changes.length === 0 && previous?.catalog && current.catalog) {
			const catalogUnchanged =
				sameItems(previous.catalog.metricRows, current.catalog.metricRows) &&
				sameItems(previous.catalog.authoritativeProviders, current.catalog.authoritativeProviders) &&
				sameItems(previous.catalog.replacedCacheProviders, current.catalog.replacedCacheProviders) &&
				sameDiscoveredRows(previous.catalog.models, current.catalog.models);
			const statesUnchanged = sameItems(previous.states, current.states);
			if (catalogUnchanged && statesUnchanged) return;
			discovery = catalogUnchanged ? { states: current.states } : current;
		}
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

	#discoveryLayer(): ModelRegistryDiscoveryLayer {
		return {
			states: [...this.#providerDiscoveryStates.values()],
			catalog: {
				models: this.#runtimeDiscoveredModels,
				authoritativeProviders: [...this.#runtimeAuthoritativeProviders],
				replacedCacheProviders: [...this.#replacedCacheProviders],
				metricRows: this.#catalogMetricRows,
			},
		};
	}

	/** Mirror only: adopt the owner's discovery layer, recomposing the catalog when it came along. */
	#installDiscoveryLayer(layer: ModelRegistryDiscoveryLayer): void {
		this.#providerDiscoveryStates = new Map(layer.states.map(state => [state.provider, state]));
		const catalog = layer.catalog;
		if (!catalog) return;
		if (catalog.replacedCacheProviders.length > 0) {
			const replaced = new Set(catalog.replacedCacheProviders);
			for (const provider of replaced) {
				this.#cachedStandardModelsByProvider.delete(provider);
				this.#pendingStandardCacheProviders.delete(provider);
				this.#cachedAuthoritativeProviders.delete(provider);
			}
			this.#cachedDiscoverableModels = this.#cachedDiscoverableModels.filter(model => !replaced.has(model.provider));
		}
		this.#replacedCacheProviders = new Set(catalog.replacedCacheProviders);
		this.#runtimeDiscoveredModels = catalog.models;
		this.#runtimeAuthoritativeProviders = new Set(catalog.authoritativeProviders);
		this.#catalogMetrics = new CatalogMetricsIndex(catalog.metricRows);
		this.#catalogMetricRows = catalog.metricRows;
		const recompose = this.#hasFullSnapshot;
		this.#models = [];
		this.#unprojectedModels = [];
		this.#baseModels = [];
		this.#hasFullSnapshot = false;
		this.#internedStaticModels.clear();
		this.#providerLookupSnapshots.clear();
		// Like the owner after a discovery pass: a composed catalog is rebuilt as the update
		// lands, not on the next session's model resolution.
		if (recompose) this.#ensureFullSnapshot();
		this.#notifyDiscoveryLanded();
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
		await this.#refreshRuntimeDiscoveries(strategy);
	}

	/**
	 * Hydrate credential-scoped built-in catalogs from their exact cache rows.
	 *
	 * The synchronous constructor cannot resolve credentials, so session startup
	 * awaits this local-only, best-effort pass before validating model selectors.
	 */
	async hydrateCredentialScopedModelCaches(): Promise<void> {
		if (this.#owner) return this.#owner.hydrateCredentialScopedModelCaches();
		if (!this.#credentialScopedCacheHydration) {
			const providerIds = new Set<string>();
			for (const providerId of STARTUP_MODEL_CACHE_PROVIDER_IDS) {
				if (isCredentialScopedModelCacheProvider(providerId)) providerIds.add(providerId);
			}
			this.#credentialScopedCacheHydration = this.#refreshRuntimeDiscoveries("offline", providerIds).catch(error => {
				logger.debug("credential-scoped model cache hydration failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			});
		}
		const hydration = this.#credentialScopedCacheHydration;
		try {
			await hydration;
		} finally {
			if (this.#credentialScopedCacheHydration === hydration) {
				this.#credentialScopedCacheHydration = undefined;
			}
		}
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
			this.#lastStaticLoadMtime = null;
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

	#startBackgroundRefresh(refresh: () => Promise<void>): void {
		if (this.#backgroundRefresh) {
			return;
		}
		// `refresh()` synchronously reloads static config, which can reset startup
		// discovery states. Start it on a microtask so a caller can validate
		// against the hydrated startup catalog right after kicking the refresh off.
		const refreshPromise = Promise.resolve()
			.then(refresh)
			.catch(error => {
				logger.warn("background model refresh failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			})
			.finally(() => {
				if (this.#backgroundRefresh === refreshPromise) {
					this.#backgroundRefresh = undefined;
				}
				this.#markInitialRefreshSettled();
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
	 * is actually stale: waits out an in-flight background refresh, then runs an
	 * offline {@link refresh} if models.yml changed on disk since the last load.
	 * Resolves `true` when either may have changed the catalog (the view should
	 * re-read it), `false` without any rebuild when the in-memory catalog is
	 * already current. Rejects when the offline rebuild fails.
	 */
	async refreshIfStale(): Promise<boolean> {
		if (this.#owner) return this.#owner.refreshIfStale();
		let changed = false;
		if (this.#backgroundRefresh) {
			await this.#backgroundRefresh;
			changed = true;
		}
		if (this.#modelsConfigFile.getMtimeMs() !== this.#lastStaticLoadMtime) {
			await this.refresh("offline");
			changed = true;
		}
		return changed;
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
		await this.#refreshRuntimeDiscoveries(strategy, new Set([providerId]));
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
	 * Refresh only named discovery providers (configured `models.yml` providers or
	 * extension `fetchDynamicModels` managers). Unlike {@link refreshProvider},
	 * this avoids a static reload and leaves unrelated runtime discovery alone.
	 * Unknown ids have no effect.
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
						this.#nonResolvingDiscoveryContext(),
						discoveryConfig.discovery.timeoutMs,
					)
				: await discoverLlamaCppModelRuntimeMetadata(
						requestModel,
						this.#nonResolvingDiscoveryContext(),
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
	 * Drives the same SQLite model cache as built-in providers, so the default
	 * `online-if-uncached` strategy fetches at most once per cache TTL (2 h).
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
		if (!options?.force && currentMtime !== null && staticConfigUnchanged) {
			// Models config unchanged since last load; reloading would be redundant.
			return;
		}
		// Inside a runtime-change entry point the mirror replays the reload with the change itself.
		if (this.#mirrorChangeDepth === 0) this.#recordMirrorChange({ kind: "reload" });
		let preservedRuntimeState:
			| {
					models: Model<Api>[];
					authoritativeProviders: Set<string>;
					discoveryStates: Map<string, ProviderDiscoveryState>;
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
		if (!this.#owner) this.authStorage.keys.clearConfig();
		// Restore runtime API keys before #loadModels — survives because
		// #loadModels only calls .set() on #customProviderApiKeys, never reassigns it.
		for (const [provider, { keyConfig, fallback }] of this.#runtimeProviderApiKeys) {
			this.#installProviderApiKey(provider, keyConfig, { fallback });
		}
		this.#providerOverrides.clear();
		this.#modelOverrides.clear();
		this.#configError = undefined;
		this.#providerDiscoveryStates.clear();
		this.#loadModels();
		if (!preservedRuntimeState) return;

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
		for (const [providerId, state] of preservedRuntimeState.discoveryStates) {
			if (preservedProviderIds.has(providerId)) this.#providerDiscoveryStates.set(providerId, state);
		}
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

	#loadModels() {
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
		this.#providerOverrides = overrides;
		this.#modelOverrides = modelOverrides;

		this.#addImplicitDiscoverableProviders(configuredProviders);
		const configuredDiscoveryProviders = new Set(
			this.#activeConfiguredDiscoveries().map(provider => provider.provider),
		);
		this.#pendingStandardCacheProviders = new Set(
			STARTUP_MODEL_CACHE_PROVIDER_IDS.filter(
				providerId =>
					!configuredDiscoveryProviders.has(providerId) && !isCredentialScopedModelCacheProvider(providerId),
			),
		);
		this.#cachedDiscoverableModels = logger.time("modelRegistry:loadDiscoverableModels", () =>
			this.#applyHardcodedModelPolicies(this.#loadCachedDiscoverableModels()),
		);
		this.#lastStaticLoadMtime = this.#modelsConfigFile.getMtimeMs();
	}

	#resetStaticComposition(): void {
		this.#compositionEpoch++;
		this.#models = [];
		this.#unprojectedModels = [];
		this.#baseModels = [];
		this.#hasFullSnapshot = false;
		this.#cachedStandardModelsByProvider.clear();
		this.#pendingStandardCacheProviders.clear();
		this.#cachedAuthoritativeProviders.clear();
		this.#replacedCacheProviders.clear();
		this.#runtimeDiscoveredModels = [];
		this.#runtimeAuthoritativeProviders.clear();
		this.#internedStaticModels.clear();
		this.#providerLookupSnapshots.clear();
		this.#commandConfigsByProvider.clear();
	}

	#knownStaticProviders(): string[] {
		const providers = new Set<string>(getBundledProviders());
		for (const provider of this.#pendingStandardCacheProviders) providers.add(provider);
		for (const provider of this.#cachedStandardModelsByProvider.keys()) providers.add(provider);
		for (const model of this.#cachedDiscoverableModels) providers.add(model.provider);
		for (const model of this.#runtimeDiscoveredModels) providers.add(model.provider);
		for (const model of this.#customModelOverlays) providers.add(model.provider);
		for (const model of this.#runtimeModelOverlays) providers.add(model.provider);
		return [...providers];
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
		const prefix = `${providerName}\u0000`;
		for (const key of this.#internedStaticModels.keys()) {
			if (key.startsWith(prefix)) {
				this.#internedStaticModels.delete(key);
			}
		}
		this.#providerLookupSnapshots.delete(providerName);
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
		for (const [providerName, modifyModels] of this.#runtimeModelModifiers) {
			const credential = this.authStorage.credentials.getOAuth(providerName);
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

	/**
	 * Built-in and cached models, before runtime discoveries and every projection, with a slice unit
	 * per built-in model, whose window policy resolves the rule cascade.
	 */
	*#cachedBaseModelSteps(providerFilter?: ReadonlySet<string>): Generator<void, Model<Api>[], undefined> {
		const cachedStandardModels = this.#getCachedStandardModels(providerFilter);
		yield;
		const loadedBuiltInModels = yield* this.#builtInModelSteps(this.#providerOverrides, providerFilter);
		let builtInModels = yield* this.#hardcodedModelPolicySteps(loadedBuiltInModels);
		if (this.#cachedAuthoritativeProviders.size > 0) {
			builtInModels = dropProviderModels(
				builtInModels,
				this.#dropsUnlistedChatRows(this.#cachedAuthoritativeProviders),
				{ kind: "chat" },
			);
		}
		yield;
		const withCachedStandard = yield* this.#mergeResolvedModelSteps(builtInModels, cachedStandardModels);
		return yield* this.#mergeResolvedModelSteps(
			withCachedStandard,
			selectProviderModels(this.#cachedDiscoverableModels, providerFilter),
		);
	}

	/** The `#baseModels` stage: cached base models plus runtime discoveries. */
	#composeBaseModels(providerFilter?: ReadonlySet<string>): Model<Api>[] {
		return runToCompletion(this.#baseModelSteps(providerFilter));
	}

	*#baseModelSteps(providerFilter?: ReadonlySet<string>): Generator<void, Model<Api>[], undefined> {
		let resolvedDefaults = yield* this.#cachedBaseModelSteps(providerFilter);
		if (this.#runtimeAuthoritativeProviders.size > 0) {
			yield;
			resolvedDefaults = dropProviderModels(
				resolvedDefaults,
				this.#dropsUnlistedChatRows(this.#runtimeAuthoritativeProviders),
				{ kind: "chat" },
			);
		}
		return yield* this.#mergeResolvedModelSteps(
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
	*#discoveryReferenceModelSteps(providerFilter: ReadonlySet<string>): Generator<void, Model<Api>[], undefined> {
		const cachedBaseModels = yield* this.#cachedBaseModelSteps(providerFilter);
		const withConfigModels = yield* this.#mergeCustomModelSteps(
			cachedBaseModels,
			selectProviderModels(this.#customModelOverlays, providerFilter),
		);
		return yield* this.#mergeCustomModelSteps(
			withConfigModels,
			selectProviderModels(this.#runtimeModelOverlays, providerFilter),
		);
	}

	/** Applies custom overlays and every override projection to a `#baseModels` stage. */
	#projectBaseModels(baseModels: Model<Api>[], providerFilter?: ReadonlySet<string>): Model<Api>[] {
		return runToCompletion(this.#projectBaseModelSteps(baseModels, providerFilter));
	}

	*#projectBaseModelSteps(
		baseModels: Model<Api>[],
		providerFilter?: ReadonlySet<string>,
	): Generator<void, Model<Api>[], undefined> {
		const withConfigModels = yield* this.#mergeCustomModelSteps(
			baseModels,
			selectProviderModels(this.#customModelOverlays, providerFilter),
		);
		const combined = yield* this.#mergeCustomModelSteps(
			withConfigModels,
			selectProviderModels(this.#runtimeModelOverlays, providerFilter),
		);
		const collapsed = yield* collapseBuiltVariantsSteps(combined);
		yield;
		const withModelOverrides = this.#applyModelOverrides(collapsed, this.#modelOverrides);
		yield;
		const withProviderBedrock = this.#applyProviderBedrockOverrides(withModelOverrides);
		yield;
		const withRuntimeOverrides = this.#applyRuntimeProviderOverrides(withProviderBedrock);
		yield;
		return this.#applyDiscoveryPolicies(withRuntimeOverrides);
	}

	#composeStaticModels(providerFilter?: ReadonlySet<string>): Model<Api>[] {
		// A modifier is a whole-catalog transform. Build and project the full catalog
		// before narrowing a lazy lookup, matching getAll() followed by filtering.
		const projectFullCatalog = providerFilter !== undefined && this.#runtimeModelModifiers.size > 0;
		const compositionFilter = projectFullCatalog ? undefined : providerFilter;
		const unprojected = this.#projectBaseModels(this.#composeBaseModels(compositionFilter), compositionFilter);
		const projected = this.#finalizeModels(this.#applyRuntimeModelModifiers(unprojected));
		const selected = projectFullCatalog ? projected.filter(model => providerFilter.has(model.provider)) : projected;
		return this.#internStaticModels(selected);
	}

	#ensureFullSnapshot(): Model<Api>[] {
		if (!this.#hasFullSnapshot) {
			this.#baseModels = this.#composeBaseModels();
			this.#unprojectedModels = this.#projectBaseModels(this.#baseModels);
			this.#models = this.#internStaticModels(
				this.#finalizeModels(this.#applyRuntimeModelModifiers(this.#unprojectedModels)),
			);
			this.#hasFullSnapshot = true;
			this.#snapshotCompositions++;
			this.#providerLookupSnapshots.clear();
		}
		return this.#models;
	}

	/**
	 * Load built-in models, applying provider-level overrides only; per-model
	 * overrides are applied later by #applyModelOverrides. One slice unit per
	 * model that a provider override rebuilds: an override on a large catalog
	 * rebuilds every model through the rule cascade.
	 */
	*#builtInModelSteps(
		overrides: Map<string, ProviderOverride>,
		providerFilter?: ReadonlySet<string>,
	): Generator<void, Model<Api>[], undefined> {
		const out: Model<Api>[] = [];
		for (const provider of getBundledProviders()) {
			if (providerFilter && !providerFilter.has(provider)) continue;
			let models = getBundledModels(provider as Parameters<typeof getBundledModels>[0]) as Model<Api>[];
			const providerOverride = overrides.get(provider);
			const listedOnly = listedOnlySeedIds(
				provider,
				this.#runtimeProviderOverrides.get(provider)?.baseUrl ?? providerOverride?.baseUrl,
				this.#endpointApis(provider, providerOverride),
			);
			if (listedOnly) models = models.filter(model => !listedOnly.has(model.id));
			if (!providerOverride) {
				out.push(...models);
				continue;
			}
			for (const m of models) {
				yield;
				const withTransportOverride = this.#applyProviderTransportOverride(toModelSpec(m), providerOverride);
				out.push(
					buildModel({
						...withTransportOverride,
						compat: mergeCompat(m.compatConfig, providerOverride.compat),
					} as ModelSpec<Api>),
				);
			}
		}
		return out;
	}

	/** Merge resolved models over a base, keeping a base model's limits where the replacement has none. */
	*#mergeResolvedModelSteps(
		baseModels: Model<Api>[],
		replacementModels: Model<Api>[],
	): Generator<void, Model<Api>[], undefined> {
		return yield* mergeByModelKeySteps(baseModels, replacementModels, (existing, replacementModel) => {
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
			return {
				...replacementModel,
				contextWindow,
				maxTokens,
				omitMaxOutputTokens,
				...(supportsTools !== undefined ? { supportsTools } : {}),
			};
		});
	}

	/** Merge custom models with built-in, replacing by provider+id match */
	*#mergeCustomModelSteps(
		builtInModels: Model<Api>[],
		customModels: CustomModelOverlay[],
	): Generator<void, Model<Api>[], undefined> {
		return yield* mergeByModelKeySteps(builtInModels, customModels, (existingModel, customModel) => {
			// Same-id custom definitions replace bundled transport behavior, so the
			// patch is applied with the `replace` transport policy.
			const model = existingModel
				? applyModelPatch(
						{
							...existingModel,
							id: customModel.id,
							provider: customModel.provider,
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
			const merged = override?.transport
				? this.#applyProviderTransportOverride(model, {
						baseUrl: override.baseUrl,
						transport: override.transport,
					})
				: model;
			// An overlay that authors no window keeps the bundled row's window, so it
			// keeps that row's policy tiers too; one that authors a window owns its own.
			const inheritedTiers =
				existingModel && customModel.contextWindow === undefined && customModel.maxContextWindow === undefined
					? this.#policyWindowTiers.get(existingModel)
					: undefined;
			if (inheritedTiers) this.#policyWindowTiers.set(merged, inheritedTiers);
			return merged;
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
	 * Whether `providerId` is one of the three built-ins the gateway rules cover
	 * (`GATEWAY_PROVIDER_IDS`), configured at an address that is not its vendor's, and taking its
	 * roster from that address's list. The list request must also go to that configured address:
	 * anthropic's Foundry mode sends it to `FOUNDRY_BASE_URL` instead, and that answer is not the
	 * gateway's list (`resolveAnthropicVendorBaseUrl`, `resolveOpenAIVendorBaseUrl`, which give the
	 * address a vendor's request goes to). For google, the list must also be the gateway's Chat
	 * Completions list (`#listsAsChatCompletions`): an address that serves Gemini's native list is a
	 * relay, not the gateway these rules are for. This is the whole scope of those rules: every
	 * other provider, and these three anywhere else, keep 7cdd7604's behaviour on every path.
	 */
	#atGateway(providerId: string): boolean {
		if (GATEWAY_PROVIDER_IDS[providerId] !== true || !this.#takesRosterFromEndpoint(providerId)) return false;
		const configured =
			this.#runtimeProviderOverrides.get(providerId)?.baseUrl ?? this.#providerOverrides.get(providerId)?.baseUrl;
		if (configured === undefined) return false;
		const requested = resolveAnthropicVendorBaseUrl(providerId, resolveOpenAIVendorBaseUrl(providerId, configured));
		return (
			endpointAddress(requested) === endpointAddress(configured) &&
			(providerId !== "google" || this.#listsAsChatCompletions(providerId))
		);
	}

	/**
	 * Every spelling of the ids models config declares for `providerId` at its configured endpoint:
	 * a declaration with no `baseUrl` of its own, or one whose `baseUrl` is that endpoint, under its
	 * own id and, for one under the provider's own prefix (`openai/…`), under the bare id discovery
	 * gives that listing (`bareListingId`). A gateway may list a model both ways, and discovery keeps
	 * one row for the two. A listed row under one of these spellings, by its id or the listed id it
	 * is sent as, is offered whatever the gateway rules say (`offeredGatewayRows`), as at 7cdd7604;
	 * a declaration of an id the endpoint does not list adds nothing.
	 */
	#declaredAtEndpoint(providerId: string): ReadonlySet<string> {
		const endpoint = this.#providerOverrides.get(providerId)?.baseUrl;
		const declared = new Set<string>();
		for (const overlay of this.#customModelOverlays) {
			if (overlay.provider !== providerId) continue;
			if (
				!overlay.baseUrl ||
				(endpoint !== undefined && endpointAddress(overlay.baseUrl) === endpointAddress(endpoint))
			) {
				declared.add(overlay.id);
				const bare = bareListingId(providerId, overlay.id);
				if (bare !== undefined) declared.add(bare);
			}
		}
		return declared;
	}

	/**
	 * Whether built-in Google lists its configured endpoint as a Chat Completions surface: that URL
	 * serves Chat Completions alone, as models config declares it: `openai-completions` for every
	 * model it sends there (one with no `baseUrl` of its own, or whose own `baseUrl` is that URL, as
	 * the fleet writes it), or for the provider when no model is sent there. Its discovery then reads
	 * the endpoint's OpenAI-shaped list (`#chatCompletionsList`), and that list is its whole roster.
	 * Google at Google's own endpoint, or with no such declaration, keeps its native list.
	 */
	#listsAsChatCompletions(providerId: string): boolean {
		if (providerId !== "google") return false;
		const override = this.#providerOverrides.get(providerId);
		if (
			override?.baseUrl === undefined ||
			override.transport === "pi-native" ||
			this.#runtimeProviderOverrides.get(providerId)?.baseUrl !== undefined
		) {
			return false;
		}
		const endpoint = endpointAddress(override.baseUrl);
		let declared = false;
		for (const model of this.#customModelOverlays) {
			if (model.provider !== providerId || endpointAddress(model.baseUrl) !== endpoint) continue;
			if (model.api !== "openai-completions") return false;
			declared = true;
		}
		// With no model sent there, the provider's own `api` scopes the URL (`baseUrlApis`).
		const apis = override.baseUrlApis;
		return declared || (apis?.length === 1 && apis[0] === "openai-completions");
	}

	/**
	 * Google's list at an endpoint that serves Chat Completions alone: the endpoint's OpenAI-shaped
	 * `{baseUrl}/models`, read as a models config entry of that protocol reads it
	 * (`discoverOpenAIModelsList`, with `baseUrl` taken as the complete root that Chat Completions
	 * requests use, `injectV1: false`), each row a Chat Completions row at `baseUrl`. A row the list
	 * gives another API (an embedding model, from its advertised output) is left out unless models
	 * config declares its id (`#declaredAtEndpoint`): models config declares that URL for Chat
	 * Completions alone, so nothing says it serves that API, and as a chat model the row would fail
	 * every turn. A declared row is the declaration's to describe, so it is kept as a Chat
	 * Completions row, as the declaration says. A listing under the provider's own prefix
	 * (`google/gemma-…`) is offered under its bare id and sent under the listed one; when the endpoint
	 * lists a model both ways, the bare listing stands. The gateway rules (`ownsGatewayListing`) then
	 * keep Google's own rows of it.
	 */
	async #chatCompletionsList(providerId: string, baseUrl: string, apiKey: string): Promise<ModelSpec<Api>[]> {
		const declared = this.#declaredAtEndpoint(providerId);
		const listed: Model<Api>[] = [];
		for (const model of await discoverOpenAIModelsList(
			{
				provider: providerId,
				api: "openai-completions",
				baseUrl,
				discovery: { type: "openai-models-list", injectV1: false },
			},
			{ fetch: this.#fetch, getBearerApiKeyResolver: async () => apiKey },
		)) {
			if (model.api === "openai-completions") listed.push(model);
			else if (declared.has(model.id) || declared.has(bareListingId(providerId, model.id) ?? model.id)) {
				listed.push({ ...model, api: "openai-completions", kind: undefined });
			}
		}
		const bareListed = new Set(listed.map(model => model.id));
		const rows: ModelSpec<Api>[] = [];
		for (const model of listed) {
			const bareId = bareListingId(providerId, model.id);
			if (bareId === undefined) {
				rows.push(toModelSpec(model));
				continue;
			}
			if (bareListed.has(bareId)) continue;
			rows.push({ ...toModelSpec(model), id: bareId, requestModelId: model.id });
		}
		return rows;
	}

	/**
	 * Credential-less cache namespace. Wrong for credential-scoped providers
	 * (`isCredentialScopedModelCacheProvider`), whose discovery writes hash the
	 * credential in; those load only through their model manager.
	 */
	#resolveStartupModelCacheProviderId(providerId: string): string {
		// An extension that lists the provider itself reads the row its runtime model manager writes.
		const runtimeCacheProviderId = this.#runtimeModelManagers.get(providerId)?.options.cacheProviderId;
		if (runtimeCacheProviderId) return runtimeCacheProviderId;
		const baseUrl =
			this.#runtimeProviderOverrides.get(providerId)?.baseUrl ??
			this.#providerOverrides.get(providerId)?.baseUrl ??
			(this.#hasFullSnapshot ? this.getProviderBaseUrl(providerId) : undefined);
		const namespace = resolveModelCacheProviderId(providerId, { baseUrl });
		return this.#takesRosterFromEndpoint(providerId)
			? this.#endpointRosterCacheProviderId(providerId, namespace)
			: namespace;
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

	/** Whether the provider points away from its vendor, regardless of who lists its models. */
	#atRedirectedEndpoint(providerId: string): boolean {
		if (ENDPOINT_ROSTER_PROVIDER_IDS[providerId] !== true) return false;
		const runtime = this.#runtimeProviderOverrides.get(providerId);
		const config = this.#providerOverrides.get(providerId);
		const baseUrl = runtime?.baseUrl ?? config?.baseUrl;
		// A pi-native gateway and a `discovery:` entry have their own roster rules.
		if (!baseUrl || (runtime?.transport ?? config?.transport) === "pi-native") return false;
		if (this.#discoverableProviders.some(discovery => discovery.provider === providerId)) return false;
		const origin = URL.parse(baseUrl)?.origin;
		const vendor = vendorOrigins(providerId);
		return origin !== undefined && vendor.size > 0 && !vendor.has(origin) && !declaresOwnAuthority(providerId);
	}

	/**
	 * Cache namespace of a provider that takes its roster from its endpoint. Its
	 * discovery is authoritative, so a fresh roster answers for the whole cache
	 * lifetime without a new request; the namespace therefore follows the
	 * endpoint, its configured key and the list it reads (Google's native list or
	 * the endpoint's Chat Completions list, `#listsAsChatCompletions`), and never
	 * answers for the vendor, for another endpoint or for the other list. `v2`: a
	 * stored list holds only what the endpoint listed, of every kind.
	 */
	#endpointRosterCacheProviderId(providerId: string, namespace: string): string {
		return this.#endpointScopedCacheProviderId(
			namespace,
			this.#listsAsChatCompletions(providerId) ? "endpoint-v2-chat-completions" : "endpoint-v2",
			this.#runtimeProviderOverrides.get(providerId)?.baseUrl ??
				this.#providerOverrides.get(providerId)?.baseUrl ??
				"",
			providerId,
		);
	}

	/**
	 * `<namespace>:<tag>:<scope hash>`: the cache namespace of the list one endpoint
	 * gives `providerId`'s configured key (a literal, env name or `!command`, never
	 * resolved, so startup can name it without running a command).
	 */
	#endpointScopedCacheProviderId(namespace: string, tag: string, baseUrl: string, providerId: string): string {
		const apiKey =
			this.#runtimeProviderApiKeys.get(providerId)?.keyConfig ??
			this.#providerOverrides.get(providerId)?.apiKey ??
			"";
		return `${namespace}:${tag}:${Bun.hash(`${apiKey}\u0000${baseUrl.trim().replace(/\/+$/, "")}`).toString(36)}`;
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
	 * Ids offered by a provider that takes its roster from its endpoint, of every kind: the ids its
	 * endpoint listed in the discovery pass or fresh cache that made it authoritative, plus every
	 * model an extension registers for it, plus every model models config declares for it.
	 *
	 * At a gateway (`#atGateway`) the list is the account of what the address serves, so it is read
	 * by the gateway's rules, also when an earlier build cached it under its own: a listed row that
	 * openai's names leave out (`GATEWAY_LISTED_ROW_RULES`), or that is not anthropic's own
	 * (`GATEWAY_OWNERSHIP_ON_READ`), is not offered unless models config declares it. A declared
	 * model sets that model's metadata when the gateway lists it, under either spelling the gateway
	 * uses for it, and adds nothing when the gateway does not list it. An exact selector still finds
	 * such a model (`find`). A declared model whose own `baseUrl` sends it to another address is not
	 * that gateway's to list, so it stays offered. Undefined while no answer stands, so the catalog
	 * is offered.
	 */
	#endpointRoster(providerId: string): ReadonlySet<string> | undefined {
		const listed = this.#runtimeAuthoritativeProviders.has(providerId)
			? this.#runtimeDiscoveredModels
			: this.#cachedAuthoritativeProviders.has(providerId)
				? this.#cachedStandardModelsByProvider.get(providerId)
				: undefined;
		if (!listed || !this.#takesRosterFromEndpoint(providerId)) return undefined;
		const ids = new Set<string>();
		if (!this.#atGateway(providerId)) {
			for (const rows of [listed, this.#customModelOverlays, this.#runtimeModelOverlays]) {
				for (const row of rows) if (row.provider === providerId) ids.add(row.id);
			}
			return ids;
		}
		const listedRowRule = GATEWAY_LISTED_ROW_RULES[providerId];
		const providerRows = listed.filter(row => row.provider === providerId);
		const namespacesByName =
			GATEWAY_OWNERSHIP_ON_READ[providerId] === true ? listedNamespacesByName(providerRows) : undefined;
		const declared = listedRowRule || namespacesByName ? this.#declaredAtEndpoint(providerId) : undefined;
		// Every spelling the gateway lists a kept row under: its id, and the listed id it is sent as.
		const listedSpellings = new Set<string>();
		for (const row of providerRows) {
			const wire = row.requestModelId ?? row.id;
			const kept =
				(!listedRowRule || listedRowRule(row)) &&
				(!namespacesByName || ownsGatewayListing(providerId, row, namespacesByName, false));
			if (!kept && !declared?.has(row.id) && !declared?.has(wire)) continue;
			ids.add(row.id);
			listedSpellings.add(row.id);
			listedSpellings.add(wire);
		}
		for (const row of this.#runtimeModelOverlays) if (row.provider === providerId) ids.add(row.id);
		const endpoint = this.#providerOverrides.get(providerId)?.baseUrl;
		for (const row of this.#customModelOverlays) {
			if (row.provider !== providerId) continue;
			const elsewhere =
				row.baseUrl !== undefined &&
				row.baseUrl.length > 0 &&
				endpoint !== undefined &&
				endpointAddress(row.baseUrl) !== endpointAddress(endpoint);
			const bare = bareListingId(providerId, row.id);
			if (elsewhere || listedSpellings.has(row.id) || (bare !== undefined && listedSpellings.has(bare))) {
				ids.add(row.id);
			}
		}
		return ids;
	}

	/**
	 * Keeps the rows of `kind` that are offered, dropping rows of any kind that
	 * an endpoint roster does not hold: the endpoint's list is the authority for
	 * every kind it serves. A row of an API that an override scoped to other APIs
	 * (`baseUrlApis`) leaves at its own root is not sent there, so that list does
	 * not decide it, except for Google listing as Chat Completions, whose list is
	 * its whole roster (`#listsAsChatCompletions`). Undefined when it would keep
	 * every row. Build it after the composition it filters, which loads the
	 * cached rosters it reads.
	 */
	#createAvailabilityFilter(kind: ModelKind | "all"): ((model: Model<Api>) => boolean) | undefined {
		let found: Map<string, { roster: ReadonlySet<string>; apis: readonly Api[] | undefined }> | undefined;
		for (const overrides of [this.#providerOverrides, this.#runtimeProviderOverrides]) {
			for (const providerId of overrides.keys()) {
				const roster = this.#endpointRoster(providerId);
				if (!roster) continue;
				const apis = this.#listsAsChatCompletions(providerId)
					? undefined
					: this.#endpointApis(providerId, this.#providerOverrides.get(providerId));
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

	/** Explicit discovery wins over extensions; inferred vendor discovery does not. */
	#activeConfiguredDiscoveries(): DiscoveryProviderConfig[] {
		return this.#discoverableProviders.filter(
			provider => !provider.vendorProtocol || !this.#runtimeModelManagers.has(provider.provider),
		);
	}

	/**
	 * Providers whose roster is their endpoint's list: built-in providers at
	 * another endpoint, and models.yml entries that name a vendor protocol and an
	 * address but no list (`vendorProtocol`).
	 */
	#endpointRosterProviders(): string[] {
		const providers = new Set([...this.#providerOverrides.keys(), ...this.#runtimeProviderOverrides.keys()]);
		const rosters = [...providers].filter(providerId => this.#takesRosterFromEndpoint(providerId));
		for (const discovery of this.#activeConfiguredDiscoveries()) {
			if (discovery.vendorProtocol) rosters.push(discovery.provider);
		}
		return rosters;
	}

	/**
	 * Ask every endpoint roster again one period after this online pass, so a
	 * running session follows its endpoints' lists and descriptions without a
	 * restart. Each online pass re-arms the timer; it never holds the process open.
	 */
	#scheduleEndpointRosterRefresh(): void {
		clearTimeout(this.#endpointRosterRefreshTimer);
		this.#endpointRosterRefreshTimer = undefined;
		if (this.#endpointRosterProviders().length === 0) return;
		this.#endpointRosterRefreshTimer = setTimeout(() => {
			this.#endpointRosterRefreshTimer = undefined;
			// Read when it fires: the configuration may have moved since.
			const providers = this.#endpointRosterProviders();
			if (providers.length > 0) {
				this.#startBackgroundRefresh(() => this.refreshDiscoverableProviders(providers, "online"));
			}
		}, ENDPOINT_ROSTER_CACHE_TTL_MS);
		this.#endpointRosterRefreshTimer.unref();
	}

	#resumeEndpointRosterRefresh(): void {
		if (this.#owner || !this.#onlineDiscoverySeen || this.#endpointRosterRefreshTimer) return;
		this.#scheduleEndpointRosterRefresh();
	}

	/**
	 * Call `listener` after each discovery pass lands in this catalog (on a
	 * mirror, after each owner's pass it applies), so a holder of a model can
	 * re-read its description. Returns the unsubscribe function.
	 */
	onDiscoveryLanded(listener: () => void): () => void {
		this.#discoveryLandedListeners.add(listener);
		return () => {
			this.#discoveryLandedListeners.delete(listener);
		};
	}

	#notifyDiscoveryLanded(): void {
		for (const listener of this.#discoveryLandedListeners) {
			try {
				listener();
			} catch (error) {
				logger.warn("model registry discovery listener failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	/**
	 * Reads one built-in provider's cached catalog slice. Each `yield` ends a
	 * unit for {@link #loadCachedStandardModelsInSlices}: a slice holds up to
	 * thousands of models, and each model's context-window policy resolves the
	 * rule cascade.
	 */
	*#cachedStandardProviderSteps(providerId: string): Generator<void, CachedStandardProviderSlice, undefined> {
		const cacheProviderId = this.#resolveStartupModelCacheProviderId(providerId);
		const cache = yield* readModelCacheSteps<Api>(cacheProviderId, 24 * 60 * 60 * 1000, Date.now, this.#cacheDbPath);
		const sharedCatalogProvider = MODELS_DEV_CATALOG_PROVIDER_ID_LOOKUP[providerId] === true;
		// A redirected endpoint's cache holds its authoritative roster over the
		// additive layer (`#collectBuiltInModelManagerOptions`).
		const additiveSharedCatalogProvider =
			!this.#takesRosterFromEndpoint(providerId) &&
			ADDITIVE_MODELS_DEV_CATALOG_PROVIDER_ID_LOOKUP[providerId] === true;
		if (!cache) {
			const descriptor = PROVIDER_DESCRIPTORS.find(candidate => candidate.providerId === providerId);
			const discoveryExpected =
				sharedCatalogProvider ||
				(descriptor !== undefined &&
					(this.authStorage.keys.source(providerId) !== undefined ||
						descriptor.allowUnauthenticated === true ||
						this.#keylessProviders.has(providerId)));
			return {
				authoritativeFresh: false,
				discoveryState: discoveryExpected
					? { provider: providerId, status: "idle", optional: false, stale: false, source: "bundled", models: [] }
					: undefined,
			};
		}
		yield;
		// The model cache never persists request headers (#5780): restore
		// them from the bundled static catalog, and drop cached rows whose
		// headers cannot be rebuilt so the bundled fallback (which still
		// carries its headers) wins the startup merge instead of a cached
		// model with required transport headers missing.
		const omittedHeaderIds = new Set(cache.headerOmittedModelIds);
		const unrestorableHeaderIds = new Set(cache.unrestorableHeaderModelIds);
		const bundledModels =
			omittedHeaderIds.size > 0 || sharedCatalogProvider
				? (getBundledModels(providerId as Parameters<typeof getBundledModels>[0]) as Model<Api>[])
				: undefined;
		const listedOnly = listedOnlySeedIds(
			providerId,
			this.#descriptorBaseUrl(providerId),
			this.#endpointApis(providerId, this.#providerOverrides.get(providerId)),
		);
		const incompatibleSeeds = incompatibleSeedIds(providerId, listedOnly, cache.staticFingerprint);
		// Every shared-catalog manager layers the catalog additively
		// (`#collectBuiltInModelManagerOptions`), authoritative or not.
		const bundledFingerprint = bundledModels
			? yield* fingerprintStaticModelsSteps(bundledModels, {
					authoritative: sharedCatalogProvider && !additiveSharedCatalogProvider,
					additive: sharedCatalogProvider,
				})
			: undefined;
		// A matching cache may contain provider-endpoint overrides. Strip
		// same-id rows only across a bundled-catalog upgrade, where the
		// additive shared catalog must not replace the new bundled metadata.
		// The listing tag records where seeds were sent, not the bundled catalog.
		const cacheStaticFingerprint = withoutListedModelCacheTag(cache.staticFingerprint);
		const cacheMatchesBundledFingerprint =
			bundledFingerprint !== undefined &&
			(cacheStaticFingerprint === bundledFingerprint ||
				cacheStaticFingerprint.startsWith(`${bundledFingerprint}:drop:`));
		const additiveCacheStaticMismatch =
			additiveSharedCatalogProvider && bundledFingerprint !== undefined && !cacheMatchesBundledFingerprint;
		const bundledById = bundledModels
			? new Map(bundledModels.map(bundledModel => [bundledModel.id, bundledModel]))
			: undefined;
		const models: Model<Api>[] = [];
		for (const cachedModel of cache.models) {
			yield;
			if (incompatibleSeeds?.has(cachedModel.id)) continue;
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
		let withCompat = models;
		if (providerOverride) {
			withCompat = [];
			for (const model of models) {
				yield;
				const spec = this.#applyProviderTransportOverride(toModelSpec(model), providerOverride);
				withCompat.push(buildModel({ ...spec, compat: mergeCompat(model.compatConfig, providerOverride.compat) }));
			}
		}
		const resolved = this.#applyProviderModelOverrides(providerId, withCompat);
		const cachedModels = yield* this.#hardcodedModelPolicySteps(resolved);
		let discoveryState: ProviderDiscoveryState | undefined;
		if (sharedCatalogProvider) {
			yield;
			let cachedSnapshotMatchesBundled = false;
			if (bundledModels !== undefined) {
				const cachedSnapshotFingerprint = yield* fingerprintStaticModelsSteps(cache.models);
				cachedSnapshotMatchesBundled =
					cachedSnapshotFingerprint === (yield* fingerprintStaticModelsSteps(bundledModels));
			}
			const cacheContributed = additiveSharedCatalogProvider
				? cachedModels.some(model => bundledById?.has(model.id) !== true)
				: !(cacheMatchesBundledFingerprint && cachedSnapshotMatchesBundled);
			// A redirected endpoint's list goes stale after its own, shorter period.
			const fresh = this.#takesRosterFromEndpoint(providerId)
				? Date.now() - cache.updatedAt <= ENDPOINT_ROSTER_CACHE_TTL_MS
				: cache.fresh;
			const stale = !fresh || !cache.authoritative;
			discoveryState = {
				provider: providerId,
				status: cacheContributed ? "cached" : stale ? "unavailable" : "idle",
				optional: false,
				stale,
				...(cacheContributed ? { fetchedAt: cache.updatedAt } : {}),
				source: cacheContributed ? "cache" : "bundled",
				models: cachedModels.map(model => model.id),
			};
		}
		return {
			models: cachedModels,
			// A redirected endpoint's last listed roster stands, however old, until the
			// endpoint answers again (`ModelResolutionResult.retainedRoster`): it counts
			// as fresh here.
			authoritativeFresh: this.#takesRosterFromEndpoint(providerId)
				? cache.payloadAuthoritative
				: cache.fresh && cache.authoritative,
			discoveryState,
		};
	}

	#commitCachedStandardProvider(providerId: string, slice: CachedStandardProviderSlice): void {
		if (slice.discoveryState) this.#providerDiscoveryStates.set(providerId, slice.discoveryState);
		if (!slice.models) return;
		this.#cachedStandardModelsByProvider.set(providerId, slice.models);
		if (
			slice.authoritativeFresh &&
			(providersWithAuthoritativeProjectCatalog(slice.models).has(providerId) ||
				AUTHORITATIVE_RUNTIME_CATALOG_PROVIDERS.has(providerId) ||
				this.#takesRosterFromEndpoint(providerId))
		) {
			this.#cachedAuthoritativeProviders.add(providerId);
		}
	}

	/**
	 * Materialize only the cached provider slices needed by this composition.
	 * A full snapshot (`providerFilter` omitted) drains every pending provider in
	 * descriptor order; provider-scoped lookups leave unrelated JSON rows
	 * unparsed until their own first read.
	 */
	#getCachedStandardModels(providerFilter?: ReadonlySet<string>): Model<Api>[] {
		const providerIds = STARTUP_MODEL_CACHE_PROVIDER_IDS.filter(
			providerId =>
				this.#pendingStandardCacheProviders.has(providerId) &&
				(providerFilter === undefined || providerFilter.has(providerId)),
		);
		if (providerIds.length > 0) {
			for (const providerId of providerIds) this.#pendingStandardCacheProviders.delete(providerId);
			logger.time("modelRegistry:loadCachedStandardModels", () => {
				using _cacheConnection = retainModelCacheConnection(this.#cacheDbPath);
				for (const providerId of providerIds) {
					this.#commitCachedStandardProvider(
						providerId,
						runToCompletion(this.#cachedStandardProviderSteps(providerId)),
					);
				}
			});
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
	 * Loads the pending cached slices among `providerFilter` in slices, so a
	 * discovery pass that composes them never reads them all in one step. A
	 * slice that a synchronous lookup loaded meanwhile, or one read before a
	 * reload reset the composition, is not recorded.
	 */
	#loadCachedStandardModelsInSlices(providerFilter: ReadonlySet<string>): Promise<void> {
		return logger.time("modelRegistry:loadCachedStandardModels", async () => {
			using _cacheConnection = retainModelCacheConnection(this.#cacheDbPath);
			for (const providerId of STARTUP_MODEL_CACHE_PROVIDER_IDS) {
				if (!providerFilter.has(providerId) || !this.#pendingStandardCacheProviders.has(providerId)) continue;
				const epoch = this.#compositionEpoch;
				const slice = await runInSlices(this.#cachedStandardProviderSteps(providerId));
				if (epoch !== this.#compositionEpoch || !this.#pendingStandardCacheProviders.delete(providerId)) continue;
				this.#commitCachedStandardProvider(providerId, slice);
			}
		});
	}

	#canRestoreConfiguredDiscoveryHeaders(providerId: string): boolean {
		const override = this.#providerOverrides.get(providerId);
		return override?.authHeader === true && override.apiKey !== undefined;
	}

	#loadCachedDiscoverableModels(): Model<Api>[] {
		const cachedModels: Model<Api>[] = [];
		using _cacheConnection = retainModelCacheConnection(this.#cacheDbPath);
		for (const providerConfig of this.#activeConfiguredDiscoveries()) {
			const cacheProviderId = this.#configuredDiscoveryCacheProviderId(providerConfig);
			const cache = readModelCache<Api>(cacheProviderId, 24 * 60 * 60 * 1000, Date.now, this.#cacheDbPath);
			if (!cache) {
				this.#providerDiscoveryStates.set(providerConfig.provider, {
					provider: providerConfig.provider,
					status: "idle",
					optional: providerConfig.optional ?? false,
					stale: false,
					models: [],
				});
				continue;
			}
			const configStale = this.#isDiscoveryCacheOlderThanModelsConfig(cache.updatedAt);
			// Cached rows never persist headers (#5780). A configured authHeader
			// is re-derived asynchronously at the request boundary, so its rows are
			// safe to retain without baking a credential snapshot into the cache.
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
			this.#providerDiscoveryStates.set(providerConfig.provider, {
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
		return runToCompletion(this.#providerCompatSteps(compat, models));
	}

	*#providerCompatSteps(
		compat: ModelSpec<Api>["compat"] | undefined,
		models: Model<Api>[],
	): Generator<void, Model<Api>[], undefined> {
		if (!compat) return models;
		const out: Model<Api>[] = [];
		for (const model of models) {
			yield;
			out.push(buildModel({ ...model, compat: mergeCompat(model.compatConfig, compat) } as ModelSpec<Api>));
		}
		return out;
	}

	#normalizeDiscoverableModels(providerConfig: DiscoveryProviderConfig, models: Model<Api>[]): Model<Api>[] {
		return runToCompletion(this.#normalizeDiscoverableModelSteps(providerConfig, models));
	}

	*#normalizeDiscoverableModelSteps(
		providerConfig: DiscoveryProviderConfig,
		models: Model<Api>[],
	): Generator<void, Model<Api>[], undefined> {
		let out = models;
		if (
			providerConfig.discovery.type === "ollama" ||
			providerConfig.discovery.type === "llama.cpp" ||
			providerConfig.discovery.type === "lm-studio"
		) {
			const withDecoderMetadata: Model<Api>[] = [];
			for (const model of out) {
				yield;
				withDecoderMetadata.push(
					buildModel({ ...model, imageInputDecoder: "stb", compat: model.compatConfig } as ModelSpec<Api>),
				);
			}
			out = withDecoderMetadata;
		}

		if (providerConfig.remoteCompaction) {
			const withRemoteCompaction: Model<Api>[] = [];
			for (const model of out) {
				yield;
				withRemoteCompaction.push(
					buildModel({
						...model,
						remoteCompaction: mergeProviderRemoteCompactionConfig(
							model.remoteCompaction,
							providerConfig.remoteCompaction,
						),
						compat: model.compatConfig,
					} as ModelSpec<Api>),
				);
			}
			out = withRemoteCompaction;
		}

		// User config plumbing, not catalog policy: an ollama provider configured
		// for Responses moves its completions-discovered rows onto that API.
		// KDL `api-routes` key on model ids and cannot see the provider config.
		if (providerConfig.provider !== "ollama" || providerConfig.api !== "openai-responses") {
			return out;
		}

		const contextLengthOverride = getOllamaContextLengthOverride();
		const onResponses: Model<Api>[] = [];
		for (const model of out) {
			yield;
			const normalized =
				model.api === "openai-completions"
					? buildModel({
							...model,
							api: "openai-responses" as const,
							compat: model.compatConfig,
						} as ModelSpec<Api>)
					: model;
			onResponses.push(
				contextLengthOverride === undefined
					? normalized
					: {
							...normalized,
							contextWindow: contextLengthOverride,
							maxTokens: Math.min(contextLengthOverride, DISCOVERY_DEFAULT_MAX_TOKENS),
						},
			);
		}
		return onResponses;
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
		if (loaded.status === "not-found") {
			this.#lastLoadedModelsConfig = undefined;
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
		let error: ConfigError | undefined;
		if (loaded.status === "ok") {
			value = loaded.value;
			this.#lastLoadedModelsConfig = value;
		} else if (this.#lastLoadedModelsConfig) {
			// A models config that stops loading mid-session (typically a
			// half-saved edit) keeps serving the last config that loaded, so its
			// providers, overrides and API keys survive until the file loads
			// again. The error is still reported through getError().
			value = this.#lastLoadedModelsConfig;
			error = loaded.error;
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
			const baseUrlApis = new Set<Api>();
			for (const modelDef of providerConfig.models ?? []) {
				if (modelDef.baseUrl) continue;
				const modelApi = modelDef.api ?? providerConfig.api;
				if (modelApi) baseUrlApis.add(modelApi);
			}
			if (providerConfig.api && (providerConfig.models?.length ?? 0) === 0) {
				baseUrlApis.add(providerConfig.api);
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
			if (discovery && (providerConfig.api || discovery.type === "proxy")) {
				const disableStrictCompat = providerConfig.disableStrictTools ? { disableStrictTools: true } : undefined;
				discoverableProviders.push({
					provider: providerName,
					// Proxy discovery derives per-model api from /v1/models's
					// supported_endpoint_types; the provider-level api is only a
					// fallback for entries that don't advertise one.
					api: (providerConfig.api ?? "openai-completions") as Api,
					baseUrl: providerConfig.baseUrl,
					headers: providerConfig.headers,
					compat: mergeCompat(providerConfig.compat, disableStrictCompat),
					remoteCompaction: providerConfig.remoteCompaction,
					discovery,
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

		return {
			models: this.#parseModels(value),
			overrides,
			modelOverrides: allModelOverrides,
			keylessProviders,
			discoverableProviders,
			configuredProviders,
			error,
			found: true,
		};
	}

	async #refreshRuntimeDiscoveries(
		strategy: ModelRefreshStrategy,
		providerFilter?: ReadonlySet<string>,
	): Promise<void> {
		try {
			await this.#runRuntimeDiscoveries(strategy, providerFilter);
		} finally {
			// Mirrors follow every discovery-layer change the pass made, including failure states.
			this.#scheduleMirrorFlush();
			if (strategy !== "offline") {
				this.#onlineDiscoverySeen = true;
				this.#scheduleEndpointRosterRefresh();
			}
		}
	}

	async #runRuntimeDiscoveries(strategy: ModelRefreshStrategy, providerFilter?: ReadonlySet<string>): Promise<void> {
		// One cache connection for the whole pass: every provider manager reads
		// (and may write) its row, which would otherwise reopen the database each time.
		using _cacheConnection = retainModelCacheConnection(this.#cacheDbPath);
		const disabledProviders = getDisabledProviderIdsFromSettings(this.#settings);
		const selectedDiscoverableProviders = this.#activeConfiguredDiscoveries().filter(
			provider =>
				(!providerFilter || providerFilter.has(provider.provider)) && !disabledProviders.has(provider.provider),
		);
		const configuredDiscoveriesPromise =
			selectedDiscoverableProviders.length === 0
				? Promise.resolve<Array<ConfiguredModelDiscoveryResult & { provider: DiscoveryProviderConfig }>>([])
				: Promise.all(
						selectedDiscoverableProviders.map(async provider => ({
							provider,
							...(await this.#discoverProviderModelsCoalesced(provider, strategy)),
						})),
					);
		const generations = new Map(this.#endpointGenerations);
		const [configuredDiscoveryResults, landedBuiltInDiscovery] = await Promise.all([
			configuredDiscoveriesPromise,
			this.#discoverBuiltInProviderModels(strategy, providerFilter, generations),
		]);
		// Before merges ran in slices, a pass committed in the step in which its
		// fetches resolved, so passes committed in the order their fetches resolved.
		// The commit chain keeps that order: a pass that finishes its merge early
		// waits for every pass whose fetches resolved before its own to commit or stop.
		const earlierCommits = this.#commitChain;
		const { promise: ownCommit, resolve: releaseCommit } = Promise.withResolvers<void>();
		this.#commitChain = earlierCommits.then(() => ownCommit);
		try {
			this.#captureCatalogMetrics(
				this.#withoutSupersededProviders(landedBuiltInDiscovery, generations).models,
				providerFilter === undefined,
			);
			// The merge runs in slices so the pass never holds the event loop. A static
			// reload, a provider registration or an earlier pass's commit between the
			// merge and the commit changes what the merge read, so the pass merges
			// again. After MAX_SLICED_DISCOVERY_MERGES merges that each saw such a
			// change, the last merge runs in one synchronous step, as every merge did
			// before slicing: the loop always ends, and the commit always matches the
			// current configuration. Only a configuration that changes during every
			// one of those merges pays that one blocking step.
			for (let mergeCount = 1; ; mergeCount++) {
				const epoch = this.#compositionEpoch;
				// A registration may have moved a provider to another endpoint or key
				// since the pass began (`#registerProvider`), also during an earlier
				// merge: its answer is its old endpoint's and lands nothing.
				const builtInDiscovery = this.#withoutSupersededProviders(landedBuiltInDiscovery, generations);
				const currentDiscoverableProviders = new Set(this.#activeConfiguredDiscoveries());
				const currentConfiguredDiscoveryResults = configuredDiscoveryResults.filter(result =>
					currentDiscoverableProviders.has(result.provider),
				);
				const configuredDiscovered = currentConfiguredDiscoveryResults.flatMap(result => result.models);
				const replacedConfiguredProviders = currentConfiguredDiscoveryResults.flatMap(result =>
					result.replaceRuntimeModels ? [result.provider.provider] : [],
				);
				const discovered = [...configuredDiscovered, ...builtInDiscovery.models];
				if (
					discovered.length === 0 &&
					builtInDiscovery.authoritativeProviders.size === 0 &&
					builtInDiscovery.replaceRuntimeProviders.size === 0 &&
					replacedConfiguredProviders.length === 0
				) {
					return;
				}
				const touchedProviders = new Set(discovered.map(model => model.provider));
				for (const provider of replacedConfiguredProviders) touchedProviders.add(provider);
				for (const provider of builtInDiscovery.replaceRuntimeProviders) touchedProviders.add(provider);
				for (const provider of builtInDiscovery.authoritativeProviders) touchedProviders.add(provider);
				const sliced = mergeCount <= MAX_SLICED_DISCOVERY_MERGES;
				if (sliced) {
					await this.#loadCachedStandardModelsInSlices(touchedProviders);
					if (epoch !== this.#compositionEpoch) continue;
				}
				const referenceSteps = this.#discoveryReferenceModelSteps(touchedProviders);
				const referenceModels = sliced ? await runInSlices(referenceSteps) : runToCompletion(referenceSteps);
				const merge = (model: Model<Api>) =>
					this.#mergeDiscoveredModelMemoized(
						model,
						resolveProviderModelReference(model.provider, model.id, referenceModels),
						this.#providerOverrides.get(model.provider),
					);
				const discoveredModels = sliced
					? await runInSlices(this.#hardcodedModelPolicySteps(await mapInSlices(discovered, merge)))
					: this.#applyHardcodedModelPolicies(discovered.map(merge));
				if (epoch !== this.#compositionEpoch) continue;
				await earlierCommits;
				if (epoch !== this.#compositionEpoch) continue;
				const snapshotChange = this.#commitRuntimeDiscoveries(
					builtInDiscovery,
					replacedConfiguredProviders,
					touchedProviders,
					discoveredModels,
				);
				if (snapshotChange) await this.#rebuildCommittedSnapshot(snapshotChange, sliced, generations);
				this.#notifyDiscoveryLanded();
				return;
			}
		} finally {
			releaseCommit();
		}
	}

	/**
	 * Records a discovery pass's merged models in one synchronous step after the pass's last slice.
	 * With a full snapshot composed, returns what rebuilding it takes: the pass rebuilds it while it
	 * holds the commit chain, and readers keep the previous snapshot until the rebuilt one replaces it.
	 */
	#commitRuntimeDiscoveries(
		builtInDiscovery: BuiltInDiscoveryResult,
		replacedConfiguredProviders: readonly string[],
		touchedProviders: ReadonlySet<string>,
		discoveredModels: Model<Api>[],
	): CommittedSnapshotChange | undefined {
		// A commit changes the cached and discovered slices that a concurrent
		// pass's sliced merge reads, so that pass must merge again.
		this.#compositionEpoch++;
		const authoritativeProviders = providersWithAuthoritativeProjectCatalog(discoveredModels);
		for (const provider of builtInDiscovery.authoritativeProviders) {
			authoritativeProviders.add(provider);
		}

		const replacedProviderSet = new Set(replacedConfiguredProviders);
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
			if (authoritativeProviders.has(provider)) {
				this.#runtimeAuthoritativeProviders.add(provider);
			} else {
				this.#runtimeAuthoritativeProviders.delete(provider);
			}
			this.#invalidateProviderModelCache(provider);
		}
		if (!this.#hasFullSnapshot) return undefined;
		return { replacedProviderSet, authoritativeProviders, discoveredModels };
	}

	/**
	 * Rebuilds the full snapshot after a commit, in slices on a sliced pass. A rebuild during whose
	 * slices the composition or the snapshot changed starts over from the current snapshot; after
	 * MAX_SLICED_DISCOVERY_MERGES of them the next runs in one synchronous step, so the loop ends.
	 * A snapshot composed from current state after the commit already holds the commit, and the
	 * change, applied to it again, would restore what a later change removed: the rebuild ends there.
	 */
	async #rebuildCommittedSnapshot(
		change: CommittedSnapshotChange,
		sliced: boolean,
		generations: ReadonlyMap<string, number>,
	): Promise<void> {
		const compositions = this.#snapshotCompositions;
		for (let attempt = 1; ; attempt++) {
			if (!this.#hasFullSnapshot || compositions !== this.#snapshotCompositions) return;
			const epoch = this.#compositionEpoch;
			const baseModels = this.#baseModels;
			const unprojectedModels = this.#unprojectedModels;
			const models = this.#models;
			// A registration can supersede a provider after the commit while this
			// rebuild yields. Never replay that provider's old delta on retry.
			const current = (provider: string) =>
				(this.#endpointGenerations.get(provider) ?? 0) === (generations.get(provider) ?? 0);
			const currentChange: CommittedSnapshotChange = {
				replacedProviderSet: new Set([...change.replacedProviderSet].filter(current)),
				authoritativeProviders: new Set([...change.authoritativeProviders].filter(current)),
				discoveredModels: change.discoveredModels.filter(model => current(model.provider)),
			};
			const steps = this.#committedSnapshotSteps(baseModels, currentChange);
			const inSlices = sliced && attempt <= MAX_SLICED_DISCOVERY_MERGES;
			const next = inSlices ? await runInSlices(steps) : runToCompletion(steps);
			if (
				inSlices &&
				(epoch !== this.#compositionEpoch ||
					baseModels !== this.#baseModels ||
					unprojectedModels !== this.#unprojectedModels ||
					models !== this.#models)
			) {
				continue;
			}
			this.#baseModels = next.baseModels;
			this.#unprojectedModels = next.unprojectedModels;
			this.#models = next.models;
			return;
		}
	}

	*#committedSnapshotSteps(
		base: Model<Api>[],
		change: CommittedSnapshotChange,
	): Generator<void, { baseModels: Model<Api>[]; unprojectedModels: Model<Api>[]; models: Model<Api>[] }, undefined> {
		let baseModels = base;
		if (change.replacedProviderSet.size > 0) {
			yield;
			const withoutReplaced = dropProviderModels(baseModels, change.replacedProviderSet);
			const replacements = yield* this.#baseModelSteps(change.replacedProviderSet);
			baseModels = yield* this.#mergeResolvedModelSteps(withoutReplaced, replacements);
		}
		if (change.authoritativeProviders.size > 0) {
			yield;
			baseModels = dropProviderModels(baseModels, this.#dropsUnlistedChatRows(change.authoritativeProviders), {
				kind: "chat",
			});
		}
		const nextBaseModels = yield* this.#mergeResolvedModelSteps(baseModels, change.discoveredModels);
		const unprojectedModels = yield* this.#projectBaseModelSteps(nextBaseModels);
		yield;
		const modified = this.#applyRuntimeModelModifiers(unprojectedModels);
		const models = yield* this.#finalizeModelSteps(modified);
		return { baseModels: nextBaseModels, unprojectedModels, models };
	}

	/**
	 * `discovery` without the providers whose endpoint or key changed since the
	 * pass read `generations`: their answers are their old endpoint's.
	 */
	#withoutSupersededProviders(
		discovery: BuiltInDiscoveryResult,
		generations: ReadonlyMap<string, number>,
	): BuiltInDiscoveryResult {
		const superseded = new Set<string>();
		for (const [provider, generation] of this.#endpointGenerations) {
			if (generation !== (generations.get(provider) ?? 0)) superseded.add(provider);
		}
		if (superseded.size === 0) return discovery;
		const current = (provider: string) => !superseded.has(provider);
		return {
			models: discovery.models.filter(model => current(model.provider)),
			authoritativeProviders: new Set([...discovery.authoritativeProviders].filter(current)),
			replaceRuntimeProviders: new Set([...discovery.replaceRuntimeProviders].filter(current)),
		};
	}

	#mergeDiscoveredModelMemoized(
		model: Model<Api>,
		reference: Model<Api> | undefined,
		override: ProviderOverride | undefined,
	): Model<Api> {
		const now = Date.now();
		const memo = this.#discoveredMergeMemo.get(model);
		if (memo && memo.reference === reference && memo.override === override && now < memo.validUntil) {
			return memo.merged;
		}
		const merged = mergeDiscoveredModel(model, reference, override);
		// Measured before the build: a card falling due mid-build expires the memo at once.
		const validUntil = nextBuildPriceChange(model.cost, now);
		this.#discoveredMergeMemo.set(model, { reference, override, merged, validUntil });
		return merged;
	}

	/**
	 * Share a configured provider's discovery request between concurrent full
	 * and provider-scoped refreshes using the same cache/network strategy.
	 */
	#discoverProviderModelsCoalesced(
		providerConfig: DiscoveryProviderConfig,
		strategy: ModelRefreshStrategy,
	): Promise<ConfiguredModelDiscoveryResult> {
		let providerInFlight = this.#configuredDiscoveryInFlight.get(providerConfig);
		const inFlight = providerInFlight?.get(strategy);
		if (inFlight) return inFlight;

		providerInFlight ??= new Map();
		const discovery = this.#discoverProviderModels(providerConfig, strategy).finally(() => {
			if (providerInFlight.get(strategy) === discovery) {
				providerInFlight.delete(strategy);
				if (providerInFlight.size === 0) {
					this.#configuredDiscoveryInFlight.delete(providerConfig);
				}
			}
		});
		providerInFlight.set(strategy, discovery);
		this.#configuredDiscoveryInFlight.set(providerConfig, providerInFlight);
		return discovery;
	}

	/**
	 * Namespace suffix for the `discovery.advertisedReasoning` opt-out. Rows built
	 * under one mode must never satisfy the other's cache read: under the
	 * `offline` strategy nothing else refetches them.
	 */
	advertisedReasoningCacheSuffix(providerConfig: DiscoveryProviderConfig): string {
		return providerConfig.discovery.advertisedReasoning === false ? "advertised-off-context-v6" : "context-v6";
	}

	#configuredDiscoveryCacheProviderId(providerConfig: DiscoveryProviderConfig): string {
		if (providerConfig.discovery.type === "ollama") {
			return resolveOllamaModelCacheProviderId(providerConfig.provider, providerConfig.baseUrl);
		}
		if (providerConfig.discovery.type === "openai-models-list") {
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
			// `injectV1: false` additionally splits off its own namespace: rows
			// cached from the `/v1`-injected URL can hold a different (smaller)
			// model set and must never satisfy a bare provider's cache read.
			const namespace =
				providerConfig.discovery.injectV1 === false
					? `${providerConfig.provider}:openai-models-list-bare-${this.advertisedReasoningCacheSuffix(providerConfig)}`
					: `${providerConfig.provider}:openai-models-list-${this.advertisedReasoningCacheSuffix(providerConfig)}`;
			// A vendor-protocol entry's list is one endpoint's answer, in its protocol's
			// shape, to its configured key: another of any of these never reads it.
			return providerConfig.vendorProtocol
				? this.#endpointScopedCacheProviderId(
						namespace,
						`vendor-${providerConfig.vendorProtocol}-v1`,
						providerConfig.baseUrl ?? "",
						providerConfig.provider,
					)
				: namespace;
		}
		if (providerConfig.discovery.type === "proxy") {
			// proxy-v2 invalidates rows cached before a proxy row's advertised
			// reasoning ladder was read; warm v1 rows (stored under the bare
			// provider id) pinned gateway ids at `reasoning: false`. The opt-out
			// gets its own namespace for the same reason it does above: under the
			// `offline` strategy nothing else would refetch the other mode's rows.
			return `${providerConfig.provider}:proxy-v2-${this.advertisedReasoningCacheSuffix(providerConfig)}`;
		}
		if (providerConfig.discovery.type === "litellm") {
			// rich-v7 invalidates incomplete /v2/model/info rosters cached before
			// pagination. rich-v6 moved decisions-mode groups to the Decisions
			// runner; rich-v5 filtered known non-conversational modes. Bump this
			// namespace alongside the catalog package's `litellm:rich-vN` when
			// discovery behavior changes.
			return `${providerConfig.provider}:litellm-rich-v7`;
		}
		return providerConfig.provider;
	}

	#isDiscoveryCacheOlderThanModelsConfig(cacheUpdatedAt: number): boolean {
		const configMtime = this.#modelsConfigFile.getMtimeMs();
		return configMtime !== null && cacheUpdatedAt < Math.floor(configMtime);
	}

	async #discoverProviderModels(
		providerConfig: DiscoveryProviderConfig,
		strategy: ModelRefreshStrategy,
	): Promise<ConfiguredModelDiscoveryResult> {
		const cacheProviderId = this.#configuredDiscoveryCacheProviderId(providerConfig);
		// A vendor-protocol entry's list stands as long as a redirected built-in provider's does.
		const cacheTtlMs = providerConfig.vendorProtocol ? ENDPOINT_ROSTER_CACHE_TTL_MS : BUILT_IN_DISCOVERY_CACHE_TTL_MS;
		const cached = await runInSlices(
			readModelCacheSteps<Api>(cacheProviderId, cacheTtlMs, Date.now, this.#cacheDbPath),
		);
		const cacheOlderThanConfig = cached !== null && this.#isDiscoveryCacheOlderThanModelsConfig(cached.updatedAt);
		const bypassFreshCache = providerConfig.discovery.type === "llama.cpp" && strategy === "online-if-uncached";
		const effectiveStrategy =
			strategy === "online-if-uncached" && (cacheOlderThanConfig || bypassFreshCache) ? "online" : strategy;
		const willFetch =
			effectiveStrategy === "online" || (effectiveStrategy === "online-if-uncached" && cached === null);
		const requiresAuth = !this.#keylessProviders.has(providerConfig.provider);
		if (requiresAuth && willFetch) {
			const apiKey = await this.#peekApiKeyForProvider(providerConfig.provider);
			if (!isAuthenticated(apiKey)) {
				this.#providerDiscoveryStates.set(providerConfig.provider, {
					provider: providerConfig.provider,
					status: "unauthenticated",
					optional: providerConfig.optional ?? false,
					stale: cached !== null,
					fetchedAt: cached?.updatedAt,
					models: cached?.models.map(model => model.id) ?? [],
				});
				this.#lastDiscoveryWarnings.delete(providerConfig.provider);
				return {
					models: cached
						? await runInSlices(this.#normalizeDiscoverableModelSteps(providerConfig, cached.models))
						: [],
					replaceRuntimeModels: false,
				};
			}
		}

		const providerId = providerConfig.provider;
		let discoveryError: string | undefined;
		let discoveryAuthRejected = false;
		const fetchDynamicModels = async (): Promise<readonly ModelSpec<Api>[] | null> => {
			try {
				const resolvedHeaders = await resolveConfigHeaders(providerConfig.headers);
				const requestConfig = { ...providerConfig, headers: resolvedHeaders };
				// The cache keeps the endpoint's own rows; user overrides apply to what is served.
				const models = await discoverModelsByProviderType(requestConfig, this.#discoveryContext());
				this.#lastDiscoveryWarnings.delete(providerId);
				return models.map(toModelSpec);
			} catch (error) {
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
			cacheTtlMs,
			fetchDynamicModels,
		});
		const result = await manager.refresh(effectiveStrategy);
		const status = discoveryError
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
		this.#providerDiscoveryStates.set(providerId, {
			provider: providerId,
			status,
			optional: providerConfig.optional ?? false,
			stale: result.stale || status === "cached" || ((cacheOlderThanConfig || bypassFreshCache) && status !== "ok"),
			fetchedAt: discoveryError ? cached?.updatedAt : Date.now(),
			models: result.models.map(model => model.id),
			error: discoveryError,
		});
		if (discoveryError) {
			this.#warnProviderDiscoveryFailure(providerConfig, discoveryError);
		}
		const withCompat = await runInSlices(this.#providerCompatSteps(providerConfig.compat, result.models));
		const normalized = await runInSlices(this.#normalizeDiscoverableModelSteps(providerConfig, withCompat));
		return {
			models: this.#applyProviderModelOverrides(providerId, normalized),
			replaceRuntimeModels: result.source === "provider",
		};
	}

	#discoveryContext(): DiscoveryContext {
		return {
			fetch: this.#fetch,
			getBearerApiKeyResolver: async provider => {
				const apiKey = await this.getApiKeyForProvider(provider);
				if (!isDiscoveryBearerApiKey(apiKey)) {
					return undefined;
				}
				return this.resolver(provider);
			},
		};
	}

	#nonResolvingDiscoveryContext(): DiscoveryContext {
		return {
			fetch: this.#fetch,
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
		generations: ReadonlyMap<string, number>,
	): Promise<BuiltInDiscoveryResult> {
		// Skip providers already handled by configured discovery (e.g. user-configured ollama with discovery.type)
		const configuredDiscoveryProviders = new Set(this.#activeConfiguredDiscoveries().map(p => p.provider));
		const managerOptions = await this.#collectBuiltInModelManagerOptions(
			strategy,
			providerFilter,
			configuredDiscoveryProviders,
		);
		if (managerOptions.length === 0) {
			return { models: [], authoritativeProviders: new Set(), replaceRuntimeProviders: new Set() };
		}
		const writesBefore = getModelCacheWriteStats();
		const discoveries = await Promise.all(
			managerOptions.map(options =>
				this.#discoverWithModelManager(options, strategy, generations.get(options.providerId) ?? 0),
			),
		);
		const writesAfter = getModelCacheWriteStats();
		const rewrittenRows = writesAfter.payloadWrites - writesBefore.payloadWrites;
		if (rewrittenRows > MODEL_CACHE_REWRITE_LOG_THRESHOLD) {
			// Unchanged snapshots only advance a small freshness row; a burst of
			// full payload rewrites means catalogs really changed (or a cache
			// policy switch replaced them) and is worth seeing in debug logs.
			logger.debug("model refresh rewrote many model cache rows", {
				rows: rewrittenRows,
				bytes: writesAfter.payloadBytes - writesBefore.payloadBytes,
				providers: writesAfter.recentPayloadProviders.slice(-rewrittenRows),
				strategy,
			});
		}
		const authoritativeProviders = new Set<string>();
		const replaceRuntimeProviders = new Set<string>();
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
			// Mirror shouldFetchRemoteSources: built-in managers use the catalog's
			// default TTL, so only refresh when the manager will actually fetch.
			const cache = await runInSlices(
				readModelCacheSteps<Api>(cacheProviderId, BUILT_IN_DISCOVERY_CACHE_TTL_MS, Date.now, this.#cacheDbPath),
			);
			const cacheAgeMs = cache ? Date.now() - cache.updatedAt : Number.POSITIVE_INFINITY;
			if (cache?.fresh && (cache.authoritative || cacheAgeMs < BUILT_IN_DISCOVERY_NON_AUTHORITATIVE_RETRY_MS)) {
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

	/**
	 * Resolve the GCP project id for Gemini CLI quota discovery from the stored
	 * OAuth credential matched to the token in use. Used only as a fallback for
	 * the discovery fast path, where `peekApiKey` returns the bare access token
	 * (stripping the structured identity); matching strictly by `access` avoids
	 * attaching an unrelated account's project. Workspace/Standard accounts
	 * require the id because project-less `loadCodeAssist` cannot resolve one.
	 */
	#resolveGeminiCliDiscoveryProjectId(oauthToken: string): string | undefined {
		const credentials = getOAuthCredentialsForProvider(this.authStorage, "google-gemini-cli");
		const projectId = credentials.find(credential => credential.access === oauthToken)?.projectId?.trim();
		return projectId ? projectId : undefined;
	}

	async #collectBuiltInModelManagerOptions(
		strategy: ModelRefreshStrategy,
		providerFilter: ReadonlySet<string> | undefined,
		configuredDiscoveryProviders: ReadonlySet<string>,
	): Promise<ModelManagerOptions<Api>[]> {
		const specialProviderDescriptors: Array<{
			providerId: string;
			resolveKey: (value: string | undefined) => string | undefined;
			createOptions: (key: string, raw: string | undefined) => ModelManagerOptions<Api>;
		}> = [
			{
				providerId: "google-antigravity",
				resolveKey: extractGoogleOAuthToken,
				createOptions: oauthToken =>
					googleAntigravityModelManagerOptions({
						resolveAccounts: async () => {
							const accounts = await resolveOAuthDiscoveryAccounts(
								this.authStorage,
								"google-antigravity",
								oauthToken,
							);
							return (
								accounts?.map(account => ({
									accessToken: account.accessToken,
									accountKey: oauthAccountKey(account),
									projectId: account.projectId,
								})) ?? null
							);
						},
						endpoint: this.#descriptorBaseUrl("google-antigravity"),
						fetch: this.#fetch,
					}),
			},
			{
				providerId: "google-gemini-cli",
				resolveKey: extractGoogleOAuthToken,
				createOptions: (oauthToken, raw) =>
					googleGeminiCliModelManagerOptions({
						oauthToken,
						projectId: extractGoogleOAuthProjectId(raw) ?? this.#resolveGeminiCliDiscoveryProjectId(oauthToken),
						endpoint: this.#descriptorBaseUrl("google-gemini-cli"),
						fetch: this.#fetch,
					}),
			},
			{
				providerId: "openai-codex",
				resolveKey: value => value,
				createOptions: accessToken => {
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
					if (officialCredential || isOfficialCodexApiUrl(configuredBaseUrl)) {
						return openaiCodexModelManagerOptions({
							baseUrl: officialCredential ? undefined : configuredBaseUrl,
							resolveAccounts: () =>
								resolveOAuthDiscoveryAccounts(this.authStorage, "openai-codex", accessToken),
							fetch: this.#fetch,
						});
					}
					return openaiCodexModelManagerOptions({
						baseUrl: configuredBaseUrl,
						resolveAccounts: async () => [{ accessToken }],
						fetch: this.#fetch,
					});
				},
			},
		];
		const disabledProviders = getDisabledProviderIdsFromSettings(this.#settings);
		const standardProviderDescriptors = PROVIDER_DESCRIPTORS.filter(descriptor => {
			if (disabledProviders.has(descriptor.providerId)) return false;
			if (configuredDiscoveryProviders.has(descriptor.providerId)) return false;
			if (this.#runtimeModelManagers.has(descriptor.providerId)) return false;
			return providerFilter ? providerFilter.has(descriptor.providerId) : true;
		});
		const enabledSpecialProviderDescriptors = specialProviderDescriptors.filter(descriptor => {
			if (disabledProviders.has(descriptor.providerId)) return false;
			if (configuredDiscoveryProviders.has(descriptor.providerId)) return false;
			return providerFilter ? providerFilter.has(descriptor.providerId) : true;
		});
		const standardProviderKeys = await Promise.all(
			standardProviderDescriptors.map(async descriptor => {
				while (sliceExpired()) await nextSlice();
				const cacheProviderId = isCredentialScopedModelCacheProvider(descriptor.providerId)
					? undefined
					: this.#resolveStartupModelCacheProviderId(descriptor.providerId);
				// A redirected endpoint's discovery is authoritative: its manager must be built to prune.
				return this.#resolveBuiltInDiscoveryApiKey(
					descriptor.providerId,
					strategy,
					cacheProviderId,
					descriptor.dynamicModelsAuthoritative === true || this.#takesRosterFromEndpoint(descriptor.providerId),
				);
			}),
		);
		const specialKeys = await Promise.all(
			enabledSpecialProviderDescriptors.map(async descriptor => {
				while (sliceExpired()) await nextSlice();
				return this.#resolveBuiltInDiscoveryApiKey(
					descriptor.providerId,
					strategy,
					descriptor.providerId,
					AUTHORITATIVE_RUNTIME_CATALOG_PROVIDERS.has(descriptor.providerId),
				);
			}),
		);
		const options: ModelManagerOptions<Api>[] = [];
		for (let i = 0; i < standardProviderDescriptors.length; i++) {
			// Some descriptors build seed catalogs here, through the rule cascade.
			while (sliceExpired()) await nextSlice();
			const descriptor = standardProviderDescriptors[i];
			const apiKey = standardProviderKeys[i];
			const hasExplicitVllmConfig =
				descriptor.providerId === "vllm" &&
				(this.#runtimeProviderOverrides.has(descriptor.providerId) ||
					this.#providerOverrides.has(descriptor.providerId) ||
					this.#keylessProviders.has(descriptor.providerId));
			const supportsSharedCatalog = MODELS_DEV_CATALOG_PROVIDER_ID_LOOKUP[descriptor.providerId] === true;
			const canUseSharedCatalogWithoutAuth = supportsSharedCatalog && !descriptor.dynamicModelsAuthoritative;
			if (
				isAuthenticated(apiKey) ||
				descriptor.allowUnauthenticated ||
				hasExplicitVllmConfig ||
				canUseSharedCatalogWithoutAuth
			) {
				// Residency belongs to the token selected for discovery, not another
				// stored account that happens to appear first in the pool.
				const identity = getOAuthCredentialsForProvider(this.authStorage, descriptor.providerId).find(
					credential => credential.access === apiKey,
				);
				const providerBaseUrl = this.#descriptorBaseUrl(descriptor.providerId);
				const redirected = this.#takesRosterFromEndpoint(descriptor.providerId);
				const discoveryConfig = {
					apiKey: isDiscoveryBearerApiKey(apiKey) ? apiKey : undefined,
					baseUrl: providerBaseUrl,
					baseUrlApis: this.#endpointApis(
						descriptor.providerId,
						this.#providerOverrides.get(descriptor.providerId),
					),
					fetch: this.#fetch,
					region: identity?.region,
					inferenceRegion: identity?.inferenceRegion,
					orgId: identity?.orgId,
					redirected,
				};
				const preparedConfig =
					getProviderDefinition(descriptor.providerId)?.prepareModelDiscovery?.(discoveryConfig) ??
					discoveryConfig;
				let managerOptions = descriptor.createModelManagerOptions(preparedConfig);
				// Google at a gateway that serves Chat Completions alone reads that gateway's
				// OpenAI-shaped list instead of Gemini's native one (`#listsAsChatCompletions`).
				const gateway = this.#atGateway(descriptor.providerId);
				const chatCompletionsList =
					gateway && providerBaseUrl !== undefined && this.#listsAsChatCompletions(descriptor.providerId);
				if (chatCompletionsList) {
					const key = discoveryConfig.apiKey;
					const { fetchDynamicModels: _native, ...listless } = managerOptions;
					managerOptions =
						key === undefined
							? listless
							: {
									...listless,
									fetchDynamicModels: () =>
										this.#chatCompletionsList(descriptor.providerId, providerBaseUrl, key),
								};
				}
				const fetchVendorModels = managerOptions.fetchDynamicModels;
				// A built-in generated provider redirected away from its own catalog
				// endpoint (a vendor pointed at a proxy) caches under the endpoint-scoped
				// id the startup read names (`#resolveStartupModelCacheProviderId`),
				// whether its rows come from a dynamic fetch or only from the shared
				// catalog, and filters its discovered roster to the families it owns, so
				// a proxy's aggregate list cannot pollute the vendor namespace
				// (`offeredGatewayRows`). Only a manager that sets no cacheProviderId of
				// its own is rescoped here: a provider that pins its own namespace (an
				// aggregator, a local server) keeps its full roster and its own cache id.
				const isRedirectedBuiltIn =
					providerBaseUrl !== undefined &&
					managerOptions.cacheProviderId === undefined &&
					isGeneratedProvider(descriptor.providerId) &&
					!isProviderCatalogEndpointUrl(descriptor.providerId, providerBaseUrl);
				if (isRedirectedBuiltIn) {
					managerOptions = {
						...managerOptions,
						cacheProviderId: resolveModelCacheProviderId(descriptor.providerId, { baseUrl: providerBaseUrl }),
						...(fetchVendorModels && {
							fetchDynamicModels: async () => {
								const models = await fetchVendorModels();
								return (
									models &&
									offeredGatewayRows(
										descriptor.providerId,
										models,
										redirected,
										gateway,
										chatCompletionsList,
										gateway ? this.#declaredAtEndpoint(descriptor.providerId) : undefined,
									)
								);
							},
						}),
					};
				}
				const modelsDev = managerOptions.modelsDev
					? { ...managerOptions.modelsDev, additiveOnly: true }
					: modelsDevCatalogFallback(descriptor.providerId, this.#fetch);
				const withModelsDev = modelsDev ? { ...managerOptions, modelsDev } : managerOptions;
				// A redirected endpoint's model list is the roster: a successful fetch
				// prunes the bundled slice to what it listed, of every kind, in its own
				// namespace, and what it says about a listed model replaces the catalog's.
				// Every built-in manager that lists models records each row's description
				// there (`"described"`), so a field the endpoint omits keeps the catalog's
				// value, the shared catalog's included; the rows of any other manager
				// replace the catalog's outright.
				options.push(
					redirected
						? {
								...withModelsDev,
								cacheProviderId: this.#endpointRosterCacheProviderId(
									descriptor.providerId,
									withModelsDev.cacheProviderId ?? descriptor.providerId,
								),
								dynamicModelsAuthoritative:
									withModelsDev.dynamicModelsAuthoritative || withModelsDev.fetchDynamicModels !== undefined,
								dynamicInputAuthoritative:
									withModelsDev.dynamicInputAuthoritative === "described" ? "described" : true,
								dynamicReasoningAuthoritative:
									withModelsDev.dynamicReasoningAuthoritative === "described" ? "described" : true,
								retainedRowsAuthoritative: true,
								dynamicKindsAuthoritative: true,
								cacheTtlMs: ENDPOINT_ROSTER_CACHE_TTL_MS,
							}
						: withModelsDev,
				);
			}
		}

		for (let i = 0; i < enabledSpecialProviderDescriptors.length; i++) {
			while (sliceExpired()) await nextSlice();
			const descriptor = enabledSpecialProviderDescriptors[i];
			const key = descriptor.resolveKey(specialKeys[i]);
			if (!isAuthenticated(key)) {
				continue;
			}
			options.push(descriptor.createOptions(key, specialKeys[i]));
		}

		// Catalog-only providers have no endpoint manager. Give their bundled
		// slices the same shared remote layer without requiring credentials.
		const bundledProviderIds: Record<string, true> = Object.create(null);
		for (const providerId of getBundledProviders()) bundledProviderIds[providerId] = true;
		for (const providerId of MODELS_DEV_CATALOG_PROVIDER_IDS) {
			if (BUILT_IN_MODEL_MANAGER_PROVIDER_IDS[providerId] === true) continue;
			if (bundledProviderIds[providerId] !== true) continue;
			if (disabledProviders.has(providerId) || configuredDiscoveryProviders.has(providerId)) continue;
			if (providerFilter && !providerFilter.has(providerId)) continue;
			if (this.#runtimeModelManagers.has(providerId)) continue;
			const modelsDev = modelsDevCatalogFallback(providerId, this.#fetch);
			if (!modelsDev) continue;
			options.push({
				providerId,
				cacheProviderId: resolveModelCacheProviderId(providerId, {
					baseUrl: this.#descriptorBaseUrl(providerId),
				}),
				modelsDev,
			});
		}

		// Append runtime model managers registered by extensions via fetchDynamicModels.
		for (const { options: managerOpts } of this.#runtimeModelManagers.values()) {
			if (
				!configuredDiscoveryProviders.has(managerOpts.providerId) &&
				(!providerFilter || providerFilter.has(managerOpts.providerId))
			) {
				options.push(managerOpts);
			}
		}
		return options;
	}

	async #discoverWithModelManager(
		options: ModelManagerOptions<Api>,
		strategy: ModelRefreshStrategy,
		generation: number,
	): Promise<BuiltInDiscoveryResult> {
		// The provider moved to another endpoint or key while this pass ran: its answer is the old endpoint's.
		const superseded = () => (this.#endpointGenerations.get(options.providerId) ?? 0) !== generation;
		const nothing: BuiltInDiscoveryResult = {
			models: [],
			authoritativeProviders: new Set(),
			replaceRuntimeProviders: new Set(),
		};
		let failure: string | undefined;
		try {
			const manager = createModelManager({ ...options, cacheDbPath: this.#cacheDbPath });
			const result = await withModelDiscoveryTimeout(RUNTIME_DYNAMIC_MODEL_FETCH_TIMEOUT_MS, () =>
				manager.refresh(strategy),
			);
			// An extension's rows, fetched or restored from its cache, meet one root rule, row by
			// row inside the sliced publication.
			const runtimeRows = this.#runtimeManagerOptions.has(options);
			const models = await mapInSlices(result.models, model => {
				const baseUrl = runtimeRows ? this.#runtimeRowBaseUrl(options.providerId, model, model.api) : model.baseUrl;
				return model.provider === options.providerId && baseUrl === model.baseUrl
					? model
					: { ...model, baseUrl, provider: options.providerId };
			});
			// Checked after the mapping, which may yield to the event loop.
			if (superseded()) return nothing;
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
			this.#providerDiscoveryStates.set(options.providerId, {
				provider: options.providerId,
				status,
				optional: false,
				stale: result.stale,
				fetchedAt: result.updatedAt,
				source: result.source,
				models: models.map(model => model.id),
				...(failure !== undefined ? { error: failure } : {}),
			});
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
			return { models, authoritativeProviders, replaceRuntimeProviders };
		} catch (error) {
			failure = error instanceof Error ? error.message : String(error);
			if (superseded()) return nothing;
			const previous = this.#providerDiscoveryStates.get(options.providerId);
			// Same auth-rejection surfacing as the configured-discovery path: a
			// 401/403 with nothing to serve is a credential problem, not an
			// outage (issue #12281).
			const authRejected = (previous?.models.length ?? 0) === 0 && isDiscoveryAuthRejection(error);
			this.#providerDiscoveryStates.set(options.providerId, {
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

	// Reapply catalog policy after cache/config merges; native discovery URLs
	// are not request roots, while custom transports own their URL suffixes.
	#applyDiscoveryPolicies(models: Model<Api>[]): Model<Api>[] {
		const providers = new Map(this.#discoverableProviders.map(config => [config.provider, config.discovery.type]));
		return models.map(model => {
			const providerType = providers.get(model.provider);
			if (providerType === "litellm" && model.providerType !== providerType) {
				return buildDiscoveredModel(toModelSpec(model), providerType);
			}
			if (providerType !== "llama.cpp") return model;
			const spec = toModelSpec(model);
			if (!model.transport) {
				spec.baseUrl = ensureLlamaCppV1BaseUrl(normalizeLlamaCppBaseUrl(model.baseUrl));
			}
			return buildDiscoveredModel(spec, providerType);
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

	/**
	 * The root an extension's row is offered with, fetched or restored from its cache: its own
	 * trimmed `baseUrl`, else the provider's effective URL for the row's API now, as
	 * `resolveProviderBaseUrl` applies it: a runtime registration's URL (with what earlier
	 * registrations of the same provider set, `#mergeProviderOverride`), then models.yml's, which
	 * moves only the APIs its `api` scopes. A row with neither stays unset: whether its request has
	 * a root is known only at request time, where the transport resolves one from the environment,
	 * a credential or its own endpoint, and refuses when it cannot.
	 */
	#runtimeRowBaseUrl(provider: string, row: { baseUrl?: string }, api: Api): string {
		return (
			withTrimmedBaseUrl(row).baseUrl ??
			resolveProviderBaseUrl(api, undefined, this.#runtimeProviderOverrides.get(provider)) ??
			resolveProviderBaseUrl(api, undefined, this.#providerOverrides.get(provider)) ??
			""
		);
	}
	#applyProviderTransportOverride<
		T extends {
			api: Api;
			baseUrl?: string;
			headers?: Record<string, string>;
			resolveHeaders?: Model<Api>["resolveHeaders"];
			remoteCompaction?: RemoteCompactionConfig<Api>;
		},
	>(
		entry: T,
		override: Pick<
			ProviderOverride,
			"baseUrl" | "baseUrlApis" | "headers" | "authHeader" | "apiKey" | "remoteCompaction" | "transport"
		>,
	): T {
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
		return {
			...entry,
			baseUrl: resolveProviderBaseUrl(entry.api, entry.baseUrl, override),
			headers: changesHeaders || entry.resolveHeaders ? undefined : entry.headers,
			resolveHeaders,
			// Preserve the model's existing transport when the override omits one;
			// providers without a `transport` field keep the default per-API dispatch.
			...(override.transport !== undefined ? { transport: override.transport } : {}),
			remoteCompaction: mergeProviderRemoteCompactionConfig(entry.remoteCompaction, override.remoteCompaction),
		};
	}
	#applyProviderTransportOverrideToModel(
		model: Model<Api>,
		override: Pick<
			ProviderOverride,
			"baseUrl" | "baseUrlApis" | "headers" | "authHeader" | "apiKey" | "remoteCompaction" | "transport"
		>,
	): Model<Api> {
		return buildModel(this.#applyProviderTransportOverride(toModelSpec(model), override));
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
		return runToCompletion(this.#hardcodedModelPolicySteps(models));
	}

	/** {@link #applyHardcodedModelPolicies} with one slice unit per model: a window policy resolves the rule cascade. */
	*#hardcodedModelPolicySteps(models: Model<Api>[]): Generator<void, Model<Api>[], undefined> {
		const extendedContext = isExtendedContextEnabledFromSettings(this.#settings);
		const compactionPoints = getModelCompactionPointsFromSettings(this.#settings);
		const out: Model<Api>[] = [];
		for (let index = 0; index < models.length; index++) {
			yield;
			let model = models[index];
			let tiers: ContextWindowTiers | undefined;
			// Hosts whose context window is authoritative (subscription limits that
			// carry public price tiers only as estimates) skip every inferred
			// window policy.
			if (!model.contextWindowAuthoritative) {
				({ model, tiers } = this.#applyContextWindowPolicies(model, extendedContext, compactionPoints));
			}
			if (tiers) this.#policyWindowTiers.set(model, tiers);
			out.push(model);
		}
		return out;
	}

	/**
	 * Resolves both window tiers and picks one: extended when the setting is on
	 * or the model's own compaction point reaches past its standard window
	 * (an explicit per-model opt-in, confirmed in the model hub). `tiers` is
	 * absent when no larger window exists.
	 */
	#applyContextWindowPolicies(
		model: Model<Api>,
		extendedContext: boolean,
		compactionPoints: unknown,
	): { model: Model<Api>; tiers?: ContextWindowTiers } {
		// Without a maximum or a long-context tier both resolutions are identical.
		if (resolveMaxContextWindow(model) === undefined && model.cost.longContext?.inputThreshold === undefined) {
			return { model: this.#resolveContextWindowPolicies(model, false) };
		}
		const standard = this.#resolveContextWindowPolicies(model, false);
		const extended = this.#resolveContextWindowPolicies(model, true);
		const standardWindow = standard.contextWindow;
		const extendedWindow = extended.contextWindow;
		if (standardWindow === null || extendedWindow === null || extendedWindow <= standardWindow) {
			return { model: extendedContext ? extended : standard };
		}
		const optedIn = extendedContext || compactionPointReaches(compactionPoints, model, standardWindow);
		return {
			model: optedIn ? extended : standard,
			tiers: { standard: standardWindow, extended: extendedWindow },
		};
	}

	#resolveContextWindowPolicies(model: Model<Api>, extendedContext: boolean): Model<Api> {
		const maximum = resolveMaxContextWindow(model);
		if (maximum !== undefined && model.contextWindow !== null) {
			// Only extended-window models need a fresh policy baseline: a
			// materialized cache row may carry an earlier applied window.
			// Preserve valid standard capacity when an advertised maximum is
			// smaller, without retaining an obsolete extended window.
			const standardWindow = buildModel(toModelSpec(model)).contextWindow ?? model.contextWindow;
			if (extendedContext) {
				const window = Math.max(standardWindow, maximum);
				if (window !== model.contextWindow) {
					model = applyModelOverride(model, { contextWindow: window });
				}
			} else if (standardWindow < model.contextWindow) {
				model = { ...model, contextWindow: standardWindow };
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
					providerConfig.api as Api | undefined,
					providerConfig.headers,
					providerConfig.apiKey,
					providerConfig.authHeader,
					providerCompat,
					(providerConfig.auth as ProviderAuthMode | undefined) ?? undefined,
					providerConfig.remoteCompaction,
					modelDef as CustomModelDefinitionLike,
				);
				if (!model) continue;
				models.push(model);
			}
		}
		return models;
	}

	#modelsForProviderLookup(provider: string): Model<Api>[] {
		if (this.#hasFullSnapshot) return this.#models;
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
	 * Get all models (built-in + custom) of one catalog kind.
	 * If models.yml failed to load when the registry was built, custom config is absent; a later reload that fails keeps the last config that loaded. The default
	 * excludes role-specific runners so existing session callers remain chat-only.
	 * Pass `"all"` to retrieve the complete catalog.
	 */
	getAll(kind: ModelKind | "all" = "chat"): Model<Api>[] {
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
	 * Get available models for an explicit provider set without materializing
	 * unrelated cached catalogs. Startup role resolution uses this before the
	 * full model picker is needed. The default excludes role-specific runners;
	 * pass `"all"` when the caller is intentionally selecting across kinds.
	 */
	getAvailableForProviders(providers: ReadonlySet<string>, kind: ModelKind | "all" = "chat"): Model<Api>[] {
		const requested = new Set([...providers].map(provider => provider.trim().toLowerCase()).filter(Boolean));
		const isProviderAvailable = this.#createProviderAvailabilityCheck();
		if (this.#hasFullSnapshot) {
			const include = this.#createAvailabilityFilter(kind);
			return this.#models.filter(
				model =>
					requested.has(model.provider.toLowerCase()) &&
					isProviderAvailable(model.provider) &&
					(include?.(model) ?? true),
			);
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
		if (availableProviders.size === 1 && this.#runtimeModelModifiers.size === 0) {
			const models = this.#modelsForProviderLookup(availableProviders.values().next().value!);
			const include = this.#createAvailabilityFilter(kind);
			return include ? models.filter(include) : models.slice();
		}
		const models = this.#composeStaticModels(availableProviders);
		const include = this.#createAvailabilityFilter(kind);
		return include ? models.filter(include) : models;
	}

	/**
	 * Get available models of one catalog kind.
	 * This is a fast auth check that doesn't refresh OAuth tokens. The default
	 * is chat-only; pass `"all"` to include authenticated and keyless runners.
	 */
	getAvailable(kind: ModelKind | "all" = "chat"): Model<Api>[] {
		return this.getAvailableForProviders(new Set(this.#knownStaticProviders()), kind);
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
	 * False for a disabled provider, which gets no credential at all.
	 *
	 * Callers use this to distinguish the registry's command-first resolver
	 * path from lower-priority credentials in {@link authStorage}.
	 */
	hasCommandBackedApiKey(provider: string): boolean {
		if (this.#isProviderDisabled(provider)) return false;
		const keyConfig = this.#customProviderApiKeys.get(provider);
		return isCommandConfigValue(keyConfig);
	}

	/**
	 * Whether a missing key for the provider means its `!command` apiKey produced
	 * nothing, which a turn's request reports retryably ({@link turnResolver}).
	 * False for a provider whose catalog dispatches without a key instead.
	 */
	retriesFailedCommandKey(provider: string): boolean {
		return this.hasCommandBackedApiKey(provider) && !getProviderDefinition(provider)?.allowsMissingApiKey;
	}

	/**
	 * Whether a missing key for the provider may come back without the user
	 * configuring one: its `!command` apiKey produced nothing
	 * ({@link retriesFailedCommandKey}), or its stored credentials exist but none
	 * can serve now ({@link #storedCredentialsOutage}). A turn's request
	 * reports such a key retryably ({@link turnResolver}).
	 */
	async missingKeyMayRecover(provider: string, sessionId?: string, signal?: AbortSignal): Promise<boolean> {
		return (
			this.retriesFailedCommandKey(provider) ||
			(await this.#storedCredentialsOutage(provider, sessionId, signal)) !== undefined
		);
	}

	/**
	 * Why the provider's stored credentials may give a key again, if they may:
	 * `cannot-serve` when they exist but could not serve a request: an active row
	 * that resolved no key, or an OAuth credential a failure disabled
	 * ({@link isRecoverableDisabledCredential}) that the user has not
	 * since removed or replaced. A new login, here or in another session sharing
	 * the store, brings such a credential back, so a turn waits for it; an account
	 * whose latest teardown was the user's own (a logout), or a provider that never
	 * had a credential, does not count: the user chose that, and no key comes back
	 * until they log in again, so waiting would only delay the error. A user's
	 * removal covers the same account only: removing one account of a provider
	 * leaves another account's failure recoverable.
	 * Only active credentials and failure identities the session's pool permits count
	 * ({@link #poolHoldsTombstone}).
	 * A tombstone lookup that fails is `unreadable`, since the store could not tell;
	 * one the caller aborted does not count. Undefined for a disabled provider (in
	 * settings, or paused by its auth rules: no key comes back until the user or the
	 * rules change) and for one whose catalog dispatches without a key.
	 */
	async #storedCredentialsOutage(
		provider: string,
		sessionId?: string,
		signal?: AbortSignal,
	): Promise<StoredCredentialsOutage | undefined> {
		if (
			this.#isProviderDisabled(provider) ||
			providerPauseReason(provider) !== undefined ||
			getProviderDefinition(provider)?.allowsMissingApiKey
		)
			return undefined;
		if (
			this.authStorage.credentials
				.list(provider)
				.some(row => sessionId === undefined || this.authStorage.sessions.permits(provider, sessionId, row.id))
		)
			return "cannot-serve";
		let tombstones: DisabledCredentialSummary[];
		try {
			tombstones = await this.authStorage.credentials.listDisabled(provider, signal);
		} catch (error) {
			if (signal?.aborted) return undefined;
			logger.debug("Disabled credential lookup failed; treating the missing key as recoverable", {
				provider,
				error: error instanceof Error ? error.message : String(error),
			});
			return "unreadable";
		}
		return tombstones.some(
			failure =>
				isRecoverableDisabledCredential(failure, tombstones) &&
				(sessionId === undefined || this.#poolHoldsTombstone(provider, sessionId, failure)),
		)
			? "cannot-serve"
			: undefined;
	}

	/**
	 * Whether `sessionId`'s account pool for `provider` holds the account of the
	 * disabled login `failure`. `sessions.permits` comes first: it permits every
	 * credential of an unrestricted session, and in a restricted one no login outside
	 * the pool, but it may refuse a disabled login inside it (the built-in one reads
	 * active rows only). `sessions.permitsIdentity` then places the login by its
	 * account; a `SessionsApi` without it cannot, so the login does not count, a
	 * missing key ends the turn, and one warning per provider in each thread says why
	 * ({@link permitsIdentityOrWarn}).
	 */
	#poolHoldsTombstone(provider: string, sessionId: string, failure: DisabledCredentialSummary): boolean {
		const sessions = this.authStorage.sessions;
		return (
			sessions.permits(provider, sessionId, failure.id) ||
			permitsIdentityOrWarn(sessions, provider, sessionId, failure.identityKey)
		);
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
	 * Canonical id of `requestedId` when it is one of the three built-ins at a gateway
	 * (`#atGateway`), whose gateway list is the only account of some of its models. Only a cold
	 * startup resume asks for it (`sessionModelDiscoveryProviders` with `gatewayProviders`): such a
	 * resume would otherwise raise `SessionModelRestoreError` without ever asking the gateway for its
	 * list. `getDiscoveryProviderId`, which the startup prewalk, the retired-selector migration and a
	 * running session's switch use, is unchanged.
	 */
	getGatewayProviderId(requestedId: string): string | undefined {
		const normalized = requestedId.toLowerCase();
		for (const overrides of [this.#providerOverrides, this.#runtimeProviderOverrides]) {
			for (const provider of overrides.keys()) {
				if (provider.toLowerCase() === normalized && this.#atGateway(provider)) return provider;
			}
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
		const providerModels = this.#hasFullSnapshot ? this.#models : this.#composeStaticModels(new Set([providerId]));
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
	 * Discovery states of extension providers (`fetchDynamicModels`) whose last
	 * discovery attempt failed. `omp models` reports them so a failed fetch is
	 * distinguishable from a provider with no models (issue #17925).
	 */
	getRuntimeDiscoveryFailures(): ProviderDiscoveryState[] {
		const failures: ProviderDiscoveryState[] = [];
		for (const provider of this.#runtimeModelManagers.keys()) {
			const state = this.#providerDiscoveryStates.get(provider);
			if (state?.error !== undefined) failures.push(state);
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
	getProviderModels(provider: string): Model<Api>[] {
		const normalizedProvider = provider.trim().toLowerCase();
		return this.#modelsForProviderLookup(provider).filter(
			model => model.provider.toLowerCase() === normalizedProvider,
		);
	}

	/**
	 * Provider-level base URL: explicit runtime/config overrides first, then any
	 * discovered model that defines one.
	 *
	 * The overrides lead because a model-derived answer is only available once
	 * discovery has populated the registry. `omp usage` builds a `ModelRegistry`
	 * and probes credentials immediately, and providers whose roster is
	 * discovery-only (no bundled rows) have no model to read a URL from at that
	 * point — so deriving solely from models returned `undefined` cache-cold and
	 * let a usage probe send a proxy-scoped key to the provider's canonical host.
	 */
	getProviderBaseUrl(provider: string): string | undefined {
		return (
			this.#runtimeProviderOverrides.get(provider)?.baseUrl ??
			this.#providerOverrides.get(provider)?.baseUrl ??
			this.#modelsForProviderLookup(provider).find(m => m.provider === provider && m.baseUrl)?.baseUrl
		);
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
	 * checks. A transient OAuth refresh failure resolves `undefined` (like
	 * `authStorage.keys.get`); request paths use
	 * {@link getApiKeyWithCredentialForProvider}, which surfaces it.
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
			if (error instanceof OAuthRefreshUnavailableError) return undefined;
			throw error;
		}
	}

	/**
	 * Resolve a provider's request credential or the no-auth sentinel.
	 *
	 * `options.forceRefresh` powers step (b) of the auth-retry policy. Rejects
	 * with `OAuthRefreshUnavailableError` (transient, retryable) when OAuth
	 * refresh failed with a retryable error and nothing else can serve.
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
		const accountAccess = options?.modelId ? this.find(provider, options.modelId)?.accountAccess : undefined;
		return this.authStorage.keys.getWithCredential(provider, sessionId, {
			baseUrl: options?.baseUrl,
			modelId: options?.modelId,
			accountIds: accountAccess && Object.keys(accountAccess),
			forceRefresh: options?.forceRefresh,
			refreshReason: options?.refreshReason,
			rejectedAccessToken: options?.rejectedAccessToken,
			signal: options?.signal,
		});
	}

	/**
	 * Build an {@link ApiKeyResolver} implementing the central a/b/c auth-retry
	 * policy. Accepts a provider id with options, or a model with an optional
	 * session id (`resolver(model, sessionId)`) which derives `baseUrl`/`modelId`
	 * from the model. Callers that need the initial key for a guard can call
	 * `resolveApiKeyOnce(resolver)`.
	 *
	 * For a provider whose apiKey is a `!command`, the initial resolve settles as
	 * soon as the request's signal aborts instead of waiting on the command. Other
	 * providers resolve as before: a request already scheduled when its signal
	 * aborts still gets its key.
	 */
	resolver(provider: string, options?: ApiKeyResolverOptions): ApiKeyResolver;
	resolver(model: ApiKeyResolverModel, sessionId?: string): ApiKeyResolver;
	resolver(target: string | ApiKeyResolverModel, optionsOrSessionId?: ApiKeyResolverOptions | string): ApiKeyResolver {
		const options = typeof optionsOrSessionId === "string" ? { sessionId: optionsOrSessionId } : optionsOrSessionId;
		const provider = typeof target === "string" ? target : target.provider;
		const resolve =
			typeof target === "string"
				? createApiKeyResolver(this, target, options)
				: createApiKeyResolver(this, target.provider, { ...options, baseUrl: target.baseUrl, modelId: target.id });
		return this.settleCommandKeyOnAbort(provider, resolve);
	}

	/**
	 * `resolve` with {@link resolver}'s abort handling: for a provider whose apiKey
	 * is a `!command`, the initial resolve settles as soon as the request's signal
	 * aborts instead of waiting on the command. Other providers get `resolve`
	 * itself. A registry view that builds its own resolvers wraps them with this.
	 */
	settleCommandKeyOnAbort(provider: string, resolve: ApiKeyResolver): ApiKeyResolver {
		if (!this.hasCommandBackedApiKey(provider)) return resolve;
		return async ctx => (ctx.error === undefined ? untilAborted(ctx.signal, async () => resolve(ctx)) : resolve(ctx));
	}

	/**
	 * The {@link resolver} for an agent turn's requests. When the initial resolve
	 * finds no key that may come back ({@link failCommandKeyRetryably}), it throws
	 * a {@link CredentialUnavailableError} instead of returning no key, so the
	 * turn fails retryably and turn recovery resolves again. Other callers keep
	 * {@link resolver}, where such a request fails at once as a missing key.
	 */
	turnResolver(model: ApiKeyResolverModel, sessionId?: string): ApiKeyResolver {
		return this.failCommandKeyRetryably(model.provider, this.resolver(model, sessionId), sessionId);
	}

	/**
	 * `resolve` as {@link turnResolver} hands it out. An initial resolve that
	 * finds no key throws a transient {@link CredentialUnavailableError} when the
	 * key may come back without the user configuring one:
	 * - the provider's apiKey is a `!command` that produced nothing ({@link ApiKeyCommandError});
	 * - the provider's stored credentials exist but none can serve now, or the store
	 *   could not tell ({@link #storedCredentialsOutage}), also when the session's OAuth
	 *   account pool has no account that can serve ({@link AccountPoolUnavailableError},
	 *   kept as `cause`). A pool whose credentials the user removed fails for good.
	 * A registry view that builds its own resolvers wraps them with this.
	 */
	failCommandKeyRetryably(provider: string, resolve: ApiKeyResolver, sessionId?: string): ApiKeyResolver {
		return async ctx => {
			let resolved: ApiKeyResolution;
			try {
				resolved = await resolve(ctx);
			} catch (error) {
				if (
					ctx.error === undefined &&
					error instanceof AccountPoolUnavailableError &&
					(await this.#storedCredentialsOutage(provider, sessionId, ctx.signal)) !== undefined
				) {
					throw new CredentialUnavailableError(error.message, { cause: error });
				}
				throw error;
			}
			if (ctx.error !== undefined || resolvedApiKeyBearer(resolved) !== undefined) return resolved;
			if (this.retriesFailedCommandKey(provider)) {
				throw new ApiKeyCommandError(provider, await this.commandKeyRetryAfterMs(provider));
			}
			const outage = await this.#storedCredentialsOutage(provider, sessionId, ctx.signal);
			if (outage !== undefined) {
				throw new CredentialUnavailableError(
					outage === "unreadable"
						? `No API key for provider: ${provider} (its stored credentials could not be read)`
						: `No API key for provider: ${provider} (its stored credentials are disabled or cannot serve now)`,
				);
			}
			return resolved;
		};
	}
	/**
	 * The remaining failure backoff for a configured `!command` API key. Mirrors ask their
	 * owner because main runs the command and owns its failure map.
	 */
	async commandKeyRetryAfterMs(provider: string): Promise<number | undefined> {
		if (this.#owner) return this.#owner.commandKeyRetryAfterMs(provider);
		return commandFailureRetryAfterMs(this.#customProviderApiKeys.get(provider));
	}

	async #peekApiKeyForProvider(provider: string, options?: AuthPeekOptions): Promise<string | undefined> {
		if (this.#keylessProviders.has(provider) && this.authStorage.keys.source(provider) === undefined) {
			return kNoAuth;
		}
		return this.authStorage.keys.peek(provider, options);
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
		const owner = this.#discoveryOwner(providerName);
		this.#runtimeProviderApiKeys.delete(providerName);
		this.#runtimeProviderOverrides.delete(providerName);
		this.#runtimeCommandConfigsByProvider.delete(providerName);
		this.#runtimeModelOverlays = this.#runtimeModelOverlays.filter(overlay => overlay.provider !== providerName);
		this.#runtimeModelManagers.delete(providerName);
		this.#runtimeModelModifiers.delete(providerName);
		this.#lastModelModifierWarnings.delete(providerName);
		// A pass still running for the removed endpoint or extension fetcher lands nothing.
		this.#supersedeMovedDiscovery(providerName, owner);
		// A credential-scoped built-in provider (e.g. opencode-go) populates its
		// slice of #runtimeDiscoveredModels from startup cache hydration, not from
		// this extension. #reloadStaticModels excludes credential-scoped providers
		// from synchronous cache loading and refreshRuntimeProviders only refetches
		// registered managers, so neither restores that slice — discarding it here
		// makes account-specific models vanish until a full refresh. Keep it for
		// credential-scoped providers; discard for everyone else, where the slice is
		// the extension's own discovery (or a non-credential-scoped built-in slice
		// that baked this provider's now-removed override and must be recomposed).
		if (!isCredentialScopedModelCacheProvider(providerName)) {
			this.#runtimeDiscoveredModels = this.#runtimeDiscoveredModels.filter(model => model.provider !== providerName);
			this.#runtimeAuthoritativeProviders.delete(providerName);
			this.#providerDiscoveryStates.delete(providerName);
		}
		this.#invalidateProviderModelCache(providerName);
		this.#runtimeRegistrations = this.#runtimeRegistrations.filter(change => change.name !== providerName);
		if (this.#owner) return;
		this.authStorage.keys.removeConfig(providerName);
		this.authStorage.usage.removeProvider(providerName);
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
			this.#ensureFullSnapshot();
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
		this.#ensureFullSnapshot();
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

	#registerProvider(providerName: string, input: ProviderConfigInput, sourceId: string | undefined): void {
		// A baseUrl loses surrounding space, and a blank one means unset, as in models.yml.
		const config = withTrimmedBaseUrl({ ...input, models: input.models?.map(withTrimmedBaseUrl) });
		const endpoint = this.#endpointRosterIdentity(providerName);
		const owner = this.#discoveryOwner(providerName);
		const extensionSupplied = this.#runtimeModelManagers.has(providerName);
		const previousSource = this.#runtimeModelManagers.get(providerName)?.sourceId;
		this.#applyProviderRegistration(providerName, config, sourceId);
		if (extensionSupplied && !this.#runtimeModelManagers.has(providerName)) this.#resumeEndpointRosterRefresh();
		this.#supersedeMovedDiscovery(providerName, owner);
		// An extension fetcher from a new source (the first extension, or another one) replaces a provider's
		// inferred discovery (a models.yml entry with a vendor protocol and an address but no list) even at
		// the same endpoint; the hand-off may have reloaded the inferred rows. Re-registering a fetcher from
		// the same source keeps its listed models until the next refresh.
		const inferredReplaced =
			previousSource !== this.#runtimeModelManagers.get(providerName)?.sourceId &&
			this.#runtimeModelManagers.has(providerName) &&
			this.#discoverableProviders.some(p => p.provider === providerName && p.vendorProtocol) &&
			!this.#discoverableProviders.some(p => p.provider === providerName && !p.vendorProtocol);
		if (this.#endpointRosterIdentity(providerName) === endpoint && !inferredReplaced) return;
		this.#dropDiscoveredRoster(providerName);
		if (this.#hasFullSnapshot) {
			const providers = new Set([providerName]);
			this.#baseModels = runToCompletion(
				this.#mergeResolvedModelSteps(
					dropProviderModels(this.#baseModels, providers),
					this.#composeBaseModels(providers),
				),
			);
			this.#unprojectedModels = this.#projectBaseModels(this.#baseModels);
			this.#models = this.#finalizeModels(this.#applyRuntimeModelModifiers(this.#unprojectedModels));
		}
		this.#invalidateProviderModelCache(providerName);
	}

	/** Endpoint and key of a redirected provider, whether its list comes from the vendor manager or an extension. */
	#endpointRosterIdentity(providerId: string): string | undefined {
		return this.#atRedirectedEndpoint(providerId)
			? this.#endpointRosterCacheProviderId(providerId, providerId)
			: undefined;
	}

	/**
	 * What answers for a provider's roster: its extension's own `fetchDynamicModels` (a runtime model
	 * manager), else the endpoint and key it takes its roster from, else (undefined) its vendor's catalog.
	 */
	#discoveryOwner(providerId: string): { manager: unknown; endpoint: string | undefined } {
		return {
			manager: this.#runtimeModelManagers.get(providerId),
			endpoint: this.#endpointRosterIdentity(providerId),
		};
	}

	/**
	 * Moves `providerId` to a new discovery generation when what answers for its roster is no longer
	 * `before`: a pass still running for the old owner (the built-in manager, an earlier fetcher, an
	 * endpoint now left) answers for it and lands nothing.
	 */
	#supersedeMovedDiscovery(providerId: string, before: { manager: unknown; endpoint: string | undefined }): void {
		const after = this.#discoveryOwner(providerId);
		if (after.manager === before.manager && after.endpoint === before.endpoint) return;
		this.#endpointGenerations.set(providerId, (this.#endpointGenerations.get(providerId) ?? 0) + 1);
	}

	/** Forgets the provider's discovered roster, so its catalog is offered until its discovery answers again. */
	#dropDiscoveredRoster(providerName: string): void {
		if (this.#discoverableProviders.some(p => p.provider === providerName && p.vendorProtocol)) {
			this.#cachedDiscoverableModels = this.#cachedDiscoverableModels.filter(
				model => model.provider !== providerName,
			);
		}
		this.#runtimeDiscoveredModels = this.#runtimeDiscoveredModels.filter(model => model.provider !== providerName);
		this.#runtimeAuthoritativeProviders.delete(providerName);
		this.#cachedStandardModelsByProvider.delete(providerName);
		this.#cachedAuthoritativeProviders.delete(providerName);
		this.#providerDiscoveryStates.delete(providerName);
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
				oauthConfigured: Boolean(config.oauth),
				models: (config.models ?? []) as ProviderValidationModel[],
			},
			"runtime-register",
		);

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
		if (sourceHandoff) {
			this.#reloadStaticModels({ force: true, preserveRuntimeDiscovery: true });
		}

		// Extension usage providers override built-ins/configured resolvers for the
		// provider lifetime. #clearRuntimeProviderState removes this override when
		// the owning extension is unregistered or replaced.
		if (config.usage && !this.#owner) {
			this.authStorage.usage.setProvider(providerName, config.usage, config.apiKey);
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

		if (config.models && config.models.length > 0) {
			// Build model overlays that persist across refresh() cycles
			const newOverlays: CustomModelOverlay[] = [];
			for (const modelDef of config.models) {
				const overlay = buildCustomModelOverlay(
					providerName,
					config.baseUrl!,
					config.api,
					config.headers,
					config.apiKey,
					config.authHeader,
					config.compat,
					undefined,
					config.remoteCompaction,
					modelDef as CustomModelDefinitionLike,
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
			// execution/error reporting by materializing only for this case.
			if (config.oauth?.modifyModels && !this.#hasFullSnapshot) {
				logger.time(`modelRegistry:materializeModifier:${providerName}`, () => this.#ensureFullSnapshot());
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
					this.#providerLookupSnapshots.clear();
					this.#internedStaticModels.clear();
				} else {
					this.#invalidateProviderModelCache(providerName);
				}
				if (!config.fetchDynamicModels) return;
			}

			// Update the unprojected snapshot, then rerun every whole-catalog
			// projection exactly once. Incremental projection is not safe because one
			// provider's hook may inspect or suppress another provider's models.
			// Refresh projections re-add this provider's runtime overlays to the base.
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
			if (!config.fetchDynamicModels) return;
		}

		if (config.fetchDynamicModels) {
			const fetcher = config.fetchDynamicModels;
			// The registration's own address, part of the cache's identity; rows take their root at each read.
			const providerBaseUrl = config.baseUrl ?? "";
			const providerApi = config.api;
			const providerCompat = config.compat;
			const keyConfig =
				config.apiKey ??
				this.#runtimeProviderApiKeys.get(providerName)?.keyConfig ??
				this.#providerOverrides.get(providerName)?.apiKey ??
				"";
			const managerOptions: ModelManagerOptions<Api> = {
				providerId: providerName as Parameters<typeof createModelManager>[0]["providerId"],
				staticModels: [],
				cacheDbPath: this.#cacheDbPath,
				// A runtime discovery owns its cache by extension source, endpoint and configured key.
				cacheProviderId: `${providerName}:runtime-v3:${Bun.hash(`${sourceId ?? ""}\0${providerBaseUrl.trim().replace(/\/+$/, "")}\0${keyConfig}`).toString(36)}`,
				shouldWriteCache: () => this.#runtimeModelManagers.get(providerName)?.options === managerOptions,
				dynamicModelsAuthoritative: true,
				fetchDynamicModels: async () => {
					const apiKey = await this.#peekApiKeyForProvider(providerName);
					const resolvedKey = isAuthenticated(apiKey) ? apiKey : undefined;
					const modelDefs = await withModelDiscoveryTimeout(RUNTIME_DYNAMIC_MODEL_FETCH_TIMEOUT_MS, () =>
						fetcher(resolvedKey),
					);
					// Dynamic rows can carry `!command` headers that are not on the
					// registerProvider() config; track them so F5 / 401 can evict the cache.
					this.#recordRuntimeModelHeaderCommands(providerName, modelDefs);
					const results: Model<Api>[] = [];
					for (const row of modelDefs) {
						// One overlay per row, through the rule cascade: an endpoint can list thousands.
						while (sliceExpired()) await nextSlice();
						// A row with no API of its own or the registration's builds no model.
						const api = row.api ?? providerApi;
						if (!api) continue;
						// Only the row's own root is cached. The provider's effective URL is applied to
						// every fetched and restored row as it is published (`#discoverWithModelManager`),
						// so a models.yml URL since scoped away or removed cannot survive in the cache.
						const modelDef = { ...row, baseUrl: withTrimmedBaseUrl(row).baseUrl ?? "" };
						// Provider-level headers/authHeader stay off live rows: this
						// registration's #runtimeProviderOverrides entry applies them at
						// projection. Baked in, every row would be header-bearing, which the
						// model cache cannot persist, so a failed refresh would find no
						// restorable rows and empty the catalog (#18227).
						const overlay = buildCustomModelOverlay(
							providerName,
							modelDef.baseUrl,
							api,
							undefined,
							undefined,
							undefined,
							providerCompat,
							undefined,
							config.remoteCompaction,
							modelDef as CustomModelDefinitionLike,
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
				},
			};
			this.#runtimeManagerOptions.add(managerOptions);
			this.#runtimeModelManagers.set(providerName, { options: managerOptions, sourceId: sourceId ?? "" });
			// Discovery is driven by refreshRuntimeProviders() after the drain — not
			// here, so registration has no network side effect and callers can await.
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
				baseUrl: config.baseUrl,
				headers: config.headers,
				apiKey: config.apiKey,
				authHeader: config.authHeader,
				remoteCompaction: config.remoteCompaction,
				transport: config.transport,
			};
			const nextRuntimeOverride = this.#mergeProviderOverride(
				this.#runtimeProviderOverrides.get(providerName),
				transportOverride,
			);
			this.#runtimeProviderOverrides.set(providerName, nextRuntimeOverride);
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
	 * Suppress a specific model selector (e.g., "provider/id") until a specific timestamp, for `cause`
	 * (why it cools: the text a turn that cannot wait for it ends with), and return the cooldown that stands
	 * for it. The model router (`model-router.ts`) is the writer. `walkOnly` records a cooldown only walks read
	 * ({@link SelectorCooldown.walkOnly}). Of two cooldowns of one selector, a running one that holds every request
	 * stands over a walk-only one, of two of one kind the later deadline stands, and one that has ended replaces
	 * none, here and at the owner, which receives every worker's write and compares it with its own record, so a
	 * shorter cooldown that arrives last never shortens a longer one of its kind. Every thread of the process reads
	 * one record: a worker's mirror sends every write to its owner, whatever its own record holds, and keeps the
	 * owner's answer, the cooldown that stands there (one another thread recorded included, before the owner's change
	 * reaches the mirror), and the owner sends each cooldown it keeps to every mirror (`cooldowns` changes), so a
	 * subagent in a worker thread and its root see each other's cooldowns. A mirror keeps, of the owner's cooldown
	 * and its own for each selector, the one that stands: an owner change sent before the worker's write reached the
	 * owner never hides that write, nor drops the owner's answer to it. A mirror whose link to the owner closed or
	 * timed out keeps, of its own cooldown and the write, the one that stands.
	 */
	suppressSelector(selector: string, untilMs: number, cause?: string, walkOnly?: true): SelectorCooldown {
		const key = normalizeSuppressedSelector(selector, (provider, id) => this.find(provider, id) !== undefined);
		const standing: SelectorCooldown =
			this.#owner?.suppressSelector(key, untilMs, cause, walkOnly) ??
			(walkOnly ? { untilMs, cause, walkOnly } : { untilMs, cause });
		const existing = this.#suppressedSelectors.get(key);
		if (existing && cooldownStands(existing, standing.untilMs, standing.walkOnly)) return existing;
		this.#suppressedSelectors.set(key, standing);
		this.#recordMirrorChange({ kind: "cooldowns", entries: [[key, standing]] });
		return standing;
	}

	/** Records the owner's cooldown of `key` unless a running one here stands against it ({@link cooldownStands}). */
	#adoptOwnerCooldown(key: string, cooldown: SelectorCooldown): void {
		const existing = this.#suppressedSelectors.get(key);
		if (existing && cooldownStands(existing, cooldown.untilMs, cooldown.walkOnly)) return;
		this.#suppressedSelectors.set(key, cooldown);
	}

	/**
	 * Check if a model selector is currently suppressed due to rate limits.
	 */
	isSelectorSuppressed(selector: string): boolean {
		return this.selectorSuppressedUntil(selector) !== undefined;
	}

	/**
	 * When the cooldown of a suppressed selector ends (epoch milliseconds), or undefined when the
	 * selector is not suppressed. Keyed as {@link suppressSelector} keys it.
	 */
	selectorSuppressedUntil(selector: string): number | undefined {
		return this.selectorSuppression(selector)?.untilMs;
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

/** A selector's cooldown, as {@link ModelRegistry.suppressSelector} records it. */
export interface SelectorCooldown {
	/** When it ends (epoch ms). */
	readonly untilMs: number;
	/** Why the selector cools. */
	readonly cause?: string;
	/**
	 * Only walks read it: a choice passes the selector over as a fallback of another model, and a session that
	 * serves on a fallback of it does not go back to it, but a session that asks for the selector's model and
	 * serves on it still sends to it, and the process's model-call guard refuses no request by it. The model
	 * router records one for a usage limit of a model that has no other candidate (`model-router.ts`).
	 */
	readonly walkOnly?: true;
}

/**
 * Whether the running cooldown `existing` stands against a new one that ends at `untilMs`: one that holds every
 * request stands over a walk-only one, whichever ends later, and of two of one kind the one that ends as late or
 * later. A cooldown that has ended stands against none, and a new one that has ended replaces none, so an owner batch
 * older than the cooldown a mirror kept from the owner's answer never drops that cooldown.
 */
function cooldownStands(existing: SelectorCooldown, untilMs: number, walkOnly: true | undefined): boolean {
	const now = Date.now();
	if (existing.untilMs <= now) return false;
	if (untilMs <= now) return true;
	if (existing.walkOnly !== walkOnly) return existing.walkOnly !== true;
	return existing.untilMs >= untilMs;
}

/**
 * The registry a mirror reflects (on another thread), as the mirror sees it:
 * it owns the shared AuthStorage's key config and runs every discovery and
 * refresh, whose results reach the mirror through change batches.
 */
export interface ModelRegistryOwner {
	/** Drop the owner's cached `!command` results for `provider` (every provider when omitted). */
	invalidateCommandConfigs(provider?: string): void;
	/**
	 * {@link ModelRegistry.suppressSelector} on the owner: one cooldown record for every thread. Answers with the
	 * cooldown that stands there, or undefined when the owner could not answer (its link closed or timed out).
	 */
	suppressSelector(selector: string, untilMs: number, cause?: string, walkOnly?: true): SelectorCooldown | undefined;
	/** {@link ModelRegistry.clearSuppressedSelectors} on the owner. */
	clearSuppressedSelectors(): void;
	/** {@link ModelRegistry.commandKeyRetryAfterMs} on the owner. */
	commandKeyRetryAfterMs(provider: string): Promise<number | undefined>;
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
	hydrateCredentialScopedModelCaches(): Promise<void>;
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

/** An owner registry's in-memory discovery results, adopted wholesale by its mirrors. */
export interface ModelRegistryDiscoveryLayer {
	readonly states: readonly ProviderDiscoveryState[];
	/** The catalog-shaping part; omitted from a batch when only discovery states moved. */
	readonly catalog?: {
		/** Runtime-discovered models, merged and policy-applied. */
		readonly models: Model<Api>[];
		/** Providers whose discovered catalog replaces their cached and bundled chat models. */
		readonly authoritativeProviders: readonly string[];
		/** Providers whose cache-backed rows discovery replaced since the last static reload. */
		readonly replacedCacheProviders: readonly string[];
		/** Scored rows the catalog metrics index was built from, in order. */
		readonly metricRows: Model<Api>[];
	};
}

/** One delivery to a mirror: changes in order, then the discovery layer when it moved. */
export interface ModelRegistryMirrorBatch {
	/** Owner sequence number of the latest change this batch reflects. */
	readonly seq: number;
	readonly changes: readonly ModelRegistryMirrorChange[];
	readonly discovery?: ModelRegistryDiscoveryLayer;
}

/** Same length and pairwise identical or deeply equal (functions by identity). */
function sameItems<T>(a: readonly T[], b: readonly T[]): boolean {
	return a.length === b.length && a.every((item, index) => item === b[index] || Bun.deepEquals(item, b[index]));
}

/**
 * {@link sameItems} for discovered rows, except `resolveHeaders` compares by presence: every
 * discovery pass re-merges its rows and rebuilds those closures from the same inputs (reference
 * rows and provider overrides), and what changes those inputs reaches mirrors as a change of its
 * own (`reload`, `register`). Comparing them by identity made each pass recompose every mirror.
 */
function sameDiscoveredRows(a: readonly Model<Api>[], b: readonly Model<Api>[]): boolean {
	return (
		a.length === b.length &&
		a.every((row, index) => {
			const other = b[index];
			if (row === other) return true;
			if ((row.resolveHeaders === undefined) !== (other.resolveHeaders === undefined)) return false;
			const { resolveHeaders: _rowResolver, ...rowData } = row;
			const { resolveHeaders: _otherResolver, ...otherData } = other;
			return Bun.deepEquals(rowData, otherData);
		})
	);
}

/**
 * Input type for registerProvider API (from extensions).
 */
export interface ProviderConfigInput {
	baseUrl?: string;
	apiKey?: string;
	api?: Api;
	streamSimple?: (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream;
	headers?: Record<string, string>;
	compat?: ModelSpec<Api>["compat"];
	remoteCompaction?: RemoteCompactionConfig<Api>;
	authHeader?: boolean;
	/** Streaming transport override — see {@link Model.transport}. */
	transport?: Model<Api>["transport"];
	/** Optional normalized usage fetcher; takes precedence over built-in usage providers. */
	usage?: UsageProvider;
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
	 * built-in providers (keyed by provider name, default 24 h TTL).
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
		reasoning: boolean;
		thinking?: ThinkingConfig;
		input: ("text" | "image")[];
		supportsTools?: boolean;
		cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
		contextWindow: number;
		maxTokens: number;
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
