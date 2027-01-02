import { isProviderCatalogEndpointUrl } from "../compat/catalog-endpoint";
import { isGeneratedProvider } from "../models";
import { providerEntry } from "../compat/providers";
import { CHARM_HYPER_API_BASE_URL, normalizeCharmHyperBaseUrl } from "../wire/charm-hyper";
import { CODEX_BASE_URL, isOfficialCodexApiUrl } from "../wire/codex";
import { getCodexClientVersion } from "../wire/codex-version";
import { CURSOR_DEFAULT_BASE_URL } from "../wire/cursor";
import { PERSONAL_GITHUB_COPILOT_BASE_URL } from "../wire/github-copilot";
import { decodeKiroCredential, kiroCredentialCacheScope } from "../wire/kiro";
import { normalizeModalBaseUrl } from "../wire/modal";
import {
	SINGULARITYAPI_DEV_API_BASE_URL,
	SINGULARITYAPI_TECH_API_BASE_URL,
	normalizeSingularityApiBaseUrl,
} from "../wire/singularityapi";
import { OTARI_US_BASE_URL } from "../wire/otari";
import { normalizeStencilCloudOrigin } from "../wire/stencil-cloud";

export interface ModelCacheProviderIdOptions {
	apiKey?: string;
	baseUrl?: string;
}

const CREDENTIAL_SCOPED_MODEL_CACHE_PROVIDERS: Readonly<Record<string, true>> = {
	arkanecloud: true,
	neuralwatt: true,
	"opencode-go": true,
	"opencode-zen": true,
	"github-copilot": true,
	"muse-code": true,
	cursor: true,
	// Both SingularityAPI rosters are issued per key, so the namespace must be
	// resolved with the credential (`hydrateCredentialScopedModelCaches`) rather
	// than from the synchronous, credential-less startup read.
	"singularityapi-dev": true,
	"singularityapi-tech": true,
	// Kimi Code's roster is plan-gated and discovery is authoritative, so a
	// shared namespace would serve one plan's ids to another plan's credential.
	"kimi-code": true,
	"kimi-code-global": true,
	// Otari's roster is the set of models one workspace enables, and discovery
	// is authoritative, so a shared namespace would serve one workspace's ids,
	// prices, and limits to another workspace's key for the full TTL.
	otari: true,
	// The pass advertises premium speeds only to a Max workspace.
	stencil: true,
	// LiteLLM virtual keys have different /v1/models rosters on the same proxy.
	litellm: true,
	// Kiro's namespace is scoped per login route (OAuth) or per key and region
	// (API key), so a synchronous bare-provider read would leak another
	// credential's catalog or hide the scoped one.
	kiro: true,
	// Bifrost virtual keys can restrict the gateway's /v1/models roster per key.
	bifrost: true,
	// OpenRouter's keyed roster is the set of models the key's workspace
	// guardrails allow, and discovery is authoritative.
	openrouter: true,
	// SubQ's /v1/models lists the models one key may call and discovery is
	// authoritative, so a shared namespace would serve the previous key's
	// pruned roster to the next key for the full TTL.
	subq: true,
	// A Modal proxy token is workspace-scoped and the roster is the endpoints it
	// may call, so a shared namespace would serve one workspace's ids to another.
	modal: true,
	// A Refuseless key lists its account's private models and bills its
	// account rates, and discovery is authoritative.
	refuseless: true,
	verda: true,
	// A Nexus key's roster is the models its plan includes (Pro/Team vs Ultra/Enterprise),
	// and discovery is authoritative.
	"fireworks-nexus": true,
};

/**
 * A `/login` access token rotates on every refresh, so it is scoped by its account
 * subject; an opaque `sk-omp-…` key names one workspace and is scoped by itself.
 */
function stencilCacheScope(baseUrl: string, apiKey = ""): string {
	return new Bun.CryptoHasher("sha256")
		.update(baseUrl)
		.update("\0")
		.update(jwtCredentialSubject(apiKey) ?? apiKey)
		.digest("hex");
}

/**
 * Cache namespace of the model list one endpoint gives one configured key:
 * `<namespace>:<tag>:<scope hash>`. A list that replaces a provider's catalog
 * (a pi-native gateway, a built-in provider at another endpoint, a
 * vendor-protocol entry, an extension's own discovery) must never answer for
 * another endpoint, key or owner. `apiKey` is the configured value (a literal,
 * env name, or `!command`), never resolved, so startup can name the namespace
 * without running a command; `source` names the extension that supplies the list.
 */
export function resolveEndpointModelCacheProviderId(
	namespace: string,
	tag: string,
	scope: { baseUrl: string; apiKey?: string; source?: string },
): string {
	const baseUrl = scope.baseUrl.trim().replace(/\/+$/, "");
	const parts = [scope.apiKey ?? "", baseUrl];
	if (scope.source !== undefined) parts.unshift(scope.source);
	return `${namespace}:${tag}:${Bun.hash(parts.join("\u0000")).toString(36)}`;
}

/**
 * Cache namespace for a provider's auth-gateway roster (`transport: "pi-native"`).
 * Scoped by gateway and configured bearer: a client-scoped gateway token lists
 * only its granted models and the roster replaces the provider's catalog.
 * Stencil instead uses the resolved credential: the same configured env name can
 * switch workspaces.
 */
export function resolvePiNativeModelCacheProviderId(
	providerId: string,
	scope: { baseUrl: string; apiKey?: string },
): string {
	if (providerId === "stencil") {
		return `stencil:pi-native-v2:${stencilCacheScope(scope.baseUrl.trim().replace(/\/+$/, ""), scope.apiKey)}`;
	}
	return resolveEndpointModelCacheProviderId(providerId, "pi-native-v1", scope);
}

/**
 * The part of a credential-scoped namespace every credential of the provider shares;
 * `undefined` when `cacheProviderId` is not scoped by credential.
 */
export function sharedModelCachePrefix(providerId: string, cacheProviderId: string): string | undefined {
	if (!isCredentialScopedModelCacheProvider(providerId)) return undefined;
	const end = cacheProviderId.lastIndexOf(":");
	return end === -1 ? undefined : cacheProviderId.slice(0, end + 1);
}

/** Whether a provider's model-cache namespace requires its resolved credential. */
export function isCredentialScopedModelCacheProvider(providerId: string): boolean {
	return CREDENTIAL_SCOPED_MODEL_CACHE_PROVIDERS[providerId] === true;
}

export function getDefaultModelDiscoveryBaseUrl(providerId: string): string | undefined {
	switch (providerId) {
		case "charm-hyper":
			return CHARM_HYPER_API_BASE_URL;
		case "coreweave":
			return "https://api.inference.wandb.ai/v1";
		case "gmi-cloud":
			return "https://api.gmi-serving.com/v1";
		case "meta":
		case "muse-code":
			return "https://api.meta.ai/v1";
		case "ollama":
			return "http://127.0.0.1:11434";
		case "litellm":
			return Bun.env.LITELLM_BASE_URL ?? "http://localhost:4000/v1";
		case "modal":
			return normalizeModalBaseUrl(Bun.env.MODAL_BASE_URL);
		case "arkanecloud":
			return "https://console.arkanecloud.com/api/v2";
		case "otari":
			return Bun.env.OTARI_BASE_URL?.trim() || OTARI_US_BASE_URL;
		case "refuseless":
			return "https://api.refuseless.com/v1";
		case "bifrost":
			return Bun.env.BIFROST_BASE_URL?.trim() || "http://localhost:8080/v1";
		case "opencode-go":
			return "https://opencode.ai/inference/go/v1";
		case "opencode-zen":
			return "https://opencode.ai/inference/v1";
		case "vllm":
			return "http://127.0.0.1:8000/v1";
		default:
			return providerEntry(providerId)?.baseUrl;
	}
}

/**
 * Resolve an Ollama model-cache namespace scoped to the normalized discovery endpoint. Literal headers that change
 * the listing, or the full-key scope of a bound key, move it to the exclusive `ollama-models-v2` namespace, so the
 * address-only `ollama-models-v1` row never answers for them.
 */
export function resolveOllamaModelCacheProviderId(
	providerId: string,
	baseUrl?: string,
	scope: { headerScope?: string; credentialScope?: string } = {},
): string {
	const defaultBaseUrl = getDefaultModelDiscoveryBaseUrl("ollama")!;
	let endpoint = defaultBaseUrl;
	try {
		const parsed = new URL(baseUrl ?? defaultBaseUrl);
		const trimmedPath = parsed.pathname.replace(/\/+$/g, "");
		const nativePath = trimmedPath.endsWith("/v1") ? trimmedPath.slice(0, -3) : trimmedPath;
		endpoint = `${parsed.protocol}//${parsed.host}${nativePath}`;
	} catch {
		// Malformed URLs fall back during discovery, so share the default endpoint's cache.
	}
	const hash = Bun.hash(endpoint).toString(36);
	if (!scope.headerScope && !scope.credentialScope) return `${providerId}:ollama-models-v1:${hash}`;
	const credential = scope.credentialScope ? `:${scope.credentialScope}` : "";
	return `${providerId}:ollama-models-v2${scope.headerScope ?? ""}:${hash}${credential}`;
}

/**
 * The `sub` claim of a JWT access token. Cursor and Kimi Code access tokens
 * are JWTs that refresh rotates (new `exp`/`iat`/`jti`) for the same account,
 * so the subject is the stable account scope. Non-JWT keys return undefined.
 */
function jwtCredentialSubject(apiKey: string): string | undefined {
	const parts = apiKey.split(".");
	if (parts.length !== 3 || !parts[1]) return undefined;
	try {
		const payload: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf-8"));
		if (typeof payload !== "object" || payload === null) return undefined;
		const subject = Reflect.get(payload, "sub");
		return typeof subject === "string" && subject.length > 0 ? `sub:${subject}` : undefined;
	} catch {
		return undefined;
	}
}

/** Resolve the cache namespace used by a provider's model-manager options without constructing those options. */
export function resolveModelCacheProviderId(providerId: string, options: ModelCacheProviderIdOptions = {}): string {
	switch (providerId) {
		case "openai-codex": {
			// The backend filters the roster by client version. A Codex-compatible
			// gateway publishes its own roster; discovery is authoritative, so the
			// namespace must follow the endpoint. The official backend's bundled
			// URL keeps an unhashed namespace, so configuring it explicitly or not
			// reads one row.
			// models-v2 (official backend only): earlier builds fell back from
			// `/codex/models` to `/models`, whose ChatGPT Web roster (`-wm` slugs the
			// Codex backend rejects) was cached as authoritative and hid plain Codex
			// models for the full TTL. Gateway namespaces keep their rows, since
			// `/models` is still a valid roster route there.
			const baseUrl = options.baseUrl?.trim().replace(/\/+$/, "");
			if (!baseUrl || baseUrl === CODEX_BASE_URL) return `${providerId}:models-v2:${getCodexClientVersion()}`;
			if (isOfficialCodexApiUrl(baseUrl)) {
				return `${providerId}:models-v2:${getCodexClientVersion()}:${Bun.hash(baseUrl).toString(36)}`;
			}
			return `${providerId}:${getCodexClientVersion()}:${Bun.hash(baseUrl).toString(36)}`;
		}
		case "kiro": {
			// An undecodable credential gets its own namespace, never a shared one.
			if (!options.apiKey) return providerId;
			let scope: string;
			try {
				scope = kiroCredentialCacheScope(decodeKiroCredential(options.apiKey));
			} catch {
				scope = `invalid:${options.apiKey}`;
			}
			return `kiro:models-v2:${Bun.hash(scope).toString(36)}`;
		}
		case "ollama":
			return resolveOllamaModelCacheProviderId(providerId, options.baseUrl);
		case "cursor": {
			// Cursor catalogs are entitlement-, admin-policy-, and privacy-mode
			// scoped. A credential switch must never reuse another account's
			// authoritative model rows.
			// v3 invalidates zero-price rows written before rich lanes were priced
			// from the KDL rate card; v4 keys the scope on the token's stable
			// account subject instead of the rotating JWT; v5 drops rows that still
			// mark the account default `isProviderDefault`, which startup now honors.
			// v6 refetches rosters written while rich variants were gated on GetUsableModels slugs, which hid models Cursor serves (GLM 5.3, Grok 4.7).
			const baseUrl = (options.baseUrl ?? CURSOR_DEFAULT_BASE_URL).replace(/\/+$/, "");
			const apiKey = options.apiKey ?? "";
			const scope = `${jwtCredentialSubject(apiKey) ?? apiKey}\u0000${baseUrl}`;
			return `cursor:rich-models-v6:${Bun.hash(scope).toString(36)}`;
		}
		case "charm-hyper": {
			// Discovery is authoritative for this gateway, so a warm cache is served
			// for its full TTL without re-probing: the namespace must follow the
			// configured endpoint, or a self-hosted proxy keeps serving the canonical
			// host's roster, capabilities and tariffs until expiry.
			//
			// Endpoint-only scope is deliberate. `/v1/models` is public here, so the
			// roster does not vary by key, and `charm-hyper` is absent from
			// CREDENTIAL_SCOPED_MODEL_CACHE_PROVIDERS — `ModelRegistry` resolves this
			// namespace with no credential at all, so hashing one would split it
			// against the namespace discovery computes and miss forever.
			//
			// Normalized through the shared helper because the registry passes the
			// raw configured value while `charmHyperModelManagerOptions` passes a
			// `/v1`-suffixed one; both must land on one namespace.
			return `charm-hyper:models-v1:${Bun.hash(normalizeCharmHyperBaseUrl(options.baseUrl)).toString(36)}`;
		}
		case "stencil":
			return `stencil:models-v2:${stencilCacheScope(normalizeStencilCloudOrigin(options.baseUrl), options.apiKey)}`;
		case "sarvam": {
			// Authoritative discovery against a public `/v2/models`: the roster does
			// not vary by key (and `sarvam` is not credential-scoped, so the registry
			// resolves this namespace without one), but a configured proxy publishes
			// its own, so the namespace follows the endpoint alone.
			const baseUrl = (options.baseUrl ?? getDefaultModelDiscoveryBaseUrl(providerId)!).trim().replace(/\/+$/, "");
			return `sarvam:models-v1:${Bun.hash(baseUrl).toString(36)}`;
		}
		case "kimi-code":
		case "kimi-code-global": {
			// The `/coding/v1/models` roster depends on the subscription plan behind
			// the credential, and discovery is authoritative: a namespace without the
			// credential would serve the previous plan's roster for the full TTL,
			// including ids the current plan cannot call. OAuth access tokens rotate on
			// refresh, so the scope is the token's account subject, not the token.
			// Both regional deployments share this scoping; the baseUrl differs.
			const baseUrl = options.baseUrl ?? getDefaultModelDiscoveryBaseUrl(providerId)!;
			const apiKey = options.apiKey ?? "";
			const scope = `${jwtCredentialSubject(apiKey) ?? apiKey}\u0000${baseUrl}`;
			return `${providerId}:models-v1:${Bun.hash(scope).toString(36)}`;
		}
		// Per-key rosters (SubQ: one key's chat and decision rows; Otari: one
		// workspace's enabled models; Bifrost: one virtual key's allowed models;
		// Refuseless: one account's private models and rates) behind a
		// configurable endpoint: scope by both so switching either re-runs
		// discovery.
		case "subq":
		case "muse-code":
		case "otari":
		case "arkanecloud":
		case "neuralwatt":
		case "bifrost":
		case "refuseless":
		case "verda":
		case "fireworks-nexus": {
			const baseUrl = options.baseUrl ?? getDefaultModelDiscoveryBaseUrl(providerId)!;
			const scope = `${options.apiKey ?? ""}\u0000${baseUrl}`;
			return `${providerId}:models-v1:${Bun.hash(scope).toString(36)}`;
		}
		case "singularityapi-dev":
		case "singularityapi-tech": {
			// Both products issue their roster per key, and a configured proxy
			// publishes its own. Discovery is authoritative, so a shared namespace
			// would serve the previous key's roster for the full 24h TTL — including
			// ids the current key cannot call. Hashing the pair means switching
			// either re-runs discovery instead, and the provider-id prefix keeps the
			// two products from ever reading each other's rows behind one proxy.
			//
			// Both call paths must land on one namespace: `ModelRegistry` resolves
			// this provider through the credential-scoped hydration pass (it is in
			// CREDENTIAL_SCOPED_MODEL_CACHE_PROVIDERS), while discovery hashes the
			// `/v1`-suffixed endpoint the matching `singularityApi*ModelManagerOptions`
			// passes — which is why both normalize through
			// `normalizeSingularityApiBaseUrl` against their own canonical host.
			const canonical =
				providerId === "singularityapi-tech" ? SINGULARITYAPI_TECH_API_BASE_URL : SINGULARITYAPI_DEV_API_BASE_URL;
			const baseUrl = normalizeSingularityApiBaseUrl(options.baseUrl, canonical);
			const scope = `${options.apiKey ?? ""}\u0000${baseUrl}`;
			return `${providerId}:models-v1:${Bun.hash(scope).toString(36)}`;
		}
		case "modal": {
			// The roster is the endpoints one proxy token may call on a deployment;
			// switching either the token or MODAL_BASE_URL must re-run discovery.
			const baseUrl = normalizeModalBaseUrl(options.baseUrl ?? Bun.env.MODAL_BASE_URL);
			const scope = `${options.apiKey ?? ""}\u0000${baseUrl}`;
			return `modal:models-v1:${Bun.hash(scope).toString(36)}`;
		}
		case "litellm": {
			const baseUrl = (options.baseUrl ?? getDefaultModelDiscoveryBaseUrl(providerId)!).trim().replace(/\/+$/, "");
			// The selectable roster is issued per virtual key; old rich-only
			// snapshots must not survive the switch to scoped discovery. Bump the
			// version whenever the LiteLLM mappers change, or warm caches keep
			// serving pre-change rows for the full TTL (rich-v1…v14 history in git).
			// scoped-v2: rows cached before `reasoning_effort_levels` was read.
			// scoped-v3: rows cached with `/model_group/info`'s defaulted
			// `supports_function_calling: false` as `supportsTools: false` (#21061).
			// scoped-v4: rich rows that borrowed another provider's reasoning-effort
			// pin from a bundled or models.dev reference.
			const scope = `${options.apiKey ?? ""}\u0000${baseUrl}`;
			return `litellm:scoped-v6:${Bun.hash(scope).toString(36)}`;
		}
		case "coreweave":
		case "gmi-cloud": {
			// Discovery is authoritative, so a warm cache answers for its whole TTL
			// without asking: the namespace follows the configured endpoint, or a
			// gateway's list would stand in for the vendor's after `baseUrl` moves.
			// endpoint-v1 also leaves the unscoped `coreweave` and
			// `gmi-cloud:models-v1` rows unread.
			const baseUrl = (options.baseUrl ?? getDefaultModelDiscoveryBaseUrl(providerId)!).trim().replace(/\/+$/, "");
			return `${providerId}:endpoint-v1:${Bun.hash(baseUrl).toString(36)}`;
		}
		case "siliconflow":
		case "siliconflow-cn":
			// models-v1 moves rows enriched before cross-provider reference
			// isolation out of the legacy bare-provider namespaces (#10932).
			return `${providerId}:models-v1`;
		case "opencode-go":
		case "opencode-zen": {
			// v3: gateway-first rows cached before stencil enrichment carry null
			// limits and `reasoning: false`; use a fresh namespace so they refetch.
			const configuredBaseUrl = options.baseUrl ?? getDefaultModelDiscoveryBaseUrl(providerId)!;
			const trimmedBaseUrl = configuredBaseUrl.endsWith("/") ? configuredBaseUrl.slice(0, -1) : configuredBaseUrl;
			const discoveryBaseUrl = trimmedBaseUrl.endsWith("/v1") ? trimmedBaseUrl : `${trimmedBaseUrl}/v1`;
			const scope = `${options.apiKey ?? ""}\u0000${discoveryBaseUrl}`;
			return `${providerId}:models-v3:${Bun.hash(scope).toString(36)}`;
		}
		case "github-copilot": {
			// Copilot model specs bake in the plan-specific endpoint (personal vs
			// Business/Enterprise) resolved from the credential. Discovery writes an
			// authoritative cache, so `online-if-uncached` serves it for the full
			// TTL without re-probing. Keying the namespace on the credential means
			// switching `COPILOT_GITHUB_TOKEN` to a different account misses the
			// prior endpoint's cache and re-runs discovery instead of hitting the
			// stale host and 403ing (PR #8510 review).
			// v2: rows cached before the cross-provider routing strip inherit
			// Cursor collapsed-family wire ids (e.g. enterprise-only
			// `gpt-5.6-sol-fast` pinned to `-none-fast`); use a fresh namespace
			// so they refetch instead of serving the poisoned rows. Listing ids
			// cannot cover this class — any enterprise-only sibling can carry
			// another provider's routing — so version the namespace instead.
			const baseUrl = options.baseUrl ?? PERSONAL_GITHUB_COPILOT_BASE_URL;
			const scope = `${options.apiKey ?? ""}\u0000${baseUrl}`;
			return `github-copilot:models-v2:${Bun.hash(scope).toString(36)}`;
		}
		case "openrouter": {
			// `pseudo-api` keeps pre-`api: "openrouter"` caches out. A keyed
			// `/models` is filtered by the workspace guardrails and discovery is
			// authoritative, so the namespace follows the key and endpoint: a
			// keyless or wider-key roster never serves a guardrailed key.
			const baseUrl = (options.baseUrl ?? "https://openrouter.ai/api/v1").replace(/\/+$/g, "");
			const scope = `${options.apiKey ?? ""}\u0000${baseUrl}`;
			return `openrouter:pseudo-api:${Bun.hash(scope).toString(36)}`;
		}
		case "vllm": {
			// v2: qwen3.8 rows cached before the reasoning/template-effort upgrade
			// carry `reasoning: false` and must be refetched.
			const baseUrl = options.baseUrl ?? getDefaultModelDiscoveryBaseUrl(providerId)!;
			return `vllm:models-v2:${Bun.hash(baseUrl).toString(36)}`;
		}
		case "devin":
			// v2: rows cached before Fusion pairings carried their lead uid as
			// `requestModelId` send the composite uid and fail with
			// `permission_denied: no API providers are available`.
			// v3: rows cached before discovery read `ModelInfo.maxTokens` hold a
			// 200K window on every model.
			// v4: rows cached before discovery dropped Fusion pairings and folded
			// `-fast` lanes into `priorityLane` list 1000+ duplicate rows.
			return "devin:models-v4";
		case "cloudflare-workers-ai":
		case "liquid":
		case "local":
		case "nace":
		case "web":
			// Seed rows with no endpoint of their own (local inference, web search,
			// judges): their managers write one namespace at any endpoint.
			return providerId;
		default: {
			const baseUrl = options.baseUrl?.trim().replace(/\/+$/, "");
			// Only redirected generated providers get an endpoint-scoped namespace.
			// Local/custom providers keep the id their own manager writes.
			if (!baseUrl || !isGeneratedProvider(providerId) || isProviderCatalogEndpointUrl(providerId, baseUrl)) {
				return providerId;
			}
			return `${providerId}:models-v1:${Bun.hash(baseUrl).toString(36)}`;
		}
	}
}

/**
 * The part of a stored list's name that follows the configured (unresolved) literal headers its request carries:
 * empty without headers, else `:headers=<hash>` over the lower-cased names and their values in name order.
 */
export function configuredHeaderScope(headers: Readonly<Record<string, string>> | undefined): string {
	const entries = Object.entries(headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]);
	if (entries.length === 0) return "";
	entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
	return `:headers=${Bun.hash(JSON.stringify(entries)).toString(36)}`;
}

/**
 * One listing route as the adapter requests it: scheme, host, port and path, without userinfo, query, fragment or a
 * trailing slash. Text that is not a URL keeps its trimmed form without query, fragment or trailing slash.
 */
export function normalizeListingRoute(route: string): string {
	const trimmed = route.trim();
	try {
		const url = new URL(trimmed);
		return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
	} catch {
		return trimmed.replace(/[?#].*$/, "").replace(/\/+$/, "");
	}
}

/** What a configured non-vendor listing's stored list follows (`resolveConfiguredListCacheProviderId`). */
export interface ConfiguredListScope {
	/** The listing routes in the order the adapter requests them, fallbacks included. */
	readonly routes: readonly string[];
	/** The serving base the rows carry, when the adapter bakes one into them. */
	readonly servingBase?: string;
	/** The effective API or endpoint type the adapter builds the rows with. */
	readonly api?: string;
	/** `configuredHeaderScope` of the literal headers the listing sends. */
	readonly headerScope?: string;
	/** `fullKeyCredentialScope` of the bound key, only for a proven keyed listing. */
	readonly credentialScope?: string;
}

/**
 * Cache namespace of a configured non-vendor listing: `<namespace>:cfg-v1<header scope>:<hash>[:<credential scope>]`.
 * The hash covers the ordered normalized routes, the serving base and the API, so a list stored for one route order,
 * serving base or API never answers for another. No key reference text (env name or `!command`) is an input.
 */
export function resolveConfiguredListCacheProviderId(namespace: string, scope: ConfiguredListScope): string {
	const inputs = [
		scope.routes.map(normalizeListingRoute),
		scope.servingBase === undefined ? null : normalizeListingRoute(scope.servingBase),
		scope.api ?? null,
	];
	const credential = scope.credentialScope ? `:${scope.credentialScope}` : "";
	return `${namespace}:cfg-v1${scope.headerScope ?? ""}:${Bun.hash(JSON.stringify(inputs)).toString(36)}${credential}`;
}

/** The reference-named stored-list classes, at the versions that no longer hash a key reference text. */
export type ReferenceClassTag = "runtime-v4" | "endpoint-v4" | "pi-native-v2" | `vendor-${string}-v2`;

/** What a reference-named class's stored list follows (`referenceClassCacheProviderId`). */
export interface ReferenceClassScope {
	/** The exact listing route the request goes to. */
	readonly route: string;
	/** The extension that supplies the list (`runtime-v4`). */
	readonly source?: string;
	/** The sorted API scope of a Google endpoint listing (`endpoint-v4`). */
	readonly apis?: readonly string[];
	/** `configuredHeaderScope` of the literal headers the listing sends. */
	readonly headerScope?: string;
	/**
	 * A supported literal key that is the actual selection and is sent: the prior kind of literal scope. Never an env
	 * name or `!command` text.
	 */
	readonly pinnedLiteral?: string;
	/** `fullKeyCredentialScope` of an unpinned bound key. */
	readonly credentialScope?: string;
}

/**
 * Cache namespace of a reference-named class (an extension's fetcher, a redirected endpoint, a non-Stencil pi-native
 * gateway, a configured vendor-protocol entry): `<namespace>:<tag><apis><header scope>:<hash>[:<credential scope>]`.
 * The hash covers the source, the normalized route and a pinned literal only; an unpinned key adds its full-key scope
 * or nothing.
 */
export function referenceClassCacheProviderId(
	namespace: string,
	tag: ReferenceClassTag,
	scope: ReferenceClassScope,
): string {
	const apis = scope.apis === undefined ? "" : `:apis=${[...scope.apis].sort().join(",")}`;
	const inputs = [scope.source ?? null, normalizeListingRoute(scope.route), scope.pinnedLiteral ?? null];
	const hash = Bun.hash(JSON.stringify(inputs)).toString(36);
	const credential = scope.credentialScope ? `:${scope.credentialScope}` : "";
	return `${namespace}:${tag}${apis}${scope.headerScope ?? ""}:${hash}${credential}`;
}

/** Providers whose namespace helper scopes the whole key with its route, so a non-native listing may borrow it. */
const FULL_KEY_SCOPE_PROVIDERS: Readonly<Record<string, true>> = {
	subq: true,
	"muse-code": true,
	otari: true,
	arkanecloud: true,
	neuralwatt: true,
	bifrost: true,
	refuseless: true,
	verda: true,
	"fireworks-nexus": true,
	"singularityapi-dev": true,
	"singularityapi-tech": true,
	modal: true,
	litellm: true,
	"opencode-go": true,
	"opencode-zen": true,
	"github-copilot": true,
	openrouter: true,
};

/** Whether `providerId` has a full-key helper that a non-native listing may borrow (`fullKeyCredentialScope`). */
export function hasFullKeyCredentialScope(providerId: string): boolean {
	return FULL_KEY_SCOPE_PROVIDERS[providerId] === true;
}

/**
 * The credential scope a non-native listing that sends `resolvedKey` to `route` may persist: the hash segment the
 * provider's full-key helper computes for the same key and route. Undefined without a key and for every provider
 * without a full-key helper; a subject or login scope (Stencil, Kimi Code, Kiro, Cursor) never authorizes a
 * non-native list, so the caller stores nothing (`none`).
 */
export function fullKeyCredentialScope(providerId: string, resolvedKey: string, route: string): string | undefined {
	if (!resolvedKey || !hasFullKeyCredentialScope(providerId)) return undefined;
	const id = resolveModelCacheProviderId(providerId, { apiKey: resolvedKey, baseUrl: route });
	return id.slice(id.lastIndexOf(":") + 1);
}

/** A configured `discovery:` entry as the earlier namespace builder read it (`legacyConfiguredCacheProviderIds`). */
export interface LegacyConfiguredEntry {
	readonly provider: string;
	readonly discoveryType: string;
	readonly injectV1?: boolean;
	readonly advertisedReasoning?: boolean;
	/** Set for an inferred vendor-protocol entry, whose old list is `legacyReferenceClassCacheProviderIds`' kind. */
	readonly vendorProtocol?: string;
}

/**
 * The exact namespace the earlier builder gave a configured non-vendor entry, as the one-element list a retiring
 * write supersedes. Empty where the old namespace is still shared or current: the bare provider id, every Ollama id,
 * and a vendor-protocol entry.
 */
export function legacyConfiguredCacheProviderIds(entry: LegacyConfiguredEntry): string[] {
	if (entry.vendorProtocol) return [];
	const reasoning = entry.advertisedReasoning === false ? "advertised-off-" : "";
	switch (entry.discoveryType) {
		case "openai-models-list": {
			const bare = entry.injectV1 === false ? "bare-" : "";
			return [`${entry.provider}:openai-models-list-${bare}${reasoning}context-v10`];
		}
		case "proxy":
			return [`${entry.provider}:proxy-v2-${reasoning}context-v8`];
		case "lm-studio":
			return [`${entry.provider}:lm-studio-${reasoning}context-v2`];
		case "litellm":
			return [`${entry.provider}:litellm-rich-v13`];
		default:
			return [];
	}
}

/** A reference-named class's stored list as the earlier builders named it (`legacyReferenceClassCacheProviderIds`). */
export type LegacyReferenceClassEntry =
	| {
			readonly kind: "runtime";
			readonly provider: string;
			readonly baseUrl: string;
			readonly configuredKey: string;
			/** The extension that supplied the list; an unnamed source added no part to the old name. */
			readonly source?: string;
	  }
	| {
			readonly kind: "endpoint";
			readonly namespace: string;
			readonly baseUrl: string;
			readonly configuredKey: string;
			readonly apis?: readonly string[];
			readonly headers?: Readonly<Record<string, string>>;
	  }
	| {
			readonly kind: "pi-native";
			readonly provider: string;
			readonly baseUrl: string;
			readonly configuredKey?: string;
	  }
	| {
			readonly kind: "vendor";
			readonly provider: string;
			readonly vendorProtocol: string;
			readonly baseUrl: string;
			readonly configuredKey: string;
			readonly injectV1?: boolean;
			readonly advertisedReasoning?: boolean;
			readonly headers?: Readonly<Record<string, string>>;
	  };

/**
 * The exact `runtime-v3`, `endpoint-v3`, `pi-native-v1` or `vendor-<p>-v1` namespace the earlier builders gave a
 * reference-named class, as the one-element list a retiring write supersedes. Stencil's gateway namespace is still
 * current, so it gives none.
 */
export function legacyReferenceClassCacheProviderIds(entry: LegacyReferenceClassEntry): string[] {
	switch (entry.kind) {
		case "runtime":
			return [
				resolveEndpointModelCacheProviderId(entry.provider, "runtime-v3", {
					baseUrl: entry.baseUrl,
					apiKey: entry.configuredKey,
					source: entry.source,
				}),
			];
		case "endpoint": {
			const apis = entry.apis === undefined ? "" : `:apis=${[...entry.apis].sort().join(",")}`;
			const tag = `endpoint-v3${apis}${configuredHeaderScope(entry.headers)}`;
			return [
				resolveEndpointModelCacheProviderId(entry.namespace, tag, {
					baseUrl: entry.baseUrl,
					apiKey: entry.configuredKey,
				}),
			];
		}
		case "pi-native":
			if (entry.provider === "stencil") return [];
			return [
				resolveEndpointModelCacheProviderId(entry.provider, "pi-native-v1", {
					baseUrl: entry.baseUrl,
					apiKey: entry.configuredKey,
				}),
			];
		case "vendor": {
			const bare = entry.injectV1 === false ? "bare-" : "";
			const reasoning = entry.advertisedReasoning === false ? "advertised-off-" : "";
			const namespace = `${entry.provider}:openai-models-list-${bare}${reasoning}context-v10`;
			const tag = `vendor-${entry.vendorProtocol}-v1${configuredHeaderScope(entry.headers)}`;
			return [
				resolveEndpointModelCacheProviderId(namespace, tag, {
					baseUrl: entry.baseUrl,
					apiKey: entry.configuredKey,
				}),
			];
		}
	}
}
