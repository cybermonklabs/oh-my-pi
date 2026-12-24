import { type } from "@oh-my-pi/omptype";
import { nextSlice, readJsonInSlices, sliceExpired } from "@oh-my-pi/pi-utils/event-loop-slice";
import type { Api, FetchImpl, ModelSpec, Provider } from "../types";
import { discoveryFetch, isRecord } from "../utils";
import { ListingRoster, listingName } from "./own-prefix";

const MODELS_PATH = "/models";
/** Anthropic's largest list page. */
const ANTHROPIC_PAGE_LIMIT = "1000";
/** Pages an Anthropic-shaped list may take before reading stops. */
const ANTHROPIC_MAX_PAGES = 25;

/**
 * Default hard deadline applied to an OpenAI-compatible `/models` probe when
 * the caller supplies neither an `AbortSignal` nor an explicit `timeoutMs`.
 *
 * Built-in provider model managers (openrouter, xAI, DeepSeek, …) call
 * {@link fetchOpenAICompatibleModels} with no timeout, so without this bound a
 * stalled endpoint left the request pending forever and blocked startup's
 * awaited `resolveModelDiscoveryFallback` discovery pass indefinitely
 * (issue #8315). 10s matches the coding-agent's remote-discovery budget.
 */
export const DEFAULT_OPENAI_COMPATIBLE_DISCOVERY_TIMEOUT_MS = 10_000;

/**
 * Uses a cancellable timer rather than the native abort-timeout helper so
 * successful fast discovery requests do not leave armed timeout signals for
 * concurrent GC to trip over later.
 */
export async function withOpenAICompatibleDiscoveryTimeout<T>(
	timeoutMs: number,
	run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	const controller = new AbortController();
	const timer = setTimeout(
		() => controller.abort(new DOMException("The operation timed out.", "TimeoutError")),
		timeoutMs,
	);
	try {
		return await run(controller.signal);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Minimal OpenAI-style model entry shape consumed by discovery.
 *
 * Providers may return additional fields; this type only captures
 * fields that are useful for generic normalization.
 */
export interface OpenAICompatibleModelRecord {
	id?: unknown;
	name?: unknown;
	object?: unknown;
	owned_by?: unknown;
	[key: string]: unknown;
}

/**
 * Tolerant envelope for OpenAI-compatible `/models` responses.
 *
 * Common providers return `{ data: [...] }`, but variants such as
 * `{ models: [...] }`, `{ result: [...] }`, or direct arrays are also
 * accepted during extraction.
 */
export interface OpenAICompatibleModelsEnvelope {
	data?: unknown;
	models?: unknown;
	result?: unknown;
	items?: unknown;
	[key: string]: unknown;
}

const openAICompatibleModelRecordSchema = type({
	id: "string >= 1",
	"name?": "string | null",
	"object?": "unknown",
	"owned_by?": "unknown",
});

const openAICompatibleModelsEnvelopeSchema = type({
	"data?": "unknown",
	"models?": "unknown",
	"result?": "unknown",
	"items?": "unknown",
});

const openAICompatibleModelsPayloadSchema = type("unknown[]").or(openAICompatibleModelsEnvelopeSchema);

type ParsedOpenAICompatibleModelRecord = typeof openAICompatibleModelRecordSchema.infer;
/**
 * Context passed to custom OpenAI-compatible model mappers.
 */
export interface OpenAICompatibleModelMapperContext<TApi extends Api> {
	api: TApi;
	provider: Provider;
	baseUrl: string;
}

/**
 * Options for fetching and normalizing OpenAI-compatible `/models` catalogs.
 */
export interface FetchOpenAICompatibleModelsOptions<TApi extends Api> {
	/** API type assigned to normalized models. */
	api: TApi;
	/** Provider id assigned to normalized models. */
	provider: Provider;
	/** Provider base URL used for both fetch and normalized model records. */
	baseUrl: string;
	/** Optional bearer token for Authorization header. */
	apiKey?: string;
	/** Retry a rejected bearer against a public catalog without credentials (only on HTTP 401). */
	retryWithoutApiKeyOnUnauthorized?: boolean;
	/** Throw a diagnostic instead of returning `null` on a transport or protocol failure. */
	throwOnError?: boolean;
	/** Additional request headers. */
	headers?: Record<string, string>;
	/** Query parameters appended to the `/models` probe (e.g. OpenRouter's `output_modalities` roster filter). */
	query?: Record<string, string>;
	/** Optional AbortSignal for request cancellation; caller owns its lifecycle. */
	signal?: AbortSignal;
	/**
	 * Optional cancellable request timeout used when `signal` is omitted.
	 * Defaults to {@link DEFAULT_OPENAI_COMPATIBLE_DISCOVERY_TIMEOUT_MS} so a
	 * stalled endpoint can never hang discovery indefinitely.
	 */
	timeoutMs?: number;
	/** Optional fetch implementation override for testing/custom runtimes. */
	fetch?: FetchImpl;
	/**
	 * Optional post-normalization filter.
	 * Return false to skip a model.
	 */
	filterModel?: (entry: OpenAICompatibleModelRecord, model: ModelSpec<TApi>) => boolean;
	/**
	 * Optional mapper override for provider-specific quirks.
	 * Return null to skip a model.
	 */
	mapModel?: (
		entry: OpenAICompatibleModelRecord,
		defaults: ModelSpec<TApi>,
		context: OpenAICompatibleModelMapperContext<TApi>,
	) => ModelSpec<TApi> | null;
	/** The endpoint's list is the provider's roster (`ModelManagerConfig.redirected`); see `ListingRoster`. */
	roster?: boolean;
	/**
	 * The endpoint pages its list as Anthropic's list API does (`has_more`, `last_id`): every page is
	 * read ({@link readAnthropicModelPages}), and a list read only in part is no list.
	 */
	anthropicPages?: boolean;
}

/**
 * Fetches and normalizes an OpenAI-compatible `/models` catalog.
 *
 * Returns `null` on transport/protocol failures unless `throwOnError` is set.
 * Returns `[]` only when the endpoint responds successfully with no usable models.
 */
export async function fetchOpenAICompatibleModels<TApi extends Api>(
	options: FetchOpenAICompatibleModelsOptions<TApi>,
): Promise<ModelSpec<TApi>[] | null> {
	const baseUrl = normalizeBaseUrl(options.baseUrl);
	const fail = (message: string, cause?: unknown): null => {
		if (options.throwOnError) {
			const host = URL.parse(baseUrl)?.host;
			throw new Error(host ? `${host}: ${message}` : message, { cause });
		}
		return null;
	};
	if (!baseUrl) {
		return fail("Missing base URL for /models");
	}

	const requestHeaders: Record<string, string> = {
		Accept: "application/json",
		...options.headers,
	};
	if (options.apiKey) {
		requestHeaders.Authorization = `Bearer ${options.apiKey}`;
	}

	const fetchImpl = discoveryFetch(options.fetch);
	const modelsUrl = `${baseUrl}${MODELS_PATH}${options.query ? `?${new URLSearchParams(options.query)}` : ""}`;
	const failRequest = (signal: AbortSignal | undefined, message: string, cause: unknown): null => {
		if (signal?.aborted) {
			const timedOut = signal.reason instanceof DOMException && signal.reason.name === "TimeoutError";
			return fail(timedOut ? "GET /models timed out" : "GET /models was aborted", cause);
		}
		return fail(message, cause);
	};
	const fetchPage = async (url: string, signal?: AbortSignal): Promise<unknown | null> => {
		let response: Response;
		try {
			response = await fetchImpl(url, {
				method: "GET",
				headers: requestHeaders,
				signal,
			});
			if (response.status === 401 && options.apiKey && options.retryWithoutApiKeyOnUnauthorized) {
				const anonymousHeaders = { ...requestHeaders };
				delete anonymousHeaders.Authorization;
				response = await fetchImpl(url, {
					method: "GET",
					headers: anonymousHeaders,
					signal,
				});
			}
		} catch (error) {
			return failRequest(signal, "Could not reach /models", error);
		}

		if (!response.ok) {
			return fail(`GET /models returned HTTP ${response.status}`);
		}

		try {
			const payload = await readJsonInSlices(response);
			if (payload !== null) return payload;
		} catch (error) {
			return failRequest(signal, "GET /models returned invalid JSON", error);
		}
		return fail("GET /models returned no model list");
	};
	const fetchPayload = async (signal?: AbortSignal): Promise<unknown | null> => {
		if (!options.anthropicPages) return fetchPage(modelsUrl, signal);
		const pages = await readAnthropicModelPages(modelsUrl, url => fetchPage(url, signal));
		return pages ?? fail("GET /models stopped before its last page");
	};
	const payload =
		options.signal !== undefined
			? await fetchPayload(options.signal)
			: await withOpenAICompatibleDiscoveryTimeout(
					options.timeoutMs ?? DEFAULT_OPENAI_COMPATIBLE_DISCOVERY_TIMEOUT_MS,
					fetchPayload,
				);
	if (payload === null) {
		return null;
	}

	const entries = extractModelEntries(payload);
	if (entries === null) {
		return fail("GET /models returned no model list");
	}

	const context: OpenAICompatibleModelMapperContext<TApi> = {
		api: options.api,
		provider: options.provider,
		baseUrl,
	};

	const roster = new ListingRoster<TApi>(options.provider, "last", options.roster === true, baseUrl);
	for (const entry of entries) {
		while (sliceExpired()) await nextSlice();
		roster.add(entry.id, () => {
			const reasoning: unknown = Reflect.get(entry, "reasoning");
			const supportsReasoning: unknown = Reflect.get(entry, "supports_reasoning");
			const defaults: ModelSpec<TApi> = {
				id: entry.id,
				name: listingName(entry.name) ?? entry.id,
				api: options.api,
				provider: options.provider,
				baseUrl,
				reasoning:
					typeof reasoning === "boolean"
						? reasoning
						: typeof supportsReasoning === "boolean"
							? supportsReasoning
							: undefined,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: null,
				maxTokens: null,
			};

			// `mapModel` returning null skips the entry (documented contract); only a
			// missing mapper falls back to the defaults.
			const mapped = options.mapModel ? options.mapModel(entry, defaults, context) : defaults;
			if (!mapped || typeof mapped.id !== "string" || mapped.id.length === 0) return null;
			return options.filterModel && !options.filterModel(entry, mapped) ? null : mapped;
		});
	}

	return roster.rows().sort((left, right) => left.id.localeCompare(right.id));
}

/**
 * Reads an Anthropic-shaped model list (`data`, `has_more`, `last_id`) at `modelsUrl` page by page,
 * with `readPage` giving each page's JSON (`null`, or a throw, for a page that failed). A first page
 * without `has_more: true` is returned as it is; otherwise the result is `{ data }` with every page's
 * rows. `null` when a page fails, or when reading stops while the list still names a next page (no
 * `last_id`, one repeated, or {@link ANTHROPIC_MAX_PAGES} read): a part of a list is no list.
 */
export async function readAnthropicModelPages(
	modelsUrl: string,
	readPage: (url: string) => Promise<unknown>,
): Promise<unknown | null> {
	const first = await readPage(modelsUrl);
	if (!isRecord(first) || first.has_more !== true) return first;
	const rows: unknown[] = [];
	const cursors = new Set<string>();
	let page: unknown = first;
	for (let read = 1; ; read++) {
		if (!isRecord(page) || !Array.isArray(page.data)) return null;
		rows.push(...page.data);
		if (page.has_more !== true) return { data: rows };
		const cursor = page.last_id;
		if (read >= ANTHROPIC_MAX_PAGES || typeof cursor !== "string" || !cursor || cursors.has(cursor)) return null;
		cursors.add(cursor);
		// Only an endpoint that said it pages is sent Anthropic's paging parameters: the first request is the
		// plain list request, which an endpoint without paging also answers.
		const next = new URL(modelsUrl);
		next.searchParams.set("after_id", cursor);
		next.searchParams.set("limit", ANTHROPIC_PAGE_LIMIT);
		page = await readPage(next.toString());
	}
}

function normalizeBaseUrl(baseUrl: string): string {
	const trimmed = baseUrl.trim();
	if (!trimmed) {
		return "";
	}
	return trimmed.endsWith("/") ? trimmed.slice(0, -1) : trimmed;
}

function extractModelEntries(payload: unknown): ParsedOpenAICompatibleModelRecord[] | null {
	return extractModelEntriesFromNode(payload);
}

function extractModelEntriesFromNode(node: unknown): ParsedOpenAICompatibleModelRecord[] | null {
	const parsedPayload = openAICompatibleModelsPayloadSchema(node);
	if (parsedPayload instanceof type.errors) {
		return null;
	}
	if (Array.isArray(parsedPayload)) {
		const parsedEntries = parsedPayload
			.map(entry => openAICompatibleModelRecordSchema(entry))
			.flatMap(entry => (entry instanceof type.errors ? [] : [entry]));
		return parsedEntries;
	}
	for (const candidate of [parsedPayload.data, parsedPayload.models, parsedPayload.result, parsedPayload.items]) {
		if (candidate === undefined) {
			continue;
		}
		const nested = extractModelEntriesFromNode(candidate);
		if (nested !== null) {
			return nested;
		}
	}

	return null;
}
