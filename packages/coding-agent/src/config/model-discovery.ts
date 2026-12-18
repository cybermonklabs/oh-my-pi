/**
 * HTTP discovery protocols for configured and implicit providers — ollama,
 * llama.cpp, lm-studio, openai-models-list, and new-api/one-api-style proxies.
 * `ModelRegistry` owns the orchestration (status, state, caching) and calls
 * `discoverModelsByProviderType` with a `DiscoveryContext`; built-in provider
 * discovery lives in pi-catalog's provider-models.
 */
import { type ApiKey, withAuth } from "@oh-my-pi/pi-ai/auth-retry";
import { getAppleFoundationModelsAvailability } from "@oh-my-pi/pi-ai/providers/apple-foundation-models";
import type { Api, FetchImpl, Model, RemoteCompactionConfig } from "@oh-my-pi/pi-ai/types";
import { buildDiscoveredModel, buildModel } from "@oh-my-pi/pi-catalog/build";
import { fetchGeminiModels } from "@oh-my-pi/pi-catalog/discovery/gemini";
import {
	getBundledModelReferenceIndex,
	inheritReferenceThinking,
	resolveModelReference,
	stripBracketedModelIdAffixes,
} from "@oh-my-pi/pi-catalog/identity";
import {
	extractAdvertisedReasoning,
	withAdvertisedEfforts,
	withEndpointDescription,
} from "@oh-my-pi/pi-catalog/provider-models/advertised-reasoning";
import {
	type AdvertisedOutputKind,
	advertisedOutputKind,
	advertisedOutputModalities,
	collectModalities,
} from "@oh-my-pi/pi-catalog/provider-models/advertised-task";
import {
	buildAnthropicDiscoveryHeaders,
	fetchLiteLLMRichModels,
	fetchLmStudioNativeModelBody,
	isSelectableLiteLLMModelMode,
	type LmStudioNativeListing,
	type LmStudioNativeModelMetadata,
	OPENAI_COMPAT_DISCOVERY_DEFAULT_CONTEXT_WINDOW,
	OPENAI_COMPAT_DISCOVERY_DEFAULT_MAX_TOKENS,
	parseLmStudioNativeModelMetadata,
	resolveLiteLLMApi,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import {
	type KindApiKind,
	type ModelKind,
	type ModelSpec,
	type OpenAICompat,
	runnerApiKind,
} from "@oh-my-pi/pi-catalog/types";
import { parseServiceTierIds } from "@oh-my-pi/pi-catalog/utils";
import { isRecord } from "@oh-my-pi/pi-utils";
import { mapInSlices, nextSlice, parseJsonBytesInSlices, sliceExpired } from "@oh-my-pi/pi-utils/event-loop-slice";
import type { ProviderDiscovery } from "./models-config-schema";

// Default cap on `max_tokens` for auto-discovered models that do not advertise
// their own output limit (OpenAI-models-list, Ollama, llama.cpp, new-api/
// one-api proxies). 32K matches the upper end of what mainstream
// OpenAI-compatible providers (DeepSeek, MiMo, OpenRouter, etc.) actually
// accept and keeps `min(contextWindow, …)` honoring smaller local windows.
// Conservative caps below this caused providers to drop the connection
// mid-stream when models hit the cap on legitimate large tool calls (see
// issue #1528: `write` payloads >~5KB on deepseek-v4-pro surfaced as
// "socket connection was closed unexpectedly").
export const DISCOVERY_DEFAULT_CONTEXT_WINDOW = OPENAI_COMPAT_DISCOVERY_DEFAULT_CONTEXT_WINDOW;
export const DISCOVERY_DEFAULT_MAX_TOKENS = OPENAI_COMPAT_DISCOVERY_DEFAULT_MAX_TOKENS;

/**
 * A discovery HTTP failure carrying the response status as a structured field
 * so callers can classify auth rejections (401/403) without parsing messages.
 * The message format is load-bearing: the model hub matches
 * `HTTP <status> from <url>` for its 404 baseUrl hint, and auth-retry
 * classification matches on the same text.
 */
export class DiscoveryHttpError extends Error {
	readonly status: number;

	constructor(status: number, url: string) {
		super(`HTTP ${status} from ${url}`);
		this.name = "DiscoveryHttpError";
		this.status = status;
	}
}

/**
 * True when a discovery failure is an HTTP 401/403 auth rejection — the
 * endpoint answered (so it is reachable) but refused the request's credentials
 * (or lack of them). Callers surface these as an `unauthenticated` provider
 * discovery state instead of a generic `unavailable`, so a credential problem
 * never masquerades as a dead endpoint (issue #12281).
 */
export function isDiscoveryAuthRejection(error: unknown): boolean {
	return error instanceof DiscoveryHttpError && (error.status === 401 || error.status === 403);
}

/**
 * Run `fn` with a hard deadline while also signalling cooperative transports
 * to abort. The independent rejection keeps discovery bounded when a runtime
 * leaves its fetch promise pending after `AbortSignal.abort()` (observed with
 * Windows localhost probes).
 *
 * The backing timer is cleared as soon as `fn` settles, unlike
 * `AbortSignal.timeout()`, whose delayed reason previously crashed Bun's
 * concurrent GC during an unrelated allocation.
 */
async function withTimeoutSignal<T>(timeoutMs: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
	const controller = new AbortController();
	const timeout = Promise.withResolvers<never>();
	const timer = setTimeout(() => {
		const error = new DOMException("The operation timed out.", "TimeoutError");
		controller.abort(error);
		timeout.reject(error);
	}, timeoutMs);
	try {
		return await Promise.race([fn(controller.signal), timeout.promise]);
	} finally {
		clearTimeout(timer);
	}
}

/** LM Studio's native metadata, with the listings that failed or missed the discovery deadline. */
interface LmStudioNativeMetadataRead {
	metadata: Map<string, LmStudioNativeModelMetadata> | null;
	missed: LmStudioNativeListing[];
}

/**
 * Reads LM Studio's native listings and parses their metadata. Both listings run under the same deadline, but each
 * settles on its own: one that fails or does not answer in time is reported in `missed` and read as absent, and the
 * other's answer is kept. A listing the server answers 404 is absent, not missed (a build without it). The listings
 * carry different facts (`/api/v1/models` marks decision models as judges with their windows; `/api/v0/models`
 * carries VLM input and the loaded context window of other models, and a decision type where it gives one), so one
 * stalled listing must not discard what the other returned.
 */
async function readLmStudioNativeMetadata(
	baseUrl: string,
	ctx: DiscoveryContext,
	headers: Record<string, string>,
	timeoutMs: number,
): Promise<LmStudioNativeMetadataRead> {
	const missed: LmStudioNativeListing[] = [];
	const read = (listing: LmStudioNativeListing) =>
		withTimeoutSignal(timeoutMs, signal =>
			fetchLmStudioNativeModelBody(baseUrl, listing, ctx.fetch, { headers, signal }),
		).catch(() => {
			missed.push(listing);
			return null;
		});
	const [v0, v1] = await Promise.all([read("v0"), read("v1")]);
	return { metadata: await parseLmStudioNativeModelMetadata({ v0, v1 }), missed: missed.sort() };
}

/** The native listings' endpoints, as a degraded-discovery report names them. */
function lmStudioNativeEndpoints(missed: readonly LmStudioNativeListing[]): string[] {
	return missed.map(listing => `/api/${listing}/models`);
}

/** Generous discovery budget for a non-loopback (remote / LAN) inference host. */
const REMOTE_DISCOVERY_TIMEOUT_MS = 10_000;

/**
 * Pick a discovery-probe timeout for a local-engine base URL.
 *
 * The implicit `127.0.0.1` default probe keeps a tight `loopbackMs` cap so a
 * busy or foreign service on the default port never stalls startup. But that
 * cap is far too short for a host reached over the network: a user who points
 * `LLAMA_CPP_BASE_URL` / `OLLAMA_BASE_URL` / `OLLAMA_HOST` at a remote or LAN
 * machine has real round-trip latency, and a 250ms cap made that server look
 * empty (issue #7087). Anything that is not strictly loopback therefore gets
 * {@link REMOTE_DISCOVERY_TIMEOUT_MS}.
 */
export function discoveryProbeTimeoutMs(baseUrl: string, loopbackMs: number, customTimeoutMs?: number): number {
	if (typeof customTimeoutMs === "number" && customTimeoutMs > 0 && Number.isFinite(customTimeoutMs)) {
		return customTimeoutMs;
	}
	let hostname: string;
	try {
		hostname = new URL(baseUrl).hostname;
	} catch {
		return loopbackMs;
	}
	hostname = hostname.replace(/^\[/, "").replace(/\]$/, "");
	const isLoopback =
		hostname === "localhost" || hostname === "0.0.0.0" || hostname === "::1" || hostname.startsWith("127.");
	return isLoopback ? loopbackMs : REMOTE_DISCOVERY_TIMEOUT_MS;
}

const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434";
const OLLAMA_HOST_DEFAULT_PORT = "11434";

function normalizeOllamaHostEnv(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	if (!trimmed) return undefined;
	const candidate = trimmed.includes("://")
		? trimmed
		: trimmed.startsWith("//")
			? `http:${trimmed}`
			: trimmed.startsWith(":")
				? `http://127.0.0.1${trimmed}`
				: `http://${trimmed}`;
	try {
		const parsed = new URL(candidate);
		if (!parsed.hostname || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
			return undefined;
		}
		if (!parsed.port && parsed.protocol === "http:") {
			parsed.port = OLLAMA_HOST_DEFAULT_PORT;
		}
		return `${parsed.protocol}//${parsed.host}`;
	} catch {
		return undefined;
	}
}

export function getImplicitOllamaBaseUrl(): string {
	const baseUrl = Bun.env.OLLAMA_BASE_URL?.trim();
	return baseUrl || normalizeOllamaHostEnv(Bun.env.OLLAMA_HOST) || DEFAULT_OLLAMA_BASE_URL;
}

export function getOllamaContextLengthOverride(): number | undefined {
	const value = Bun.env.OLLAMA_CONTEXT_LENGTH?.trim();
	if (!value) return undefined;
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

// Anthropic-safe variant of the discovery cap. The Anthropic stream converter
// in `packages/ai/src/providers/anthropic.ts` derives the request limit as
// `(model.maxTokens / 3) | 0`, so the 32K default would surface as 10,922
// requested output tokens — above the 8,192 hard cap on classic Claude 3.x
// Sonnet/Haiku/Opus endpoints. Discovered models routed through
// `anthropic-messages` (proxy `supported_endpoint_types: ["anthropic"]` or a
// custom provider with `api: anthropic-messages` + openai-models-list
// discovery) fall back to this conservative value.
const DISCOVERY_DEFAULT_MAX_TOKENS_ANTHROPIC = 8_192;

/** Routes discovered-model `maxTokens` defaults around Anthropic's 3× output divisor. */
export function discoveryDefaultMaxTokens(api: Api | undefined): number {
	return api === "anthropic-messages" ? DISCOVERY_DEFAULT_MAX_TOKENS_ANTHROPIC : DISCOVERY_DEFAULT_MAX_TOKENS;
}

export interface DiscoveryProviderConfig {
	provider: string;
	api: Api;
	baseUrl?: string;
	headers?: Record<string, string>;
	compat?: ModelSpec<Api>["compat"];
	remoteCompaction?: RemoteCompactionConfig<Api>;
	discovery: ProviderDiscovery;
	optional?: boolean;
	/**
	 * Extra roots probed in order when `baseUrl` yields no reachable server.
	 * Only the implicit llama.cpp provider sets this, so both its legacy (8080)
	 * and current (9931) default ports are discovered.
	 */
	fallbackBaseUrls?: string[];
	/**
	 * Set for a models.yml entry that names this vendor protocol and a base URL
	 * but declares neither `models` nor `discovery`: it lists from that
	 * protocol's own model list API, as the protocol's built-in provider does
	 * (Anthropic's key headers, Gemini's native list), and the endpoint's
	 * description of each row outranks the catalog's (`withEndpointDescription`).
	 */
	vendorProtocol?: VendorListProtocol;
}

/** Vendor protocols whose own model list API a models.yml entry without a list is discovered through. */
export const VENDOR_LIST_PROTOCOLS = [
	"anthropic-messages",
	"openai-responses",
	"openai-completions",
	"google-generative-ai",
] as const satisfies readonly Api[];
export type VendorListProtocol = (typeof VENDOR_LIST_PROTOCOLS)[number];

/** Registry-provided capabilities the protocol probes need; never the registry itself. */
export interface DiscoveryContext {
	/** Injected fetch implementation (tests stub this). */
	fetch: FetchImpl;
	/**
	 * Resolve a provider's bearer credential for `Authorization: Bearer …`.
	 * Returns undefined when no key is stored or it is a local/no-auth
	 * sentinel; otherwise an {@link ApiKey} whose resolver participates in the
	 * central force-refresh/rotate auth-retry policy on 401/usage-limit.
	 * The bearer authenticates only the discovery request: discovered models
	 * carry just the provider's configured headers, since the model cache
	 * never persists header values and drops rows that had them.
	 */
	getBearerApiKeyResolver(provider: string): Promise<ApiKey | undefined>;
	/**
	 * The models this provider's last discovery returned (its cache row). Only rows at the discovery's own endpoint
	 * count: when a metadata source fails or misses its deadline, a model still listed and given no fresh data by
	 * any source keeps what its row says that source gave it (a judge's routing, a VLM's image input), instead of
	 * guessing from the rest.
	 */
	knownModels?: readonly Model<Api>[];
	/**
	 * Told, once per discovery, when some of its metadata endpoints failed or missed their deadline while the rest
	 * answered: the normalized endpoint it probed, and the metadata endpoints that failed. Roster discovery reports it
	 * only with a non-empty roster; a discovery that fails reports nothing here, it throws.
	 */
	reportDegradedDiscovery?(endpoint: string, missingEndpoints: readonly string[]): void;
}

type OllamaDiscoveredModelMetadata = {
	reasoning: boolean;
	input: ("text" | "image")[];
	contextWindow?: number;
};

type LlamaCppDiscoveredServerMetadata = {
	contextWindow?: number;
	input?: ("text" | "image")[];
	maxTokens?: "contextWindow";
};

type DiscoveredModelRuntimeMetadata = {
	contextWindow?: number;
	maxTokens?: number;
	input?: ("text" | "image")[];
};

type LlamaCppModelListEntry = {
	id: string;
	input?: ("text" | "image")[];
	runtimeContextWindow?: number;
	/**
	 * `--ctx-size` extracted from the entry's `status.args` (rendered CLI arg
	 * vector) or `status.preset` INI. Populated for llama-server router-mode
	 * presets so unloaded models surface the user's configured window instead
	 * of falling through to the 128K default — the router-level `/props`
	 * reports a dummy `n_ctx: 0` and `meta.n_ctx` is only merged in after a
	 * child instance loads (issue #4190).
	 */
	configuredContextWindow?: number;
	trainingContextWindow?: number;
};

function toPositiveNumberOrUndefined(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) {
		return value;
	}
	if (typeof value === "string" && value.trim()) {
		const parsed = Number(value);
		if (Number.isFinite(parsed) && parsed > 0) {
			return parsed;
		}
	}
	return undefined;
}

/** Positive safe-integer token count from a discovery payload field, else undefined. */
function toTokenLimitOrUndefined(value: unknown): number | undefined {
	const parsed = toPositiveNumberOrUndefined(value);
	return parsed !== undefined && Number.isSafeInteger(parsed) ? parsed : undefined;
}

function isLlamaCppUnlimitedSentinel(value: unknown): boolean {
	if (typeof value === "number") {
		return value === -1;
	}
	if (typeof value === "string" && value.trim()) {
		return Number(value) === -1;
	}
	return false;
}

/**
 * llama.cpp `/props.default_generation_settings.params.{max_tokens,n_predict}`
 * are per-request defaults the server applies when a client omits the field —
 * clients can still raise them per call. Positive values therefore are NOT
 * hard model caps; only the `-1` unlimited sentinel reliably tells us the
 * server bounds generation by the runtime context window. Anything else
 * leaves the discovery default in place.
 */
function extractLlamaCppMaxTokens(payload: Record<string, unknown>): "contextWindow" | undefined {
	const generationSettings = payload.default_generation_settings;
	const params = isRecord(generationSettings) ? generationSettings.params : undefined;
	const candidates = [
		isRecord(params) ? params.max_tokens : undefined,
		isRecord(params) ? params.n_predict : undefined,
		isRecord(generationSettings) ? generationSettings.max_tokens : undefined,
		isRecord(generationSettings) ? generationSettings.n_predict : undefined,
		payload.max_tokens,
		payload.n_predict,
	];
	return candidates.some(isLlamaCppUnlimitedSentinel) ? "contextWindow" : undefined;
}

function resolveLlamaCppMaxTokens(contextWindow: number, maxTokens: "contextWindow" | undefined): number {
	return maxTokens === "contextWindow"
		? contextWindow
		: Math.min(contextWindow, maxTokens ?? DISCOVERY_DEFAULT_MAX_TOKENS);
}

function extractOllamaRuntimeContextWindow(payload: Record<string, unknown>): number | undefined {
	const parameters = payload.parameters;
	if (typeof parameters !== "string") {
		return undefined;
	}
	const match = parameters.match(/(?:^|\n)\s*num_ctx\s+(\d+)\s*(?:$|\n)/m);
	return match ? toPositiveNumberOrUndefined(match[1]) : undefined;
}

function extractOllamaContextWindow(payload: Record<string, unknown>): number | undefined {
	const runtimeContextWindow = extractOllamaRuntimeContextWindow(payload);
	if (runtimeContextWindow !== undefined) {
		return runtimeContextWindow;
	}

	const modelInfo = payload.model_info;
	if (isRecord(modelInfo)) {
		for (const [key, value] of Object.entries(modelInfo)) {
			if (key === "context_length" || key.endsWith(".context_length")) {
				const contextWindow = toPositiveNumberOrUndefined(value);
				if (contextWindow !== undefined) {
					return contextWindow;
				}
			}
		}
	}

	return undefined;
}

function extractLlamaCppContextWindow(payload: Record<string, unknown>): number | undefined {
	const generationSettings = payload.default_generation_settings;
	if (isRecord(generationSettings)) {
		const contextWindow = toPositiveNumberOrUndefined(generationSettings.n_ctx);
		if (contextWindow !== undefined) {
			return contextWindow;
		}
	}
	return toPositiveNumberOrUndefined(payload.n_ctx);
}

function extractLlamaCppModelContextWindows(
	item: Record<string, unknown>,
): Pick<LlamaCppModelListEntry, "runtimeContextWindow" | "trainingContextWindow"> {
	const meta = item.meta;
	if (!isRecord(meta)) {
		return {};
	}
	return {
		runtimeContextWindow: toPositiveNumberOrUndefined(meta.n_ctx),
		trainingContextWindow: toPositiveNumberOrUndefined(meta.n_ctx_train),
	};
}

function extractLlamaCppModelInputCapabilities(item: Record<string, unknown>): ("text" | "image")[] | undefined {
	const architecture = item.architecture;
	if (!isRecord(architecture) || !Array.isArray(architecture.input_modalities)) {
		return undefined;
	}
	const modalities = new Set<string>();
	for (const modality of architecture.input_modalities) {
		if (typeof modality === "string") {
			modalities.add(modality.toLowerCase());
		}
	}
	return modalities.has("image") ? ["text", "image"] : ["text"];
}

function parseLlamaCppModelList(payload: unknown): LlamaCppModelListEntry[] {
	if (!isRecord(payload) || !Array.isArray(payload.data)) {
		return [];
	}
	return payload.data.flatMap(item => {
		if (!isRecord(item) || typeof item.id !== "string" || !item.id) {
			return [];
		}
		return [
			{
				id: item.id,
				input: extractLlamaCppModelInputCapabilities(item),
				...extractLlamaCppModelContextWindows(item),
				configuredContextWindow: extractLlamaCppConfiguredContextWindow(item),
			},
		];
	});
}

// llama-server's `to_args()` renders the long form `--ctx-size` (never `-c`),
// but tolerate the short form and the embedded `--flag=value` shape so a
// hand-rolled forwarder cannot silently downgrade the discovered window.
const LLAMA_CPP_CTX_SIZE_FLAGS = new Set(["--ctx-size", "-c"]);

function extractLlamaCppCtxSizeFromArgs(value: unknown): number | undefined {
	if (!Array.isArray(value)) {
		return undefined;
	}
	for (let i = 0; i < value.length; i++) {
		const raw = value[i];
		if (typeof raw !== "string") continue;
		const eq = raw.indexOf("=");
		const flag = eq >= 0 ? raw.slice(0, eq) : raw;
		if (!LLAMA_CPP_CTX_SIZE_FLAGS.has(flag)) continue;
		const rawValue = eq >= 0 ? raw.slice(eq + 1) : value[i + 1];
		const parsed = toPositiveNumberOrUndefined(rawValue);
		if (parsed !== undefined) return parsed;
	}
	return undefined;
}

// `common_preset::to_ini()` emits one option per line as `<long-arg-without-dashes> = <value>`,
// so `ctx-size = 8192` is the exact wire form (issue #4190).
function extractLlamaCppCtxSizeFromIni(value: unknown): number | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const match = value.match(/(?:^|\n)\s*ctx-size\s*=\s*(-?\d+)\s*(?:$|\n)/);
	return match ? toPositiveNumberOrUndefined(match[1]) : undefined;
}

function extractLlamaCppConfiguredContextWindow(item: Record<string, unknown>): number | undefined {
	const status = item.status;
	if (!isRecord(status)) {
		return undefined;
	}
	const fromArgs = extractLlamaCppCtxSizeFromArgs(status.args);
	if (fromArgs !== undefined) {
		return fromArgs;
	}
	return extractLlamaCppCtxSizeFromIni(status.preset);
}

function extractLlamaCppInputCapabilities(payload: Record<string, unknown>): ("text" | "image")[] | undefined {
	const modalities = payload.modalities;
	if (!isRecord(modalities)) {
		return undefined;
	}
	return modalities.vision === true ? ["text", "image"] : ["text"];
}

export function discoverModelsByProviderType(
	providerConfig: DiscoveryProviderConfig,
	ctx: DiscoveryContext,
): Promise<Model<Api>[]> {
	switch (providerConfig.discovery.type) {
		case "ollama":
			return discoverOllamaModels(providerConfig, ctx);
		case "llama.cpp":
			return discoverLlamaCppModels(providerConfig, ctx);
		case "lm-studio":
		case "openai-models-list":
			return providerConfig.vendorProtocol === "google-generative-ai"
				? discoverGeminiModelsList(providerConfig, ctx)
				: discoverOpenAIModelsList(providerConfig, ctx);
		case "proxy":
			return discoverProxyModels(providerConfig, ctx);
		case "litellm":
			return discoverLiteLLMModels(providerConfig, ctx);
		case "apple-foundation-models":
			return discoverAppleFoundationModels(providerConfig);
	}
}

/**
 * Offers Apple's on-device model when the in-process bridge reports it usable;
 * an ineligible device, disabled Apple Intelligence, or an omp build without
 * the bridge yields no models.
 */
async function discoverAppleFoundationModels(providerConfig: DiscoveryProviderConfig): Promise<Model<Api>[]> {
	const availability = await getAppleFoundationModelsAvailability();
	if (!availability.available) return [];
	const contextWindow = availability.contextSize ?? DISCOVERY_DEFAULT_CONTEXT_WINDOW;
	return [
		buildModel({
			id: "on-device",
			name: availability.variant ? `Apple ${availability.variant}` : "Apple Foundation Model",
			api: providerConfig.api,
			provider: providerConfig.provider,
			baseUrl: providerConfig.baseUrl ?? "local://apple-foundation-models",
			reasoning: availability.reasoningCapable ?? false,
			input: availability.vision ? ["text", "image"] : ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow,
			maxTokens: Math.min(contextWindow, DISCOVERY_DEFAULT_MAX_TOKENS),
			supportsTools: availability.toolCalling ?? true,
		} as ModelSpec<Api>),
	];
}

async function discoverOllamaModelMetadata(
	ctx: DiscoveryContext,
	endpoint: string,
	modelId: string,
	headers: Record<string, string> | undefined,
	customTimeoutMs?: number,
): Promise<OllamaDiscoveredModelMetadata | null> {
	const showUrl = `${endpoint}/api/show`;
	try {
		const body = await withTimeoutSignal(discoveryProbeTimeoutMs(endpoint, 150, customTimeoutMs), async signal => {
			const response = await ctx.fetch(showUrl, {
				method: "POST",
				headers: { ...headers, "Content-Type": "application/json" },
				body: JSON.stringify({ model: modelId }),
				signal,
			});
			if (!response.ok) {
				return null;
			}
			return response.arrayBuffer();
		});
		const payload = body === null ? null : await parseJsonBytesInSlices(body);
		if (!isRecord(payload)) {
			return null;
		}
		const contextWindow = extractOllamaContextWindow(payload);
		const capabilities = payload.capabilities;
		if (Array.isArray(capabilities)) {
			const normalized = new Set(
				capabilities.flatMap(capability => (typeof capability === "string" ? [capability.toLowerCase()] : [])),
			);
			const supportsVision = normalized.has("vision") || normalized.has("image");
			return {
				reasoning: normalized.has("thinking"),
				input: supportsVision ? ["text", "image"] : ["text"],
				contextWindow,
			};
		}
		if (!isRecord(capabilities)) {
			return {
				reasoning: false,
				input: ["text"],
				contextWindow,
			};
		}
		const supportsVision = capabilities.vision === true || capabilities.image === true;
		return {
			reasoning: capabilities.thinking === true,
			input: supportsVision ? ["text", "image"] : ["text"],
			contextWindow,
		};
	} catch {
		return null;
	}
}

export async function discoverOllamaModels(
	providerConfig: DiscoveryProviderConfig,
	ctx: DiscoveryContext,
): Promise<Model<Api>[]> {
	const endpoint = normalizeOllamaBaseUrl(providerConfig.baseUrl);
	const tagsUrl = `${endpoint}/api/tags`;
	const headers = { ...providerConfig.headers };
	const customTimeoutMs = providerConfig.discovery.timeoutMs;
	// The deadline bounds the endpoint's answer, its bytes included; the sliced decode runs after it, so a turn the
	// decode yields to other work cannot run the deadline out on an answer that came in time.
	const body = await withTimeoutSignal(discoveryProbeTimeoutMs(endpoint, 250, customTimeoutMs), async signal => {
		const response = await ctx.fetch(tagsUrl, {
			headers,
			signal,
		});
		if (!response.ok) {
			throw new DiscoveryHttpError(response.status, tagsUrl);
		}
		return response.arrayBuffer();
	});
	const payload = (await parseJsonBytesInSlices(body)) as { models?: Array<{ name?: string; model?: string }> };
	const entries = (payload.models ?? []).flatMap(item => {
		const id = item.model || item.name;
		return id ? [{ id, name: item.name || id }] : [];
	});
	const metadataById = new Map(
		await Promise.all(
			entries.map(
				async entry =>
					[
						entry.id,
						await discoverOllamaModelMetadata(ctx, endpoint, entry.id, headers, customTimeoutMs),
					] as const,
			),
		),
	);
	return mapInSlices(entries, entry => {
		const metadata = metadataById.get(entry.id);
		return buildModel({
			id: entry.id,
			name: entry.name,
			api: providerConfig.api,
			provider: providerConfig.provider,
			baseUrl: `${endpoint}/v1`,
			reasoning: metadata?.reasoning ?? false,
			input: metadata?.input ?? ["text"],
			imageInputDecoder: "stb",
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: metadata?.contextWindow ?? DISCOVERY_DEFAULT_CONTEXT_WINDOW,
			maxTokens: Math.min(metadata?.contextWindow ?? Number.POSITIVE_INFINITY, DISCOVERY_DEFAULT_MAX_TOKENS),
			headers: providerConfig.headers,
		} as ModelSpec<Api>);
	});
}

async function discoverLlamaCppServerMetadata(
	ctx: DiscoveryContext,
	baseUrl: string,
	headers: Record<string, string> | undefined,
	customTimeoutMs?: number,
): Promise<LlamaCppDiscoveredServerMetadata | null> {
	const propsUrl = `${toLlamaCppNativeBaseUrl(baseUrl)}/props`;
	try {
		const body = await withTimeoutSignal(discoveryProbeTimeoutMs(baseUrl, 150, customTimeoutMs), async signal => {
			const response = await ctx.fetch(propsUrl, {
				headers,
				signal,
			});
			if (!response.ok) {
				return null;
			}
			return response.arrayBuffer();
		});
		const payload = body === null ? null : await parseJsonBytesInSlices(body);
		if (!isRecord(payload)) {
			return null;
		}
		return {
			contextWindow: extractLlamaCppContextWindow(payload),
			maxTokens: extractLlamaCppMaxTokens(payload),
			input: extractLlamaCppInputCapabilities(payload),
		};
	} catch {
		return null;
	}
}

/** Default llama-server roots probed for the implicit provider: legacy first, then the current default. */
export const LLAMA_CPP_DEFAULT_BASE_URLS = ["http://127.0.0.1:8080", "http://127.0.0.1:9931"] as const;

export async function discoverLlamaCppModels(
	providerConfig: DiscoveryProviderConfig,
	ctx: DiscoveryContext,
): Promise<Model<Api>[]> {
	const fallbacks = providerConfig.fallbackBaseUrls ?? [];
	try {
		return await discoverLlamaCppModelsAt(providerConfig, providerConfig.baseUrl, ctx);
	} catch (primaryError) {
		// Any HTTP status means a server answered; fall back only when nothing
		// does, so a failing preferred server (401, 500, …) is never masked.
		if (primaryError instanceof DiscoveryHttpError) throw primaryError;
		for (const fallbackBaseUrl of fallbacks) {
			try {
				return await discoverLlamaCppModelsAt(providerConfig, fallbackBaseUrl, ctx);
			} catch (fallbackError) {
				// A fallback server that answered owns the outcome: its auth
				// rejection must surface as unauthenticated, not as the primary outage.
				if (fallbackError instanceof DiscoveryHttpError) throw fallbackError;
			}
		}
		throw primaryError;
	}
}

async function discoverLlamaCppModelsAt(
	providerConfig: DiscoveryProviderConfig,
	configuredBaseUrl: string | undefined,
	ctx: DiscoveryContext,
): Promise<Model<Api>[]> {
	const baseUrl = normalizeLlamaCppBaseUrl(configuredBaseUrl);
	const modelsUrl = `${baseUrl}/models`;

	const baseHeaders: Record<string, string> = { ...providerConfig.headers };
	const customTimeoutMs = providerConfig.discovery.timeoutMs;
	const attempt = async (h: Record<string, string>) => {
		const [payload, metadata] = await Promise.all([
			withTimeoutSignal(discoveryProbeTimeoutMs(baseUrl, 250, customTimeoutMs), async signal => {
				const response = await ctx.fetch(modelsUrl, {
					headers: h,
					signal,
				});
				if (!response.ok) {
					throw new DiscoveryHttpError(response.status, modelsUrl);
				}
				return response.arrayBuffer();
			}).then(parseJsonBytesInSlices),
			discoverLlamaCppServerMetadata(ctx, baseUrl, h, customTimeoutMs),
		]);
		return [payload, metadata] as const;
	};
	const apiKey = await ctx.getBearerApiKeyResolver(providerConfig.provider);
	const [payload, serverMetadata] = apiKey
		? await withAuth(apiKey, key => attempt({ ...baseHeaders, Authorization: `Bearer ${key}` }))
		: await attempt(baseHeaders);
	const models = parseLlamaCppModelList(payload);
	const discovered: Model<Api>[] = [];
	for (const item of models) {
		while (sliceExpired()) await nextSlice();
		const { id } = item;
		if (!id) continue;
		const contextWindow =
			item.runtimeContextWindow ??
			item.configuredContextWindow ??
			serverMetadata?.contextWindow ??
			item.trainingContextWindow ??
			DISCOVERY_DEFAULT_CONTEXT_WINDOW;
		discovered.push(
			buildDiscoveredModel(
				{
					id,
					name: id,
					api: providerConfig.api,
					provider: providerConfig.provider,
					baseUrl: ensureLlamaCppV1BaseUrl(baseUrl),
					reasoning: false,
					input: item.input ?? serverMetadata?.input ?? ["text"],
					imageInputDecoder: "stb",
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow,
					maxTokens: resolveLlamaCppMaxTokens(contextWindow, serverMetadata?.maxTokens),
					headers: baseHeaders,
				},
				providerConfig.discovery.type,
			),
		);
	}
	return discovered;
}

export async function discoverLlamaCppModelRuntimeMetadata(
	model: Pick<Model<Api>, "provider" | "id" | "baseUrl" | "headers">,
	ctx: DiscoveryContext,
	customTimeoutMs?: number,
): Promise<DiscoveredModelRuntimeMetadata | undefined> {
	const baseUrl = normalizeLlamaCppBaseUrl(model.baseUrl);
	// Probe the native `/models` endpoint (not the OpenAI-compatible `/v1/models`)
	// so the runtime `meta`, `status.args`, and `architecture.input_modalities`
	// fields survive; a Qwen model routed to chat-completions carries a `/v1`
	// base URL, which would otherwise send this to `/v1/models`.
	const nativeBaseUrl = toLlamaCppNativeBaseUrl(baseUrl);
	const modelsUrl = `${nativeBaseUrl}/models`;
	const baseHeaders: Record<string, string> = { ...model.headers };
	const attempt = async (headers: Record<string, string>) => {
		const [entries, serverMetadata] = await Promise.all([
			withTimeoutSignal(discoveryProbeTimeoutMs(nativeBaseUrl, 250, customTimeoutMs), async signal => {
				const response = await ctx.fetch(modelsUrl, {
					headers,
					signal,
				});
				if (!response.ok) {
					return undefined;
				}
				return response.arrayBuffer();
			}).then(async body =>
				body === undefined ? undefined : parseLlamaCppModelList(await parseJsonBytesInSlices(body)),
			),
			discoverLlamaCppServerMetadata(ctx, nativeBaseUrl, headers, customTimeoutMs),
		]);
		if (!entries) {
			return undefined;
		}
		const entry = entries.find(entry => entry.id === model.id);
		if (!entry) {
			return undefined;
		}
		const contextWindow =
			entry.runtimeContextWindow ??
			entry.configuredContextWindow ??
			serverMetadata?.contextWindow ??
			entry.trainingContextWindow;
		const input = entry.input ?? serverMetadata?.input;
		if (contextWindow === undefined) {
			return input === undefined ? undefined : { input };
		}
		return {
			contextWindow,
			maxTokens: resolveLlamaCppMaxTokens(contextWindow, serverMetadata?.maxTokens),
			...(input !== undefined ? { input } : {}),
		};
	};
	try {
		const apiKey = await ctx.getBearerApiKeyResolver(model.provider);
		return apiKey
			? await withAuth(apiKey, key => attempt({ ...baseHeaders, Authorization: `Bearer ${key}` }))
			: await attempt(baseHeaders);
	} catch {
		return undefined;
	}
}

/**
 * Re-probe LM Studio's native `/api/v0/models` for a single selected model so
 * its context window tracks the runtime lifecycle rather than the snapshot
 * captured at discovery time.
 *
 * A model discovered while unloaded is registered with `max_context_length`
 * (the architectural ceiling). When LM Studio JIT-loads it on first inference,
 * the running instance may serve a smaller `loaded_context_length` (user load
 * settings or context auto-fit). `getLmStudioNativeContextWindow` — invoked
 * by `parseLmStudioNativeModelMetadata` — prefers `loaded_context_length`
 * once `state === "loaded"`, so refreshing after selection swaps the stale
 * ceiling for the window the backend actually accepts (issue #9001). A later
 * unload re-probes back to `max_context_length`. This mirrors the llama.cpp
 * lazy-load refresh from #3310/#3311.
 *
 * `maxTokens` is carried through so the caller can re-cap output at the new
 * (possibly smaller) window; LM Studio native metadata reports no output cap
 * of its own.
 */
export async function discoverLmStudioModelRuntimeMetadata(
	model: Pick<Model<Api>, "provider" | "id" | "baseUrl" | "headers" | "maxTokens" | "kind">,
	ctx: DiscoveryContext,
	customTimeoutMs?: number,
): Promise<DiscoveredModelRuntimeMetadata | undefined> {
	const baseUrl = normalizeOpenAIModelsListBaseUrl(model.baseUrl);
	// Same loopback budget as the list probe and the llama.cpp sibling: a dead
	// desktop server must not stall model selection for the remote timeout.
	const timeoutMs = discoveryProbeTimeoutMs(baseUrl, 250, customTimeoutMs);
	const baseHeaders: Record<string, string> = { ...model.headers };
	const attempt = async (headers: Record<string, string>) => {
		const { metadata, missed } = await readLmStudioNativeMetadata(baseUrl, ctx, headers, timeoutMs);
		// Both missing means the server is not answering, which roster discovery reports; one missing is degraded.
		if (missed.length === 1) {
			ctx.reportDegradedDiscovery?.(baseUrl, lmStudioNativeEndpoints(missed));
		}
		// With /api/v1/models missing, an entry for a judge comes from /api/v0/models alone, which describes it without
		// its v1 window or vision adapter: patching the selected judge from it could override what the last complete
		// discovery gave it. Other models take their loaded window from v0 as before.
		if (missed.includes("v1") && model.kind === "judge") {
			return undefined;
		}
		const entry = metadata?.get(model.id);
		if (!entry) {
			return undefined;
		}
		const contextWindow = entry.contextWindow;
		if (contextWindow === undefined) {
			return entry.input === undefined ? undefined : { input: entry.input };
		}
		return {
			contextWindow,
			...(typeof model.maxTokens === "number" ? { maxTokens: model.maxTokens } : {}),
			...(entry.input !== undefined ? { input: entry.input } : {}),
		};
	};
	try {
		const apiKey = await ctx.getBearerApiKeyResolver(model.provider);
		return apiKey
			? await withAuth(apiKey, key => attempt({ ...baseHeaders, Authorization: `Bearer ${key}` }))
			: await attempt(baseHeaders);
	} catch {
		return undefined;
	}
}

/**
 * Read image-input support from an OpenAI-compatible `/v1/models` row. Handles
 * direct `input` arrays, Synthetic-style top-level `input_modalities`, and
 * OpenRouter-style `architecture.input_modalities`; returns undefined when none
 * is present so the bundled reference (or the `["text"]` default) can take over.
 */
function extractOpenAIModelsListInputCapabilities(item: {
	input?: unknown;
	input_modalities?: unknown;
	architecture?: unknown;
	metadata?: unknown;
}): ("text" | "image")[] | undefined {
	const architecture = isRecord(item.architecture) ? item.architecture : undefined;
	const metadata = isRecord(item.metadata) ? item.metadata : undefined;
	const modalities = collectModalities([
		item.input,
		item.input_modalities,
		architecture?.input_modalities,
		metadata?.input_modalities,
	]);
	if (modalities.size === 0) return undefined;
	return modalities.has("image") ? ["text", "image"] : ["text"];
}

/** The runner API each advertised task runs on, at the OpenAI-compatible root the list came from. */
const OPENAI_COMPATIBLE_TASK_APIS = {
	embedding: "openai-embeddings",
	image: "openai-images",
} as const satisfies Record<AdvertisedOutputKind, Api>;

/**
 * Map an explicit non-chat output modality ({@link advertisedOutputKind}) onto
 * the runner kind and API that serves it: a row whose sole output is
 * `embeddings` or an image answers through the `/embeddings` and
 * `/images/generations` surfaces of the same OpenAI-compatible root the
 * provider already serves its model list from. Anything else stays chat.
 */
function extractOpenAIModelsListOutputTask(item: {
	output?: unknown;
	output_modalities?: unknown;
	architecture?: unknown;
}): { kind: KindApiKind; api: Api } | undefined {
	const kind = advertisedOutputKind(item);
	return kind && { kind, api: OPENAI_COMPATIBLE_TASK_APIS[kind] };
}

/**
 * Discovery reads a `/v1/models` row's own reasoning ladder unless the provider
 * opts out with `discovery.advertisedReasoning: false`. An endpoint that
 * advertises tiers its route does not actually accept would otherwise get a
 * picker the wire rejects; opting out falls back to the bundled reference.
 */
function advertisedReasoningEnabled(providerConfig: DiscoveryProviderConfig): boolean {
	return providerConfig.discovery.advertisedReasoning !== false;
}

export async function discoverOpenAIModelsList(
	providerConfig: DiscoveryProviderConfig,
	ctx: DiscoveryContext,
): Promise<Model<Api>[]> {
	const injectV1 = providerConfig.discovery.injectV1 ?? true;
	// `injectV1: false` resolves `/models` against the configured base URL
	// verbatim — no `/v1` suffix is injected. Gateways that root their
	// OpenAI-compatible surface at a versioned path (e.g.
	// `https://api.opper.ai/v3/compat`) serve a different, often much smaller,
	// model list under a forced `/v1/models`; discovery must match the chat
	// base URL exactly so the full catalog is surfaced.
	const baseUrl = injectV1
		? normalizeOpenAIModelsListBaseUrl(providerConfig.baseUrl)
		: normalizeBareDiscoveryBaseUrl(providerConfig.baseUrl);
	const modelsUrl = appendModelsPath(baseUrl);

	const baseHeaders: Record<string, string> = { ...providerConfig.headers };
	// LM Studio is a desktop server reached over loopback, so an unanswered
	// probe means "not installed / not running", never "slow link": give it the
	// same tight budget the other implicit local engines use instead of the
	// remote one, which made every startup with no LM Studio running wait out
	// the full connect timeout on platforms that do not refuse instantly
	// (issue #12945). Non-loopback hosts and an explicit `timeoutMs` keep the
	// generous budget via {@link discoveryProbeTimeoutMs}.
	const timeoutMs =
		providerConfig.discovery.type === "lm-studio"
			? discoveryProbeTimeoutMs(baseUrl, 250, providerConfig.discovery.timeoutMs)
			: (providerConfig.discovery.timeoutMs ?? REMOTE_DISCOVERY_TIMEOUT_MS);
	const attempt = async (h: Record<string, string>) => {
		// The native listings only add metadata: one that fails or runs out its deadline leaves the roster without what
		// it would have added (backport of upstream 82f9e778), and each listing that answered in time is kept. A failure
		// of the /v1/models list below still fails the attempt.
		const nativeMetadataPromise =
			providerConfig.discovery.type === "lm-studio"
				? readLmStudioNativeMetadata(baseUrl, ctx, h, timeoutMs).catch(() => null)
				: Promise.resolve(null);
		const [payload, nativeMetadata] = await Promise.all([
			withTimeoutSignal(timeoutMs, async signal => {
				const res = await ctx.fetch(modelsUrl, {
					headers: h,
					signal,
				});
				if (!res.ok) {
					throw new DiscoveryHttpError(res.status, modelsUrl);
				}
				return res.arrayBuffer();
			}).then(
				async body =>
					(await parseJsonBytesInSlices(body)) as {
						data?: Array<{
							id?: string;
							max_model_len?: unknown;
							context_length?: unknown;
							max_output_tokens?: unknown;
							max_completion_tokens?: unknown;
							max_tokens?: unknown;
							limits?: unknown;
							top_provider?: unknown;
							input?: unknown;
							input_modalities?: unknown;
							output?: unknown;
							output_modalities?: unknown;
							architecture?: unknown;
							mode?: unknown;
							metadata?: unknown;
							supported_reasoning_levels?: unknown;
							default_reasoning_level?: unknown;
							reasoning?: unknown;
							reasoning_effort_map?: unknown;
							reasoning_required?: unknown;
							service_tiers?: unknown;
						}>;
					},
			),
			nativeMetadataPromise,
		]);
		return [payload, nativeMetadata] as const;
	};
	const apiKey = await ctx.getBearerApiKeyResolver(providerConfig.provider);
	// A vendor-protocol Anthropic entry sends its key as Anthropic's list API expects it.
	const [payload, nativeMetadata] = apiKey
		? await withAuth(apiKey, key =>
				attempt({
					...baseHeaders,
					...(providerConfig.vendorProtocol === "anthropic-messages"
						? buildAnthropicDiscoveryHeaders(key, baseUrl)
						: { Authorization: `Bearer ${key}` }),
				}),
			)
		: await attempt(baseHeaders);
	const models = payload.data ?? [];
	const references = getBundledModelReferenceIndex();
	const missedNative = nativeMetadata?.missed ?? [];
	// When a native listing failed or missed its deadline, a model still listed that no source gave fresh data keeps
	// what the last discovery at this same endpoint gave it: its judge routing when /api/v1/models (which marks
	// judges; the model's /v1/models row carries only its id) is missing, its image input and window when
	// /api/v0/models is. Rows from another endpoint never count, and any fresh classification (a native entry, a task
	// the row advertises) wins. A model never seen at this endpoint cannot be recovered so.
	const knownAtEndpoint =
		missedNative.length > 0
			? new Map(
					(ctx.knownModels ?? [])
						.filter(
							model =>
								model.baseUrl !== undefined &&
								(injectV1
									? normalizeOpenAIModelsListBaseUrl(model.baseUrl)
									: normalizeBareDiscoveryBaseUrl(model.baseUrl)) === baseUrl,
						)
						.map(model => [model.id, model] as const),
				)
			: undefined;
	const specs: ModelSpec<Api>[] = [];
	for (const item of models) {
		while (sliceExpired()) await nextSlice();
		const id = item.id;
		if (!id) continue;
		if (providerConfig.discovery.type === "litellm" && !isSelectableLiteLLMModelMode(item.mode)) continue;
		const nativeMetadataForModel = nativeMetadata?.metadata?.get(id);
		const known = nativeMetadataForModel ? undefined : knownAtEndpoint?.get(id);
		const knownCapabilities = missedNative.includes("v0") ? known : undefined;
		const advertisedTask = extractOpenAIModelsListOutputTask(item);
		// A row that declares any output modality classified the model itself: `["text"]` is explicit chat, not the
		// absence of a classification an id-only row shows, so it never falls back to a cached judge.
		const rowClassifies = advertisedTask !== undefined || advertisedOutputModalities(item).size > 0;
		const knownJudge = missedNative.includes("v1") && !rowClassifies && known?.kind === "judge" ? known : undefined;
		// Thin OpenAI-compatible proxies frequently omit `context_length`/
		// `max_model_len` on `/v1/models`, leaving discovered models pinned at
		// the 128K default even when the underlying model is e.g. a proxied
		// Claude with a 1M window. Resolve the id against the bundled catalog
		// (same pattern as `discoverProxyModels` and `discoverLiteLLMModels`) so
		// intrinsic metadata — context/output limits, display name, modality,
		// reasoning support — flows through when the provider is silent. Local
		// runtime state and provider-reported values still win; proxy-specific
		// headers/baseUrl/cost stay local.
		const reference = resolveModelReference(id, references) as ModelSpec<Api> | undefined;
		const referenceCompat = reference?.compat as OpenAICompat | undefined;
		// codex-lb and similar registries nest the route's identity beside its
		// reasoning ladder: `display_name`, `context_window`, `input_modalities`.
		const metadata = isRecord(item.metadata) ? item.metadata : undefined;
		const advertisedName = typeof metadata?.display_name === "string" ? metadata.display_name.trim() : "";
		const rowInput = extractOpenAIModelsListInputCapabilities(item);
		const input = nativeMetadataForModel?.input ??
			rowInput ??
			knownCapabilities?.input ??
			reference?.input ?? ["text"];
		const limits = isRecord(item.limits) ? item.limits : undefined;
		const maxInputTokens = toTokenLimitOrUndefined(limits?.max_input_tokens);
		const maxOutputTokens = toTokenLimitOrUndefined(limits?.max_output_tokens);
		const reportedLimitsContextWindow =
			maxInputTokens !== undefined &&
			maxOutputTokens !== undefined &&
			Number.isSafeInteger(maxInputTokens + maxOutputTokens)
				? maxInputTokens + maxOutputTokens
				: undefined;
		// Gateways spell the output cap nested (`limits.max_output_tokens`),
		// flat (`max_output_tokens`, OpenRouter-style `max_completion_tokens`,
		// generic `max_tokens` (#13062)), or under OpenRouter's
		// `top_provider.max_completion_tokens` (ModelRelay and other
		// OpenRouter-shaped catalogs). Each spelling is validated on its own so a
		// malformed one never masks a usable sibling. A `/v1/models` row declares
		// what the endpoint accepts, so `max_tokens` here is a cap — unlike
		// llama.cpp, whose positive `max_tokens` is only a per-request default.
		const topProvider = isRecord(item.top_provider) ? item.top_provider : undefined;
		const reportedMaxTokens =
			maxOutputTokens ??
			toTokenLimitOrUndefined(item.max_output_tokens) ??
			toTokenLimitOrUndefined(item.max_completion_tokens) ??
			toTokenLimitOrUndefined(topProvider?.max_completion_tokens) ??
			toTokenLimitOrUndefined(item.max_tokens);
		// The window the /v1/models row reports for itself: fresh, so it wins over any kept value.
		const rowContextWindow =
			toPositiveNumberOrUndefined(item.max_model_len) ??
			toPositiveNumberOrUndefined(item.context_length) ??
			toPositiveNumberOrUndefined(metadata?.context_window) ??
			reportedLimitsContextWindow;
		const reportedContextWindow =
			rowContextWindow ??
			nativeMetadataForModel?.contextWindow ??
			knownCapabilities?.contextWindow ??
			reference?.contextWindow ??
			null;
		// A row that advertises a dedicated task answers through that task's
		// runner, not the provider's chat API: leaving it on chat both hides it
		// from its own role and offers the picker a model the chat endpoint
		// cannot serve (issue #13021). LM Studio lists decision models beside chat
		// models on `/v1/models`; only its native listing says they answer on
		// `/v1/decisions`, OpenAI's Decisions API.
		const task: { kind: ModelKind; api: Api } | undefined =
			nativeMetadataForModel?.decision || knownJudge ? { kind: "judge", api: "openai-decisions" } : advertisedTask;
		if (task) {
			specs.push({
				id,
				name: advertisedName || reference?.name || id,
				api: task.api,
				kind: task.kind,
				provider: providerConfig.provider,
				baseUrl,
				reasoning: false,
				// A kept judge takes the row's own input over its kept one; a fresh one keeps the usual order (native first).
				input: knownJudge ? (rowInput ?? knownJudge.input) : input,
				supportsTools: false,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				// Embeddings and judges cap their input by context; image jobs
				// carry no token window. None produces output tokens.
				contextWindow:
					task.kind === "image" ? null : (rowContextWindow ?? knownJudge?.contextWindow ?? reportedContextWindow),
				maxTokens: null,
				headers: baseHeaders,
			} as ModelSpec<Api>);
			continue;
		}
		const api =
			providerConfig.discovery.type === "litellm"
				? resolveLiteLLMApi(item, id, providerConfig.api)
				: providerConfig.api;
		const contextWindow = reportedContextWindow ?? DISCOVERY_DEFAULT_CONTEXT_WINDOW;
		// A row that advertises its own reasoning ladder (codex-lb `metadata`
		// fields, or the top-level equivalents) is authoritative for its route:
		// ids absent from the bundled catalog would otherwise stay non-reasoning
		// and never send `reasoning_effort`.
		const advertisedReasoning = advertisedReasoningEnabled(providerConfig)
			? extractAdvertisedReasoning(item)
			: undefined;
		// Relays in front of the Codex backend republish its per-model tier list
		// (bare ids or codex-rs `{ id }` objects; codex-lb nests it under
		// `metadata`). It is what lets Ultrafast reach an advertising relay row.
		const serviceTiers = parseServiceTierIds(metadata?.service_tiers ?? item.service_tiers);
		const spec = {
			id,
			name: advertisedName || reference?.name || id,
			api,
			kind: runnerApiKind(api),
			provider: providerConfig.provider,
			baseUrl,
			reasoning: reference?.reasoning === true,
			thinking: inheritReferenceThinking(undefined, reference, providerConfig.provider),
			input,
			...(providerConfig.discovery.type === "lm-studio" ? { imageInputDecoder: "stb" as const } : {}),
			// Proxy/gateway pricing is provider-specific and rarely matches
			// upstream bundled catalogs, so keep costs local-unknown even
			// when we successfully recover the upstream model identity.
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow,
			// Cap a provider-advertised output limit or the reference's output limit at
			// the discovered context window so a larger limit can never request more
			// tokens than the local runtime advertises.
			maxTokens: Math.min(
				reportedMaxTokens ?? reference?.maxTokens ?? discoveryDefaultMaxTokens(api),
				contextWindow,
			),
			headers: baseHeaders,
			...(serviceTiers !== undefined ? { serviceTiers } : {}),
			compat: {
				supportsStore: false,
				supportsDeveloperRole: false,
				supportsReasoningEffort: referenceCompat?.supportsReasoningEffort ?? false,
				...(referenceCompat?.reasoningEffortMap ? { reasoningEffortMap: referenceCompat.reasoningEffortMap } : {}),
				...(referenceCompat?.omitReasoningEffort !== undefined
					? { omitReasoningEffort: referenceCompat.omitReasoningEffort }
					: {}),
			},
		} as ModelSpec<Api>;
		const advertised = withAdvertisedEfforts(spec, advertisedReasoning, api === "anthropic-messages");
		specs.push(providerConfig.vendorProtocol ? withEndpointDescription(item, advertised) : advertised);
	}
	if (missedNative.length > 0 && specs.length > 0) {
		ctx.reportDegradedDiscovery?.(baseUrl, lmStudioNativeEndpoints(missedNative));
	}
	// `discovery.type: "litellm"` keeps LiteLLM provider policy under any alias.
	return providerConfig.discovery.type === "litellm"
		? mapInSlices(specs, spec => buildDiscoveredModel(spec, "litellm"))
		: mapInSlices(specs, spec => buildModel(spec));
}

/**
 * A vendor-protocol entry's native Gemini list ({@link DiscoveryProviderConfig.vendorProtocol}), read as
 * the built-in Google provider reads it, under the entry's own name and base URL.
 */
async function discoverGeminiModelsList(
	providerConfig: DiscoveryProviderConfig,
	ctx: DiscoveryContext,
): Promise<Model<Api>[]> {
	const apiKey = await ctx.getBearerApiKeyResolver(providerConfig.provider);
	const specs = apiKey
		? await withAuth(apiKey, key =>
				fetchGeminiModels({ apiKey: key, baseUrl: providerConfig.baseUrl, fetch: ctx.fetch, redirected: true }),
			)
		: null;
	if (specs === null) throw new Error(`no Gemini model list at ${providerConfig.baseUrl ?? "the default endpoint"}`);
	return specs.map(spec => buildModel({ ...spec, provider: providerConfig.provider } as ModelSpec<Api>));
}

export async function discoverLiteLLMModels(
	providerConfig: DiscoveryProviderConfig,
	ctx: DiscoveryContext,
): Promise<Model<Api>[]> {
	const baseUrl = normalizeLiteLLMDiscoveryBaseUrl(providerConfig.baseUrl);
	const references = getBundledModelReferenceIndex();
	const resolveReference = (id: string) => resolveModelReference(id, references) as ModelSpec<Api> | undefined;
	const baseHeaders: Record<string, string> = { ...providerConfig.headers };
	const timeoutMs = providerConfig.discovery.timeoutMs ?? 10_000;
	const attempt = async (h: Record<string, string>) => {
		let authError: DiscoveryHttpError | undefined;
		const authAwareFetch: FetchImpl = async (input, init) => {
			const response = await ctx.fetch(input, init);
			if (response.status === 401) {
				authError = new DiscoveryHttpError(response.status, String(input));
			}
			return response;
		};
		const models = await withTimeoutSignal(timeoutMs, signal =>
			fetchLiteLLMRichModels<Api>({
				api: providerConfig.api,
				provider: providerConfig.provider,
				baseUrl,
				headers: h,
				fetch: authAwareFetch,
				referenceResolver: resolveReference,
				resolveApi: (entry, id) => resolveLiteLLMApi(entry, id, providerConfig.api),
				signal,
			}),
		);
		if (authError && models === null) {
			throw authError;
		}
		return models;
	};
	const apiKey = await ctx.getBearerApiKeyResolver(providerConfig.provider);
	let richModels: ModelSpec<Api>[] | null;
	try {
		richModels = apiKey
			? await withAuth(apiKey, key => attempt({ ...baseHeaders, Authorization: `Bearer ${key}` }))
			: await attempt(baseHeaders);
	} catch {
		// The rich-metadata probes failed (auth, timeout, or network). The cheap
		// `/v1/models` fallback runs under its own independent budget and usually
		// still resolves the catalog, so try it rather than aborting discovery and
		// letting the caller cache an empty result (#10964). If the fallback also
		// fails, its error propagates.
		richModels = null;
	}
	if (richModels === null) {
		return discoverOpenAIModelsList({ ...providerConfig, baseUrl }, ctx);
	}
	return mapInSlices(richModels, spec => buildDiscoveredModel({ ...spec, headers: baseHeaders }, "litellm"));
}

/**
 * Discover models from an Anthropic+OpenAI-compatible reseller proxy that
 * exposes both `/v1/messages` and `/v1/chat/completions`, advertising each
 * model's wire capabilities through `supported_endpoint_types` on
 * `GET /v1/models` (new-api / one-api-style proxies).
 *
 * Routing per model:
 *   supported_endpoint_types: ["anthropic", ...] -> api: "anthropic-messages"
 *   supported_endpoint_types: ["openai"]         -> api: "openai-completions"
 *   missing / neither                            -> provider-level api fallback
 *
 * Anthropic models share the same baseUrl; the Anthropic SDK strips a
 * trailing `/v1` itself before appending `/v1/messages`, so the discovery
 * URL (which ends in `/v1`) round-trips correctly.
 */
export async function discoverProxyModels(
	providerConfig: DiscoveryProviderConfig,
	ctx: DiscoveryContext,
): Promise<Model<Api>[]> {
	const baseUrl = normalizeOpenAIModelsListBaseUrl(providerConfig.baseUrl);
	const modelsUrl = `${baseUrl}/models`;

	const baseHeaders: Record<string, string> = { ...providerConfig.headers };
	const timeoutMs = providerConfig.discovery.timeoutMs ?? 10_000;
	const attempt = async (h: Record<string, string>) =>
		withTimeoutSignal(timeoutMs, async signal => {
			const res = await ctx.fetch(modelsUrl, {
				headers: h,
				signal,
			});
			if (!res.ok) {
				throw new DiscoveryHttpError(res.status, modelsUrl);
			}
			return res.arrayBuffer();
		}).then(
			async body =>
				(await parseJsonBytesInSlices(body)) as {
					data?: Array<{
						id?: string;
						name?: string;
						supported_endpoint_types?: string[];
						context_length?: number;
						metadata?: unknown;
						supported_reasoning_levels?: unknown;
						default_reasoning_level?: unknown;
						reasoning?: unknown;
						reasoning_effort_map?: unknown;
						reasoning_required?: unknown;
					}>;
				},
		);
	const apiKey = await ctx.getBearerApiKeyResolver(providerConfig.provider);
	const payload = apiKey
		? await withAuth(apiKey, key => attempt({ ...baseHeaders, Authorization: `Bearer ${key}` }))
		: await attempt(baseHeaders);
	const items = payload.data ?? [];
	const discovered: Model<Api>[] = [];
	for (const item of items) {
		while (sliceExpired()) await nextSlice();
		const id = item.id;
		if (!id) continue;
		const endpoints = item.supported_endpoint_types ?? [];
		const api: Api | undefined = endpoints.includes("anthropic")
			? "anthropic-messages"
			: endpoints.includes("openai")
				? "openai-completions"
				: providerConfig.api;
		if (!api) continue;
		const isAnthropic = api === "anthropic-messages";
		const reference = resolveModelReference(id, getBundledModelReferenceIndex());
		// A proxy that dispatches with its own catalog advertises the ladder it
		// accepts for each row. That ladder is authoritative over the reference
		// guess: cross-provider references carry no thinking at all, so rows whose
		// ids are absent from the bundled catalog would otherwise stay
		// non-reasoning and never send `reasoning_effort`.
		const advertised = advertisedReasoningEnabled(providerConfig) ? extractAdvertisedReasoning(item) : undefined;
		const discoveryName = typeof item.name === "string" ? item.name.trim() : "";
		const displayName =
			(discoveryName && discoveryName !== id ? discoveryName : undefined) ??
			reference?.name ??
			stripBracketedModelIdAffixes(id) ??
			id;
		const spec = {
			id,
			name: displayName,
			api,
			provider: providerConfig.provider,
			baseUrl,
			reasoning: reference?.reasoning ?? false,
			thinking: inheritReferenceThinking(undefined, reference, providerConfig.provider),
			input: reference?.input ?? ["text"],
			// Proxy pricing is provider-specific and usually does not match
			// upstream bundled catalogs, so keep costs local-unknown even when
			// we successfully recover the upstream model identity.
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			// Prefer the context_length the API reports for this model; fall
			// back to the bundled reference, then a sane default.
			contextWindow:
				toPositiveNumberOrUndefined(item.context_length) ??
				reference?.contextWindow ??
				DISCOVERY_DEFAULT_CONTEXT_WINDOW,
			maxTokens: reference?.maxTokens ?? discoveryDefaultMaxTokens(api),
			headers: baseHeaders,
			// OpenAI-compat fields are no-ops on anthropic models; the
			// Anthropic SDK ignores them. Provider-level disableStrictTools
			// flows in via #applyProviderCompat for the third-party-Anthropic
			// path. Cross-wire bundled compat is intentionally not copied:
			// request-shaping fields are provider-wire specific.
			compat: isAnthropic
				? undefined
				: {
						supportsStore: false,
						supportsDeveloperRole: false,
						supportsReasoningEffort: false,
					},
		} as ModelSpec<Api>;
		discovered.push(buildModel(withAdvertisedEfforts(spec, advertised, isAnthropic)));
	}
	return discovered;
}

export function normalizeLlamaCppBaseUrl(baseUrl?: string): string {
	const raw = baseUrl || LLAMA_CPP_DEFAULT_BASE_URLS[0];
	try {
		const parsed = new URL(raw);
		const trimmedPath = parsed.pathname.replace(/\/+$/g, "");
		return `${parsed.protocol}//${parsed.host}${trimmedPath}`;
	} catch {
		return raw;
	}
}

// ensureLlamaCppV1BaseUrl appends the OpenAI-compatible `/v1` prefix a
// chat-completions request needs; native discovery keeps the bare root, which
// serves `/models` and `/props` but not `/chat/completions`.
export function ensureLlamaCppV1BaseUrl(baseUrl: string): string {
	return baseUrl.endsWith("/v1") ? baseUrl : `${baseUrl}/v1`;
}

function toLlamaCppNativeBaseUrl(baseUrl: string): string {
	try {
		const parsed = new URL(baseUrl);
		const trimmedPath = parsed.pathname.replace(/\/+$/g, "");
		parsed.pathname = trimmedPath.endsWith("/v1") ? trimmedPath.slice(0, -3) || "/" : trimmedPath || "/";
		const normalized = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
		return normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
	} catch {
		return baseUrl.endsWith("/v1") ? baseUrl.slice(0, -3) : baseUrl;
	}
}

export function normalizeLiteLLMDiscoveryBaseUrl(baseUrl?: string): string {
	return normalizeOpenAIModelsListBaseUrl(baseUrl ?? "http://localhost:4000/v1");
}

export function normalizeOpenAIModelsListBaseUrl(baseUrl?: string): string {
	const defaultBaseUrl = "http://127.0.0.1:1234/v1";
	const raw = baseUrl || defaultBaseUrl;
	try {
		const parsed = new URL(raw);
		const trimmedPath = parsed.pathname.replace(/\/+$/g, "");
		parsed.pathname = trimmedPath.endsWith("/v1") ? trimmedPath || "/v1" : `${trimmedPath}/v1`;
		return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
	} catch {
		return raw;
	}
}

/**
 * Bare-shape discovery root: the configured base URL with trailing slashes
 * trimmed and any query/hash dropped. Unlike
 * {@link normalizeOpenAIModelsListBaseUrl} it never appends `/v1` — the
 * configured URL is the full OpenAI-compatible root (e.g.
 * `https://api.opper.ai/v3/compat`), and injecting `/v1` would point discovery
 * at a different endpoint than chat. Query strings are stripped exactly like
 * the default normalizer does: chat appends `/chat/completions` to the base
 * string, so a retained query would corrupt the inference URL.
 */
export function normalizeBareDiscoveryBaseUrl(baseUrl: string | undefined): string {
	const raw = baseUrl || "http://127.0.0.1:1234";
	try {
		const parsed = new URL(raw);
		parsed.search = "";
		parsed.hash = "";
		return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/g, "")}`;
	} catch {
		return raw.replace(/\/+$/g, "");
	}
}

/**
 * Build the `/models` discovery URL by appending to the parsed pathname so
 * query parameters survive (`https://host/root?token=x` must become
 * `https://host/root/models?token=x`, not `https://host/root?token=x/models`).
 */
function appendModelsPath(baseUrl: string): string {
	try {
		const url = new URL(baseUrl);
		url.pathname = `${url.pathname.replace(/\/+$/g, "")}/models`;
		return url.toString();
	} catch {
		return `${baseUrl}/models`;
	}
}

function normalizeOllamaBaseUrl(baseUrl?: string): string {
	const raw = baseUrl || DEFAULT_OLLAMA_BASE_URL;
	try {
		const parsed = new URL(raw);
		return `${parsed.protocol}//${parsed.host}`;
	} catch {
		return DEFAULT_OLLAMA_BASE_URL;
	}
}
