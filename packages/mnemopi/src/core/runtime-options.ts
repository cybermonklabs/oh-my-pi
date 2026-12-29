import { AsyncLocalStorage } from "node:async_hooks";
import type { Api, ApiKey, DispatchHold, FetchImpl, Model } from "@oh-my-pi/pi-ai";

export type MnemopiLlmCompletionTask = {
	kind: "memory-extraction";
	input: string;
};

export interface MnemopiLlmCompleteOptions {
	maxTokens?: number;
	temperature?: number;
	timeout?: number;
	provider?: string | null;
	model?: string | null;
	task?: MnemopiLlmCompletionTask;
	/**
	 * The instance's {@link MnemopiRuntimeOptions.beforeDispatch}, for a
	 * completion that puts its own request on the wire: await it before the
	 * request's deadline starts, and give it to the request as its
	 * `beforeDispatch` so every attempt waits on it too.
	 */
	beforeDispatch?: DispatchHold;
}

export type MnemopiLlmCompletion = (
	prompt: string,
	opts?: MnemopiLlmCompleteOptions,
) => MnemopiLlmCompletionReply | Promise<MnemopiLlmCompletionReply>;

/**
 * What a completion answers: its text, or null for none. A fact extraction's completion (`opts.task`) may answer as a
 * host's remote extraction ends instead ({@link MnemopiRemoteExtractionOutcome}): a host that built the extraction's
 * input again gives that `input`, which Mnemopi's local fallback then reads, and one that dropped the extraction gives
 * `dropped`: no facts, and no fallback.
 */
export type MnemopiLlmCompletionReply = string | null | MnemopiRemoteExtractionOutcome;

/**
 * What an embedding provider's `embed` returns: the embedding matrix streamed as async batches,
 * matching fastembed's `embed()` (`AsyncGenerator<number[][]>`). Each yielded batch is a list of
 * rows; each row is one number per dimension. Yield the whole matrix as a single batch when not
 * streaming: `async *embed(texts) { yield texts.map(embedOne); }`.
 */
export type EmbeddingOutput = AsyncIterable<number[][]>;

export interface MnemopiEmbeddingProvider {
	embed(texts: readonly string[]): EmbeddingOutput | Promise<EmbeddingOutput>;
	available?(): boolean | Promise<boolean>;
}

export interface MnemopiEmbeddingRuntimeOptions {
	disabled?: boolean;
	model?: string;
	apiUrl?: string;
	apiKey?: ApiKey;
	provider?: MnemopiEmbeddingProvider | ((texts: readonly string[]) => EmbeddingOutput | Promise<EmbeddingOutput>);
	/** Override `MNEMOPI_EMBEDDING_MAX_INPUT_CHARS`. `0` disables the cap. See `config.embeddingMaxInputChars`. */
	maxInputChars?: number;
	/** Override `MNEMOPI_EMBEDDING_BATCH_SIZE`: max texts per embedding API request. */
	batchSize?: number;
}

export interface MnemopiLlmRuntimeOptions {
	enabled?: boolean;
	baseUrl?: string;
	apiKey?: ApiKey;
	model?: string | Model<Api>;
	maxTokens?: number;
	complete?: MnemopiLlmCompletion;
	/** Override the fact-extraction prompt template ({text}/{lang}). Used to feed small local models a friendlier format. */
	extractionPrompt?: string;
	/** Override the consolidation/sleep prompt template ({memories}/{source}/{memory_count}). */
	consolidationPrompt?: string;
}

/** What a remote fact extraction's send ended with: the endpoint's text, or null and the failure, if one was thrown. */
export interface MnemopiRemoteExtractionReply {
	readonly text: string | null;
	readonly error?: unknown;
}

/** One remote fact extraction, as Mnemopi hands it to {@link MnemopiRuntimeOptions.remoteExtraction}. */
export interface MnemopiRemoteExtractionCall {
	/** The extraction input, cut to the extractor's window. */
	readonly input: string;
	/** The prompt Mnemopi built from {@link input}. */
	readonly prompt: string;
	/** The prompt Mnemopi builds from another input. */
	buildPrompt(input: string): string;
	/** Sends one extraction request with `prompt` to Mnemopi's remote endpoint, as Mnemopi sends one. */
	send(prompt: string): Promise<MnemopiRemoteExtractionReply>;
}

/**
 * How a remote fact extraction ends: `text` to parse (null for none: Mnemopi falls back to its local extraction, over
 * `input` when given, else over the call's input), or `dropped` with the reason: no facts, and no fallback.
 */
export type MnemopiRemoteExtractionOutcome =
	| { readonly text: string | null; readonly input?: string; readonly dropped?: undefined }
	| { readonly dropped: string };

/** A host's run of a remote fact extraction: it sends with `call.send`, once or more, and says how it ended. */
export type MnemopiRemoteExtraction = (call: MnemopiRemoteExtractionCall) => Promise<MnemopiRemoteExtractionOutcome>;

/**
 * The host's send point for a remote request Mnemopi makes by fetch to `model` (a completion of `llm.baseUrl`, an
 * embedding): it returns the fetch each attempt goes out by, given `fetchImpl`, which already waits on the dispatch
 * hold and reads the model-call guards in the step that sends. A host applies its other per-request gates there, such
 * as its in-flight caps for `model`'s provider.
 */
export type MnemopiSendFetch = (fetchImpl: FetchImpl, model: Model<Api>) => FetchImpl;

export interface MnemopiRuntimeOptions {
	embeddings?: false | MnemopiEmbeddingRuntimeOptions;
	llm?: false | MnemopiLlmRuntimeOptions | Model<Api> | MnemopiLlmCompletion;
	/** Verbose diagnostics: escalates best-effort failure logs from debug to warn. */
	debug?: boolean;
	/**
	 * Awaited before every remote request the instance makes: each attempt at
	 * a completion or embedding endpoint, and each pi-ai model request. A
	 * custom completion receives it as {@link MnemopiLlmCompleteOptions.beforeDispatch}.
	 * A host that gates its requests holds them here; a rejection fails the
	 * request, which then degrades like any other failed remote call.
	 */
	beforeDispatch?: DispatchHold;
	/**
	 * Runs each fact extraction Mnemopi sends to its remote endpoint (`llm.baseUrl`) in place of the one send it makes:
	 * a host whose dispatch hold can refuse a request for a reason a new request answers (the input it was built from is
	 * no longer current) builds it again and sends once more, and says what to fall back over.
	 */
	remoteExtraction?: MnemopiRemoteExtraction;
	/** See {@link MnemopiSendFetch}. */
	sendFetch?: MnemopiSendFetch;
}

export interface ResolvedMnemopiEmbeddingRuntimeOptions {
	disabled?: boolean;
	model?: string;
	apiUrl?: string;
	apiKey?: ApiKey;
	provider?: MnemopiEmbeddingProvider;
	maxInputChars?: number;
	batchSize?: number;
}

export interface ResolvedMnemopiLlmRuntimeOptions {
	enabled?: boolean;
	baseUrl?: string;
	apiKey?: ApiKey;
	model?: string | Model<Api>;
	maxTokens?: number;
	complete?: MnemopiLlmCompletion;
	extractionPrompt?: string;
	consolidationPrompt?: string;
}

export interface ResolvedMnemopiRuntimeOptions {
	embeddings?: ResolvedMnemopiEmbeddingRuntimeOptions;
	llm?: ResolvedMnemopiLlmRuntimeOptions;
	debug?: boolean;
	beforeDispatch?: DispatchHold;
	remoteExtraction?: MnemopiRemoteExtraction;
	sendFetch?: MnemopiSendFetch;
}

const runtimeOptionsStorage = new AsyncLocalStorage<ResolvedMnemopiRuntimeOptions>();

export function withMnemopiRuntimeOptions<T>(options: ResolvedMnemopiRuntimeOptions | undefined, fn: () => T): T {
	if (options === undefined) {
		return fn();
	}
	return runtimeOptionsStorage.run(options, fn);
}

export function getMnemopiRuntimeOptions(): ResolvedMnemopiRuntimeOptions | undefined {
	return runtimeOptionsStorage.getStore();
}

/** Whether the active runtime scope requested verbose diagnostics (`mnemopi.debug`). */
export function mnemopiDebugEnabled(): boolean {
	return runtimeOptionsStorage.getStore()?.debug === true;
}

/** The active runtime scope's dispatch hold, if its instance was given one. */
export function activeDispatchHold(): DispatchHold | undefined {
	return runtimeOptionsStorage.getStore()?.beforeDispatch;
}

/** The active runtime scope's send point for a remote fetch ({@link MnemopiSendFetch}), if its instance was given one. */
export function activeSendFetch(): MnemopiSendFetch | undefined {
	return runtimeOptionsStorage.getStore()?.sendFetch;
}

/** The active runtime scope's remote fact extraction, if its instance was given one. */
export function activeRemoteExtraction(): MnemopiRemoteExtraction | undefined {
	return runtimeOptionsStorage.getStore()?.remoteExtraction;
}

export function resolveEmbeddingProvider(
	provider:
		| MnemopiEmbeddingProvider
		| ((texts: readonly string[]) => EmbeddingOutput | Promise<EmbeddingOutput>)
		| undefined,
): MnemopiEmbeddingProvider | undefined {
	if (provider === undefined) {
		return undefined;
	}
	if (typeof provider === "function") {
		return { embed: provider };
	}
	return provider;
}

export function isPiAiModel(value: unknown): value is Model<Api> {
	if (value === null || typeof value !== "object") {
		return false;
	}
	const maybe = value as Partial<Model<Api>>;
	return (
		typeof maybe.id === "string" &&
		typeof maybe.provider === "string" &&
		typeof maybe.baseUrl === "string" &&
		typeof maybe.api === "string"
	);
}
