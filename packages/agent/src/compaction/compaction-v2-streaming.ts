/**
 * Remote Compaction V2: streaming Responses compaction.
 *
 * Mirrors Codex `core/src/compact_remote_v2.rs`: append a `compaction_trigger`
 * input item to the normal Responses stream, require exactly one streamed
 * compaction output item, then install retained real user messages plus that
 * compaction item as replacement history.
 */

import type { Api, CodexCompactionContext, FetchImpl, Model, ProviderSessionState } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { assertModelCallAllowed } from "@oh-my-pi/pi-ai/model-call-guard";
import { createOpenAICodexCompactionRequestContext } from "@oh-my-pi/pi-ai/providers/openai-codex-compaction";
import {
	applyCodexResponsesLiteShape,
	moveCodexInstructionsToInput,
	resolveCodexResponsesLite,
	withCodexRoutingFieldsFirst,
} from "@oh-my-pi/pi-ai/providers/openai-codex/request-transformer";
import type {
	OpenAICodexCompactionBody,
	OpenAICodexCompactionStreamOptions,
	OpenAICodexCompatibilityMetadata,
} from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import {
	getOpenAIPromptCacheKey,
	getOpenAIResponsesRoutingSessionId,
	parseAzureDeploymentNameMap,
	resolveOpenAIRequestSetup,
} from "@oh-my-pi/pi-ai/providers/openai-shared";
import { isRedirectedOpenAIModel, withOpenAIVendorBaseUrl } from "@oh-my-pi/pi-ai/providers/openai-vendor-model";
import {
	type OpenAIResponsesCompactionStreamOptions,
	openOpenAIResponsesCompactionEventStream,
	openOpenAIResponsesCompactionEventStreamWithPolicy,
} from "@oh-my-pi/pi-ai/providers/openai-responses";
import { ResponsesWebSocketTransportError } from "@oh-my-pi/pi-ai/providers/responses-websocket-connection";
import {
	extendOpenAIWirePrefix,
	freezeOpenAIWirePrefix,
	type OpenAIWirePrefix,
} from "@oh-my-pi/pi-ai/providers/openai-wire-prefix";
import { captureOpenAIHttpError } from "@oh-my-pi/pi-ai/utils/openai-http";
import { dispatchWhenOpen } from "@oh-my-pi/pi-ai/utils/dispatch-hold";
import { isSendRefusal, type SendPolicy } from "@oh-my-pi/pi-ai/utils/send-policy";
import { ownedFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { withResolvedHeaders } from "@oh-my-pi/pi-ai/utils/model-headers";
import { resolveOpenAIVendorBaseUrl, vendorRequestFetch } from "@oh-my-pi/pi-catalog/compat/vendor-base-url";
import type { CatalogPolicyInputs } from "@oh-my-pi/pi-catalog/types";
import { isBedrockOpenAIUrl } from "@oh-my-pi/pi-catalog/hosts";
import { applyCodexRequestHeaders, CODEX_BASE_URL, OPENAI_HEADER_VALUES } from "@oh-my-pi/pi-catalog/wire/codex";
import { $env, isUnexpectedSocketCloseMessage, logger, ptree, stringifyJson, toError } from "@oh-my-pi/pi-utils";
import { appendAzureApiVersion, resolveAzureOpenAiBaseUrl } from "./azure-openai-endpoint";
import { prepareBedrockCompactionRequest } from "./bedrock";

// ============================================================================
// Types & Configuration
// ============================================================================

/** Retained-message budget Codex uses after streamed V2 compaction. */
export const V2_RETAINED_MESSAGE_TOKEN_BUDGET = 64_000;

/** Max retries for V2 streaming compaction on transient stream errors. */
export const V2_COMPACTION_MAX_RETRIES = 2;

/** Timeout for V2 streaming compaction (5 minutes, same as V1). */
export const V2_COMPACTION_TIMEOUT_MS = 300_000;

const OPENAI_REMOTE_COMPACTION_PRESERVE_KEY = "openaiRemoteCompaction";
const COMPACTION_TRIGGER_ITEM = { type: "compaction_trigger" } as const;
// OpenAI image metering depends on detail and dimensions; charge the common
// high-detail 1024px-path budget so retained image history cannot be unbounded.
const IMAGE_TOKEN_ESTIMATE = 765;
const CONTEXTUAL_USER_PREFIXES = [
	"<environment_context>",
	"<user_instructions>",
	"<additional_context>",
	"<skills",
	"<token_budget>",
	"<model_switch>",
];

/** Token usage a Responses compaction request reported: the V1 `/responses/compact` body, or the V2 stream's completed response. */
export interface ResponsesCompactionUsage {
	inputTokens: number;
	outputTokens: number;
	totalTokens: number;
	cachedInputTokens?: number;
	/** Input tokens the request wrote to the prompt cache; part of `inputTokens`. */
	cacheWriteTokens?: number;
	reasoningOutputTokens?: number;
}

/** Provider-ready Responses body and local state needed for V2 compaction. */
export interface CompactionV2Request {
	/** Shallowly frozen prefix snapshot extended with `compaction_trigger` at send time. */
	readonly prefix: OpenAIWirePrefix;
	/** Resolved once at request construction so body shape, headers, and WS pool key always agree. */
	readonly responsesLite: boolean;
	/** Serialized user-written turns to keep next to the compaction item; defaults to `prefix.input`. */
	retainedUserItems: readonly unknown[];
	retainedMessageBudget: number;
	sessionId?: string;
	promptCacheKey?: string;
	/** Codex cache route of a fork; see `SummaryOptions.cacheAffinitySessionId`. */
	cacheAffinitySessionId?: string;
}

/** Response collected from the V2 stream and converted into replacement history. */
export interface CompactionV2Response {
	compactionItem: Record<string, unknown>;
	replacementHistory: Array<Record<string, unknown>>;
	usedTokens: number;
	usage?: ResponsesCompactionUsage;
	retainedImageCount: number;
}

// ============================================================================
// Endpoint Resolution
// ============================================================================

/** Resolve the streaming Responses endpoint for a V2-capable model. */
export function getCompactionV2Endpoint(model: Model): string | undefined {
	if (model.remoteCompaction?.enabled === false) return undefined;
	if (!isOpenAiRemoteCompactionApi(compactionV2Api(model))) return undefined;

	const configuredEndpoint = model.remoteCompaction?.v2Endpoint ?? model.remoteCompaction?.streamingEndpoint;
	if (configuredEndpoint && configuredEndpoint.length > 0) return configuredEndpoint;

	const api = compactionV2Api(model);
	if (api === "azure-openai-responses") {
		return appendAzureApiVersion(`${resolveAzureOpenAiBaseUrl(model)}/responses`);
	}
	if (api === "openai-codex-responses" || model.provider === "openai-codex") {
		return resolveOpenAiCodexResponsesEndpoint(model.baseUrl);
	}
	return resolveOpenAiResponsesEndpoint(resolveOpenAIVendorBaseUrl(model.provider, model.baseUrl));
}

/** Check whether a model can use streaming V2 compaction. */
export function shouldUseCompactionV2Streaming(
	model: Model,
): model is Model<"openai-responses" | "azure-openai-responses" | "openai-codex-responses"> {
	const v2StreamingEnabled = model.remoteCompaction?.v2StreamingEnabled;
	if (v2StreamingEnabled === false) return false;
	// Amazon Bedrock's OpenAI routes accept `compaction_trigger` without an opt-in.
	if (
		v2StreamingEnabled !== true &&
		!(compactionV2Api(model) === "openai-responses" && isBedrockOpenAIUrl(model.baseUrl))
	) {
		return false;
	}
	return getCompactionV2Endpoint(model) !== undefined;
}

/** Effective compaction request adapter: the `remoteCompaction.api` override, else the model's own API. Always defined — `Model.api` is required. */
export function compactionV2Api(model: Model): Api {
	return model.remoteCompaction?.api ?? model.api;
}

/** APIs that speak the OpenAI Responses compaction protocol (V1 `/responses/compact` and V2 streaming). */
export function isOpenAiRemoteCompactionApi(api: Api | undefined): boolean {
	return api === "openai-responses" || api === "azure-openai-responses" || api === "openai-codex-responses";
}

function shouldUseCodexProviderTransport(model: Model): model is Model<"openai-codex-responses"> {
	return (
		model.api === "openai-codex-responses" &&
		model.remoteCompaction?.v2Endpoint === undefined &&
		model.remoteCompaction?.streamingEndpoint === undefined
	);
}

/**
 * True when any serialized Responses input item carries an image or file block.
 * OpenAI encodes tool/user images differently between WebSocket and HTTP, so
 * replaying a post-send WS drop over HTTP would bust the cached prefix when
 * images are present; text-only histories replay over HTTP cleanly for UX.
 */
function compactionInputHasBinaryMedia(input: unknown): boolean {
	if (!Array.isArray(input)) return false;
	for (const item of input) {
		if (item === null || typeof item !== "object") continue;
		const record = item as Record<string, unknown>;
		const type = record.type;
		if (type === "input_image" || type === "input_file" || type === "computer_screenshot") return true;
		if (Array.isArray(record.content) && compactionInputHasBinaryMedia(record.content)) return true;
		if (Array.isArray(record.output) && compactionInputHasBinaryMedia(record.output)) return true;
		if (record.output !== null && typeof record.output === "object" && !Array.isArray(record.output)) {
			if (compactionInputHasBinaryMedia([record.output])) return true;
		}
	}
	return false;
}

function shouldUseOpenAIResponsesWebSocketTransport(model: Model): model is Model<"openai-responses"> {
	return (
		model.api === "openai-responses" &&
		compactionV2Api(model) === "openai-responses" &&
		model.provider !== "stencil" &&
		model.provider !== "openai-codex" &&
		!isBedrockOpenAIUrl(model.baseUrl) &&
		model.remoteCompaction?.v2Endpoint === undefined &&
		model.remoteCompaction?.streamingEndpoint === undefined
	);
}

function resolveOpenAiResponsesEndpoint(baseUrl: string | undefined): string {
	const rawBase = baseUrl && baseUrl.length > 0 ? baseUrl : "https://api.openai.com/v1";
	const normalizedBase = rawBase.replace(/\/+$/, "");
	if (normalizedBase.endsWith("/responses")) return normalizedBase;
	return `${normalizedBase}/responses`;
}

function resolveOpenAiCodexResponsesEndpoint(baseUrl: string | undefined): string {
	const rawBase = baseUrl && baseUrl.trim().length > 0 ? baseUrl : CODEX_BASE_URL;
	const normalizedBase = rawBase.replace(/\/+$/, "");
	if (normalizedBase.endsWith("/codex/responses")) return normalizedBase;
	if (normalizedBase.endsWith("/codex")) return `${normalizedBase}/responses`;
	return `${normalizedBase}/codex/responses`;
}

function resolveCompactionV2Model(model: Model): string {
	const requestModel = model.remoteCompaction?.model ?? model.requestModelId ?? model.id;
	if (compactionV2Api(model) !== "azure-openai-responses") return requestModel;
	const mappedDeployment = parseAzureDeploymentNameMap($env.AZURE_OPENAI_DEPLOYMENT_NAME_MAP).get(requestModel);
	return mappedDeployment ?? requestModel;
}

/**
 * Catalog-policy view of a remote compaction request (V1 and V2): the
 * effective adapter (`remoteCompaction.api`) and the wire id the body sends
 * (`remoteCompaction.model`). Under a model override the active lane's
 * `requestModelId` and thinking classification describe a model that never
 * reaches the wire, so they are dropped; `reasoning` stays because the
 * compaction body derives its reasoning config from the active model.
 */
export function remoteCompactionPolicyModel(model: Model): CatalogPolicyInputs {
	const api = compactionV2Api(model);
	const overrideId = model.remoteCompaction?.model;
	const base = { provider: model.provider, providerType: model.providerType, api, reasoning: model.reasoning };
	return overrideId == null
		? { ...base, id: model.id, requestModelId: model.requestModelId, thinking: model.thinking }
		: { ...base, id: overrideId };
}

// ============================================================================
// Request Building
// ============================================================================

/** Clamp the retained-message budget to Codex's known-safe 64K ceiling. */
export function resolveCompactionV2RetainedMessageBudget(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) return V2_RETAINED_MESSAGE_TOKEN_BUDGET;
	return Math.min(V2_RETAINED_MESSAGE_TOKEN_BUDGET, Math.max(1, Math.floor(value)));
}

/**
 * Whether compaction to `model` takes the Responses Lite shape. It follows the
 * normal Codex turn, not the model's discovered `useResponsesLite` flag: the
 * backend caches the two requests together only when their shapes match.
 */
export function compactionUsesResponsesLite(model: Model): boolean {
	return model.api === "openai-codex-responses" && resolveCodexResponsesLite();
}

/**
 * Build a V2 streaming compaction request from the body a normal turn sends
 * for the same context, so the request shares that turn's cached prefix. The
 * Codex compaction wire contract is applied on every adapter: top-level
 * `instructions` become the tagged base-instructions item (measured to read the
 * same cached prefix as top-level instructions on GPT Luna), and Responses Lite
 * reshapes tools. The compaction trigger is appended at send time.
 */
export function buildCompactionV2Request(
	model: Model,
	turnBody: OpenAICodexCompactionBody,
	options?: {
		sessionId?: string;
		promptCacheKey?: string;
		retainedMessageBudget?: number;
		retainedUserItems?: unknown[];
	},
): CompactionV2Request {
	const body: OpenAICodexCompactionBody = { ...turnBody };
	const responsesLite = compactionUsesResponsesLite(model);
	if (responsesLite) {
		const reasoning = isRecord(body.reasoning) ? body.reasoning : {};
		body.reasoning = { ...reasoning, context: "all_turns" };
		const include = Array.isArray(body.include) ? body.include : [];
		body.include = include.includes("reasoning.encrypted_content")
			? include
			: [...include, "reasoning.encrypted_content"];
		applyCodexResponsesLiteShape(body);
	} else if (
		model.api !== "openai-responses" ||
		compactionV2Api(model) !== "openai-responses" ||
		model.provider === "openai-codex"
	) {
		moveCodexInstructionsToInput(body);
	}
	return buildCompactionV2RequestFromBody(model, body, { ...options, responsesLite });
}

/** Wrap a body built by the normal serializer into a frozen prefix snapshot for V2 compaction transport. */
export function buildCompactionV2RequestFromBody(
	model: Model,
	body: OpenAICodexCompactionBody,
	options?: {
		sessionId?: string;
		promptCacheKey?: string;
		cacheAffinitySessionId?: string;
		retainedMessageBudget?: number;
		retainedUserItems?: unknown[];
		responsesLite?: boolean;
	},
): CompactionV2Request {
	const input = Array.isArray(body.input) ? body.input : [];
	const resolvedBody: OpenAICodexCompactionBody = { ...body, model: resolveCompactionV2Model(model), input };
	const prefix = freezeOpenAIWirePrefix(resolvedBody);
	return {
		prefix,
		responsesLite: options?.responsesLite ?? compactionUsesResponsesLite(model),
		retainedUserItems: options?.retainedUserItems ?? prefix.input,
		retainedMessageBudget: resolveCompactionV2RetainedMessageBudget(options?.retainedMessageBudget),
		sessionId: options?.sessionId,
		promptCacheKey: options?.promptCacheKey,
		cacheAffinitySessionId: options?.cacheAffinitySessionId,
	};
}

/** Return a new compaction request with trimmed input items on a new frozen prefix snapshot. */
export function withCompactionV2TrimmedInput(request: CompactionV2Request, input: unknown[]): CompactionV2Request {
	return {
		...request,
		prefix: freezeOpenAIWirePrefix({ ...request.prefix.root, input }),
	};
}

// ============================================================================
// Streaming Request Handler
// ============================================================================

/** Request V2 compaction over the normal OpenAI Responses streaming endpoint. */
export async function requestCompactionV2Streaming(
	model: Model,
	apiKey: string,
	request: CompactionV2Request,
	signal?: AbortSignal,
	options?: {
		fetch?: FetchImpl;
		/**
		 * Awaited before each attempt; see `SummaryOptions.beforeDispatch`. Each request of the attempt asks it again
		 * in the step it goes out: the Codex transport's socket open, frames and SSE attempts, an OpenAI Responses
		 * socket's open and frame, and each HTTP request (a plain one, or one after a socket was refused or dropped).
		 */
		beforeDispatch?: () => void | Promise<void>;
		/** See `SummaryOptions.onRemoteAnswer`. */
		onAnswer?: (part: "headers" | "content") => void;
		/**
		 * The send policy of a guarded compaction attempt (`SummaryOptions.attempt`): each of those requests asks it as
		 * its last step, after the hold and inside the Bedrock signer when there is one. `fetch` must then be unset or
		 * built with it.
		 */
		policy?: SendPolicy;
		timeoutMs?: number;
		retryWait?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
		providerSessionState?: Map<string, ProviderSessionState>;
		codexCompaction?: CodexCompactionContext;
		preferWebsockets?: boolean;
		codexAccessPrograms?: boolean;
		isolateCompactionTransport?: boolean;
	},
): Promise<CompactionV2Response> {
	model = withOpenAIVendorBaseUrl(model);
	const policy = options?.policy;
	let fetchImpl: FetchImpl = policy
		? vendorRequestFetch(undefined, isRedirectedOpenAIModel(model), ownedFetch(policy, options?.fetch))
		: vendorRequestFetch(options?.fetch, isRedirectedOpenAIModel(model), globalThis.fetch);
	model = await withResolvedHeaders(model, signal);
	if (isBedrockOpenAIUrl(model.baseUrl)) {
		({
			model,
			apiKey,
			fetch: fetchImpl,
		} = await prepareBedrockCompactionRequest(model, apiKey, options?.fetch, signal, policy));
	}
	const endpoint = getCompactionV2Endpoint(model);
	if (!endpoint) {
		throw new Error(`Model ${model.id} does not support V2 streaming compaction`);
	}

	const retryWait = options?.retryWait ?? ((delayMs: number) => Bun.sleep(delayMs));
	const isCodexResponses = compactionV2Api(model) === "openai-codex-responses" || model.provider === "openai-codex";
	let codexMetadata: OpenAICodexCompatibilityMetadata | undefined;
	if (isCodexResponses && !shouldUseCodexProviderTransport(model)) {
		// Metadata generation is request work; importing compaction policy must not load the Codex transport.
		const { createOpenAICodexCompatibilityMetadata } =
			await import("@oh-my-pi/pi-ai/providers/openai-codex-responses");
		codexMetadata = createOpenAICodexCompatibilityMetadata({
			sessionId: request.sessionId,
			cacheAffinitySessionId: request.cacheAffinitySessionId,
			providerSessionState: options?.providerSessionState,
			requestKind: "compaction",
			compaction: createOpenAICodexCompactionRequestContext({
				context: options?.codexCompaction,
				implementation: "responses_compaction_v2",
			}),
		});
	}
	let lastError: Error | undefined;

	for (let attempt = 0; attempt <= V2_COMPACTION_MAX_RETRIES; attempt++) {
		await options?.beforeDispatch?.();
		const timeoutSignal = ptree.combineSignals(signal, options?.timeoutMs ?? V2_COMPACTION_TIMEOUT_MS);
		try {
			return await attemptCompactionV2Streaming(endpoint, apiKey, model, request, fetchImpl, timeoutSignal, {
				codexMetadata,
				providerSessionState: options?.providerSessionState,
				codexCompaction: options?.codexCompaction,
				preferWebsockets: options?.preferWebsockets,
				codexAccessPrograms: options?.codexAccessPrograms,
				isolateCompactionTransport: options?.isolateCompactionTransport === true,
				callerSignal: signal,
				beforeDispatch: options?.beforeDispatch,
				policy,
				timeoutMs: options?.timeoutMs,
				onAnswer: options?.onAnswer,
			});
		} catch (err) {
			const error = toError(err);
			if (signal?.aborted) throw error;

			if (isRetryableCompactionError(error) && attempt < V2_COMPACTION_MAX_RETRIES) {
				lastError = error;
				const backoffMs = 2 ** attempt * 1000;
				logger.warn(`V2 compaction attempt ${attempt + 1} failed, retrying in ${backoffMs}ms`, {
					error: error.message,
					model: model.id,
				});
				await retryWait(backoffMs, signal);
				if (signal?.aborted) throw error;
				continue;
			}

			throw error;
		}
	}

	throw lastError ?? new Error("V2 compaction failed after max retries");
}

async function attemptCompactionV2Streaming(
	endpoint: string,
	apiKey: string,
	model: Model,
	request: CompactionV2Request,
	fetchImpl: FetchImpl,
	signal: AbortSignal | undefined,
	options: {
		codexMetadata: OpenAICodexCompatibilityMetadata | undefined;
		providerSessionState: Map<string, ProviderSessionState> | undefined;
		codexCompaction: CodexCompactionContext | undefined;
		preferWebsockets: boolean | undefined;
		codexAccessPrograms: boolean | undefined;
		isolateCompactionTransport: boolean;
		callerSignal: AbortSignal | undefined;
		timeoutMs: number | undefined;
		onAnswer: ((part: "headers" | "content") => void) | undefined;
		beforeDispatch: (() => void | Promise<void>) | undefined;
		policy: SendPolicy | undefined;
	},
): Promise<CompactionV2Response> {
	// Each HTTP request of the attempt (the Codex transport's SSE attempts, the request after a socket, a plain one)
	// asks the hook in the step it goes out, and `fetchImpl` asks the send policy as it goes out: the attempt's own ask
	// came before the socket's open and its stream.
	const send = fetchAtDispatch(fetchImpl, options.beforeDispatch);
	assertModelCallAllowed(model);
	// Faithful to Codex: extend the frozen prefix node with the compaction trigger
	// leaf. `store` remains false — compaction must never persist a server-side
	// response object, and the frozen prefix root is never mutated in place.
	const body = extendOpenAIWirePrefix<OpenAICodexCompactionBody>(request.prefix, [COMPACTION_TRIGGER_ITEM], {
		store: false,
		stream: true,
		...(options.codexMetadata ? { client_metadata: options.codexMetadata.clientMetadata } : {}),
	});

	if (shouldUseCodexProviderTransport(model)) {
		// The native transport is only needed when sending a Codex compaction request.
		const { openCodexCompactionEventStream, openCodexCompactionEventStreamWithPolicy } =
			await import("@oh-my-pi/pi-ai/providers/openai-codex-responses");
		const codexOptions: OpenAICodexCompactionStreamOptions = {
			apiKey,
			signal,
			fetch: send,
			sessionId: request.sessionId,
			cacheAffinitySessionId: request.cacheAffinitySessionId,
			providerSessionState: options.providerSessionState,
			preferWebsockets: options.preferWebsockets,
			codexAccessPrograms: options.codexAccessPrograms,
			responsesLite: request.responsesLite,
			beforeDispatch: options.beforeDispatch,
			isolateCompactionTransport: options.isolateCompactionTransport,
			allowPostSendSseReplay: !compactionInputHasBinaryMedia(body.input),
			codexCompaction: createOpenAICodexCompactionRequestContext({
				context: options.codexCompaction,
				implementation: "responses_compaction_v2",
			}),
		};
		const eventStream = options.policy
			? await openCodexCompactionEventStreamWithPolicy(options.policy, model, body, codexOptions)
			: await openCodexCompactionEventStream(model, body, codexOptions);
		options.onAnswer?.("headers");
		return collectCompactionV2Events(eventStream, request, options.onAnswer);
	}

	const { headers, endpoint: resolvedEndpoint } = buildCompactionV2Transport(
		model,
		apiKey,
		request,
		endpoint,
		options.codexMetadata,
	);
	if (shouldUseOpenAIResponsesWebSocketTransport(model)) {
		const responsesOptions: OpenAIResponsesCompactionStreamOptions = {
			endpoint: resolvedEndpoint,
			headers,
			sessionId: request.sessionId,
			providerSessionState: options.providerSessionState,
			preferWebsockets: options.preferWebsockets,
			signal,
			callerSignal: options.callerSignal,
			timeoutMs: options.timeoutMs,
			beforeDispatch: options.beforeDispatch,
		};
		const eventStream = options.policy
			? await openOpenAIResponsesCompactionEventStreamWithPolicy(options.policy, model, body, responsesOptions)
			: await openOpenAIResponsesCompactionEventStream(model, body, responsesOptions);
		if (eventStream) {
			options.onAnswer?.("headers");
			try {
				return await collectCompactionV2Events(eventStream, request, options.onAnswer);
			} catch (error) {
				if (
					error instanceof ResponsesWebSocketTransportError &&
					!signal?.aborted &&
					!options.callerSignal?.aborted &&
					!compactionInputHasBinaryMedia(body.input)
				) {
					logger.warn(
						"OpenAI Responses V2 compaction WebSocket dropped mid-stream; replaying over HTTP (no images in history)",
						{
							model: model.id,
							provider: model.provider,
							error: error.message,
						},
					);
				} else {
					throw error;
				}
			}
		}
	}

	const response = await send(resolvedEndpoint, {
		method: "POST",
		headers,
		body: stringifyJson(withCodexRoutingFieldsFirst(body)),
		signal,
	});

	if (!response.ok) {
		const cause = await captureOpenAIHttpError(response);
		logger.warn("V2 remote compaction failed", {
			endpoint: resolvedEndpoint,
			status: response.status,
			statusText: response.statusText,
			errorText: cause.captured.bodyText ?? "",
		});
		throw new AIError.ProviderHttpError(
			`V2 remote compaction failed (${response.status} ${response.statusText})`,
			response.status,
			{
				headers: response.headers,
				cause,
			},
		);
	}

	options.onAnswer?.("headers");
	return collectCompactionV2Output(response, request, options.onAnswer);
}

/** `fetchImpl` asking `hold` in the step each request goes out, so nothing runs between its answer and the send. */
function fetchAtDispatch(fetchImpl: FetchImpl, hold: (() => void | Promise<void>) | undefined): FetchImpl {
	if (!hold) return fetchImpl;
	return (input, init) => dispatchWhenOpen(hold, init?.signal, () => fetchImpl(input, init));
}

function buildCompactionV2Transport(
	model: Model,
	apiKey: string,
	request: CompactionV2Request,
	endpoint: string,
	codexMetadata?: OpenAICodexCompatibilityMetadata,
): { headers: Record<string, string>; endpoint: string } {
	const api = compactionV2Api(model);
	const cacheOptions = { sessionId: request.sessionId, promptCacheKey: request.promptCacheKey };
	const routingSessionId = getOpenAIResponsesRoutingSessionId(cacheOptions);
	const promptCacheSessionId = getOpenAIPromptCacheKey(cacheOptions);
	let resolvedEndpoint = endpoint;
	let headers: Record<string, string>;
	if (api === "azure-openai-responses") {
		headers = {
			"content-type": "application/json",
			"api-key": apiKey,
			...model.headers,
		};
	} else {
		const setup = resolveOpenAIRequestSetup(
			{
				// `on-api` scoped cache policy must see the request this
				// compaction actually sends, not the active lane.
				...remoteCompactionPolicyModel(model),
				baseUrl: model.baseUrl,
				headers: model.headers,
				compat: {
					sessionHeader: model.compat && "sessionHeader" in model.compat ? model.compat.sessionHeader : undefined,
				},
			},
			{
				apiKey,
				messages: [],
				sessionId: request.sessionId ?? routingSessionId,
				promptCacheSessionId,
				// The family affinity key rides only an explicit
				// prompt-cache identity; the sessionId-derived cache-id
				// fallback never does.
				promptCacheAffinityKey: request.promptCacheKey ? promptCacheSessionId : undefined,
			},
		);
		headers = { "content-type": "application/json", ...setup.headers };
		const hasExplicitEndpointOverride =
			(model.remoteCompaction?.v2Endpoint?.length ?? 0) > 0 ||
			(model.remoteCompaction?.streamingEndpoint?.length ?? 0) > 0;
		if (
			api === "openai-responses" &&
			model.provider !== "openai-codex" &&
			!hasExplicitEndpointOverride &&
			setup.baseUrl
		) {
			resolvedEndpoint = resolveOpenAiResponsesEndpoint(setup.baseUrl);
		}
	}
	if (api === "openai-codex-responses" || model.provider === "openai-codex") {
		applyCodexRequestHeaders(headers, {
			accessToken: apiKey,
			sessionId: routingSessionId,
			routing: { model: request.prefix.modelId },
			betaFeature: OPENAI_HEADER_VALUES.REMOTE_COMPACTION_V2,
			responsesLite: request.responsesLite,
		});
	}
	if (codexMetadata) Object.assign(headers, codexMetadata.headers);

	return { headers, endpoint: resolvedEndpoint };
}

interface CompactionV2CollectionState {
	outputItemCount: number;
	compactionItems: Array<Record<string, unknown>>;
	sawCompleted: boolean;
	usage: ResponsesCompactionUsage | undefined;
}

function createCompactionV2CollectionState(): CompactionV2CollectionState {
	return {
		outputItemCount: 0,
		compactionItems: [],
		sawCompleted: false,
		usage: undefined,
	};
}

async function collectCompactionV2Events(
	events: AsyncIterable<Record<string, unknown>>,
	request: CompactionV2Request,
	onAnswer: ((part: "headers" | "content") => void) | undefined,
): Promise<CompactionV2Response> {
	const state = createCompactionV2CollectionState();
	for await (const event of events) {
		onAnswer?.("content");
		handleCompactionV2Event(event, undefined, state);
	}
	return finishCompactionV2Collection(state, request);
}

async function collectCompactionV2Output(
	response: Response,
	request: CompactionV2Request,
	onAnswer: ((part: "headers" | "content") => void) | undefined,
): Promise<CompactionV2Response> {
	const reader = response.body?.getReader();
	if (!reader) {
		throw new Error("No response body for V2 compaction streaming");
	}

	const state = createCompactionV2CollectionState();
	try {
		const decoder = new TextDecoder();
		let buffer = "";
		let eventName: string | undefined;
		let dataLines: string[] = [];

		const dispatch = (): void => {
			if (dataLines.length === 0) {
				eventName = undefined;
				return;
			}
			onAnswer?.("content");
			handleCompactionV2SseEvent(dataLines.join("\n"), eventName, state);
			eventName = undefined;
			dataLines = [];
		};

		while (true) {
			const { done, value } = await reader.read();
			buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
			let lineEnd = buffer.indexOf("\n");
			while (lineEnd >= 0) {
				const rawLine = buffer.slice(0, lineEnd).replace(/\r$/, "");
				buffer = buffer.slice(lineEnd + 1);
				if (rawLine === "") {
					dispatch();
				} else if (rawLine.startsWith("event:")) {
					eventName = rawLine.slice("event:".length).trim();
				} else if (rawLine.startsWith("data:")) {
					dataLines.push(rawLine.slice("data:".length).trimStart());
				}
				lineEnd = buffer.indexOf("\n");
			}
			if (done) break;
		}
		if (buffer.length > 0) {
			if (buffer.startsWith("data:")) {
				dataLines.push(buffer.slice("data:".length).trimStart());
			} else if (buffer.startsWith("event:")) {
				eventName = buffer.slice("event:".length).trim();
			}
		}
		dispatch();
	} finally {
		reader.releaseLock();
	}

	return finishCompactionV2Collection(state, request);
}

function finishCompactionV2Collection(
	state: CompactionV2CollectionState,
	request: CompactionV2Request,
): CompactionV2Response {
	if (!state.sawCompleted) {
		throw new Error("V2 compaction stream closed before response.completed");
	}
	if (state.compactionItems.length !== 1) {
		throw new Error(
			`V2 compaction expected exactly one compaction output item, got ${state.compactionItems.length} from ${state.outputItemCount} output items`,
		);
	}

	const compactionItem = state.compactionItems[0];
	const { replacementHistory, retainedImageCount } = buildCompactionV2ReplacementHistory(
		request.retainedUserItems,
		compactionItem,
		request.retainedMessageBudget,
	);
	return {
		compactionItem,
		replacementHistory,
		usedTokens: state.usage?.inputTokens ?? 0,
		usage: state.usage,
		retainedImageCount,
	};
}

function handleCompactionV2SseEvent(
	data: string,
	eventName: string | undefined,
	state: CompactionV2CollectionState,
): void {
	if (data === "[DONE]") return;
	let event: Record<string, unknown>;
	try {
		event = JSON.parse(data) as Record<string, unknown>;
	} catch (err) {
		throw new Error(`V2 compaction stream parse failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	handleCompactionV2Event(event, eventName, state);
}

function handleCompactionV2Event(
	event: Record<string, unknown>,
	eventName: string | undefined,
	state: CompactionV2CollectionState,
): void {
	const type = typeof event.type === "string" ? event.type : eventName;
	if (type === "response.output_item.done") {
		state.outputItemCount++;
		const item = event.item;
		if (isRecord(item) && item.type === "compaction") {
			state.compactionItems.push(item);
		}
		return;
	}

	if (type === "response.completed" || type === "response.done") {
		state.sawCompleted = true;
		state.usage = parseResponsesCompactionUsage(isRecord(event.response) ? event.response.usage : undefined);
		return;
	}

	if (type === "response.failed" || type === "response.incomplete") {
		throw new Error(formatCompactionV2Failure(event, type));
	}

	// A standalone `error` event terminates the stream. Keep its status so a
	// deterministic 4xx (e.g. context_too_large) is not retried as a dropped stream.
	if (type === "error") {
		const message = formatCompactionV2Failure(event, type);
		const status = numberField(event, "status");
		throw status === undefined ? new Error(message) : new AIError.ProviderHttpError(message, status);
	}
}

/** A Responses `usage` object; undefined when it is missing or lacks the token totals. */
export function parseResponsesCompactionUsage(usage: unknown): ResponsesCompactionUsage | undefined {
	if (!isRecord(usage)) return undefined;

	const inputTokens = numberField(usage, "input_tokens");
	const outputTokens = numberField(usage, "output_tokens");
	const totalTokens = numberField(usage, "total_tokens");
	if (inputTokens === undefined || outputTokens === undefined || totalTokens === undefined) return undefined;

	const inputDetails = isRecord(usage.input_tokens_details) ? usage.input_tokens_details : undefined;
	const outputDetails = isRecord(usage.output_tokens_details) ? usage.output_tokens_details : undefined;
	const cachedInputTokens = inputDetails ? numberField(inputDetails, "cached_tokens") : undefined;
	const cacheWriteTokens = inputDetails ? numberField(inputDetails, "cache_write_tokens") : undefined;
	const reasoningOutputTokens = outputDetails ? numberField(outputDetails, "reasoning_tokens") : undefined;
	return {
		inputTokens,
		outputTokens,
		totalTokens,
		...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
		...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
		...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
	};
}

function formatCompactionV2Failure(event: Record<string, unknown>, type: string): string {
	const response = isRecord(event.response) ? event.response : undefined;
	const error = isRecord(event.error)
		? event.error
		: response && isRecord(response.error)
			? response.error
			: undefined;
	// Responses `error` events carry code/message at the top level.
	const message = stringField(error ?? event, "message");
	const code = error ? (stringField(error, "code") ?? stringField(error, "type")) : stringField(event, "code");
	// In the position every reader of a refusal takes a code from.
	const refusal = code === "cyber_policy" ? " (code=cyber_policy)" : "";
	return `V2 compaction stream ${type}${code ? ` (${code})` : ""}${message ? `: ${message}` : ""}${refusal}`;
}

function isRetryableCompactionError(error: Error): boolean {
	// A fetch refused the request, so nothing was sent: no retry, whatever its text says.
	if (isSendRefusal(error)) return false;
	if (AIError.isCyberPolicyRefusal(error)) return false;
	if (AIError.isHeldModelCall(error)) return false;
	// Post-send WebSocket failures must not silently replay over HTTP.
	if (error instanceof ResponsesWebSocketTransportError || error.name === "CodexWebSocketTransportError") {
		return false;
	}
	// The gateway's synthetic auth_unavailable is an HTTP 503, but the
	// captured response cause classifies it as auth. Let provider fallback run
	// immediately instead of spending the transient retry budget.
	if (AIError.is(AIError.classify(error), AIError.Flag.AuthFailed)) return false;
	if (
		error.name === "AbortError" ||
		error.name === "TimeoutError" ||
		error.message.toLowerCase().includes("timeout")
	) {
		return true;
	}
	if (error instanceof AIError.ProviderHttpError) {
		return AIError.isTransientStatus(error.status);
	}
	const message = error.message.toLowerCase();
	return (
		isUnexpectedSocketCloseMessage(message) ||
		message.includes("stream closed before response.completed") ||
		message.includes("stream parse failed") ||
		message.includes("server_error") ||
		message.includes("internal_error") ||
		message.includes("overloaded") ||
		message.includes("service unavailable")
	);
}

// ============================================================================
// Replacement History
// ============================================================================

/** Build Codex-style V2 replacement history from retention candidates plus compaction output. */
export function buildCompactionV2ReplacementHistory(
	input: readonly unknown[],
	compactionItem: Record<string, unknown>,
	retainedMessageBudget = V2_RETAINED_MESSAGE_TOKEN_BUDGET,
): { replacementHistory: Array<Record<string, unknown>>; retainedImageCount: number } {
	const retained = input.filter(
		(item): item is Record<string, unknown> => isRecord(item) && isRetainedUserMessageForCompactionV2(item),
	);
	const replacementHistory = truncateRetainedMessagesForCompactionV2(
		retained,
		resolveCompactionV2RetainedMessageBudget(retainedMessageBudget),
	);
	const retainedImageCount = replacementHistory.reduce((count, item) => count + retainedInputImageCount(item), 0);
	replacementHistory.push(compactionItem);
	return { replacementHistory, retainedImageCount };
}

function isRetainedUserMessageForCompactionV2(item: Record<string, unknown>): boolean {
	// Responses input messages may omit `type`: omp serializes turns as
	// `{ role, content }`, which the API reads as `type: "message"`.
	const isMessage = item.type === "message" || (item.type === undefined && typeof item.role === "string");
	return isMessage && item.role === "user" && !isContextualUserMessage(item);
}

function isContextualUserMessage(item: Record<string, unknown>): boolean {
	const content = Array.isArray(item.content) ? item.content : [];
	return content.some(part => {
		if (!isRecord(part) || part.type !== "input_text") return false;
		const text = stringField(part, "text")?.trimStart().toLowerCase();
		return !!text && CONTEXTUAL_USER_PREFIXES.some(prefix => text.startsWith(prefix));
	});
}

function retainedInputImageCount(item: Record<string, unknown>): number {
	const content = Array.isArray(item.content) ? item.content : [];
	let count = 0;
	for (const part of content) {
		if (isRecord(part) && part.type === "input_image") count++;
	}
	return count;
}

function truncateRetainedMessagesForCompactionV2(
	items: Array<Record<string, unknown>>,
	maxTokens: number,
): Array<Record<string, unknown>> {
	let remaining = maxTokens;
	const truncatedReversed: Array<Record<string, unknown>> = [];
	for (let i = items.length - 1; i >= 0; i--) {
		if (remaining === 0) continue;
		const item = items[i];
		const tokenCount = Math.max(messageContentTokenCount(item), 1);
		if (tokenCount <= remaining) {
			truncatedReversed.push(item);
			remaining = Math.max(0, remaining - tokenCount);
			continue;
		}

		const truncatedItem = truncateMessageTextToTokenBudget(item, remaining);
		if (truncatedItem) {
			truncatedReversed.push(truncatedItem);
			remaining = 0;
		}
	}
	truncatedReversed.reverse();
	return truncatedReversed;
}

function messageContentTokenCount(item: Record<string, unknown>): number {
	const content = Array.isArray(item.content) ? item.content : [];
	let tokens = 0;
	for (const part of content) {
		if (!isRecord(part)) continue;
		if (part.type === "input_image") {
			tokens += IMAGE_TOKEN_ESTIMATE;
			continue;
		}
		if (part.type === "input_text" || part.type === "output_text") {
			tokens += approxTokenCount(stringField(part, "text") ?? "");
		}
	}
	return tokens;
}

function truncateMessageTextToTokenBudget(
	item: Record<string, unknown>,
	maxTokens: number,
): Record<string, unknown> | undefined {
	const content = Array.isArray(item.content) ? item.content : [];
	let remaining = maxTokens;
	const truncatedContent: unknown[] = [];
	for (const part of content) {
		if (!isRecord(part)) continue;
		if (part.type === "input_image") {
			if (remaining < IMAGE_TOKEN_ESTIMATE) continue;
			truncatedContent.push(part);
			remaining = Math.max(0, remaining - IMAGE_TOKEN_ESTIMATE);
			continue;
		}
		if (part.type !== "input_text" && part.type !== "output_text") continue;
		if (remaining === 0) continue;

		const text = stringField(part, "text") ?? "";
		const tokenCount = approxTokenCount(text);
		if (tokenCount <= remaining) {
			truncatedContent.push(part);
			remaining = Math.max(0, remaining - tokenCount);
			continue;
		}

		const truncatedText = truncateTextToTokenBudget(text, remaining);
		remaining = 0;
		if (truncatedText.length > 0) {
			truncatedContent.push({ ...part, text: truncatedText });
		}
	}

	if (truncatedContent.length === 0) return undefined;
	return { ...item, content: truncatedContent };
}

function truncateTextToTokenBudget(text: string, maxTokens: number): string {
	if (maxTokens <= 0) return "";
	const maxChars = maxTokens * 4;
	if (text.length <= maxChars) return text;
	const omittedTokens = Math.max(1, approxTokenCount(text) - maxTokens);
	const marker = `…${omittedTokens} tokens truncated…`;
	if (maxChars <= marker.length + 2) return text.slice(0, maxChars);
	const sideChars = Math.max(1, Math.floor((maxChars - marker.length) / 2));
	return `${text.slice(0, sideChars)}${marker}${text.slice(-sideChars)}`;
}

function approxTokenCount(text: string): number {
	return Math.ceil(text.length / 4);
}

// ============================================================================
// Preserve Data
// ============================================================================

/** Store V2 replacement history in the OpenAI remote-compaction preserve slot. */
export function storeCompactionV2PreserveData(response: CompactionV2Response, model: Model): Record<string, unknown> {
	return {
		[OPENAI_REMOTE_COMPACTION_PRESERVE_KEY]: {
			version: "v2",
			provider: model.provider,
			replacementHistory: response.replacementHistory,
			usedTokens: response.usedTokens,
			usage: response.usage,
			retainedImageCount: response.retainedImageCount,
		},
	};
}

/** Retrieve preserved OpenAI replacement history that V2 can extend. */
export function getCompactionV2PreserveData(
	preserveData: Record<string, unknown> | undefined,
): { provider: string; replacementHistory: Array<Record<string, unknown>>; usedTokens: number } | undefined {
	const candidate = preserveData?.[OPENAI_REMOTE_COMPACTION_PRESERVE_KEY];
	if (!isRecord(candidate)) return undefined;
	const provider = stringField(candidate, "provider");
	if (!provider) return undefined;
	if (!Array.isArray(candidate.replacementHistory)) return undefined;

	return {
		provider,
		replacementHistory: candidate.replacementHistory as Array<Record<string, unknown>>,
		usedTokens: numberField(candidate, "usedTokens") ?? 0,
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object";
}

function stringField(record: Record<string, unknown>, field: string): string | undefined {
	const value = record[field];
	return typeof value === "string" ? value : undefined;
}

function numberField(record: Record<string, unknown>, field: string): number | undefined {
	const value = record[field];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
