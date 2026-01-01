/**
 * Custom API provider registry.
 *
 * Allows extensions to register streaming functions for custom API types
 * (e.g., "vertex-claude-api") that are not built into stream.ts.
 */

import * as AIError from "./error";
import type {
	Api,
	AssistantMessageEventStream,
	KnownApi,
	Model,
	ProviderContext,
	SimpleStreamOptions,
	StreamOptions,
} from "./types";

const BUILTIN_API_IDS = [
	"openai-completions",
	"openai-responses",
	"openrouter",
	"openai-codex-responses",
	"azure-openai-responses",
	"anthropic-messages",
	"bedrock-converse-stream",
	"google-generative-ai",
	"google-gemini-cli",
	"google-vertex",
	"ollama-chat",
	"cursor-agent",
	"factory-droid-agent",
	"gitlab-duo-agent",
	"devin-agent",
	"apple-foundation-models",
] as const satisfies readonly KnownApi[];

type _MissingBuiltinApis = Exclude<KnownApi, (typeof BUILTIN_API_IDS)[number]>;
type _CheckBuiltinApis = _MissingBuiltinApis extends never
	? true
	: ["BUILTIN_APIS is missing KnownApi values", _MissingBuiltinApis];
true satisfies _CheckBuiltinApis;

const BUILTIN_APIS = new Set<KnownApi>(BUILTIN_API_IDS);

/** A custom api's stream: it gets the context `stream` hands it, a {@link ProviderContext} (no local message field). */
export type CustomStreamFn = (
	model: Model<Api>,
	context: ProviderContext,
	options?: StreamOptions,
) => AssistantMessageEventStream;
/** A custom api's simple stream: it gets the context `streamSimple` hands it, a {@link ProviderContext}. */
export type CustomStreamSimpleFn = (
	model: Model<Api>,
	context: ProviderContext,
	options?: SimpleStreamOptions,
) => AssistantMessageEventStream;

export interface RegisteredCustomApi {
	stream: CustomStreamFn;
	streamSimple: CustomStreamSimpleFn;
	sourceId?: string;
	/** Set from {@link CustomApiOptions.readsDispatchHoldAtWire}. */
	readsDispatchHoldAtWire?: true;
}

/** What a custom API's registration declares about its stream functions. */
export interface CustomApiOptions {
	/**
	 * The stream functions read the request's dispatch hold (`StreamOptions.beforeDispatch`) in the synchronous step
	 * that sends it, after every payload hook and every await: through `dispatchWhenOpen`, through the fetch the
	 * request carries (`StreamOptions.fetch`, a transport fetch that reads it there), or by sending in the step the
	 * stream function is called, with no payload hook before it.
	 *
	 * Every custom API is called in the synchronous step in which the dispatch chokepoint read the hold's probe,
	 * after the hold answered and after every await and payload hook of this package: a probe that throws there (a
	 * stale ticket) calls the stream function zero times, and the stream fails with what it threw. For an API without
	 * this flag that read is the last one, made before the handoff; one with it reads the hold again at its own wire.
	 */
	readsDispatchHoldAtWire?: boolean;
}

const customApiRegistry = new Map<string, RegisteredCustomApi>();

function assertCustomApiName(api: string): void {
	if (BUILTIN_APIS.has(api as KnownApi)) {
		throw new AIError.ConfigurationError(`Cannot register custom API "${api}": built-in API names are reserved.`);
	}
}

/**
 * Register a custom API streaming function; `declared` says whether it reads the dispatch hold at its own wire
 * ({@link CustomApiOptions}).
 */
export function registerCustomApi(
	api: string,
	streamSimple: CustomStreamSimpleFn,
	sourceId?: string,
	stream?: CustomStreamFn,
	declared?: CustomApiOptions,
): void {
	assertCustomApiName(api);
	customApiRegistry.set(api, {
		stream: stream ?? ((model, context, options) => streamSimple(model, context, options as SimpleStreamOptions)),
		streamSimple,
		sourceId,
		...(declared?.readsDispatchHoldAtWire === true ? { readsDispatchHoldAtWire: true as const } : {}),
	});
}

/**
 * Get a custom API provider by API identifier.
 */
export function getCustomApi(api: string): RegisteredCustomApi | undefined {
	return customApiRegistry.get(api);
}

/**
 * Remove all custom APIs registered by a specific source (e.g., extension path).
 */
export function unregisterCustomApis(sourceId: string): void {
	for (const [api, entry] of customApiRegistry.entries()) {
		if (entry.sourceId === sourceId) {
			customApiRegistry.delete(api);
		}
	}
}

/**
 * Clear all custom API registrations.
 */
export function clearCustomApis(): void {
	customApiRegistry.clear();
}
