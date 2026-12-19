import { type } from "@oh-my-pi/omptype";
import {
	logger,
	mapInSlices,
	nextSlice,
	runInSlices,
	runToCompletion,
	sliceExpired,
	VERSION,
} from "@oh-my-pi/pi-utils";
import { buildModel } from "./build";
import { collapseBuiltVariantsSteps } from "./compat/collapse";
import { seedModels } from "./compat/providers";
import { applyCatalogMetricsSteps, CatalogMetricsIndex } from "./identity/metrics";
import {
	readModelCacheListed,
	readModelCacheSteps,
	takeModelCacheRowTurn,
	writeModelCacheInSlices,
} from "./model-cache";
import { type GeneratedProvider, getBundledModels } from "./models";
import { TimeBasedCostShape } from "./pricing";
import { toModelSpec } from "./provider-models/bundled-references";
import { type Api, type Model, modelKind, type ModelSpec, type Provider } from "./types";
import { isRecord } from "./utils";

const DEFAULT_CACHE_TTL_MS = 2 * 60 * 60 * 1000;
const NON_AUTHORITATIVE_RETRY_MS = 5 * 60 * 1000;

/**
 * Controls when dynamic endpoint models should be fetched.
 */
export type ModelRefreshStrategy = "online" | "offline" | "online-if-uncached";

/**
 * Hook for loading and mapping stencil.so fallback data into canonical model objects.
 */
export interface ModelsDevFallback<TApi extends Api = Api, TPayload = unknown> {
	/** Fetches raw fallback payload (for example from stencil.so). */
	fetch(): Promise<TPayload>;
	/** Maps payload into provider models. */
	map(payload: TPayload, providerId: Provider): readonly ModelSpec<TApi>[];
	/** When true, mapped rows can add model ids but cannot replace static metadata. */
	additiveOnly?: boolean;
}

/**
 * Configuration for provider model resolution.
 */
export interface ModelManagerOptions<TApi extends Api = Api, TModelsDevPayload = unknown> {
	/** Provider id used for static lookup and cache namespacing. */
	providerId: Provider;
	/**
	 * Optional static override. Raw ModelSpec rows are materialized with
	 * `buildModel`; explicitly prebuilt Model rows are consumed as trusted
	 * materializations. When omitted, generator-materialized models.json rows
	 * are consumed directly.
	 */
	staticModels?: readonly (ModelSpec<TApi> | Model<TApi>)[];
	/** Optional override for the cache database path. Default: <agent-dir>/models.db. */
	cacheDbPath?: string;
	/** Optional provider id override for cache namespacing. Defaults to providerId. */
	cacheProviderId?: string;
	/** Maximum cache age in milliseconds before considered stale. Default: 2h (`DEFAULT_CACHE_TTL_MS`). */
	cacheTtlMs?: number;
	/** When true, a successful dynamic fetch is the complete provider catalog and prunes static-only models. */
	dynamicModelsAuthoritative?: boolean;
	/**
	 * When true, a provider's dynamic rows are the deployment's whole truth
	 * for input modality: a live text-only row strips the bundled reference's
	 * image support instead of OR-merging it back. Declared by providers whose
	 * capability flags are authoritative and whose endpoints reject
	 * unsupported content (`github-copilot`, `deepinfra`, `coralbricks`).
	 *
	 * `"described"`: a row's input replaces the fallback only where the row's
	 * `endpointDescription` names it; where it does not, the fallback's image
	 * support merges in additively. For a manager whose rows at a redirected
	 * endpoint all record their description (`DESCRIBED_ENDPOINT_ROWS`).
	 */
	dynamicInputAuthoritative?: DynamicFieldAuthority;
	/**
	 * When true, live reasoning capability replaces the fallback, including an explicit false.
	 *
	 * `"described"`: only a lack of reasoning the row's `endpointDescription`
	 * states replaces the fallback; otherwise reasoning merges additively, as
	 * with `false`. A live effort ladder that states no lock
	 * (`thinking.requiresEffort` unset) keeps the fallback's lock.
	 */
	dynamicReasoningAuthoritative?: DynamicFieldAuthority;
	/**
	 * When true, a live per-million price replaces the fallback even when it is
	 * an explicit `0` (a free model or a dropped cache-write charge). Without it,
	 * a zero discovery price is treated as unknown and the bundled rate is kept.
	 */
	dynamicCostAuthoritative?: boolean;
	/**
	 * When true, a retained roster's rows are the endpoint's own last answer and
	 * stay whole across a static catalog upgrade (limits, input, reasoning,
	 * effort ladder, compat), also for an id the provider migrates
	 * (`dropCachedModelIdsOnStaticMismatch`). Set for an endpoint whose
	 * description of each listed model wins over the catalog.
	 */
	retainedRowsAuthoritative?: boolean;
	/**
	 * When true, an authoritative list (`dynamicModelsAuthoritative`) prunes
	 * static rows of every kind it does not name, not only chat rows: the
	 * endpoint's list is the authority for every kind it serves. Set for an
	 * endpoint whose list is the provider's whole roster.
	 */
	dynamicKindsAuthoritative?: boolean;
	/**
	 * When true, a static row's display name wins over the cached or live row
	 * for the same id, so a model keeps one name before and after discovery.
	 * Set from the provider's `keep-bundled-names` catalog entry.
	 */
	keepStaticNames?: boolean;
	/**
	 * When true, a fresh cache never satisfies an online-eligible refresh: the
	 * dynamic fetch always runs (an explicit `"offline"` strategy is still
	 * honored), and the cache serves only as the fetch-failure fallback. For
	 * providers whose dynamic result encodes fast-changing live state that a
	 * TTL cache would replay wrongly — e.g. Factory discovery includes live
	 * organization model policy and upstream blocks. Cached eligibility is
	 * an offline snapshot, not current entitlement.
	 */
	alwaysRefetchDynamicModels?: boolean;
	/** Cached model ids whose presence forces refresh when the static or migration-policy fingerprint changes. */
	dropCachedModelIdsOnStaticMismatch?: readonly string[];
	/**
	 * Ids offered only when the endpoint lists them: authored seeds whose API is routed to
	 * the redirected endpoint (`listedOnlySeedIds`). After the static, cache and dynamic merge
	 * such a row stays when this cycle's listing holds it or, with no successful fetch, a
	 * cached list (`CacheEntry.listed`, or `knownListings`) written while its requests went to
	 * that endpoint does (`incompatibleSeedIds`). Until a list has succeeded for the endpoint
	 * (none this cycle and none known), the catalog keeps it.
	 */
	listedOnlyModelIds?: ReadonlySet<string>;
	/**
	 * Cache keys known to have a list that their cache row may not show: one this session listed
	 * while the cache could not be written. The manager adds the cache key of each list it fetches
	 * and counts a key found here as a cached list. The model registry passes one set per registry.
	 */
	knownListings?: Pick<Set<string>, "add" | "has">;
	/**
	 * Trusted, provider-wide request headers that can be safely re-derived at
	 * cache-read time. The cache never persists their values. Models whose live
	 * headers matched this record at write time can survive offline reads without
	 * a bundled static source, including configured discovery providers whose
	 * bearer header comes from the current local config.
	 */
	restorableHeaderFallback?: Record<string, string>;
	/**
	 * Reconstruct omitted request headers from authoritative local configuration
	 * when no trusted static source remains. Return undefined to keep the row
	 * unavailable. This hook must not perform I/O; attach `resolveHeaders` for
	 * command-backed credentials that must wait until an actual request.
	 */
	restoreCachedHeaders?: (model: Readonly<Model>) => Pick<Model, "headers" | "resolveHeaders"> | undefined;
	/** Optional dynamic endpoint fetcher. */
	fetchDynamicModels?: () => Promise<readonly ModelSpec<TApi>[] | null>;
	/** Whether this discovery still owns its cache row when its fetch completes. */
	shouldWriteCache?: () => boolean;
	/** Optional stencil.so fallback hook. */
	modelsDev?: ModelsDevFallback<TApi, TModelsDevPayload>;
	/** Clock override for deterministic tests. */
	now?: () => number;
}

/**
 * Catalog source that most recently refreshed the resolved provider snapshot.
 */
export type ModelResolutionSource = "bundled" | "cache" | "models.dev" | "provider";

/**
 * Resolution result.
 *
 * `stale` is false when the resolved catalog is authoritative for the selected provider:
 * - a provider endpoint fetch succeeded in this call (an empty catalog is still
 *   authoritative for the cycle, so downstream pruning of removed models runs),
 * - a models.dev fetch succeeded for a provider without endpoint discovery,
 * - a still-fresh authoritative cache was reused in `online-if-uncached` mode, or
 * - the provider has no remote fetcher configured.
 */
export interface ModelResolutionResult<TApi extends Api = Api> {
	models: Model<TApi>[];
	stale: boolean;
	source: ModelResolutionSource;
	updatedAt?: number;
	/** Why the provider's endpoint fetcher threw this call; the models then come from cache, models.dev or bundled data. */
	fetchError?: string;
	/**
	 * True when the endpoint did not answer this call and `models` keep only the
	 * chat ids of the roster an authoritative fetch last stored in the cache
	 * (`dynamicModelsAuthoritative`). The result stays `stale`.
	 */
	retainedRoster?: boolean;
}

/**
 * Stateful facade over provider model resolution.
 */
export interface ModelManager<TApi extends Api = Api> {
	refresh(strategy?: ModelRefreshStrategy): Promise<ModelResolutionResult<TApi>>;
}

/**
 * Creates a reusable provider model manager.
 */
export function createModelManager<TApi extends Api = Api, TModelsDevPayload = unknown>(
	options: ModelManagerOptions<TApi, TModelsDevPayload>,
): ModelManager<TApi> {
	return {
		refresh(strategy: ModelRefreshStrategy = "online-if-uncached") {
			return resolveProviderModels(options, strategy);
		},
	};
}

function isBuiltModel<TApi extends Api>(value: ModelSpec<TApi> | Model<TApi>): value is Model<TApi> {
	return isRecord(value) && isRecord(value.identity) && typeof value.identity.class === "string";
}

/**
 * Materialize caller-provided raw static specs while preserving explicitly
 * prebuilt override rows. Cache and bundled rows use separate trusted paths.
 * Each raw spec is one slice unit: `buildModel` resolves the whole rule cascade.
 */
async function materializeStaticModels<TApi extends Api>(
	value: readonly (ModelSpec<TApi> | Model<TApi>)[],
): Promise<Model<TApi>[]> {
	if (!Array.isArray(value)) {
		return [];
	}
	const out: Model<TApi>[] = [];
	for (let index = 0; index < value.length; index++) {
		const item: ModelSpec<TApi> | Model<TApi> = value[index];
		if (item === null || typeof item !== "object" || typeof item.id !== "string") continue;
		if (isBuiltModel<TApi>(item)) {
			out.push(item);
			continue;
		}
		while (sliceExpired()) await nextSlice();
		out.push(buildModel(item));
	}
	return out;
}
interface CachedHeaderRestoreResult<TApi extends Api> {
	models: Model<TApi>[];
	unresolvedModelIds: ReadonlySet<string>;
}

/**
 * Restore cache-omitted headers from the current static source.
 *
 * A same-id static match is trusted only when the row did not flag the model
 * unrestorable (its live headers matched static when cached). Request-model
 * fallback also honors that marker for current rows. Only legacy rows written
 * before request-model header matching may bypass it: their id-only writer
 * necessarily marked every synthesized variant unrestorable (#6037, #6284).
 * Header-bearing models without a trusted source cannot be reconstructed
 * safely without persisting arbitrary credential values; callers must refetch
 * them online or omit them rather than return a broken model.
 */
async function restoreCachedModelHeaders<TApi extends Api>(
	cachedModels: readonly Model<TApi>[],
	staticModels: readonly Model<TApi>[],
	headerOmittedModelIds: readonly string[],
	unrestorableHeaderModelIds: readonly string[],
	legacyHeaderRestoreMarkers: boolean,
	restorableHeaderFallback: Record<string, string> | undefined,
	restoreCachedHeaders: ModelManagerOptions<TApi>["restoreCachedHeaders"],
): Promise<CachedHeaderRestoreResult<TApi>> {
	if (headerOmittedModelIds.length === 0) {
		return { models: [...cachedModels], unresolvedModelIds: new Set() };
	}
	const omittedIds = new Set(headerOmittedModelIds);
	const unrestorableIds = new Set(unrestorableHeaderModelIds);
	const staticById = new Map(staticModels.map(model => [model.id, model]));
	const unresolvedModelIds = new Set<string>();
	// One unit per cached row: a catalog can hold thousands.
	const restored = await mapInSlices(cachedModels, model => {
		if (!omittedIds.has(model.id)) return model;
		const unrestorable = unrestorableIds.has(model.id);
		// Current unrestorable markers prove that neither same-id nor request-model
		// static headers matched the live model. Only the old id-only writer's
		// markers may recover a synthesized variant through `requestModelId`.
		const staticModel = unrestorable
			? legacyHeaderRestoreMarkers && model.requestModelId
				? staticById.get(model.requestModelId)
				: undefined
			: (staticById.get(model.id) ?? (model.requestModelId ? staticById.get(model.requestModelId) : undefined));
		if (!staticModel?.headers && !staticModel?.resolveHeaders) {
			// A non-unrestorable row whose static source is gone was cached with
			// headers matching the provider's trusted constant (e.g. a Copilot
			// model with no bundled entry). Reattach the constant by value instead
			// of dropping the model on this offline read.
			if (!unrestorable && restorableHeaderFallback) {
				return { ...model, headers: { ...restorableHeaderFallback } };
			}
			const configured = restoreCachedHeaders?.(model);
			if (configured?.headers || configured?.resolveHeaders) return { ...model, ...configured };
			unresolvedModelIds.add(model.id);
			return model;
		}
		return { ...model, headers: staticModel.headers, resolveHeaders: staticModel.resolveHeaders };
	});
	return { models: restored, unresolvedModelIds };
}

/**
 * Resolves provider models with source precedence:
 * static -> cached fallback -> stencil.so -> dynamic.
 *
 * Later sources override earlier ones by model id. Cached rows participate only
 * when at least one configured remote source did not refresh successfully.
 */
export async function resolveProviderModels<TApi extends Api = Api, TModelsDevPayload = unknown>(
	options: ModelManagerOptions<TApi, TModelsDevPayload>,
	strategy: ModelRefreshStrategy = "online-if-uncached",
): Promise<ModelResolutionResult<TApi>> {
	if (options.alwaysRefetchDynamicModels && strategy === "online-if-uncached") {
		strategy = "online";
	}
	const cacheProviderId = options.cacheProviderId ?? options.providerId;
	const now = options.now ?? Date.now;
	const ttlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
	const dbPath = options.cacheDbPath;
	const restorableHeaderFallback = options.restorableHeaderFallback;
	// Discovery runs every provider's resolution at once: each step below that
	// decodes, reads, parses or serializes a whole provider catalog is its own
	// slice unit.
	while (sliceExpired()) await nextSlice();
	const staticModels = options.staticModels
		? await materializeStaticModels<TApi>(options.staticModels)
		: (getBundledModels(options.providerId as GeneratedProvider) as Model<TApi>[]);
	const modelsDevAdditiveStaticModelIds =
		options.modelsDev?.additiveOnly && staticModels.length > 0
			? new Set(staticModels.map(model => model.id))
			: undefined;
	const dynamicModelsAuthoritative = options.dynamicModelsAuthoritative ?? false;
	const listingTag = listedModelCacheTag(options.providerId, options.listedOnlyModelIds);
	const mergeAuthority: DynamicMergeAuthority = {
		input: options.dynamicInputAuthoritative ?? false,
		reasoning: options.dynamicReasoningAuthoritative ?? false,
		cost: options.dynamicCostAuthoritative ?? false,
		staticNames: options.keepStaticNames ? new Map(staticModels.map(model => [model.id, model.name])) : undefined,
	};
	const cacheDropIds = options.dropCachedModelIdsOnStaticMismatch;
	// Additive mode is cache identity: a snapshot written while shared-catalog
	// rows could replace bundled metadata must not match an additive resolver.
	const staticCatalogFingerprint = await runInSlices(
		fingerprintStaticModelsSteps(staticModels, {
			authoritative: dynamicModelsAuthoritative,
			additive: modelsDevAdditiveStaticModelIds !== undefined,
		}),
	);
	// Endpoint-migration policy is cache identity: adding an id must invalidate
	// matching-static-catalog caches written by the prior resolver.
	const staticPolicyFingerprint =
		cacheDropIds && cacheDropIds.length > 0
			? `${staticCatalogFingerprint}:drop:${Bun.hash(cacheDropIds.join("\0")).toString(36)}`
			: staticCatalogFingerprint;
	// The listing tag records where seeds were sent, not the static catalog: a snapshot from
	// another API scope still matches it (`readCacheState`), and `incompatibleSeeds` names the
	// seeds it leaves unproven.
	const staticFingerprint = staticPolicyFingerprint + listingTag;
	const dynamicFetcher = options.fetchDynamicModels;
	const hasDynamicFetcher = typeof dynamicFetcher === "function";
	const hasModelsDevFetcher = options.modelsDev !== undefined;
	const hasRemoteFetcher = hasDynamicFetcher || hasModelsDevFetcher;
	const readCacheState = async () => {
		const cache = await runInSlices(readModelCacheSteps<TApi>(cacheProviderId, ttlMs, now, dbPath));
		const isAuthoritativeDynamicCache = dynamicModelsAuthoritative && (cache?.payloadAuthoritative ?? false);
		const restoredCache = await restoreCachedModelHeaders(
			cache?.models ?? [],
			staticModels,
			cache?.headerOmittedModelIds ?? [],
			cache?.unrestorableHeaderModelIds ?? [],
			cache?.legacyHeaderRestoreMarkers ?? false,
			restorableHeaderFallback,
			options.restoreCachedHeaders,
		);
		const incompatibleSeeds = incompatibleSeedIds(
			options.providerId,
			options.listedOnlyModelIds,
			cache?.staticFingerprint,
		);
		const usableCachedModels = restoredCache.models.filter(
			model => !restoredCache.unresolvedModelIds.has(model.id) && !incompatibleSeeds?.has(model.id),
		);
		const cacheHasUnresolvedHeaders = restoredCache.unresolvedModelIds.size > 0;
		const cacheFingerprintMatches =
			cache !== null && withoutListedModelCacheTag(cache.staticFingerprint) === staticPolicyFingerprint;
		// A matching cache was written against this static catalog under the same
		// additive policy, so its same-id rows are live discovery merged over the
		// bundled rows, never shared-catalog overrides (#17481). Strip them only on
		// a mismatch: a static-catalog upgrade or a cache written before additive
		// semantics were enabled.
		const cacheAdditiveStaticModelIds =
			isAuthoritativeDynamicCache || cacheFingerprintMatches ? undefined : modelsDevAdditiveStaticModelIds;
		const cacheNeedsModelMigration =
			!cacheFingerprintMatches &&
			cacheDropIds !== undefined &&
			usableCachedModels.some(model => cacheDropIds.includes(model.id));
		const hasUsableFreshCache =
			(cache?.fresh ?? false) &&
			!cacheHasUnresolvedHeaders &&
			!incompatibleSeeds &&
			!cacheNeedsModelMigration &&
			(!dynamicModelsAuthoritative || cacheFingerprintMatches);
		const hasAuthoritativeCache = ((cache?.authoritative ?? false) && hasUsableFreshCache) || !hasRemoteFetcher;
		return {
			cache,
			isAuthoritativeDynamicCache,
			restoredCache,
			usableCachedModels,
			cacheHasUnresolvedHeaders,
			incompatibleSeeds,
			cacheFingerprintMatches,
			cacheAdditiveStaticModelIds,
			hasUsableFreshCache,
			hasAuthoritativeCache,
		};
	};
	const startCacheState = await readCacheState();
	const { restoredCache, cacheHasUnresolvedHeaders, incompatibleSeeds, hasUsableFreshCache, hasAuthoritativeCache } =
		startCacheState;
	let {
		cache,
		isAuthoritativeDynamicCache,
		usableCachedModels,
		cacheFingerprintMatches,
		cacheAdditiveStaticModelIds,
	} = startCacheState;
	const cacheAgeMs = cache ? now() - cache.updatedAt : Number.POSITIVE_INFINITY;
	const shouldFetchFromNetwork =
		hasRemoteFetcher && shouldFetchRemoteSources(strategy, hasUsableFreshCache, hasAuthoritativeCache, cacheAgeMs);
	const shouldUseFreshCacheAsAuthoritative =
		strategy === "online-if-uncached" && hasUsableFreshCache && hasAuthoritativeCache;

	// Cold-start fast path: when a fresh, authoritative cache exists, the network
	// fetch is skipped, AND the static catalog slice is byte-identical to what
	// was merged in last time, the cache row IS the authoritative merge result.
	// A mismatched additive cache never reaches here; its same-id rows are
	// stripped below.
	if (
		!shouldFetchFromNetwork &&
		cache?.fresh &&
		hasAuthoritativeCache &&
		cacheFingerprintMatches &&
		!cacheHasUnresolvedHeaders &&
		!incompatibleSeeds
	) {
		const source: ModelResolutionSource = restoredCache.models.length > 0 ? "cache" : "bundled";
		const models = await runInSlices(collapseBuiltVariantsSteps(restoredCache.models));
		return {
			models,
			stale: false,
			source,
			...(source === "cache" ? { updatedAt: cache.updatedAt } : {}),
		};
	}

	const fetched = shouldFetchFromNetwork
		? await Promise.all([
				fetchModelsDevPayload(options),
				dynamicFetcher ? fetchDynamicSpecs(dynamicFetcher) : undefined,
			])
		: undefined;
	using rowTurn = fetched ? takeModelCacheRowTurn(cacheProviderId, dbPath) : undefined;
	const [fetchedModelsDevModels, dynamicFetch] = fetched
		? await Promise.all([buildModelsDevModels(options, fetched[0]), fetched[1] && buildDynamicModels(fetched[1])])
		: [null, undefined];
	if (rowTurn) {
		await rowTurn.ready;
		({
			cache,
			isAuthoritativeDynamicCache,
			usableCachedModels,
			cacheFingerprintMatches,
			cacheAdditiveStaticModelIds,
		} = await readCacheState());
	}
	const fetchedDynamicModels = dynamicFetch?.models ?? null;
	const modelsDevFetchSucceeded = fetchedModelsDevModels !== null;
	const normalizedModelsDevModels = fetchedModelsDevModels?.models ?? [];
	const modelsDevModels = modelsDevAdditiveStaticModelIds
		? normalizedModelsDevModels.filter(model => !modelsDevAdditiveStaticModelIds.has(model.id))
		: normalizedModelsDevModels;
	const dynamicFetchSucceeded = fetchedDynamicModels !== null;
	if (dynamicFetchSucceeded) options.knownListings?.add(cacheProviderId);
	/**
	 * Whether a list stands behind the endpoint's cache key when this cycle fetched none: the
	 * cached row's mark (`CacheEntry.listed`; for a row this build reads as absent, such as
	 * another app version's, the key's mark, `readModelCacheListed`), or a list this session
	 * fetched that the cache could not keep (`knownListings`).
	 */
	const listedBehind = (entry: { readonly listed: boolean } | null): boolean =>
		(entry ? entry.listed : readModelCacheListed(cacheProviderId, dbPath)) ||
		(options.knownListings?.has(cacheProviderId) ?? false);
	const anyRemoteFetchSucceeded = modelsDevFetchSucceeded || dynamicFetchSucceeded;
	const allConfiguredRemoteFetchesSucceeded =
		hasRemoteFetcher &&
		(!hasModelsDevFetcher || modelsDevFetchSucceeded) &&
		(!hasDynamicFetcher || dynamicFetchSucceeded);
	const authoritativeDynamicFetchSucceeded = dynamicModelsAuthoritative && dynamicFetchSucceeded;
	const remoteResolutionComplete = authoritativeDynamicFetchSucceeded || allConfiguredRemoteFetchesSucceeded;
	// The roster an authoritative fetch last stored is the endpoint's last answer.
	// Like a live answer it sits over the shared catalog, so it is laid on last,
	// and its limits are the endpoint's even across a catalog upgrade.
	const retainedRoster = !dynamicFetchSucceeded && isAuthoritativeDynamicCache && usableCachedModels.length > 0;
	const preparedCacheModels = remoteResolutionComplete
		? []
		: prepareCacheModelsForStaticMismatch(
				usableCachedModels,
				staticModels,
				cacheFingerprintMatches,
				options.dropCachedModelIdsOnStaticMismatch,
				retainedRoster && (options.retainedRowsAuthoritative ?? false),
			);
	const cacheModels = cacheAdditiveStaticModelIds
		? preparedCacheModels.filter(model => !cacheAdditiveStaticModelIds.has(model.id))
		: preparedCacheModels;
	const dynamicModels = fetchedDynamicModels?.models ?? [];
	// A successful empty endpoint result stays authoritative for THIS cycle (so an
	// intentional catalog emptying still prunes removed models downstream), but
	// is NOT pinned into the cache as authoritative — that would suppress the
	// short retry that recovers a transient empty response (#6620). Shared
	// models.dev snapshots may be empty for one provider and remain authoritative.
	const cacheAuthoritative = hasDynamicFetcher
		? dynamicFetchSucceeded &&
			dynamicModels.length > 0 &&
			(dynamicModelsAuthoritative || !hasModelsDevFetcher || modelsDevFetchSucceeded)
		: modelsDevFetchSucceeded;
	const mergedWithCache = await mergeCachedModels(staticModels, retainedRoster ? [] : cacheModels, {
		authority: mergeAuthority,
		matchesStatic: cacheFingerprintMatches,
	});
	const mergedWithModelsDev = await mergeDynamicModels(
		mergedWithCache,
		modelsDevModels,
		mergeAuthority,
		fetchedModelsDevModels ?? undefined,
	);
	const catalogMetricsSource = modelsDevFetchSucceeded ? normalizedModelsDevModels : preparedCacheModels;
	const mergedWithCatalogMetrics = (
		modelsDevFetchSucceeded ? modelsDevAdditiveStaticModelIds : cacheAdditiveStaticModelIds
	)
		? await runInSlices(catalogMetricsSteps(mergedWithModelsDev, catalogMetricsSource))
		: mergedWithModelsDev;
	const mergedModels = retainedRoster
		? await mergeCachedModels(mergedWithCatalogMetrics, cacheModels, {
				authority: mergeAuthority,
				matchesStatic: cacheFingerprintMatches,
			})
		: await mergeDynamicModels(
				mergedWithCatalogMetrics,
				dynamicModels,
				mergeAuthority,
				fetchedDynamicModels ?? undefined,
				true,
			);
	// A listed-only row (a seed at a redirected endpoint) stays only when this cycle's listing,
	// or with no successful fetch a known list (`listedBehind`), holds it; with neither, it stays
	// with the catalog. A snapshot written after a failed first list is no list.
	const offeredModels = withoutUnlistedModels(
		mergedModels,
		dynamicFetchSucceeded ? dynamicModels : preparedCacheModels,
		dynamicFetchSucceeded || listedBehind(cache) ? options.listedOnlyModelIds : undefined,
	);
	const models = await runInSlices(
		collapseBuiltVariantsSteps(
			authoritativeDynamicFetchSucceeded
				? retainModelIds(offeredModels, dynamicModels, options.dynamicKindsAuthoritative)
				: retainedRoster
					? retainModelIds(offeredModels, usableCachedModels, options.dynamicKindsAuthoritative)
					: offeredModels,
		),
	);
	const resolutionAuthoritative = !hasRemoteFetcher || remoteResolutionComplete || shouldUseFreshCacheAsAuthoritative;
	const remoteUpdatedAt = anyRemoteFetchSucceeded ? now() : undefined;
	if (shouldFetchFromNetwork && (options.shouldWriteCache?.() ?? true)) {
		// The list marker says whether a successful listing stands behind the snapshot: this
		// cycle's, or a known one (`listedBehind`), which a write after a failed fetch carries forward.
		const cacheListed = listedBehind(cache);
		const persist = (updatedAt: number, snapshot: Model<TApi>[], authoritative: boolean, listed: boolean) =>
			writeModelCacheInSlices(
				cacheProviderId,
				updatedAt,
				snapshot,
				authoritative,
				staticFingerprint,
				dbPath,
				staticModels,
				restorableHeaderFallback,
				options.shouldWriteCache,
				listed,
			);
		// A retained roster is still the endpoint's last authoritative answer, also
		// where re-merging it with today's static catalog changed its payload: the
		// payload keeps that authority (`CacheEntry.payloadAuthoritative`) and only
		// the freshness side row records the failed refresh.
		const persistRetained = async (snapshot: Model<TApi>[], storedAt: number, failedAt: number, listed: boolean) => {
			await persist(storedAt, snapshot, true, listed);
			await persist(failedAt, snapshot, false, listed);
		};
		if (anyRemoteFetchSucceeded) {
			if (retainedRoster) await persistRetained(models, cache!.updatedAt, remoteUpdatedAt!, cacheListed);
			else await persist(remoteUpdatedAt!, models, cacheAuthoritative, dynamicFetchSucceeded || cacheListed);
		} else {
			// Remote fetch failed. Re-persist any prior catalog as a
			// non-authoritative snapshot so stale state stays visible while the
			// retry backoff applies. When there is no prior cache and nothing to
			// preserve (a discovery-only provider on its first failed fetch), leave
			// the row absent rather than writing an empty snapshot: an empty
			// non-authoritative row reads back as a fresh catalog and suppresses
			// refetch for NON_AUTHORITATIVE_RETRY_MS, hiding every discovery-only
			// model until it ages out. Writing nothing lets the next launch retry
			// immediately (#10964). Likewise keep a prior row whose header-bearing
			// models cannot be restored offline: rewriting it would drop them and
			// mark the remainder fresh, while the untouched row keeps forcing a
			// refetch that recovers them (#18227).
			const latestCache = await runInSlices(readModelCacheSteps<TApi>(cacheProviderId, ttlMs, now, dbPath));
			const latestRestoredCache = await restoreCachedModelHeaders(
				latestCache?.models ?? cache?.models ?? [],
				staticModels,
				latestCache?.headerOmittedModelIds ?? cache?.headerOmittedModelIds ?? [],
				latestCache?.unrestorableHeaderModelIds ?? cache?.unrestorableHeaderModelIds ?? [],
				latestCache?.legacyHeaderRestoreMarkers ?? cache?.legacyHeaderRestoreMarkers ?? false,
				restorableHeaderFallback,
				options.restoreCachedHeaders,
			);
			const latestIncompatibleSeeds = incompatibleSeedIds(
				options.providerId,
				options.listedOnlyModelIds,
				(latestCache ?? cache)?.staticFingerprint,
			);
			const latestUsableCacheModels = latestRestoredCache.models.filter(
				model => !latestRestoredCache.unresolvedModelIds.has(model.id) && !latestIncompatibleSeeds?.has(model.id),
			);
			const retainsLatestRoster = isAuthoritativeDynamicCache && latestUsableCacheModels.length > 0;
			const preparedLatestCacheModels = prepareCacheModelsForStaticMismatch(
				latestUsableCacheModels,
				staticModels,
				cacheFingerprintMatches,
				options.dropCachedModelIdsOnStaticMismatch,
				retainsLatestRoster && (options.retainedRowsAuthoritative ?? false),
			);
			const latestCacheModels = cacheAdditiveStaticModelIds
				? preparedLatestCacheModels.filter(model => !cacheAdditiveStaticModelIds.has(model.id))
				: preparedLatestCacheModels;
			const mergedFallbackModels = await mergeDynamicModels(
				await mergeCachedModels(staticModels, latestCacheModels, {
					authority: mergeAuthority,
					matchesStatic: cacheFingerprintMatches,
				}),
				modelsDevModels,
				mergeAuthority,
			);
			const latestListing = latestCache ?? cache;
			const offeredFallbackModels = withoutUnlistedModels(
				mergedFallbackModels,
				preparedLatestCacheModels,
				listedBehind(latestListing) ? options.listedOnlyModelIds : undefined,
			);
			const fallbackSnapshotModels = await runInSlices(
				collapseBuiltVariantsSteps(
					retainsLatestRoster
						? retainModelIds(offeredFallbackModels, latestUsableCacheModels, options.dynamicKindsAuthoritative)
						: offeredFallbackModels,
				),
			);
			if (
				latestRestoredCache.unresolvedModelIds.size === 0 &&
				(fallbackSnapshotModels.length > 0 || latestCache !== null || cache !== null)
			) {
				const latestListed = listedBehind(latestListing);
				if (retainsLatestRoster) {
					await persistRetained(fallbackSnapshotModels, latestListing!.updatedAt, now(), latestListed);
				} else {
					await persist(now(), fallbackSnapshotModels, false, latestListed);
				}
			}
		}
	}
	const cacheContributed = cacheModels.length > 0;
	const source: ModelResolutionSource = dynamicFetchSucceeded
		? "provider"
		: modelsDevFetchSucceeded
			? "models.dev"
			: cacheContributed
				? "cache"
				: "bundled";
	return {
		models,
		stale: !resolutionAuthoritative,
		source,
		...(remoteUpdatedAt !== undefined
			? { updatedAt: remoteUpdatedAt }
			: cacheContributed && cache
				? { updatedAt: cache.updatedAt }
				: {}),
		...(dynamicFetch?.error !== undefined ? { fetchError: dynamicFetch.error } : {}),
		...(retainedRoster ? { retainedRoster } : {}),
	};
}

/**
 * Materialized discovery rows plus provenance captured from their specs: a kind present
 * before policy can supply a KDL kind, and a row its listing left unnamed (`unnamedListing`),
 * which `buildModel` does not carry.
 */
type DiscoveredModelSet<TApi extends Api> = DiscoveredProvenance<TApi> & { models: Model<TApi>[] };

/** What a discovery source said about its rows beyond the rows themselves. */
interface DiscoveredProvenance<TApi extends Api> {
	explicitKindModels: ReadonlySet<Model<TApi>>;
	unnamedModels: ReadonlySet<Model<TApi>>;
}

async function fetchModelsDevPayload<TApi extends Api, TModelsDevPayload>(
	options: ModelManagerOptions<TApi, TModelsDevPayload>,
): Promise<{ payload: TModelsDevPayload } | null> {
	if (!options.modelsDev) {
		return null;
	}
	try {
		return { payload: await options.modelsDev.fetch() };
	} catch {
		return null;
	}
}

async function buildModelsDevModels<TApi extends Api, TModelsDevPayload>(
	options: ModelManagerOptions<TApi, TModelsDevPayload>,
	fetched: { payload: TModelsDevPayload } | null,
): Promise<DiscoveredModelSet<TApi> | null> {
	if (!fetched || !options.modelsDev) {
		return null;
	}
	try {
		// Every provider that maps this shared payload resumes here in the same turn.
		while (sliceExpired()) await nextSlice();
		return await buildDiscoveredModelSpecs<TApi>(options.modelsDev.map(fetched.payload, options.providerId));
	} catch {
		return null;
	}
}

async function fetchDynamicSpecs<TApi extends Api>(
	fetcher: () => Promise<readonly ModelSpec<TApi>[] | null>,
): Promise<{ specs: readonly ModelSpec<TApi>[] | null; error?: string }> {
	try {
		return { specs: await fetcher() };
	} catch (error) {
		return { specs: null, error: error instanceof Error ? error.message : String(error) };
	}
}

async function buildDynamicModels<TApi extends Api>(fetched: {
	specs: readonly ModelSpec<TApi>[] | null;
	error?: string;
}): Promise<{ models: DiscoveredModelSet<TApi> | null; error?: string }> {
	if (fetched.specs === null) {
		return fetched.error === undefined ? { models: null } : { models: null, error: fetched.error };
	}
	try {
		return { models: await buildDiscoveredModelSpecs<TApi>(fetched.specs) };
	} catch (error) {
		return { models: null, error: error instanceof Error ? error.message : String(error) };
	}
}

function shouldFetchRemoteSources(
	strategy: ModelRefreshStrategy,
	hasFreshCache: boolean,
	hasAuthoritativeCache: boolean,
	cacheAgeMs: number,
): boolean {
	if (strategy === "offline") {
		return false;
	}
	if (strategy === "online") {
		return true;
	}
	// online-if-uncached: skip fetch if cache is fresh.
	// For non-authoritative caches (dynamic fetch previously failed),
	// use a shorter retry interval instead of retrying every startup.
	if (!hasFreshCache) {
		return true;
	}
	if (!hasAuthoritativeCache) {
		return cacheAgeMs >= NON_AUTHORITATIVE_RETRY_MS;
	}
	return false;
}

function prepareCacheModelsForStaticMismatch<TApi extends Api>(
	models: readonly Model<TApi>[],
	staticModels: readonly Model<TApi>[],
	cacheFingerprintMatches: boolean,
	ids: readonly string[] | undefined,
	endpointRoster = false,
): Model<TApi>[] {
	// A retained roster of an endpoint whose description wins is that endpoint's
	// last answer: its rows stay whole across a catalog upgrade (limits, input,
	// reasoning, effort ladder and wire overrides) and merge over the new catalog
	// row, until the endpoint answers again.
	if (models.length === 0) {
		return [];
	}
	if (cacheFingerprintMatches || endpointRoster) {
		return [...models];
	}

	const droppedIds = ids && ids.length > 0 ? new Set(ids) : undefined;
	const staticIds = staticModels.length > 0 ? new Set(staticModels.map(model => model.id)) : undefined;
	const sanitizedModels: Model<TApi>[] = [];
	for (const model of models) {
		if (droppedIds?.has(model.id)) {
			continue;
		}
		sanitizedModels.push(staticIds?.has(model.id) ? { ...model, contextWindow: null, maxTokens: null } : model);
	}
	return sanitizedModels;
}

/** Fills catalog metrics from `catalogModels`: the index is one unit, then one unit per model. */
function* catalogMetricsSteps<TApi extends Api>(
	models: Model<TApi>[],
	catalogModels: readonly Model<TApi>[],
): Generator<void, Model<TApi>[], undefined> {
	if (models.length === 0 || catalogModels.length === 0) return models;
	const index = new CatalogMetricsIndex(catalogModels);
	yield;
	return yield* applyCatalogMetricsSteps(models, index);
}

/**
 * Whether a dynamic-row field replaces the fallback: never (`false`, merged
 * additively), always (`true`), or where the row's endpoint described it
 * (`"described"`).
 */
export type DynamicFieldAuthority = boolean | "described";

/**
 * Which dynamic-row fields replace the existing row outright instead of
 * merging additively. Set per provider by `ModelManagerOptions`.
 */
interface DynamicMergeAuthority {
	readonly input: DynamicFieldAuthority;
	readonly reasoning: DynamicFieldAuthority;
	readonly cost: boolean;
	/** Static display names by id that override dynamic rows (`keepStaticNames`). */
	readonly staticNames: ReadonlyMap<string, string> | undefined;
}

/**
 * `dynamicModels` laid over `baseModels`. `takesWireIds` says the dynamic rows
 * name the ids the provider's endpoint listed (a discovery result, or a cached
 * one), so an authored runner they keep takes its wire ids from them. Each
 * same-id merge rebuilds the model, so each one is a slice unit.
 */
async function mergeDynamicModels<TApi extends Api>(
	baseModels: readonly Model<TApi>[],
	dynamicModels: readonly Model<TApi>[],
	authority: DynamicMergeAuthority,
	provenance?: DiscoveredProvenance<TApi>,
	takesWireIds = false,
): Promise<Model<TApi>[]> {
	// Empty-side fast paths: `mergeDynamicModels(base, [])` is the common shape
	// after we've already merged the first pair, and `(...)` with no base
	// happens for providers without static catalogs.
	if (dynamicModels.length === 0) return baseModels.length === 0 ? [] : [...baseModels];
	if (baseModels.length === 0) return [...dynamicModels];
	const merged = new Map<string, Model<TApi>>(baseModels.map(model => [model.id, model]));
	for (const dynamicModel of dynamicModels) {
		if (!dynamicModel?.id) {
			continue;
		}
		const existingModel = merged.get(dynamicModel.id);
		if (!existingModel) {
			merged.set(dynamicModel.id, dynamicModel);
			continue;
		}
		// A policy-derived kind on a chat row is not permission to replace an
		// authored runner. Only a kind present before materialization can do so.
		if (modelKind(existingModel) !== "chat" && !provenance?.explicitKindModels.has(dynamicModel)) {
			// The runner keeps its route and fields, but it is sent under the ids the
			// endpoint listed: the discovered row's wire id and routed effort ids, which
			// replace a cached runner's earlier ones in either direction.
			if (takesWireIds) merged.set(dynamicModel.id, sentAsListed(existingModel, dynamicModel));
			continue;
		}
		while (sliceExpired()) await nextSlice();
		merged.set(
			dynamicModel.id,
			mergeDynamicModel(
				existingModel,
				dynamicModel,
				authority,
				provenance?.unnamedModels.has(dynamicModel) === true,
			),
		);
	}
	return Array.from(merged.values());
}

/**
 * `runner` sent under the wire ids of `listed`, the row its endpoint listed: its
 * own id or an alias's target, and each routed effort id when `listed` carries
 * routes. `runner` itself when they already match.
 */
function sentAsListed<TApi extends Api>(runner: Model<TApi>, listed: Model<TApi>): Model<TApi> {
	const requestModelId = listed.requestModelId === runner.id ? undefined : listed.requestModelId;
	const routing = listed.thinking?.effortRouting;
	const runnerRouting = runner.thinking?.effortRouting;
	const wireChanged = (runner.requestModelId ?? runner.id) !== (requestModelId ?? runner.id);
	const routingChanged =
		routing !== undefined &&
		runner.thinking !== undefined &&
		(Object.keys(routing).length !== Object.keys(runnerRouting ?? {}).length ||
			Object.entries(routing).some(
				([effort, wireId]) => runnerRouting?.[effort as keyof typeof routing] !== wireId,
			));
	if (!wireChanged && !routingChanged) return runner;
	// Rebuilt from spec stage, so the sparse authored compat stays sparse.
	const spec = toModelSpec(runner);
	return buildModel({
		...spec,
		requestModelId,
		...(routingChanged && spec.thinking && { thinking: { ...spec.thinking, effortRouting: routing } }),
	});
}

/**
 * Lays cached rows over the static catalog. A snapshot written against this
 * static catalog (`matchesStatic`) is already that catalog merged with live
 * discovery, so its rows replace same-id static rows verbatim; re-merging would
 * only rebuild them and churn the persisted payload. A snapshot from another
 * static catalog re-merges so upgraded bundled metadata applies.
 */
async function mergeCachedModels<TApi extends Api>(
	staticModels: readonly Model<TApi>[],
	cacheModels: readonly Model<TApi>[],
	options: { authority: DynamicMergeAuthority; matchesStatic: boolean },
): Promise<Model<TApi>[]> {
	if (!options.matchesStatic) {
		return mergeDynamicModels(staticModels, cacheModels, options.authority, undefined, true);
	}
	const merged = new Map<string, Model<TApi>>(staticModels.map(model => [model.id, model]));
	for (const cachedModel of cacheModels) merged.set(cachedModel.id, cachedModel);
	return Array.from(merged.values());
}

function retainModelIds<TApi extends Api>(
	models: readonly Model<TApi>[],
	retainedModels: readonly Model<TApi>[],
	allKinds = false,
): Model<TApi>[] {
	if (models.length === 0) return [];
	const retainedIds = new Set(retainedModels.map(model => model.id));
	return models.filter(model => (!allKinds && modelKind(model) !== "chat") || retainedIds.has(model.id));
}

/**
 * `models` without each row `listedOnlyIds` names that `listedModels`, the endpoint's
 * listing or the cached snapshot of one, does not hold.
 */
function withoutUnlistedModels<TApi extends Api>(
	models: readonly Model<TApi>[],
	listedModels: readonly Model<TApi>[],
	listedOnlyIds: ReadonlySet<string> | undefined,
): readonly Model<TApi>[] {
	if (!listedOnlyIds?.size || models.length === 0) return models;
	const listedIds = new Set(listedModels.map(model => model.id));
	return models.filter(model => !listedOnlyIds.has(model.id) || listedIds.has(model.id));
}

const LISTED_MODEL_CACHE_TAG = ":listed:";

/** The listing tag's prefix for these seeds, the list whose indices a scoped tag counts. */
function seedListingTagPrefix(seeds: readonly ModelSpec<Api>[]): string {
	return `${LISTED_MODEL_CACHE_TAG}${Bun.hash(seeds.map(seed => seed.id).join("\0")).toString(36)}`;
}

/**
 * The cache tag of a snapshot written under the listing gate, at an endpoint redirected away from
 * the provider's own (where `required` is defined, also when empty). It records the seeds whose
 * requests went to that endpoint, so that its listing gated them: every seed, or the indices of
 * those an API-scoped override sent there. An untagged snapshot predates the gate.
 */
export function listedModelCacheTag(provider: string, required: ReadonlySet<string> | undefined): string {
	if (!required) return "";
	const seeds = seedModels(provider);
	const prefix = seedListingTagPrefix(seeds);
	if (seeds.every(seed => required.has(seed.id))) return prefix;
	const sent = seeds.flatMap((seed, index) => (required.has(seed.id) ? [index.toString(36)] : []));
	return `${prefix}:${sent.join(".")}`;
}

/** `fingerprint` without its listing tag: the static catalog and merge policy it was written against. */
export function withoutListedModelCacheTag(fingerprint: string): string {
	const at = fingerprint.indexOf(LISTED_MODEL_CACHE_TAG);
	return at < 0 ? fingerprint : fingerprint.slice(0, at);
}

/** The seeds a snapshot's listing tag records as sent to its endpoint; undefined without a record of these seeds. */
function taggedSeedIds(seeds: readonly ModelSpec<Api>[], fingerprint: string): ReadonlySet<string> | undefined {
	const prefix = seedListingTagPrefix(seeds);
	const at = fingerprint.indexOf(LISTED_MODEL_CACHE_TAG);
	if (at < 0 || !fingerprint.startsWith(prefix, at)) return undefined;
	const indices = fingerprint.slice(at + prefix.length);
	if (indices === "") return new Set(seeds.map(seed => seed.id));
	if (!indices.startsWith(":")) return undefined;
	const ids = new Set<string>();
	if (indices === ":") return ids;
	for (const index of indices.slice(1).split(".")) {
		const seed = /^[0-9a-z]+$/.test(index) ? seeds[Number.parseInt(index, 36)] : undefined;
		if (!seed) return undefined;
		ids.add(seed.id);
	}
	return ids;
}

/**
 * The seeds whose cached rows prove nothing where their requests go now. A seed whose requests
 * still go where the snapshot's tag records keeps its row, also after an API-scope change. One
 * the change moved does not: a vendor row does not show that the endpoint lists the seed, and an
 * endpoint row does not show how the vendor serves it. A snapshot with no record of the current
 * seeds (untagged, or tagged for another seed list) proves no seed's listing.
 */
export function incompatibleSeedIds(
	provider: string,
	required: ReadonlySet<string> | undefined,
	fingerprint: string | undefined,
): ReadonlySet<string> | undefined {
	if (!required || fingerprint === undefined) return undefined;
	const seeds = seedModels(provider);
	const sent = taggedSeedIds(seeds, fingerprint);
	const moved = seeds.filter(seed => !sent || sent.has(seed.id) !== required.has(seed.id));
	return moved.length ? new Set(moved.map(seed => seed.id)) : undefined;
}

const MODEL_CACHE_FINGERPRINT_VERSION = `merge-v5:${VERSION}`;

/**
 * Merge policy that is part of a cache's identity in
 * {@link fingerprintStaticModels}: `authoritative` when dynamic discovery owns
 * the catalog, `additive` when the shared catalog may only add ids. The flags
 * compose; snapshots written under different policies never match.
 */
export interface StaticFingerprintPolicy {
	authoritative?: boolean;
	additive?: boolean;
}

/**
 * Return the versioned content identity for a static provider slice. Callers
 * may mutate or freeze their arrays, so every call observes current content
 * and never attaches a stale sidecar fingerprint to caller-owned data.
 */
export function fingerprintStaticModels<TApi extends Api>(
	models: readonly (ModelSpec<TApi> | Model<TApi>)[],
	policy: StaticFingerprintPolicy = {},
): string {
	return runToCompletion(fingerprintStaticModelsSteps(models, policy));
}

/**
 * {@link fingerprintStaticModels} with one slice unit per model: one
 * `JSON.stringify` of a large catalog holds the event loop for tens of
 * milliseconds. The hashed text is exactly `JSON.stringify(models)`, which
 * joins its elements' own serializations, so the fingerprint does not change.
 */
export function* fingerprintStaticModelsSteps<TApi extends Api>(
	models: readonly (ModelSpec<TApi> | Model<TApi>)[],
	policy: StaticFingerprintPolicy = {},
): Generator<void, string, undefined> {
	const policyKey = `${policy.authoritative ? ":authoritative" : ""}${policy.additive ? ":additive" : ""}`;
	if (models.length === 0) return `${MODEL_CACHE_FINGERPRINT_VERSION}${policyKey}:empty`;
	const elements: string[] = [];
	for (let index = 0; index < models.length; index++) {
		yield;
		// An element JSON cannot represent serializes as `null` inside an array.
		elements.push(JSON.stringify(models[index]) ?? "null");
	}
	yield;
	const text = `[${elements.join(",")}]`;
	yield;
	return `${MODEL_CACHE_FINGERPRINT_VERSION}${policyKey}:${Bun.hash(text).toString(36)}`;
}

/**
 * `dynamicModel` laid over `existingModel`. `unnamed`: the dynamic row's listing left it unnamed,
 * so it carries its listed id as its name only until the existing row names it.
 */
function mergeDynamicModel<TApi extends Api>(
	existingModel: Model<TApi>,
	dynamicModel: Model<TApi>,
	authority: DynamicMergeAuthority,
	unnamed: boolean,
): Model<TApi> {
	// When discovery resolves the same model id to a different endpoint (e.g.
	// a GitHub Copilot business/enterprise host), the bundled reference's
	// capabilities are pinned to another endpoint and no longer apply.
	// `authority.input` carries the descriptor's declaration that a
	// provider's discovery rows are the deployment's whole truth for input
	// modality (Copilot's pre-applied `supports.vision` fallback, DeepInfra's
	// `vision`/`vlm` tags, CoralBricks' authoritative `supports_image_input`
	// flag): without it, a live row that dropped image support would keep the
	// bundled reference's image support and the agent would go on sending
	// images to a now text-only route.
	const endpointChanged = existingModel.baseUrl !== dynamicModel.baseUrl;
	const describedInput = dynamicModel.endpointDescription?.input;
	const supportsImage =
		authority.input === "described"
			? describedInput !== undefined
				? describedInput.includes("image")
				: existingModel.input.includes("image") || dynamicModel.input.includes("image")
			: endpointChanged || authority.input
				? dynamicModel.input.includes("image")
				: existingModel.input.includes("image") || dynamicModel.input.includes("image");
	// A live row that trusts only its own thinking (e.g. CoralBricks' advertised
	// ladder, or a row whose every effort variant its endpoint does not list) must
	// not inherit the fallback's dial. Cached rows lose an explicit
	// `thinking: undefined` to JSON, so the spread alone would.
	const liveCompat = dynamicModel.compatConfig;
	const trustsOwnThinking =
		dynamicModel.effortsUnlisted === true ||
		(liveCompat !== undefined &&
			"trustExplicitThinkingOnly" in liveCompat &&
			liveCompat.trustExplicitThinkingOnly === true);
	// Providers with authoritative reasoning metadata, and a row that trusts only its
	// own thinking, must not regain a stale bundled dial after explicitly reporting no
	// reasoning. A described row keeps the fallback's reasoning unless its endpoint
	// stated none. Others retain the additive fallback for discovery that omits capabilities.
	const reasoning =
		authority.reasoning === true || trustsOwnThinking
			? dynamicModel.reasoning
			: authority.reasoning === "described"
				? dynamicModel.endpointDescription?.reasoning !== false &&
					(existingModel.reasoning || dynamicModel.reasoning)
				: existingModel.reasoning || dynamicModel.reasoning;
	const longContextCost = dynamicModel.cost.longContext ?? existingModel.cost.longContext;
	const timeBasedCost = dynamicModel.cost.timeBased ?? existingModel.cost.timeBased;
	const existingHeaders = existingModel.resolveHeaders ?? existingModel.headers;
	const dynamicHeaders = dynamicModel.resolveHeaders ?? dynamicModel.headers;
	let resolveHeaders = dynamicModel.resolveHeaders ?? existingModel.resolveHeaders;
	if (resolveHeaders && existingHeaders && dynamicHeaders && existingHeaders !== dynamicHeaders) {
		resolveHeaders = async signal => {
			const previous = typeof existingHeaders === "function" ? await existingHeaders(signal) : existingHeaders;
			const next = typeof dynamicHeaders === "function" ? await dynamicHeaders(signal) : dynamicHeaders;
			return { ...previous, ...next };
		};
	}
	// Re-build from spec stage: sparse compat comes from `compatConfig` (the
	// verbatim override vocabulary), never the resolved `compat` record. The
	// override is transport-scoped, so a bundled row authored for one API must
	// not follow an id whose discovered route moved: Copilot's chat-completions
	// rows carry `supportsReasoningEffort: false`, which would silently strip
	// the effort dial once the id is pinned to Responses (#12901).
	const compat =
		dynamicModel.compatConfig ?? (dynamicModel.api === existingModel.api ? existingModel.compatConfig : undefined);
	// A ladder an endpoint lists without a word on the lock keeps the fallback's
	// lock. Its word is `reasoning_required`, `mandatory: true` or, on a row
	// that sends it as the off-switch, a listed `none`; withAdvertisedEfforts
	// records each as the live row's `requiresEffort`.
	const liveThinking = dynamicModel.thinking;
	const fallbackLock = existingModel.thinking?.requiresEffort;
	const keepsFallbackLock =
		authority.reasoning === "described" &&
		!trustsOwnThinking &&
		liveThinking !== undefined &&
		liveThinking.requiresEffort === undefined &&
		fallbackLock !== undefined;
	return buildModel({
		...existingModel,
		...dynamicModel,
		name:
			authority.staticNames?.get(dynamicModel.id) ??
			(unnamed ? existingModel.name : preferDiscoveryName(dynamicModel.name, existingModel.name, dynamicModel.id)),
		reasoning,
		...(trustsOwnThinking ? { thinking: dynamicModel.thinking } : {}),
		...(keepsFallbackLock ? { thinking: { ...liveThinking, requiresEffort: fallbackLock } } : {}),
		input: supportsImage ? ["text", "image"] : ["text"],
		cost: {
			input: preferDiscoveryCost(dynamicModel.cost.input, existingModel.cost.input, authority.cost),
			output: preferDiscoveryCost(dynamicModel.cost.output, existingModel.cost.output, authority.cost),
			cacheRead: preferDiscoveryCost(dynamicModel.cost.cacheRead, existingModel.cost.cacheRead, authority.cost),
			cacheWrite: preferDiscoveryCost(dynamicModel.cost.cacheWrite, existingModel.cost.cacheWrite, authority.cost),
			...(longContextCost ? { longContext: longContextCost } : {}),
			...(timeBasedCost ? { timeBased: timeBasedCost } : {}),
		},
		contextWindow: preferDiscoveryLimit(dynamicModel.contextWindow, existingModel.contextWindow),
		maxTokens: preferDiscoveryLimit(dynamicModel.maxTokens, existingModel.maxTokens),
		headers: resolveHeaders
			? undefined
			: dynamicModel.headers
				? { ...existingModel.headers, ...dynamicModel.headers }
				: existingModel.headers,
		resolveHeaders,
		compat,
		contextPromotionTarget: dynamicModel.contextPromotionTarget ?? existingModel.contextPromotionTarget,
	} as ModelSpec<TApi>);
}

/**
 * A zero discovery price usually means "not reported", so the fallback wins
 * unless the provider declared its live prices authoritative (`zeroIsPrice`).
 */
function preferDiscoveryCost(discoveryCost: number, fallbackCost: number, zeroIsPrice: boolean): number {
	if (Number.isFinite(discoveryCost) && (discoveryCost > 0 || (zeroIsPrice && discoveryCost === 0))) {
		return discoveryCost;
	}
	return fallbackCost;
}

function preferDiscoveryName(discoveryName: string, fallbackName: string, modelId: string): string {
	const normalizedDiscoveryName = discoveryName.trim();
	if (normalizedDiscoveryName.length === 0) {
		return fallbackName;
	}
	if (normalizedDiscoveryName === modelId && fallbackName !== modelId) {
		return fallbackName;
	}
	return normalizedDiscoveryName;
}

function preferDiscoveryLimit(discoveryLimit: number, fallbackLimit: number): number;
function preferDiscoveryLimit(discoveryLimit: number | null, fallbackLimit: number | null): number | null;
function preferDiscoveryLimit(discoveryLimit: number | null, fallbackLimit: number | null): number | null {
	if (discoveryLimit === null || !Number.isFinite(discoveryLimit) || discoveryLimit <= 0) {
		return fallbackLimit;
	}
	if (discoveryLimit === 4096 && fallbackLimit !== null && fallbackLimit > discoveryLimit) {
		return fallbackLimit;
	}
	return discoveryLimit;
}

/**
 * Materializes a remote source's rows, one slice unit per row. A row
 * `buildModel` rejects (an id newer than this build's rule tree that lands on
 * an equal-rank overlap) is skipped with a warning instead of discarding the
 * source's other rows.
 *
 * @throws the first build error when rows were present but none built, so the
 * caller treats the source as failed (cache/static fallback) rather than as an
 * intentionally empty catalog that an authoritative provider would prune to.
 */
async function buildDiscoveredModelSpecs<TApi extends Api>(values: unknown): Promise<DiscoveredModelSet<TApi>> {
	const models: Model<TApi>[] = [];
	const explicitKindModels = new Set<Model<TApi>>();
	const unnamedModels = new Set<Model<TApi>>();
	if (!Array.isArray(values)) {
		return { models, explicitKindModels, unnamedModels };
	}
	const failures: unknown[] = [];
	for (const value of values) {
		while (sliceExpired()) await nextSlice();
		if (!ModelSpecShape.allows(value)) continue;
		const item = value as ModelSpec<TApi>;
		let model: Model<TApi>;
		try {
			model = buildModel(item);
		} catch (error) {
			failures.push(error);
			logger.warn("model discovery skipped a model that failed to build", {
				provider: item.provider,
				model: item.id,
				error: error instanceof Error ? error.message : String(error),
			});
			continue;
		}
		models.push(model);
		if (item.kind !== undefined) explicitKindModels.add(model);
		if (item.unnamedListing === true) unnamedModels.add(model);
	}
	if (models.length === 0 && failures.length > 0) throw failures[0];
	return { models, explicitKindModels, unnamedModels };
}

/** Finite rates; 0 and negatives stay valid. */
const FiniteTokenCost = type({ input: "number", output: "number", cacheRead: "number", cacheWrite: "number" });
/** Discovery output is built in memory, so optional fields may be present as `undefined`. */
const ModelSpecShape = type({
	id: "string > 0",
	name: "string > 0",
	api: "string > 0",
	provider: "string > 0",
	// Providers such as Azure resolve the deployment endpoint at request time.
	baseUrl: "string",
	reasoning: "boolean",
	input: "('text' | 'image')[] > 0",
	cost: FiniteTokenCost.and({
		"timeBased?": TimeBasedCostShape.or("undefined"),
		"longContext?": FiniteTokenCost.and({ inputThreshold: "number > 0" }).or("undefined"),
	}),
	contextWindow: "number > 0 | null",
	maxTokens: "number > 0 | null",
});
