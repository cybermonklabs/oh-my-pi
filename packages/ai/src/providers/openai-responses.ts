import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { resolveResponsesWebSocketPreference } from "@oh-my-pi/pi-catalog/compat/responses-websocket";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedEfforts, minimumSupportedEffort } from "@oh-my-pi/pi-catalog/model-thinking";
import {
	$flag,
	cloneJsonTree,
	isRecord,
	isUnexpectedSocketCloseMessage,
	logger,
	structuredCloneJSON,
} from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import { assertModelCallAllowed } from "../model-call-guard";
import { getEnvApiKey } from "../env-api-key";
import { stripStencilBodySpeed } from "./stencil-speed";
import type {
	Api,
	AssistantMessage,
	CacheRetention,
	Context,
	DispatchHold,
	Model,
	OpenAICompat,
	ProviderSessionState,
	ReasoningSummary,
	ResponsesPrefixControls,
	ResponsesReasoningBoundary,
	ResponsesToolControls,
	ServiceTier,
	StreamFunction,
	StreamOptions,
	Tool,
	ToolChoice,
	SimpleStreamOptions,
} from "../types";
import {
	createOpenAIResponsesHistoryPayload,
	normalizeSystemPrompts,
	resolveCacheAffinitySessionId,
	resolveCacheRetention,
	sanitizeOpenAIResponsesAssistantHistoryItemsForReplay,
	systemPromptCacheAnchor,
} from "../utils";
import { createAbortSourceTracker } from "../utils/abort";
import { sendsAdditionalTools } from "../utils/tool-carry";
import { dispatchWhenOpen } from "../utils/dispatch-hold";
import { withReplaySafeStreamRetry } from "../utils/empty-completion-retry";
import { AssistantMessageEventStream } from "../utils/event-stream";
import type { RawHttpRequestDump } from "../utils/http-inspector";
import {
	armPreResponseTimeout,
	getOpenAIStreamFirstEventTimeoutMs,
	getOpenAIStreamIdleTimeoutMs,
	iterateWithIdleTimeout,
} from "../utils/idle-iterator";
import { wrapLeakedThinkingStream } from "../utils/leaked-thinking-stream";
import { replyCallGrammar } from "../utils/stream-markup-healing";
import { withDefusedToolMarkup } from "../utils/tool-markup-defuse";
import { OpenAIHttpError, postOpenAIStream } from "../utils/openai-http";
import { notifyProviderResponse } from "../utils/provider-response";
import { getProxyForUrl } from "../utils/proxy";
import { toolNamesByWire } from "../utils/tool-names";
import { isOpenAIResponsesProgressEvent } from "../utils/websocket";
import { wrapFetchForRequestCompression } from "../utils/request-compression";
import { reportProviderLatch } from "../utils/provider-latch";
import {
	additionalToolsScopeKey,
	isAdditionalToolsRejection,
	planResponsesRequestTools,
	recordResponsesToolControls,
} from "./responses-tool-controls";
import { notifyProviderRetry, waitForRetry } from "../utils/retry-wait";
import { findStrictToolSchemaViolation } from "../utils/schema";
import { stripSchemaPatterns } from "../utils/schema/wire";
import {
	isForcedToolChoice,
	mapToOpenAIResponsesToolChoice,
	type OpenAIResponsesToolChoice,
} from "../utils/tool-choice";
import { wireGrammarDefinition } from "./grammar";
import {
	applyEffortFallbackToControlState,
	type OpenAIEffortControlState,
	createOpenAIEffortControlState,
	planStableOpenAIEffort,
	resolveOpenAIEffortControlState,
	sendsConfigurationUpdates,
	spliceOpenAIEffortTransitions,
} from "./openai-configuration-update";
import {
	applyOpenAIReasoningEffortFallback,
	createOpenAIReasoningEffortFallbackKey,
	getOpenAIReasoningEffortFallback,
	type OpenAIReasoningEffortFallback,
	type OpenAIReasoningEffortFallbackState,
	readOpenAIReasoningEffort,
	rememberOpenAIReasoningEffortFallback,
	resolveOpenAIReasoningEffortFallback,
} from "./openai-reasoning-fallback";
import { markMissingCopilotUsageFrame } from "./github-copilot-billing";
import { resolveCopilotRequestIdentity, wrapFetchForCopilotFallback } from "./github-copilot-headers";
import { OpenAIResponsesRequestRejection } from "./openai-request-error";
import type {
	Tool as OpenAITool,
	ReasoningEffort,
	ResponseCreateParamsStreaming,
	ResponseInput,
	ResponseInputContent,
	ResponseInputText,
	ResponseStreamEvent,
} from "./openai-responses-wire";
import { type StandardResponsesWebSocketLease, OpenAIResponsesTransportSessions } from "./openai-responses-session";
import {
	applyCommonResponsesSamplingParams,
	applyOpenAIExtraBody,
	applyOpenAIGatewayRouting,
	applyResponsesCompatPolicy,
	applyVercelResponsesCacheControls,
	applyWireModelIdTransform,
	buildResponsesDeltaInput,
	buildResponsesInput,
	disableStrictToolsForScope,
	encodeResponsesToolName,
	getJuiceValue,
	getOpenAIPromptCacheKey,
	getOpenAIRequestPromptCacheKey,
	getOpenAIResponsesRoutingSessionId,
	hasResponsesVideoItems,
	normalizeOpenAIPromptCacheKey,
	getOpenAIStrictToolsScope,
	getOpenRouterResponsesSessionId,
	isAppendOnlyModel,
	isCompiledGrammarTooLargeStrictError,
	isOpenAIResponsesRefusedEncryptedReasoningError,
	isOpenAIResponsesStalePreviousResponseError,
	isStrictToolsDisabledForScope,
	markOpenAIPromptCacheBoundaries,
	readOpenRouterRawMetadata,
	type OpenAIPromptCacheBoundary,
	type OpenAIPromptCacheBreakpoint,
	type OpenAIPromptCacheOptions,
	type OpenAIStrictToolsScope,
	type OpenAIStrictToolsState,
	processResponsesStream,
	replaysEncryptedReasoning,
	resolveOpenAICompatPolicy,
	resolveOpenAIOutputTokenParam,
	resolveOpenAIRequestSetup,
	resolveOpenAIResponsesOutputClamp,
	resolveReasoningSummaryOption,
	type ResponsesToolNaming,
	shouldDropAutoToolChoiceForReasoning,
	shouldRetryWithoutStrictTools,
	throwOpenAIResponsesEventError,
	withOpenAIPromptCacheBreakpoint,
	openAIRawSseObserver,
	type ProcessResponsesStreamOptions,
	withStainlessTimeout,
} from "./openai-shared";
import { nonFunctionTool, openAIFunctionTools, type OpenAIToolsRequest } from "./openai-tool-strict";
import { readOpenRouterGenerationError } from "./openrouter-generation";
import { extractOpenAIWireCacheRoot } from "./openai-wire-prefix";
import {
	getOpenAIResponsesProviderSessionState,
	peekOpenAIResponsesProviderSessionState,
	resetOpenAIResponsesChainState,
	storesResponsesServerSide,
} from "./openai-responses-state";
import { isResponsesWebSocketProgressEvent, ResponsesWebSocketTransportError } from "./responses-websocket-connection";
import {
	applyFinalizeResult,
	assertStreamSucceeded,
	createInitialAssistantMessage,
	stampStreamTiming,
} from "./assistant-stream";
import { reportProviderFallback } from "./provider-fallbacks";
import { isSameModelTurn } from "./transform-messages";

// OpenAI Responses-specific options
export interface OpenAIResponsesOptions extends StreamOptions {
	responsesReasoningBoundary?: SimpleStreamOptions["responsesReasoningBoundary"];
	/**
	 * Prefer WebSocket response.create on the standard /responses endpoint.
	 * Disabled unless this option or model.preferWebsockets is true; either
	 * explicit false vetoes true. WebSockets always require catalog compatibility.
	 * Reuses socket-local previous_response_id anchors when history is append-only.
	 * Pre-send transport failures may fall back to HTTP; sent generations never replay.
	 */
	preferWebsockets?: boolean;
	reasoning?: `${Effort}`;
	reasoningSummary?: ReasoningSummary | null;
	serviceTier?: ServiceTier;
	textVerbosity?: "low" | "medium" | "high";
	toolChoice?: ToolChoice;
	openrouterVariant?: string;
	maxTokensExplicit?: boolean;
	disableReasoning?: boolean;
	/**
	 * Enables or disables `previous_response_id` chaining. Precedence: this
	 * option, then `PI_OPENAI_STATEFUL`, then `compat.statefulResponses`, then a
	 * transport default. WebSockets default ON with socket-local continuation and
	 * no forced storage; HTTP/SSE defaults ON only against the official OpenAI API
	 * and forces `store: true` (the platform only resolves stored responses).
	 * Three consecutive stale-anchor rejections disable chaining for the session.
	 * HTTP/SSE chaining requires `sessionId` + `providerSessionState`. Falls back
	 * to a full replay whenever history
	 * mutates or the server reports a stale id.
	 */
	statefulResponses?: boolean;
	/**
	 * Override catalog compat for strict tool call/result pairing when building
	 * Responses API inputs. Default behavior is catalog compat; this is only for
	 * debugging/adapter wrappers.
	 */
	strictResponsesPairing?: boolean;
	/**
	 * Override catalog compat for `include: ["reasoning.encrypted_content"]`.
	 * Default behavior is catalog compat; this is only for debugging/adapter wrappers.
	 */
	includeEncryptedReasoning?: boolean;
	/**
	 * Override catalog compat for stripping `type: "reasoning"` items from
	 * replayed conversation history before request encoding. Default behavior is
	 * catalog compat; this is only for debugging/adapter wrappers.
	 */
	filterReasoningHistory?: boolean;
	/**
	 * Override catalog compat for suppressing the `reasoning.effort` wire param.
	 * Default behavior is catalog compat; this is only for debugging/adapter wrappers.
	 */
	omitReasoningEffort?: boolean;
	/**
	 * Extra request headers merged onto the model/copilot defaults. Used by
	 * adapter wrappers to inject provider-specific
	 * routing or cache hints.
	 */
	headers?: Record<string, string>;
	/**
	 * Extra body fields merged into the Responses request payload. Used by
	 * adapter wrappers to inject provider-specific body keys (e.g.,
	 * prompt_cache_key for prompt-cache routing).
	 */
	extraBody?: Record<string, unknown>;
	/** Prompt-cache policy. Explicit caching is opt-in. */
	promptCache?: OpenAIPromptCacheOptions;
}

const OPENAI_RESPONSES_FIRST_EVENT_TIMEOUT_MESSAGE =
	"OpenAI responses stream timed out while waiting for the first event";
/** Consecutive stale-previous-response failures before chaining is disabled for the session. */
const OPENAI_RESPONSES_CHAIN_STALE_FAILURE_LIMIT = 3;
const OPENAI_RESPONSES_MAX_TRANSIENT_STREAM_RETRIES = 1;
const OPENAI_RESPONSES_TRANSIENT_STREAM_RETRY_DELAY_MS = 500;

function isOpenAIResponsesReplayUnsafeEvent(event: ResponseStreamEvent): boolean {
	switch (event.type) {
		case "response.output_text.delta":
		case "response.refusal.delta":
		case "response.reasoning_summary_text.delta":
		case "response.reasoning_text.delta":
		case "response.function_call_arguments.delta":
		case "response.custom_tool_call_input.delta":
			return typeof event.delta === "string" && event.delta.length > 0;
		case "response.reasoning_summary_part.done":
			return true;
		case "response.output_item.done":
			return true;
		default:
			return false;
	}
}

function isRetryableOpenAIResponsesStreamFailure(error: unknown): boolean {
	// Terminal malformed output needs the agent's corrective reminder, not an
	// identical billable replay inside the transport adapter.
	if (
		error instanceof AIError.ProviderResponseError &&
		error.kind === "output" &&
		AIError.is(AIError.classify(error), AIError.Flag.MalformedFunctionCall)
	) {
		return false;
	}
	return (
		AIError.isTransientStreamParseError(error) ||
		(error instanceof AIError.ProviderResponseError && error.kind === "incomplete-stream") ||
		AIError.isProviderRetryableError(error)
	);
}

const OPENAI_RESPONSES_RESUME_POLL_INTERVAL_MS = 5_000;
/** Wall-clock budget for the whole recovery: a long high-effort turn finishing server-side. */
const OPENAI_RESPONSES_RESUME_DEADLINE_MS = 120_000;
/** Backstop on request count, independent of the clock. */
const OPENAI_RESPONSES_RESUME_MAX_POLLS = 24;
const OPENAI_RESPONSES_RESUME_POLL_ATTEMPT_TIMEOUT_MS = 30_000;

/** Decoded `GET /responses/{id}` body; only the fields resume needs. */
interface OpenAIResponsesPolledResult {
	id?: unknown;
	status?: unknown;
	output?: unknown;
}

/**
 * Poll a stored Responses result until it reaches an adoptable terminal state.
 * 404s, 5xx, and transport failures mean "not yet" (an in-flight run only
 * becomes retrievable once the server finishes it); any other status, a
 * mismatched id, or a failed/cancelled run ends the poll immediately. The
 * whole recovery is bounded by one wall-clock deadline: each request's timeout
 * is clamped to the time left, and no sleep may cross the deadline, so a
 * stalled host cannot hold an already-failed turn past it. Time a poll spends
 * parked on the caller's dispatch hold is charged to neither: each request's
 * timeout is a stop-the-clock guard, and the held time it reports pushes the
 * deadline back by as much. Returns the terminal object, or undefined on
 * give-up/abort.
 *
 * @internal Exported for tests.
 */
export async function pollOpenAIResponsesResultForCompletion(args: {
	fetchImpl: NonNullable<StreamOptions["fetch"]>;
	url: string;
	headers: Record<string, string>;
	responseId: string;
	signal?: AbortSignal;
	/** Sleep between polls; defaults to a real wait honoring `signal`. */
	wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
}): Promise<Record<string, unknown> | undefined> {
	let heldMs = 0;
	const heldTime = {
		async trackLocalWork<T>(work: Promise<T>): Promise<T> {
			const heldAt = Date.now();
			try {
				return await work;
			} finally {
				heldMs += Date.now() - heldAt;
			}
		},
	};
	const deadline = Date.now() + OPENAI_RESPONSES_RESUME_DEADLINE_MS;
	for (let attempt = 0; attempt < OPENAI_RESPONSES_RESUME_MAX_POLLS; attempt++) {
		if (args.signal?.aborted) return undefined;
		if (attempt > 0) {
			if (Date.now() + OPENAI_RESPONSES_RESUME_POLL_INTERVAL_MS >= deadline + heldMs) return undefined;
			try {
				await waitForRetry(args.wait, OPENAI_RESPONSES_RESUME_POLL_INTERVAL_MS, args.signal);
			} catch {
				return undefined;
			}
			if (args.signal?.aborted) return undefined;
		}
		const remainingMs = deadline + heldMs - Date.now();
		if (remainingMs <= 0) return undefined;
		const attemptGuard = armPreResponseTimeout(
			args.signal,
			Math.min(OPENAI_RESPONSES_RESUME_POLL_ATTEMPT_TIMEOUT_MS, remainingMs),
			heldTime,
		);
		let status: number | undefined;
		let body: OpenAIResponsesPolledResult | undefined;
		try {
			const response = await args.fetchImpl(args.url, {
				headers: args.headers,
				signal: attemptGuard.signal,
			});
			status = response.status;
			if (status === 200) {
				const decoded: unknown = await response.json().catch(() => undefined);
				if (decoded !== null && typeof decoded === "object") {
					body = decoded as OpenAIResponsesPolledResult;
				}
			}
		} catch {
			body = undefined;
		} finally {
			attemptGuard.clear();
		}
		if (status === 200) {
			if (body?.id !== args.responseId) return undefined;
			if (
				body.status === "completed" ||
				(body.status === "incomplete" && Array.isArray(body.output) && body.output.length > 0)
			) {
				// Validated above (id match, adoptable terminal status): hand the
				// decoded body to the event synthesizer as untyped wire JSON.
				const record: Record<string, unknown> = body as unknown as Record<string, unknown>;
				return record;
			}
			if (body.status === "failed" || body.status === "cancelled") return undefined;
		} else if (status !== undefined && status !== 404 && status < 500) {
			return undefined;
		}
	}
	return undefined;
}

/**
 * Whether a failed attempt may resume the server-side run instead of replaying
 * the turn: the failure is a mid-stream socket close (or premature close), the
 * request stored its result, a response id was captured, and the dead partial
 * streamed only reasoning. Visible text is excluded: delta-only consumers (ACP)
 * already rendered it and cannot retract it, so an adopted answer that differs
 * would leave the client showing stale text. Tool/image/server-tool blocks are
 * excluded because they may already have side effects.
 */
function canResumeOpenAIResponsesResultAfterDrop(args: {
	responseId: string | undefined;
	storeEnabled: boolean;
	partialContent: AssistantMessage["content"];
	failure: unknown;
}): boolean {
	if (!args.responseId || !args.storeEnabled) return false;
	let hasThinking = false;
	for (const block of args.partialContent) {
		if (block.type === "thinking") {
			if (block.thinking.trim().length > 0) hasThinking = true;
			continue;
		}
		if (block.type === "text" && block.text.trim().length === 0) continue;
		return false;
	}
	if (!hasThinking) return false;
	const message = args.failure instanceof Error ? args.failure.message : String(args.failure ?? "");
	const prematureClose =
		args.failure instanceof AIError.ProviderResponseError && args.failure.kind === "incomplete-stream";
	return isUnexpectedSocketCloseMessage(message) || prematureClose;
}

/**
 * Replays a polled terminal response through the normal item pipeline the way
 * a live stream would deliver it, so delta-only consumers render the adopted
 * answer: each item is announced (messages with empty content), message text
 * arrives as `output_text`/`refusal` deltas, then the item completes and the
 * terminal event closes the run. Reasoning is not re-streamed as deltas (the
 * dead partial's reasoning already reached the client); it lands in the final
 * message through `output_item.done`. The double assertion is load-bearing:
 * the polled body is untyped wire JSON whose items only become typed when the
 * pipeline validates them per item.
 */
async function* resumeOpenAIResponsesEventStream(
	response: Record<string, unknown>,
): AsyncGenerator<ResponseStreamEvent> {
	const items: unknown[] = Array.isArray(response.output) ? response.output : [];
	let sequenceNumber = 0;
	for (let index = 0; index < items.length; index++) {
		const item = items[index];
		const isRecord = item !== null && typeof item === "object";
		const isMessage = isRecord && "type" in item && item.type === "message";
		const parts: unknown[] = isMessage && "content" in item && Array.isArray(item.content) ? item.content : [];
		const itemId = isRecord && "id" in item ? item.id : undefined;
		yield {
			type: "response.output_item.added",
			output_index: index,
			item: isMessage ? { ...item, content: [] } : item,
			sequence_number: sequenceNumber++,
		} as unknown as ResponseStreamEvent;
		for (let partIndex = 0; partIndex < parts.length; partIndex++) {
			const part = parts[partIndex];
			if (part === null || typeof part !== "object" || !("type" in part)) continue;
			if (part.type === "output_text" && "text" in part && typeof part.text === "string") {
				yield {
					type: "response.output_text.delta",
					output_index: index,
					item_id: itemId,
					content_index: partIndex,
					delta: part.text,
					sequence_number: sequenceNumber++,
				} as unknown as ResponseStreamEvent;
			} else if (part.type === "refusal" && "refusal" in part && typeof part.refusal === "string") {
				yield {
					type: "response.refusal.delta",
					output_index: index,
					item_id: itemId,
					content_index: partIndex,
					delta: part.refusal,
					sequence_number: sequenceNumber++,
				} as unknown as ResponseStreamEvent;
			}
		}
		yield {
			type: "response.output_item.done",
			output_index: index,
			item,
			sequence_number: sequenceNumber++,
		} as unknown as ResponseStreamEvent;
	}
	yield {
		type: "response.completed",
		response,
		sequence_number: sequenceNumber,
	} as unknown as ResponseStreamEvent;
}

export interface OpenAIResponsesProviderSessionState
	extends ProviderSessionState, OpenAIStrictToolsState, OpenAIReasoningEffortFallbackState {
	/**
	 * Replay native history items. Starts false only on connection-bound hosts;
	 * `close()` clears it so the next request rebuilds history from message
	 * content; the first successful response sets it.
	 */
	nativeHistoryReplayWarmed: boolean;
	/** Bumped by `close()`; a response warms the state only if no close happened since its request started. */
	closeCount: number;
	/** Stateful `previous_response_id` chain baselines, keyed by baseUrl/model/session. */
	chains: Map<string, OpenAIResponsesChainState>;
	/** `configuration_update` effort baselines, keyed by baseUrl/model/session. */
	effortControls: Map<string, OpenAIEffortControlState<ResponsesStableEffort>>;
	/** Model scopes whose endpoint rejected `additional_tools` items: they redeclare their tools instead. */
	additionalToolsRejected: Set<string>;
	transports?: OpenAIResponsesTransportSessions;
}

/** Wire efforts a `configuration_update` can carry: every real tier, never `none`/null. */
type ResponsesStableEffort = Exclude<ReasoningEffort, "none" | null>;

const RESPONSES_STABLE_EFFORTS: Record<ResponsesStableEffort, true> = {
	minimal: true,
	low: true,
	medium: true,
	high: true,
	xhigh: true,
	max: true,
};

function isResponsesStableEffort(effort: string): effort is ResponsesStableEffort {
	return Object.hasOwn(RESPONSES_STABLE_EFFORTS, effort);
}

/** Wire `reasoning.effort` for `level` on this model: catalog effort maps first, else the level itself. */
function mapResponsesEffort(
	model: Model<"openai-responses">,
	level: Effort | NonNullable<OpenAIResponsesOptions["reasoning"]>,
): string {
	return model.compat.reasoningEffortMap?.[level] ?? model.thinking?.effortMap?.[level] ?? level;
}

export interface OpenAIResponsesChainState {
	sessionId: string;
	/**
	 * Wire params of the last successful turn; never carries
	 * `previous_response_id`.
	 */
	lastParams?: OpenAIResponsesSamplingParams;
	lastPromptCacheBreakpointPolicy?: OpenAIPromptCacheOptions["breakpoint"];
	lastResponseId?: string;
	/** Output items of the last response, in replay-sanitized form (matches next-turn input). */
	lastResponseItems?: ResponseInput;
	canAppend: boolean;
	/** Consecutive stale-previous-response failures; reset on a successful chained completion. */
	staleFailures: number;
	/** Set once chaining is judged unsupported for this session (circuit breaker). */
	disabled: boolean;
}

function isOpenAIResponsesStatefulEnabled(
	options: OpenAIResponsesOptions | undefined,
	model: Model<"openai-responses">,
): boolean {
	// Chaining forces `store: true`, so a storing host whose storage is off
	// must never chain — not even when the caller asks for it.
	if (model.compat.storeResponses === true && !storesResponsesServerSide(model, options)) return false;
	if (options?.statefulResponses === false) return false;
	if (options?.statefulResponses === true) return true;
	// Default ON only against the official OpenAI API: chaining forces
	// `store: true`, and third-party /v1/responses proxies routinely ignore or
	// reject `previous_response_id`.
	return $flag("PI_OPENAI_STATEFUL", model.compat.statefulResponses ?? model.compat.officialEndpoint);
}

/**
 * Socket-local continuation needs no stored responses, so the official-endpoint
 * default does not apply. Explicit opt-outs (option, env, compat) still do: a
 * gateway that ignores `previous_response_id` would silently drop prior turns.
 */
function isOpenAIResponsesWebSocketChainEnabled(
	options: OpenAIResponsesOptions | undefined,
	model: Model<"openai-responses">,
): boolean {
	if (options?.statefulResponses !== undefined) return options.statefulResponses;
	return $flag("PI_OPENAI_STATEFUL", model.compat.statefulResponses ?? true);
}

function getOpenAIResponsesChainState(
	providerSessionState: OpenAIResponsesProviderSessionState,
	model: Model<"openai-responses">,
	resolvedBaseUrl: string | undefined,
	sessionId: string,
): OpenAIResponsesChainState {
	const key = `${resolvedBaseUrl ?? model.baseUrl ?? ""}\u0000${model.id}\u0000${sessionId}`;
	const existing = providerSessionState.chains.get(key);
	if (existing) return existing;
	const created: OpenAIResponsesChainState = { sessionId, canAppend: false, staleFailures: 0, disabled: false };
	providerSessionState.chains.set(key, created);
	return created;
}

interface OpenAIResponsesChainedParams {
	params: OpenAIResponsesSamplingParams;
	/** Set iff the params carry previous_response_id (delta request). */
	previousResponseId?: string;
}

/**
 * Shape the next turn's request: when the session's append baseline is intact
 * (same options, strict history prefix), chain via `previous_response_id` +
 * delta-only `input`; otherwise break the chain and replay the full transcript.
 *
 * The prefix check runs on the wire form of the conversation arguments, so
 * history mutations or option changes force a full replay.
 */
function buildOpenAIResponsesChainedParams(
	params: OpenAIResponsesSamplingParams,
	trailingScaffoldingItems: number,
	chain: OpenAIResponsesChainState,
): OpenAIResponsesChainedParams {
	const historyParams =
		trailingScaffoldingItems > 0 && Array.isArray(params.input)
			? { ...params, input: params.input.slice(0, params.input.length - trailingScaffoldingItems) }
			: params;
	const deltaInput = chain.canAppend
		? buildResponsesDeltaInput(chain.lastParams, chain.lastResponseItems, historyParams)
		: null;
	if (deltaInput && deltaInput.length > 0 && chain.lastResponseId) {
		const scaffolding =
			historyParams !== params && Array.isArray(params.input)
				? params.input.slice(params.input.length - trailingScaffoldingItems)
				: [];
		return {
			params: { ...params, previous_response_id: chain.lastResponseId, input: [...deltaInput, ...scaffolding] },
			previousResponseId: chain.lastResponseId,
		};
	}
	if (chain.canAppend) {
		// History mutated or options changed — break the chain and replay in full.
		resetOpenAIResponsesChainState(chain);
	}
	return { params };
}

function registerOpenAIResponsesChainStaleFailure(chain: OpenAIResponsesChainState, error: unknown): void {
	resetOpenAIResponsesChainState(chain);
	chain.staleFailures += 1;
	if (chain.staleFailures >= OPENAI_RESPONSES_CHAIN_STALE_FAILURE_LIMIT) {
		chain.disabled = true;
	}
	logger.debug("OpenAI responses previous_response_id rejected; falling back to full context", {
		error: error instanceof Error ? error.message : String(error),
		consecutiveFailures: chain.staleFailures,
		disabled: chain.disabled,
	});
}

/**
 * One-shot ZDR signal: the org will never resolve a stored response, so skip
 * the staleFailures counter and disable chaining immediately for this session.
 */
function markOpenAIResponsesChainZeroDataRetention(chain: OpenAIResponsesChainState, error: unknown): void {
	resetOpenAIResponsesChainState(chain);
	chain.disabled = true;
	chain.staleFailures = OPENAI_RESPONSES_CHAIN_STALE_FAILURE_LIMIT;
	logger.debug("OpenAI responses chaining disabled (Zero Data Retention)", {
		error: error instanceof Error ? error.message : String(error),
	});
}

type OpenRouterAnthropicCacheControl = { type: "ephemeral"; ttl?: "1h" };

type OpenAIResponsesSamplingParams = ResponseCreateParamsStreaming & {
	top_p?: number;
	top_k?: number;
	min_p?: number;
	presence_penalty?: number;
	repetition_penalty?: number;
	session_id?: string;
	stream_options?: { include_obfuscation?: boolean };
	provider?: OpenAICompat["openRouterRouting"];
	reasoning?: ResponsesPrefixControls["reasoning"];
	cache_control?: OpenRouterAnthropicCacheControl;
	caching?: "auto";
	cache_anchor_items?: number;
	cache_ttl?: "5m" | "1h";
};

function maybeAddOpenRouterAnthropicCacheControl(
	params: OpenAIResponsesSamplingParams,
	model: Model<"openai-responses">,
	cacheRetention: CacheRetention,
): void {
	if (cacheRetention === "none" || model.compat.cacheControlFormat !== "anthropic") return;
	if (params.cache_control != null) return;
	params.cache_control = cacheRetention === "long" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
}

type ResponsesTransport = "websocket" | "sse";

interface ResponsesAttemptContext {
	mode: ResponsesTransport | undefined;
	/** Set once the server refused replayed encrypted reasoning; later attempts build without it. */
	dropEncryptedReasoning: boolean;
	/**
	 * Provider session state the first attempt resolved. Retries reuse it: the host may have retired
	 * the map entry since (a model switch), and a retry must not put a fresh one back under that key.
	 */
	providerSessionState?: OpenAIResponsesProviderSessionState;
}

function isPreSendTransportFallback(error: unknown, signal?: AbortSignal): boolean {
	if (signal?.aborted || !(error instanceof ResponsesWebSocketTransportError)) return false;
	if (error.status !== undefined) return [404, 405, 426, 501].includes(error.status);
	return (
		error.reason === "closed" ||
		error.reason === "socket-error" ||
		error.reason === "timeout" ||
		error.reason === "unavailable"
	);
}

function isPostSendTransportFailure(error: unknown): boolean {
	return (
		error instanceof AIError.StreamTimeoutError ||
		(error instanceof ResponsesWebSocketTransportError &&
			(error.reason === "closed" ||
				error.reason === "socket-error" ||
				error.reason === "send" ||
				error.reason === "unavailable"))
	);
}

/** Prime inside parameter fallback handling, without another parser or stream deadline. */
async function primeResponsesWebSocketStream(
	events: AsyncIterable<ResponseStreamEvent>,
): Promise<AsyncIterable<ResponseStreamEvent>> {
	const iterator = events[Symbol.asyncIterator]();
	let first: IteratorResult<ResponseStreamEvent>;
	try {
		first = await iterator.next();
	} catch (error) {
		await iterator.return?.();
		throw error;
	}
	return (async function* (): AsyncGenerator<ResponseStreamEvent> {
		try {
			if (!first.done) {
				yield first.value;
				yield* { [Symbol.asyncIterator]: () => iterator };
			}
		} finally {
			await iterator.return?.();
		}
	})();
}

/**
 * Generate function for OpenAI Responses API
 */
const streamOpenAIResponsesOnce = (
	model: Model<"openai-responses">,
	context: Context,
	options: OpenAIResponsesOptions | undefined,
	attemptContext: ResponsesAttemptContext,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();

	// Start async processing
	(async () => {
		const startTime = performance.now();
		let firstTokenTime: number | undefined;

		const output: AssistantMessage = createInitialAssistantMessage(model.api, model.provider, model.id);
		const keptPrefix = keptResponsesPrefix(model, context, options);
		const { boundary } = keptPrefix;
		const heldPrefix = keptPrefix.records ? keptPrefix.held : undefined;
		if (boundary) output.responsesReasoningEpoch = boundary.epoch;
		let rawRequestDump: RawHttpRequestDump | undefined;
		let chainState: OpenAIResponsesChainState | undefined;
		let sentPreviousResponseId: string | undefined;
		let lastSubmittedRequestWasFullReplay: boolean | undefined;
		let webSocketLease: StandardResponsesWebSocketLease | undefined;
		const abortTracker = createAbortSourceTracker(options?.signal);
		const firstEventTimeoutAbortError = new AIError.StreamTimeoutError(OPENAI_RESPONSES_FIRST_EVENT_TIMEOUT_MESSAGE);
		const { requestAbortController, requestSignal } = abortTracker;
		const onSseEvent = options?.onSseEvent;
		const rawSseObserver = openAIRawSseObserver(onSseEvent, model);

		try {
			// Keep transport and continuation state on the fork's session even when
			// the request headers route it to the parent's cache.
			const routingSessionId = getOpenAIResponsesRoutingSessionId(options);
			const promptCacheSessionId = getOpenAIPromptCacheKey(options);
			const apiKey = options?.apiKey || getEnvApiKey(model.provider) || "";
			const { headers, copilotPremiumRequests, baseUrl, copilotCacheKey, copilotCacheSnapshot } =
				resolveOpenAIRequestSetup(model, {
					apiKey,
					serviceTier: options?.serviceTier,
					extraHeaders: options?.headers,
					initiatorOverride: options?.initiatorOverride,
					messages: context.messages,
					sessionId: options?.sessionId ?? routingSessionId,
					promptCacheSessionId,
					// The family affinity key rides only an explicit prompt-cache
					// identity; the sessionId-derived cache-id fallback never does.
					promptCacheAffinityKey: options?.promptCacheKey ? promptCacheSessionId : undefined,
					affinitySessionId: resolveCacheAffinitySessionId(options),
				});
			const premiumRequestsTotal = copilotPremiumRequests;
			const providerSessionState = (attemptContext.providerSessionState ??= getOpenAIResponsesProviderSessionState(
				model,
				options?.providerSessionState,
			));
			// A model with no root of its own takes OpenAI's. One whose root is set but blank resolved
			// to nothing here, after every provider-specific rule: a request on it would be relative, so it
			// opens no transport. The payload needs no root, so it is still built and offered to
			// `onPayload` before the request is refused.
			const rootless = baseUrl !== undefined && !baseUrl.trim();
			const resolvedBaseUrl = (baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
			const requestUrl = `${resolvedBaseUrl}/responses`;
			let transportSessions = providerSessionState?.transports;
			// A Stencil speed belongs to one generation, not a Responses WebSocket handshake.
			// Its own delta tunnel carries this HTTP header separately on every turn.
			attemptContext.mode ??=
				!rootless &&
				model.provider !== "stencil" &&
				resolveResponsesWebSocketPreference(model, options?.preferWebsockets)
					? "websocket"
					: "sse";
			const idleTimeoutMs =
				options?.streamIdleTimeoutMs ?? getOpenAIStreamIdleTimeoutMs(model.compat.streamIdleTimeoutMs);
			const firstEventTimeoutMs =
				options?.streamFirstEventTimeoutMs ??
				getOpenAIStreamFirstEventTimeoutMs(idleTimeoutMs, model.compat.streamFirstEventTimeoutMs);
			const requestTimeoutMs =
				firstEventTimeoutMs !== undefined && firstEventTimeoutMs > 0 ? firstEventTimeoutMs : undefined;
			const transportScope = providerSessionState
				? {
						url: new URL(requestUrl).href,
						modelId: model.id,
						sessionId: normalizeOpenAIPromptCacheKey(options?.sessionId),
					}
				: undefined;
			const isSameSessionFork =
				options?.cursorRole === "fork" &&
				(options.parentSessionId === undefined || options.parentSessionId === options.sessionId);
			if (attemptContext.mode === "websocket") {
				const endpoint = new URL(requestUrl);
				const scope = transportScope ?? { url: endpoint.href, modelId: model.id, sessionId: undefined };
				if (transportSessions?.isSseOnly(scope)) {
					attemptContext.mode = "sse";
				} else {
					transportSessions ??= new OpenAIResponsesTransportSessions();
					if (providerSessionState) providerSessionState.transports = transportSessions;
					webSocketLease = transportSessions.acquire({
						scope,
						headers,
						proxy: getProxyForUrl(model.provider, endpoint),
						connectTimeoutMs: Math.min(30_000, requestTimeoutMs ?? 30_000),
						role: routingSessionId !== undefined && !isSameSessionFork ? "main" : "fork",
					});
				}
			}
			const recordsLiveRoot = routingSessionId !== undefined && options?.cursorRole === "main";
			let useWebSocket = attemptContext.mode === "websocket";
			// The WebSocket transport bypasses `options.fetch`, so it passes the
			// caller's hold itself: before a fresh handshake and before every
			// `response.create` frame. The wait is ours, not the provider's: `stream`
			// reports it as local work so no stream watchdog runs through it, and
			// the first-event deadline below moves back by as much.
			const dispatchHold = options?.beforeDispatch;
			let webSocketHeldMs = 0;
			const webSocketHold: DispatchHold | undefined = dispatchHold
				? Object.assign(
						async () => {
							const heldAt = Date.now();
							try {
								await stream.trackLocalWork(Promise.resolve(dispatchHold()));
							} finally {
								webSocketHeldMs += Date.now() - heldAt;
							}
						},
						{
							isClosed: dispatchHold.isClosed ? () => dispatchHold.isClosed!() : undefined,
							onDispatch: dispatchHold.onDispatch,
							onWireRequest: dispatchHold.onWireRequest,
						},
					)
				: undefined;
			const closeCountAtStart = providerSessionState?.closeCount;
			// The endpoint as the request reaches it: a trailing slash in the configured URL is no other endpoint.
			const strictToolsScope = getOpenAIStrictToolsScope(model, resolvedBaseUrl);
			const promptCacheBreakpointPolicy =
				resolveCacheRetention(options?.cacheRetention) !== "none" && options?.promptCache?.mode === "explicit"
					? (options.promptCache.breakpoint ?? "message-boundaries")
					: undefined;
			if (
				!useWebSocket &&
				isOpenAIResponsesStatefulEnabled(options, model) &&
				routingSessionId &&
				providerSessionState
			) {
				chainState = getOpenAIResponsesChainState(providerSessionState, model, baseUrl, routingSessionId);
				if (
					boundary?.fresh ||
					(chainState.canAppend && chainState.lastPromptCacheBreakpointPolicy !== promptCacheBreakpointPolicy)
				) {
					resetOpenAIResponsesChainState(chainState);
				}
			}
			// Set when a request that records its prefix opens. Its first event that does not reject it records what it sent.
			let acceptPrefix: (() => void) | undefined;
			const requestReasoningEffortFallbacks = new Map<string, OpenAIReasoningEffortFallback>();
			const attemptedReasoningEffortFallbacks = new Set<string>();
			let pendingReasoningEffortFallback:
				| { key: string; fallback: OpenAIReasoningEffortFallback; rejectedEffort: string | undefined }
				| undefined;
			let activeReasoningEffortFallbackKey: string | undefined;
			let activeRequestParams: OpenAIResponsesSamplingParams | undefined;
			const applyReasoningEffortFallbackForRequest = (requestParams: OpenAIResponsesSamplingParams): string => {
				const fallbackKey = createOpenAIReasoningEffortFallbackKey(
					"responses",
					resolvedBaseUrl,
					typeof requestParams.model === "string" ? requestParams.model : model.id,
				);
				if (heldPrefix) return fallbackKey;
				const requestReasoningEffortFallback = requestReasoningEffortFallbacks.has(fallbackKey)
					? requestReasoningEffortFallbacks.get(fallbackKey)
					: getOpenAIReasoningEffortFallback(providerSessionState, fallbackKey);
				if (requestReasoningEffortFallback !== undefined) {
					applyOpenAIReasoningEffortFallback(requestParams, requestReasoningEffortFallback);
				}
				return fallbackKey;
			};
			let pendingLiveRoot: Readonly<Record<string, unknown>> | undefined;
			const capturePendingLiveRoot = (payload: OpenAIResponsesSamplingParams): void => {
				pendingLiveRoot = undefined;
				if (recordsLiveRoot && transportScope && model.provider !== "stencil") {
					const bodyRecord = payload as unknown as Record<string, unknown>;
					if (bodyRecord.tool_choice === undefined || bodyRecord.tool_choice === "auto") {
						const root = extractOpenAIWireCacheRoot(bodyRecord);
						delete root.tool_choice;
						pendingLiveRoot = Object.freeze(root);
					}
				}
			};
			const applyPayloadReplacement = async (
				requestParams: OpenAIResponsesSamplingParams,
				builtSystemPrompt: string[] | undefined,
				previousResponseId: string | undefined,
			) => {
				const startsFreshChain = boundary?.fresh === true;
				const protectsHistory = boundary !== undefined;
				const protectsFullReplay = startsFreshChain || (protectsHistory && previousResponseId == null);
				// A later request may carry same-epoch reasoning selected by buildParams, but not hook edits to it.
				const onPayload = options?.onPayload;
				let builtReasoning: unknown[] | undefined;
				if (protectsHistory && !startsFreshChain && onPayload && Array.isArray(requestParams.input)) {
					for (const item of requestParams.input) {
						if (item.type === "reasoning") (builtReasoning ??= []).push(cloneJsonTree(item));
					}
				}
				// The kept fields are the reply's own record: a hook must not write into it.
				const hookPayload =
					heldPrefix && onPayload
						? {
								...requestParams,
								reasoning: structuredClone(requestParams.reasoning),
								text: structuredClone(requestParams.text),
							}
						: requestParams;
				const replacementPayload = await onPayload?.call(options, hookPayload, model);
				const payload =
					replacementPayload !== undefined ? (replacementPayload as OpenAIResponsesSamplingParams) : hookPayload;
				if (protectsFullReplay && payload.previous_response_id != null) {
					throw new Error("A replacement Responses system prompt cannot reuse a previous response ID");
				}
				if (protectsHistory && !protectsFullReplay && payload.previous_response_id !== previousResponseId) {
					throw new Error("A re-anchored Responses delta must keep its previous response ID");
				}
				applyReasoningEffortFallbackForRequest(payload);
				if (model.provider === "stencil") stripStencilBodySpeed(payload);
				if (heldPrefix) applyResponsesPrefixFields(payload, heldPrefix);
				if (protectsHistory) {
					const expected = builtSystemPrompt ?? [];
					const input = payload.input;
					let nextReasoning = 0;
					if (
						payload.conversation != null ||
						// Refuse policy edits on a full replay rather than undo a redaction.
						(protectsFullReplay &&
							(payload.instructions != null ||
								!Array.isArray(input) ||
								expected.some((block, i) => developerItemText(input[i]) !== block) ||
								developerItemText(input[expected.length]) !== undefined)) ||
						(Array.isArray(input) &&
							input.some((item: unknown) => {
								if (!isRecord(item)) return false;
								if (item.type === "reasoning") {
									if (startsFreshChain) return true;
									if (!onPayload) return false;
									while (builtReasoning && nextReasoning < builtReasoning.length) {
										if (Bun.deepEquals(item, builtReasoning[nextReasoning++])) return false;
									}
									return true;
								}
								return (
									item.type === "compaction" ||
									item.type === "compaction_summary" ||
									item.type === "item_reference" ||
									(item.type == null && typeof item.id === "string")
								);
							}))
					) {
						throw new Error(
							protectsFullReplay
								? "A replacement Responses request must contain its new leading policy and no prior opaque state"
								: "A re-anchored Responses delta must contain no prior opaque state",
						);
					}
				} else if (heldPrefix && builtSystemPrompt && requestParams.previous_response_id == null) {
					restoreSystemPrompt(payload, heldPrefix.leading ?? builtSystemPrompt);
				}
				capturePendingLiveRoot(payload);
				return payload;
			};
			// Rebuilt with each request so the table reflects the tools that
			// survived construction (schema quarantine, strict-mode retry).
			let wireToolNames: ReadonlyMap<string, string> | undefined;
			// The endpoint rejected `additional_tools` items: this request and the scope's later ones
			// redeclare their tools instead.
			let additionalToolsRejected =
				strictToolsScope !== undefined &&
				providerSessionState?.additionalToolsRejected.has(additionalToolsScopeKey(strictToolsScope)) === true;
			const prepareRequest = async (disableStrictTools = false) => {
				const builtParams = buildParams(
					model,
					context,
					options,
					providerSessionState,
					strictToolsScope,
					disableStrictTools,
					attemptContext.dropEncryptedReasoning,
					additionalToolsRejected,
				);
				const { params, trailingScaffoldingItems } = builtParams;
				wireToolNames = builtParams.toolNamesByWire;
				recordResponsesToolControls(output, builtParams.responsesToolControls);
				if (chainState && !chainState.disabled) params.store = true;
				applyReasoningEffortFallbackForRequest(params);
				const chained: OpenAIResponsesChainedParams =
					chainState && !chainState.disabled
						? buildOpenAIResponsesChainedParams(params, trailingScaffoldingItems, chainState)
						: { params };
				sentPreviousResponseId = chained.previousResponseId;
				return {
					builtParams,
					chained: {
						...chained,
						params: await applyPayloadReplacement(
							chained.params,
							builtParams.systemPrompt,
							chained.previousResponseId,
						),
					},
				};
			};
			let { builtParams, chained } = await prepareRequest();
			if (rootless) throw new AIError.ConfigurationError("OpenAI request setup did not resolve a base URL");
			let activeParams = builtParams.params;
			let activeTrailingScaffoldingItems = builtParams.trailingScaffoldingItems;
			let activePrefix = builtParams.prefixControls;
			let activeSystemPrompt = builtParams.systemPrompt;
			if (webSocketLease) {
				const connection = webSocketLease.session.connection;
				const freshHandshake = !connection.isOpen();
				try {
					// A fresh handshake is traffic of its own: the socket is constructed
					// in the same synchronous step as the hold's last check.
					await dispatchWhenOpen(freshHandshake ? webSocketHold : undefined, requestSignal, () =>
						connection.connect(requestSignal),
					);
					if (freshHandshake && connection.handshakeHeaders) {
						await options?.onResponse?.(
							{
								status: 101,
								headers: Object.fromEntries(connection.handshakeHeaders),
								metadata: { transport: "websocket", phase: "handshake" },
							},
							model,
						);
					}
				} catch (error) {
					const upgrade = error instanceof ResponsesWebSocketTransportError ? error : undefined;
					try {
						if (!isPreSendTransportFallback(error, requestSignal)) {
							if (upgrade?.status !== undefined && !requestSignal.aborted) {
								throw new AIError.ProviderHttpError(upgrade.message, upgrade.status, {
									headers: upgrade.headers,
									cause: upgrade,
								});
							}
							throw error;
						}
						// A definite upgrade rejection proves the endpoint lacks WS; a network
						// failure or timeout may be a blip, so only repeated ones stick.
						if (upgrade?.status !== undefined) webSocketLease.markSseOnly();
						else webSocketLease.recordConnectFailure();
						attemptContext.mode = "sse";
						useWebSocket = false;
						if (providerSessionState && routingSessionId) {
							const state = getOpenAIResponsesChainState(providerSessionState, model, baseUrl, routingSessionId);
							resetOpenAIResponsesChainState(state);
							if (isOpenAIResponsesStatefulEnabled(options, model)) chainState = state;
						}
					} finally {
						webSocketLease.release();
						webSocketLease = undefined;
					}
					// A different transport is a different candidate: rebuild HTTP
					// storage/chaining controls, then let the hook replace that body.
					({ builtParams, chained } = await prepareRequest());
					activeParams = builtParams.params;
					activeTrailingScaffoldingItems = builtParams.trailingScaffoldingItems;
					activePrefix = builtParams.prefixControls;
					activeSystemPrompt = builtParams.systemPrompt;
				}
			}
			const activeRawRequestDump: RawHttpRequestDump = {
				provider: model.provider,
				api: output.api,
				model: model.id,
				method: "POST",
				url: requestUrl,
				body: chained.params,
			};
			rawRequestDump = activeRawRequestDump;
			// The input the latest frame actually sent: a chained WebSocket frame sends only its
			// delta, so validation errors name positions within it.
			let sentInput: OpenAIResponsesSamplingParams["input"];
			// One first-event budget runs from the wire to the first event: each
			// request's guard spends the part before headers, and the event
			// iterator below waits on what that guard left, not on a fresh budget.
			let firstEventBudgetLeftMs = firstEventTimeoutMs;
			const openResponsesStream = async (
				requestParams: OpenAIResponsesSamplingParams,
			): Promise<AsyncIterable<ResponseStreamEvent>> => {
				activeReasoningEffortFallbackKey = createOpenAIReasoningEffortFallbackKey(
					"responses",
					resolvedBaseUrl,
					typeof requestParams.model === "string" ? requestParams.model : model.id,
				);
				activeRequestParams = requestParams;
				sentInput = requestParams.input;
				lastSubmittedRequestWasFullReplay = requestParams.previous_response_id === undefined;
				// A guard rather than a plain timer: it rides on the request signal,
				// so the transport stops its clock while the request is prepared and
				// parked on a dispatch hold, and `stream` (which a stream watchdog
				// may observe) reports that time as ours rather than the provider's.
				// A WebSocket request has no HTTP attempt to guard: its whole budget
				// runs from the frame's send to the first event (`timeResponsesStream`).
				const requestGuard = armPreResponseTimeout(
					requestSignal,
					useWebSocket ? undefined : requestTimeoutMs,
					stream,
				);
				const guardedRequestSignal = requestGuard.signal ?? requestSignal;
				requestGuard.onAbort(() => {
					if (!requestSignal.aborted) abortTracker.abortLocally(firstEventTimeoutAbortError);
				});
				try {
					if (useWebSocket) {
						if (requestParams.previous_response_id != null) {
							throw new Error(
								"OpenAI responses WebSocket previous_response_id is connection-owned and cannot be injected",
							);
						}
						if ("background" in requestParams && requestParams.background === true) {
							throw new Error("OpenAI responses WebSocket requests do not support background: true");
						}
						// Each WebSocket send (the first, a transient-stream retry, a fallback) reads the model-call
						// guards here, before the session is touched, and the connection reads them again in the same
						// step as each frame, the session's stale-anchor resend included. The HTTP path reads them in
						// `postOpenAIStream`.
						assertModelCallAllowed(model);
						const lease = webSocketLease!;
						return lease.session.events(requestParams, {
							signal: requestSignal,
							hold: webSocketHold,
							model,
							chain:
								!boundary?.fresh &&
								isOpenAIResponsesWebSocketChainEnabled(options, model) &&
								!lease.chainDisabled,
							supportsImageDetailOriginal: model.compat.supportsImageDetailOriginal,
							onSseEvent: rawSseObserver,
							onChainResult: accepted => lease.recordChainResult(accepted),
							onSend: input => {
								sentInput = input;
							},
						});
					}
					const headersWithTimeout = withStainlessTimeout(headers, requestTimeoutMs);
					const { events, response, requestId } = await postOpenAIStream<ResponseStreamEvent>({
						url: requestUrl,
						model,
						headers: headersWithTimeout,
						body: requestParams,
						signal: guardedRequestSignal,
						maxAttempts: options?.maxHttpAttempts,
						retryRateLimits: options?.retryRateLimits,
						maxRetryDelayMs: options?.maxRetryDelayMs,
						onRetry: retry => notifyProviderRetry(options, model, retry),
						fetch: wrapFetchForCopilotFallback(
							wrapFetchForRequestCompression(options?.fetch ?? fetch, model),
							model.provider === "github-copilot",
							resolveCopilotRequestIdentity(options?.headers),
							copilotCacheKey,
							copilotCacheSnapshot,
						),
						shouldRetryResponse: (response, bodyText) =>
							!AIError.isRequestBodyReadTimeout(response.status, bodyText) ||
							lastSubmittedRequestWasFullReplay !== true,
						// Transient 408/429/5xx get Retry-After-aware transport
						// retries; the guard above covers every attempt and backoff
						// sleep with one budget, so retries cannot extend the deadline.
						onSseEvent: rawSseObserver,
					});
					// Disarm the guard as soon as headers arrive, so it can never
					// abort the connected body, and a slow onResponse callback is not
					// charged to the provider.
					requestGuard.clear();
					firstEventBudgetLeftMs = requestGuard.remaining() ?? firstEventTimeoutMs;
					await notifyProviderResponse(options, response, model, requestId);
					return events;
				} finally {
					requestGuard.clear();
				}
			};
			let webSocketFirstEventDeadline: number | undefined;
			const timeResponsesStream = (
				events: AsyncIterable<ResponseStreamEvent>,
			): AsyncGenerator<ResponseStreamEvent> => {
				// Over SSE the guard spent the part before headers: the first event
				// gets only what it left (see `armPreResponseTimeout`).
				let firstItemTimeoutMs = useWebSocket ? firstEventTimeoutMs : firstEventBudgetLeftMs;
				if (useWebSocket && requestTimeoutMs !== undefined) {
					webSocketFirstEventDeadline ??= Date.now() + requestTimeoutMs;
					firstItemTimeoutMs = webSocketFirstEventDeadline + webSocketHeldMs - Date.now();
					if (firstItemTimeoutMs <= 0) throw abortTracker.abortLocally(firstEventTimeoutAbortError);
				}
				return iterateWithIdleTimeout(events, {
					idleTimeoutMs,
					firstItemTimeoutMs,
					firstItemErrorMessage: OPENAI_RESPONSES_FIRST_EVENT_TIMEOUT_MESSAGE,
					errorMessage: "OpenAI responses stream stalled while waiting for the next event",
					onFirstItemTimeout: () => abortTracker.abortLocally(firstEventTimeoutAbortError),
					onIdle: () =>
						useWebSocket
							? abortTracker.abortLocally(
									new AIError.StreamTimeoutError(
										"OpenAI responses stream stalled while waiting for the next event",
									),
								)
							: requestAbortController.abort(),
					abortSignal: options?.signal,
					isProgressItem: useWebSocket ? isResponsesWebSocketProgressEvent : isOpenAIResponsesProgressEvent,
					// A frame parked on the dispatch hold is our wait, not a provider stall.
					localWork: useWebSocket ? stream : undefined,
				});
			};
			let strictRetryAvailable = true;
			let activeStrictToolsApplied = builtParams.strictToolsApplied;
			let forceDisableStrictTools = false;
			let encryptedReasoningRetryAvailable = true;
			// The server refused a replayed encrypted reasoning blob (key rotation,
			// another credential): resending fails the same way, so rebuild the full
			// transcript once without any earlier blob. Text, tool calls and results stay.
			const prepareEncryptedReasoningRetry = async (error: unknown): Promise<boolean> => {
				if (
					!encryptedReasoningRetryAvailable ||
					requestSignal.aborted ||
					!isOpenAIResponsesRefusedEncryptedReasoningError(error) ||
					!replaysEncryptedReasoning(activeParams.input)
				) {
					return false;
				}
				encryptedReasoningRetryAvailable = false;
				attemptContext.dropEncryptedReasoning = true;
				if (chainState) resetOpenAIResponsesChainState(chainState);
				const retry = await prepareRequest(forceDisableStrictTools);
				chained = retry.chained;
				activeRawRequestDump.body = chained.params;
				activeParams = retry.builtParams.params;
				activeTrailingScaffoldingItems = retry.builtParams.trailingScaffoldingItems;
				activePrefix = retry.builtParams.prefixControls;
				activeSystemPrompt = retry.builtParams.systemPrompt;
				activeStrictToolsApplied = retry.builtParams.strictToolsApplied;
				logger.debug("OpenAI responses replayed encrypted reasoning refused; retrying without it", {
					provider: model.provider,
					model: model.id,
					error: error instanceof Error ? error.message : String(error),
				});
				return true;
			};
			const openResponsesStreamWithFallbacks = async (): Promise<AsyncIterable<ResponseStreamEvent>> => {
				let openaiStream: AsyncIterable<ResponseStreamEvent>;
				try {
					while (true) {
						try {
							openaiStream = await openResponsesStream(chained.params);
							if (useWebSocket) {
								openaiStream = await primeResponsesWebSocketStream(timeResponsesStream(openaiStream));
							}
							// A 200 is no acceptance: an SSE stream can still reject the request in its first event.
							const sentPrefix = activePrefix;
							const sentSystemPrompt = activeSystemPrompt;
							const sentParams = chained.params;
							const effortFallback = pendingReasoningEffortFallback;
							delete output.responsesPrefixControls;
							acceptPrefix = sentPrefix
								? () => {
										const accepted = acceptedResponsesPrefix(
											sentPrefix,
											heldPrefix,
											sentParams,
											sentSystemPrompt,
											effortFallback,
										);
										if (accepted) output.responsesPrefixControls = accepted;
									}
								: undefined;
							if (pendingReasoningEffortFallback) {
								// Explicit-disable fallbacks (none -> lowest allowed) are
								// per-request: persisting them under the model key would
								// silently downgrade later normal turns sharing the
								// session state. A retained effort preference does not
								// make the disable less explicit. Keep them in the
								// per-request map only.
								const isExplicitDisable =
									options?.forceReasoningOff === true || options?.disableReasoning === true;
								if (!isExplicitDisable) {
									rememberOpenAIReasoningEffortFallback(
										providerSessionState,
										pendingReasoningEffortFallback.key,
										pendingReasoningEffortFallback.fallback,
									);
									if (routingSessionId !== undefined && providerSessionState) {
										const controlState = providerSessionState.effortControls.get(
											`${model.baseUrl ?? ""}\u0000${model.id}\u0000${routingSessionId}`,
										);
										if (controlState) {
											const fb = pendingReasoningEffortFallback.fallback;
											applyEffortFallbackToControlState(
												controlState,
												pendingReasoningEffortFallback.rejectedEffort,
												typeof fb === "string" && isResponsesStableEffort(fb) ? fb : null,
											);
										}
									}
								}
								pendingReasoningEffortFallback = undefined;
							}
							break;
						} catch (error) {
							const capturedErrorResponse = error instanceof OpenAIHttpError ? error.captured : undefined;
							const reasoningEffortFallback =
								!heldPrefix && activeReasoningEffortFallbackKey && activeRequestParams && !requestSignal.aborted
									? resolveOpenAIReasoningEffortFallback(error, capturedErrorResponse, activeRequestParams, {
											explicitDisable:
												options?.forceReasoningOff === true || options?.disableReasoning === true,
										})
									: undefined;
							if (reasoningEffortFallback !== undefined && activeReasoningEffortFallbackKey) {
								const retryMarker = `${activeReasoningEffortFallbackKey}:${String(reasoningEffortFallback)}`;
								if (attemptedReasoningEffortFallbacks.has(retryMarker)) throw error;
								attemptedReasoningEffortFallbacks.add(retryMarker);
								const rejectedEffort = readOpenAIReasoningEffort(activeRequestParams);
								requestReasoningEffortFallbacks.set(activeReasoningEffortFallbackKey, reasoningEffortFallback);
								applyOpenAIReasoningEffortFallback(chained.params, reasoningEffortFallback);
								applyOpenAIReasoningEffortFallback(activeParams, reasoningEffortFallback);
								capturePendingLiveRoot(chained.params);
								activeRawRequestDump.body = chained.params;
								pendingReasoningEffortFallback = {
									key: activeReasoningEffortFallbackKey,
									fallback: reasoningEffortFallback,
									rejectedEffort,
								};
								continue;
							}
							if (await prepareEncryptedReasoningRetry(error)) continue;
							if (
								!additionalToolsRejected &&
								!requestSignal.aborted &&
								isAdditionalToolsRejection(
									error,
									capturedErrorResponse,
									Array.isArray(sentInput) ? sentInput : undefined,
								)
							) {
								additionalToolsRejected = true;
								if (strictToolsScope && providerSessionState) {
									const key = additionalToolsScopeKey(strictToolsScope);
									if (!providerSessionState.additionalToolsRejected.has(key)) {
										providerSessionState.additionalToolsRejected.add(key);
										reportProviderLatch(options, model, "additional-tools");
									}
								}
								const fallback = await prepareRequest(forceDisableStrictTools);
								chained = fallback.chained;
								activeRawRequestDump.body = chained.params;
								activeParams = fallback.builtParams.params;
								activeTrailingScaffoldingItems = fallback.builtParams.trailingScaffoldingItems;
								activePrefix = fallback.builtParams.prefixControls;
								activeSystemPrompt = fallback.builtParams.systemPrompt;
								activeStrictToolsApplied = fallback.builtParams.strictToolsApplied;
								continue;
							}
							const compiledGrammarTooLarge =
								model.compat.retryWithoutStrictOnGrammarError &&
								isCompiledGrammarTooLargeStrictError(error, capturedErrorResponse);
							const canRetryWithoutStrictTools =
								strictRetryAvailable &&
								!requestSignal.aborted &&
								(!heldPrefix ||
									capturedErrorResponse?.status === 400 ||
									(error instanceof OpenAIResponsesRequestRejection &&
										(error.status === undefined || error.status === 400))) &&
								((!heldPrefix && compiledGrammarTooLarge) ||
									shouldRetryWithoutStrictTools(error, capturedErrorResponse, {
										model,
										strictToolsApplied: heldPrefix
											? hasRejectedKeptStrictTool(error, chained.params.tools)
											: activeStrictToolsApplied,
										tools: heldPrefix ? chained.params.tools : context.tools,
									}));
							if (canRetryWithoutStrictTools) {
								strictRetryAvailable = false;
								forceDisableStrictTools = true;
								if (disableStrictToolsForScope(providerSessionState, strictToolsScope)) {
									reportProviderLatch(options, model, "strict-tools");
									reportProviderFallback(options?.providerSessionState);
								}
								const fallback = await prepareRequest(true);
								chained = fallback.chained;
								activeParams = fallback.builtParams.params;
								activeTrailingScaffoldingItems = fallback.builtParams.trailingScaffoldingItems;
								activePrefix = fallback.builtParams.prefixControls;
								activeSystemPrompt = fallback.builtParams.systemPrompt;
								activeStrictToolsApplied = fallback.builtParams.strictToolsApplied;
								activeRawRequestDump.body = chained.params;
								continue;
							}
							if (!chainState || !sentPreviousResponseId || requestSignal.aborted) {
								throw error;
							}
							const zdrRejection =
								error instanceof Error &&
								/previous[ _]?response/i.test(error.message) &&
								/zero[ _-]?data[ _-]?retention/i.test(error.message);
							// A poisoned chain answers a bare `invalid_prompt`; a usage-policy verdict
							// judges the prompt, so replaying the full transcript is refused too.
							const isPromptBlocked =
								error instanceof Error &&
								!AIError.isPromptPolicyRefusal(error.message) &&
								((error as { code?: string }).code === "invalid_prompt" ||
									/invalid_prompt|Request blocked/i.test(error.message));
							if (!zdrRejection && !isPromptBlocked && !isOpenAIResponsesStalePreviousResponseError(error)) {
								throw error;
							}
							// Server rejected the chain baseline: reset, count the failure (or
							// disable categorically on ZDR), and retry once with the full
							// transcript. Structurally cannot loop — the retry carries no
							// previous_response_id.
							if (zdrRejection) {
								markOpenAIResponsesChainZeroDataRetention(chainState, error);
								// ZDR orgs cannot store responses; the retry uses `store: false`.
							} else {
								registerOpenAIResponsesChainStaleFailure(chainState, error);
							}
							sentPreviousResponseId = undefined;
							const currentBuilt = buildParams(
								model,
								context,
								options,
								providerSessionState,
								strictToolsScope,
								forceDisableStrictTools,
								attemptContext.dropEncryptedReasoning,
								additionalToolsRejected,
							);
							const currentParams = currentBuilt.params;
							recordResponsesToolControls(output, currentBuilt.responsesToolControls);
							// Only ZDR forces `store: false` (the org never persists responses). A
							// non-ZDR stale baseline is transient, so keep storing: the full-context
							// retry must be chainable next turn, and the consecutive stale-failure
							// breaker only trips when each retry stores and the next turn re-chains.
							currentParams.store = !zdrRejection;
							const retryParams = await applyPayloadReplacement(currentParams, currentBuilt.systemPrompt, undefined);
							chained = { params: retryParams };
							activeRawRequestDump.body = retryParams;
							activeParams = currentParams;
							activeTrailingScaffoldingItems = currentBuilt.trailingScaffoldingItems;
							activePrefix = currentBuilt.prefixControls;
							activeSystemPrompt = currentBuilt.systemPrompt;
							activeStrictToolsApplied = currentBuilt.strictToolsApplied;
						}
					}
				} catch (error) {
					if (error instanceof OpenAIResponsesRequestRejection) {
						throwOpenAIResponsesEventError(error.event, output, model.provider);
					}
					throw error;
				}
				return openaiStream;
			};
			let openaiStream = await openResponsesStreamWithFallbacks();
			if (premiumRequestsTotal !== undefined) output.usage.premiumRequests = premiumRequestsTotal;
			stream.push({ type: "start", partial: output });

			const nativeOutputItems: Array<Record<string, unknown>> = [];
			let transientStreamRetryAttempt = 0;
			while (true) {
				let sawReplayUnsafeOutput = false;
				let sawTerminalResponseEvent = false;
				const attemptStream = new AssistantMessageEventStream();
				let forwardAttemptLive = false;
				const forwardAttemptEvents = () => {
					for (const event of attemptStream.queue) stream.push(event);
					attemptStream.queue.length = 0;
				};
				nativeOutputItems.length = 0;
				const timedOpenaiStream = useWebSocket ? openaiStream : timeResponsesStream(openaiStream);
				const observedOpenaiStream = (async function* (): AsyncGenerator<ResponseStreamEvent> {
					for await (const event of timedOpenaiStream) {
						if (acceptPrefix && event.type !== "error" && event.type !== "response.failed") {
							const accept = acceptPrefix;
							acceptPrefix = undefined;
							accept();
						}
						if (isOpenAIResponsesReplayUnsafeEvent(event)) {
							sawReplayUnsafeOutput = true;
							if (!forwardAttemptLive) {
								forwardAttemptEvents();
								forwardAttemptLive = true;
							}
						}
						yield event;
						if (forwardAttemptLive) forwardAttemptEvents();
					}
				})();

				/** Stream-processing options shared by the live attempt and a resumed response; `onCompleted` marks its terminal event. */
				const processOptions = (onCompleted: () => void): ProcessResponsesStreamOptions => ({
					onFirstToken: () => {
						if (!firstTokenTime) firstTokenTime = performance.now();
					},
					onOutputItemDone: item => {
						// The processor hands over a private clone; no second deep copy needed.
						nativeOutputItems.push(item as unknown as Record<string, unknown>);
					},
					onCompleted,
					requestServiceTier: options?.serviceTier,
					toolNamesByWire: wireToolNames,
					tools: context.tools,
				});
				try {
					await processResponsesStream(
						observedOpenaiStream,
						output,
						attemptStream,
						model,
						processOptions(() => {
							sawTerminalResponseEvent = true;
						}),
					);

					const localAbortReason = abortTracker.getLocalAbortReason();
					if (localAbortReason) throw localAbortReason;
					if (abortTracker.wasCallerAbort()) throw new AIError.AbortError();

					// Detect premature stream closure: the HTTP stream ended without the
					// provider sending a recognized terminal response event.
					if (!sawTerminalResponseEvent) {
						throw new AIError.ProviderResponseError(
							"OpenAI responses stream closed before a terminal response event was received",
							{ provider: model.provider, kind: "incomplete-stream" },
						);
					}

					// OpenRouter's Responses translation can hide a native failure behind
					// "completed". Consult metadata only for stops with no progress the
					// caller could act on: no visible output, no provider-hosted tool
					// items, and (when a reasoning item is present) no billed reasoning
					// tokens. An encrypted reasoning item with neither reasoning text
					// nor reasoning tokens is not replayable progress and must not
					// suppress the probe.
					// Gate on the cheap flags first so ordinary non-OpenRouter
					// completions never run the output scans below.
					if (
						model.compat.isOpenRouterHost &&
						output.stopReason === "stop" &&
						!output.stopDetails &&
						output.responseId
					) {
						const hasVisibleOutput = output.content.some(block =>
							block.type === "thinking" ? false : block.type === "text" ? block.text.trim().length > 0 : true,
						);
						const hasNonReasoningOutputItem = nativeOutputItems.some(
							item => item.type !== "reasoning" && item.type !== "thinking",
						);
						const hasReasoningOutputItem = nativeOutputItems.some(
							item => item.type === "reasoning" || item.type === "thinking",
						);
						if (
							!hasVisibleOutput &&
							!hasNonReasoningOutputItem &&
							(!hasReasoningOutputItem || (output.usage.reasoningTokens ?? 0) === 0)
						) {
							const nativeError = await readOpenRouterGenerationError({
								baseUrl: resolvedBaseUrl,
								headers,
								responseId: output.responseId,
								outputTokens: output.usage.output,
								reasoningTokens: output.usage.reasoningTokens,
								fetch: options?.fetch,
								signal: requestSignal,
							});
							if (abortTracker.wasCallerAbort()) throw new AIError.AbortError();
							if (nativeError) {
								throw new AIError.ProviderResponseError(nativeError, {
									provider: model.provider,
									kind: "output",
								});
							}
						}
					}

					assertStreamSucceeded(output, model.provider, "runtime");
					forwardAttemptEvents();
					break;
				} catch (error) {
					const streamFailure = abortTracker.getLocalAbortReason() ?? error;
					// A socket that died after the server accepted the run may still
					// finish server-side: adopt the stored result instead of replaying
					// the turn when the dead partial executed nothing. Falls through
					// to the normal retry handling when resume is ineligible or the
					// poll gives up, leaving all existing behavior unchanged.
					const resumeId = output.responseId;
					if (
						!useWebSocket &&
						resumeId !== undefined &&
						canResumeOpenAIResponsesResultAfterDrop({
							responseId: resumeId,
							// Gate on the host contract, not the wire flag: stateful chaining
							// forces `store: true` on official OpenAI too, where a dropped run
							// is not known to finish server-side and polling would only park
							// a turn that used to fail fast.
							storeEnabled: storesResponsesServerSide(model, options),
							partialContent: output.content,
							failure: streamFailure,
						})
					) {
						const resumedResponse = await pollOpenAIResponsesResultForCompletion({
							fetchImpl: wrapFetchForCopilotFallback(
								options?.fetch,
								model.provider === "github-copilot",
								resolveCopilotRequestIdentity(options?.headers),
								copilotCacheKey,
								copilotCacheSnapshot,
							),
							url: `${resolvedBaseUrl}/responses/${resumeId}`,
							headers,
							responseId: resumeId,
							signal: options?.signal,
							wait: options?.providerRetryWait,
						});
						if (resumedResponse !== undefined) {
							const deadContent = [...output.content];
							const deadResponseId = output.responseId;
							const deadUsage = structuredCloneJSON(output.usage);
							const deadServiceTier = output.serviceTier;
							const deadUpstreamModel = output.upstreamModel;
							const deadUpstreamProvider = output.upstreamProvider;
							const deadStopDetails = output.stopDetails;
							// The replay re-emits every output item, including any reasoning
							// item that already hit `output_item.done` before the drop; keep a
							// copy and start empty so no id is recorded twice for chaining.
							const deadNativeItems = [...nativeOutputItems];
							const deadQueueLength = attemptStream.queue.length;
							let resumedSawTerminal = false;
							try {
								output.content.length = 0;
								nativeOutputItems.length = 0;
								output.stopReason = "stop";
								output.stopDetails = undefined;
								await processResponsesStream(
									resumeOpenAIResponsesEventStream(resumedResponse),
									output,
									attemptStream,
									model,
									processOptions(() => {
										resumedSawTerminal = true;
									}),
								);
								const resumedLocalAbort = abortTracker.getLocalAbortReason();
								if (resumedLocalAbort) throw resumedLocalAbort;
								if (abortTracker.wasCallerAbort()) throw new AIError.AbortError();
								if (!resumedSawTerminal) {
									throw new AIError.ProviderResponseError(
										"OpenAI responses resume poll returned a result without a terminal event",
										{ provider: model.provider, kind: "incomplete-stream" },
									);
								}
								assertStreamSucceeded(output, model.provider, "runtime");
								forwardAttemptEvents();
								break;
							} catch (adoptError) {
								logger.debug("OpenAI responses resume adoption failed; keeping the dead partial", {
									provider: model.provider,
									model: model.id,
									responseId: resumeId,
									error: adoptError instanceof Error ? adoptError.message : String(adoptError),
								});
								output.content.length = 0;
								output.content.push(...deadContent);
								output.responseId = deadResponseId;
								output.usage = deadUsage;
								output.serviceTier = deadServiceTier;
								output.upstreamModel = deadUpstreamModel;
								output.upstreamProvider = deadUpstreamProvider;
								output.stopDetails = deadStopDetails;
								nativeOutputItems.length = 0;
								nativeOutputItems.push(...deadNativeItems);
								attemptStream.queue.length = deadQueueLength;
								if (abortTracker.wasCallerAbort()) throw new AIError.AbortError();
								const adoptLocalAbort = abortTracker.getLocalAbortReason();
								if (adoptLocalAbort) throw adoptLocalAbort;
							}
						}
					}
					const replaySafe =
						!useWebSocket && !sawReplayUnsafeOutput && !requestSignal.aborted && !abortTracker.wasCallerAbort();
					// An in-stream refusal of replayed encrypted reasoning, before any output.
					const encryptedReasoningRetry = replaySafe && (await prepareEncryptedReasoningRetry(streamFailure));
					const canRetry =
						encryptedReasoningRetry ||
						(replaySafe &&
							options?.maxHttpAttempts === undefined &&
							transientStreamRetryAttempt < OPENAI_RESPONSES_MAX_TRANSIENT_STREAM_RETRIES &&
							!(options?.retryRateLimits === false && AIError.status(streamFailure) === 429) &&
							isRetryableOpenAIResponsesStreamFailure(streamFailure));
					if (!canRetry) {
						forwardAttemptEvents();
						throw streamFailure;
					}

					if (!encryptedReasoningRetry) {
						transientStreamRetryAttempt++;
						logger.debug("OpenAI responses stream ended before replay-unsafe output; retrying", {
							provider: model.provider,
							model: model.id,
							attempt: transientStreamRetryAttempt,
							error: streamFailure instanceof Error ? streamFailure.message : String(streamFailure),
						});
					}
					const retryOutput = createInitialAssistantMessage(model.api, model.provider, model.id);
					output.content.length = 0;
					output.responseId = undefined;
					output.serviceTier = undefined;
					output.upstreamProvider = undefined;
					AIError.clearErrorText(output);
					output.errorStatus = undefined;
					output.errorId = undefined;
					output.stopDetails = undefined;
					output.providerPayload = undefined;
					output.usage = retryOutput.usage;
					if (premiumRequestsTotal !== undefined) output.usage.premiumRequests = premiumRequestsTotal;
					output.stopReason = "stop";
					output.duration = undefined;
					output.ttft = undefined;
					firstTokenTime = undefined;
					nativeOutputItems.length = 0;

					if (!encryptedReasoningRetry) {
						notifyProviderRetry(options, model, {
							attempt: transientStreamRetryAttempt,
							maxAttempts: OPENAI_RESPONSES_MAX_TRANSIENT_STREAM_RETRIES + 1,
							reason: streamFailure instanceof Error ? streamFailure.message : String(streamFailure),
							delayMs: OPENAI_RESPONSES_TRANSIENT_STREAM_RETRY_DELAY_MS,
						});
						await waitForRetry(
							options?.providerRetryWait,
							OPENAI_RESPONSES_TRANSIENT_STREAM_RETRY_DELAY_MS,
							options?.signal,
						);
					}
					if (abortTracker.wasCallerAbort()) throw new AIError.AbortError();
					openaiStream = await openResponsesStreamWithFallbacks();
				}
			}

			const historyPayload = createOpenAIResponsesHistoryPayload(model.provider, nativeOutputItems);
			// Persisted with the turn so later requests, even after a restart, omit the refused blobs.
			if (attemptContext.dropEncryptedReasoning) {
				historyPayload.encryptedReasoningFloor = true;
				reportProviderLatch(options, model, "encrypted-reasoning");
			}
			output.providerPayload = historyPayload;
			const replayableResponseItems = sanitizeOpenAIResponsesAssistantHistoryItemsForReplay(
				cloneJsonTree(nativeOutputItems),
				{
					supportsImageDetailOriginal: model.compat.supportsImageDetailOriginal,
				},
			);
			/** The params this turn sent, minus trailing scaffolding items, as the next turn's baseline. */
			const sentParamsSnapshot = () =>
				cloneJsonTree(
					activeTrailingScaffoldingItems > 0 && Array.isArray(activeParams.input)
						? {
								...activeParams,
								input: activeParams.input.slice(0, activeParams.input.length - activeTrailingScaffoldingItems),
							}
						: activeParams,
				);
			if (replayableResponseItems) {
				if (
					providerSessionState &&
					providerSessionState.closeCount === closeCountAtStart &&
					!providerSessionState.nativeHistoryReplayWarmed
				) {
					providerSessionState.nativeHistoryReplayWarmed = true;
					reportProviderLatch(options, model, "native-history");
				}
				if (chainState) {
					chainState.lastParams = sentParamsSnapshot();
					chainState.lastPromptCacheBreakpointPolicy = promptCacheBreakpointPolicy;
					if (output.responseId && replayableResponseItems.length === nativeOutputItems.length) {
						chainState.lastResponseId = output.responseId;
						chainState.lastResponseItems = replayableResponseItems;
						chainState.canAppend = true;
						// Only a successful CHAINED completion clears the stale counter — a
						// full-context success must not mask categorical rejection.
						if (sentPreviousResponseId) chainState.staleFailures = 0;
					} else {
						// No response id, or replay sanitization dropped an item the server
						// still holds. Sanitization is 1:1-or-fewer, so either case makes the
						// append baseline untrustworthy; next turn must replay in full.
						chainState.canAppend = false;
						chainState.lastResponseId = undefined;
						chainState.lastResponseItems = undefined;
					}
				}
			} else if (chainState) {
				// Hidden-empty / fully sanitized successes cannot be used as an append
				// baseline, but `lastParams` still records the successful wire controls
				// without re-enabling `previous_response_id` chaining.
				chainState.canAppend = false;
				chainState.lastParams = sentParamsSnapshot();
				chainState.lastPromptCacheBreakpointPolicy = promptCacheBreakpointPolicy;
				chainState.lastResponseId = undefined;
				chainState.lastResponseItems = undefined;
			}
			// Commit activeTransport and liveRoot only once the server accepted the turn so
			// a failed or aborted attempt never overwrites the prior accepted lineage.
			if (recordsLiveRoot && transportScope && model.provider !== "stencil") {
				const acceptedTransport = attemptContext.mode === "websocket" ? "websocket" : "sse";
				if (webSocketLease) {
					webSocketLease.recordActiveTransport(acceptedTransport, pendingLiveRoot);
				} else if (providerSessionState && providerSessionState.closeCount === closeCountAtStart) {
					transportSessions ??= new OpenAIResponsesTransportSessions();
					providerSessionState.transports = transportSessions;
					transportSessions.recordActiveTransport(transportScope, acceptedTransport, pendingLiveRoot);
				}
			}
		} catch (error) {
			if (chainState) resetOpenAIResponsesChainState(chainState);
			const failure = abortTracker.getLocalAbortReason() ?? error;
			if (
				attemptContext.mode === "websocket" &&
				!abortTracker.wasCallerAbort() &&
				isPostSendTransportFailure(failure)
			) {
				webSocketLease?.markSseOnly();
			}
			webSocketLease?.session.close();
			const classifiedError =
				attemptContext.mode === "websocket" &&
				failure instanceof ResponsesWebSocketTransportError &&
				(failure.reason === "closed" ||
					failure.reason === "socket-error" ||
					failure.reason === "send" ||
					failure.reason === "unavailable")
					? new AIError.ProviderResponseError(
							"OpenAI responses stream closed before a terminal response event was received",
							{ provider: model.provider, kind: "incomplete-stream", cause: failure },
						)
					: failure;
			const capturedErrorResponse = error instanceof OpenAIHttpError ? error.captured : undefined;
			const result = await AIError.finalize(classifiedError, {
				api: model.api,
				provider: model.provider,
				abortTracker,
				rawRequestDump,
				capturedErrorResponse,
			});
			applyFinalizeResult(output, result);
			if (AIError.isRequestBodyReadTimeout(result.status, result.message) && lastSubmittedRequestWasFullReplay) {
				output.requestBodyReadTimeoutFullReplay = true;
			}
			// Some providers via OpenRouter include extra details here.
			const rawMetadata = readOpenRouterRawMetadata(capturedErrorResponse);
			if (rawMetadata) AIError.editErrorText(output, text => `${text}\n${rawMetadata}`);
		} finally {
			webSocketLease?.release();
		}
		stampStreamTiming(output, startTime, firstTokenTime);
		markMissingCopilotUsageFrame(model, output);
		if (output.stopReason === "error" || output.stopReason === "aborted") {
			stream.push({ type: "error", reason: output.stopReason, error: output });
		} else {
			stream.push({ type: "done", reason: output.stopReason, message: output });
		}
		stream.end();
	})();

	return stream;
};

function isOpenAIResponsesModel(model: Model<Api>): model is Model<"openai-responses"> {
	return model.api === "openai-responses";
}

/**
 * Whether `model`'s requests write their system prompt and tools head to a
 * prompt cache other sessions read: GPT-5.6+ on OpenAI's own endpoint, with
 * caching on. Callers starting several agents on one head let one request
 * write it while the others wait to read it.
 */
export function sharesPromptCacheHead(model: Model<Api>, cacheRetention?: CacheRetention): boolean {
	return (
		isOpenAIResponsesModel(model) &&
		model.compat.supportsPromptCacheBreakpoints === true &&
		resolveCacheRetention(cacheRetention) !== "none"
	);
}

/**
 * Public entry: retry benign empty completions before they reach the agent
 * loop. Transient stream failures are retried inside the attempt so stateful
 * Responses request metadata remains stable.
 */
export const streamOpenAIResponses: StreamFunction<"openai-responses"> = (model, context, options) => {
	const attemptContext: ResponsesAttemptContext = { mode: undefined, dropEncryptedReasoning: false };
	// A host given a tool-call grammar writes calls as text on Responses too.
	// Its request is defused and its reply healed here together, like the
	// chat-completions route: no caller gets one without the other.
	return withDefusedToolMarkup(model, context, wire => {
		const stream = withReplaySafeStreamRetry(
			model,
			wire,
			options,
			(attemptModel, attemptContextMessages, attemptOptions) =>
				streamOpenAIResponsesOnce(attemptModel, attemptContextMessages, attemptOptions, attemptContext),
			{ retryEmptyCompletion: () => attemptContext.mode === "sse" },
		);
		const grammar = replyCallGrammar(model, options?.textToolCalls);
		return grammar
			? wrapLeakedThinkingStream(stream, {
					toolCallPattern: grammar.pattern,
					callsRun: grammar.runs,
					textCallLacksIntent: options?.textCallLacksIntent,
					context: wire,
				})
			: stream;
	});
};

function isResponsesPromptCacheableContentBlock(block: unknown): block is ResponseInputContent {
	if (typeof block !== "object" || block === null || !("type" in block)) return false;
	return (
		block.type === "input_text" ||
		block.type === "input_image" ||
		block.type === "input_file" ||
		block.type === "input_audio"
	);
}

function isResponsesToolOutputBoundary(item: ResponseInput[number]) {
	return item.type === "function_call_output" || item.type === "custom_tool_call_output";
}

function responsesPromptCacheBoundary(item: ResponseInput[number]): OpenAIPromptCacheBoundary | undefined {
	const role = "role" in item ? item.role : undefined;
	if (role === "developer" || role === "system") return "instructions";
	if (role === "user") return "user";
	return isResponsesToolOutputBoundary(item) ? "output" : undefined;
}

function markedResponsesContent<T extends object>(
	content: string | T[],
	breakpoint: OpenAIPromptCacheBreakpoint = { mode: "explicit" },
): ResponseInputText[] | T[] | undefined {
	if (typeof content !== "string") {
		return withOpenAIPromptCacheBreakpoint(content, isResponsesPromptCacheableContentBlock, breakpoint);
	}
	return content ? [{ type: "input_text", text: content, prompt_cache_breakpoint: breakpoint }] : undefined;
}

/** A copy of `item` with its last cacheable block marked; undefined when nothing in it can carry a breakpoint. */
function withResponsesItemBreakpoint(
	item: ResponseInput[number],
	breakpoint?: OpenAIPromptCacheBreakpoint,
): ResponseInput[number] | undefined {
	// The SDK's two tool output types allow different input_file fields.
	if (item.type === "custom_tool_call_output") {
		const output = markedResponsesContent(item.output, breakpoint);
		return output && { ...item, output };
	}
	if (item.type === "function_call_output") {
		const output = markedResponsesContent(item.output, breakpoint);
		return output && { ...item, output };
	}
	if (!("role" in item) || item.role === "assistant" || !("content" in item)) return undefined;
	const content = markedResponsesContent(item.content, breakpoint);
	return content && { ...item, content };
}

/**
 * GPT-5.6+ prompt caching. Every request marks the cache head on the system
 * prompt item at `headItem` (see {@link systemPromptCacheAnchor}), so sessions,
 * subagents and forks on the same tools and static prompt read one cached head;
 * OpenAI's implicit breakpoint still closes the newest message. Long retention
 * gives only that head a 12h lifetime: conversation writes stay at 30m, half the
 * 12h write price. An explicit `promptCache` policy sets the request-wide mode and
 * lifetime; `breakpoint: "none"` places no markers at all.
 */
function applyOpenAIResponsesPromptCachePolicy(
	params: OpenAIResponsesSamplingParams,
	model: Model<"openai-responses">,
	options: OpenAIResponsesOptions | undefined,
	headItem: number,
): void {
	const cacheRetention = resolveCacheRetention(options?.cacheRetention);
	if (cacheRetention === "none") return;
	const promptCache = options?.promptCache;
	if (!model.compat.supportsPromptCacheBreakpoints) {
		if (promptCache?.mode === "explicit") {
			throw new AIError.ConfigurationError(
				`OpenAI explicit prompt caching is unsupported for ${model.provider}/${model.id}; enable compat.supportsPromptCacheBreakpoints only for a compatible endpoint.`,
			);
		}
		return;
	}

	if (promptCache) {
		params.prompt_cache_options = {
			mode: promptCache.mode,
			ttl: promptCache.ttl ?? model.compat.promptCacheBreakpointTtl,
		};
	}
	const input = params.input;
	if (promptCache?.breakpoint === "none" || !input) return;
	if (promptCache?.mode === "explicit")
		markOpenAIPromptCacheBoundaries(input, responsesPromptCacheBoundary, item => withResponsesItemBreakpoint(item));
	// After the boundaries, which may close on the same item: the head's lifetime wins.
	const head = input[headItem];
	const breakpoint: OpenAIPromptCacheBreakpoint =
		cacheRetention === "long" ? { mode: "explicit", ttl: "12h" } : { mode: "explicit" };
	const marked = head && withResponsesItemBreakpoint(head, breakpoint);
	if (marked) input[headItem] = marked;
}

export function buildParams(
	model: Model<"openai-responses">,
	context: Context,
	options: OpenAIResponsesOptions | undefined,
	providerSessionState: OpenAIResponsesProviderSessionState | undefined,
	strictToolsScope?: OpenAIStrictToolsScope,
	disableStrictToolsOverride = false,
	dropEncryptedReasoning = false,
	disableAdditionalTools = false,
): {
	params: OpenAIResponsesSamplingParams;
	trailingScaffoldingItems: number;
	strictToolsApplied: boolean;
	toolNamesByWire: ReadonlyMap<string, string> | undefined;
	responsesToolControls: ResponsesToolControls | undefined;
	/** What an append-only main request keeps from here on, as built; see {@link acceptedResponsesPrefix}. */
	prefixControls: ResponsesPrefixControls | undefined;
	/** An append-only request's leading developer items as built, before any payload hook. */
	systemPrompt: string[] | undefined;
} {
	const appendOnly = isAppendOnlyModel(model);
	const keptPrefix = keptResponsesPrefix(model, context, options);
	const { boundary, held } = keptPrefix;
	const sourceContext = withoutReplacedToolControls(context, boundary);
	// The session latch holds for every rebuild (stale-anchor recovery, compaction), not only the
	// request that tripped it.
	const additionalToolsLatched =
		strictToolsScope !== undefined &&
		providerSessionState?.additionalToolsRejected.has(additionalToolsScopeKey(strictToolsScope)) === true;
	const toolPlan = planResponsesRequestTools(
		sourceContext,
		sendsAdditionalTools(model) && !disableAdditionalTools && !additionalToolsLatched,
		options?.toolChoice,
		// `tool_choice` may only name a top-level tool. String-only hosts force by narrowing
		// top-level tools to the chosen one, so carried tools would stay callable next to it.
		planned =>
			!model.compat.supportsToolChoice ||
			(mapOpenAIResponsesToolChoiceForTools(options?.toolChoice, planned.tools ?? [], model) !== undefined &&
				(model.compat.supportsNamedToolChoice || planned.messages === sourceContext.messages)),
	);
	context = toolPlan.context;
	const disableStrictTools =
		disableStrictToolsOverride ||
		(held ? held.strict === false : isStrictToolsDisabledForScope(providerSessionState, strictToolsScope));
	const strictMode = !disableStrictTools && model.compat.supportsStrictMode !== false;
	// Function tools the request's `additional_tools` items declare, and whether any is strict.
	const additionalFunctionTools: Tool[] = [];
	let additionalStrict = false;
	// Carried items declaring `video_read`, re-converted once the input is known to hold video.
	const videoReadCarriers: { item: { tools: OpenAITool[] }; tools: Tool[] }[] = [];
	const policy = resolveOpenAICompatPolicy(model, {
		endpoint: "responses",
		reasoning: options?.reasoning,
		disableReasoning: options?.disableReasoning,
		toolChoice: options?.toolChoice,
		strictResponsesPairing: options?.strictResponsesPairing,
		includeEncryptedReasoning: options?.includeEncryptedReasoning,
		filterReasoningHistory: options?.filterReasoningHistory,
		omitReasoningEffort: options?.omitReasoningEffort,
	});
	const strictResponsesPairing = policy.tools.strictResponsesPairing;
	const shouldReplayNativeHistory = providerSessionState?.nativeHistoryReplayWarmed ?? true;
	// Filtering native reasoning must not be undone by reconstruction when the
	// target also rejects synthetic items (Muse on OpenRouter). Unfiltered targets
	// retain required text/placeholder replay, including DeepSeek's #10690 fallback.
	const canReconstructReasoningReplay =
		!policy.reasoning.filterReasoningHistory || policy.reasoning.allowsSyntheticReasoningContentForToolCalls;
	const toolNaming = responsesToolNaming(model);
	const leadsWithDeveloperItems = policy.messages.systemRole === "developer" || model.compat.uncachedInstructions;
	const messages = buildResponsesInput({
		model,
		context,
		strictResponsesPairing,
		supportsImageDetailOriginal: model.compat.supportsImageDetailOriginal,
		developerPromptChanges: appendOnly,
		nativeHistory: {
			replay: shouldReplayNativeHistory,
			filterReasoning: policy.reasoning.filterReasoningHistory,
			reasoningBoundary: boundary,
		},
		includeThinkingSignatures: shouldReplayNativeHistory && !policy.reasoning.filterReasoningHistory,
		requiresReasoningReplayForAllTurns:
			policy.reasoning.enabled &&
			policy.reasoning.requiresReasoningContentForAllAssistantTurns &&
			canReconstructReasoningReplay,
		requiresReasoningReplayForToolCalls:
			policy.reasoning.enabled &&
			policy.reasoning.requiresReasoningContentForToolCalls &&
			canReconstructReasoningReplay,
		repairOrphanOutputs: true,
		toolNaming,
		dropEncryptedReasoning,
		additionalToolsItem: tools => {
			const emitted: Tool[] = [];
			const converted = appendOnly
				? convertResponsesAdditionalTools(tools, model, emitted)
				: convertTools(tools, strictMode, model, undefined, emitted);
			emitted.forEach((tool, index) => {
				if (converted[index]?.type === "function") additionalFunctionTools.push(tool);
			});
			additionalStrict ||= converted.some(tool => (tool as { strict?: boolean }).strict === true);
			const item = { type: "additional_tools" as const, role: "developer" as const, tools: converted };
			if (tools.some(tool => tool.native?.type === "video_read")) videoReadCarriers.push({ item, tools });
			return item;
		},
	});
	// `video_read` is declared only when the input holds video, which is known once it is built:
	// a carried `video_read` must still reach the model then.
	if (videoReadCarriers.length > 0 && hasResponsesVideoItems(messages)) {
		for (const carrier of videoReadCarriers) {
			carrier.item.tools = appendOnly
				? convertResponsesAdditionalTools(carrier.tools, model, undefined, true)
				: convertTools(carrier.tools, strictMode, model, undefined, undefined, true);
		}
	}

	const systemPrompts = normalizeSystemPrompts(context.systemPrompt);
	let systemInstructions: string | undefined;
	// Top-level `instructions` cannot carry a breakpoint: only leading developer items get a cache head.
	let cacheHeadItem = -1;
	if (systemPrompts.length > 0) {
		if (leadsWithDeveloperItems) {
			// Use leading developer items for reasoning models that require them
			// and for hosts where top-level instructions would miss the cache.
			// Prepend after building the transcript. A native history snapshot can
			// replace previously built items, but must not replace these instructions.
			messages.unshift(
				...systemPrompts.map(systemPrompt => ({ role: "developer" as const, content: systemPrompt })),
			);
			cacheHeadItem = systemPromptCacheAnchor(systemPrompts);
		} else {
			// All other endpoints (including third-party /v1/responses proxies) use
			// the canonical top-level `instructions` field so that proxies that
			// reject `input[{role:"system"}]` work out of the box.
			systemInstructions = systemPrompts.join("\n\n");
		}
	}

	const cacheRetention = resolveCacheRetention(options?.cacheRetention);
	const promptCacheKey = getOpenAIRequestPromptCacheKey(model, options);
	const modelId = applyWireModelIdTransform(
		model.requestModelId ?? model.id,
		model.compat.wireModelIdMode,
		options?.openrouterVariant,
	);
	const params: OpenAIResponsesSamplingParams = {
		model: modelId,
		input: messages,
		instructions: systemInstructions,
		stream: true,
		prompt_cache_key: promptCacheKey,
		// GPT-5.6+ ignores the legacy retention field; its lifetime rides `prompt_cache_options.ttl`.
		prompt_cache_retention:
			promptCacheKey &&
			cacheRetention === "long" &&
			model.compat.supportsLongPromptCacheRetention &&
			!model.compat.supportsPromptCacheBreakpoints
				? "24h"
				: undefined,
		// Gateway routing: OpenRouter-only Responses wire field for sticky upstream
		// routing + observability grouping; no equivalent on direct OpenAI.
		session_id: model.compat.isOpenRouterHost ? getOpenRouterResponsesSessionId(options) : undefined,
		store: storesResponsesServerSide(model, options),
		stream_options: model.compat.supportsObfuscationOptOut ? { include_obfuscation: false } : undefined,
	};
	if (options?.include?.length) params.include = Array.from(new Set(options.include));
	maybeAddOpenRouterAnthropicCacheControl(params, model, cacheRetention);
	const outputToken = resolveOpenAIOutputTokenParam({
		field: "max_output_tokens",
		maxTokens: options?.maxTokens,
		maxTokensExplicit: options?.maxTokensExplicit ?? options?.maxTokens !== undefined,
		modelMaxTokens: model.maxTokens,
		omitMaxOutputTokens: model.omitMaxOutputTokens ?? false,
		isOpenRouterHost: model.compat.isOpenRouterHost,
		alwaysSendMaxTokens: model.compat.alwaysSendMaxTokens,
		providerOutputClamp: resolveOpenAIResponsesOutputClamp(model),
	});

	applyCommonResponsesSamplingParams(params, { ...options, maxTokens: outputToken?.value }, model);
	if (options?.textVerbosity && model.compat.officialEndpoint) {
		params.text = { ...params.text, verbosity: options.textVerbosity };
	}
	// TODO: openai responses has no top-level `stop`/`stop_sequences`; surface via reasoning.stop?
	// `StreamOptions.stopSequences` is intentionally dropped for this provider.
	// TODO: openai responses has no top-level `frequency_penalty` field as of the current SDK;
	// `StreamOptions.frequencyPenalty` is intentionally dropped for this provider.

	let strictToolsApplied = additionalStrict;
	let wireToolNames: ReadonlyMap<string, string> | undefined;
	if (context.tools) {
		const emittedTools: Tool[] = [];
		const tools = convertTools(
			context.tools,
			strictMode,
			model,
			undefined,
			emittedTools,
			hasResponsesVideoItems(messages),
		);
		params.tools = tools;
		strictToolsApplied ||= tools.some(t => (t as { strict?: boolean }).strict === true);
		if (toolNaming) {
			// Built from what was declared, so returned calls map back to their tool
			// and a quarantined tool cannot cause a false wire-name collision.
			wireToolNames = toolNamesByWire(
				[...emittedTools.filter((_, index) => tools[index]?.type === "function"), ...additionalFunctionTools],
				name => encodeResponsesToolName(name, toolNaming),
			);
		}
		if (options?.toolChoice) {
			// Map tool_choice against the tools that survived quarantine, not the
			// original list: a forced choice for a dropped tool — or "required" when
			// every tool was dropped — would otherwise send a tool_choice with no
			// matching tool, which the provider rejects just like the bad schema did (#2652).
			// Carried `additional_tools` items declare tools too: an empty top-level roster with
			// carried tools still needs the caller's constraint.
			const toolChoice = mapOpenAIResponsesToolChoiceForTools(options.toolChoice, emittedTools, model);
			if (
				toolChoice !== undefined &&
				(params.tools.length > 0 || messages.some(item => item.type === "additional_tools"))
			) {
				if (
					typeof toolChoice === "object" &&
					toolChoice.type === "function" &&
					!model.compat.supportsNamedToolChoice
				) {
					// String-only hosts cannot receive the named object. Restrict the
					// catalogue first so "required" still forces the requested tool.
					params.tools = params.tools.filter(tool => tool.type === "function" && tool.name === toolChoice.name);
					params.tool_choice = "required";
				} else {
					params.tool_choice = toolChoice;
				}
			}
		}
	}

	if (shouldDropAutoToolChoiceForReasoning(model, model.compat, params.tool_choice, options)) {
		delete params.tool_choice;
	}

	const reasoningPolicy = resolveOpenAICompatPolicy(model, {
		endpoint: "responses",
		reasoning: options?.reasoning,
		disableReasoning: options?.disableReasoning,
		toolChoice: params.tool_choice,
		strictResponsesPairing: options?.strictResponsesPairing,
		includeEncryptedReasoning: options?.includeEncryptedReasoning,
		filterReasoningHistory: options?.filterReasoningHistory,
		omitReasoningEffort: options?.omitReasoningEffort,
	});
	applyResponsesCompatPolicy(params, reasoningPolicy, {
		reasoningSummary: resolveReasoningSummaryOption(model, options),
		forceReasoningOff: options?.forceReasoningOff && !keptPrefix.main,
		mapEffort: effort => mapResponsesEffort(model, effort as NonNullable<OpenAIResponsesOptions["reasoning"]>),
	});
	// Catalog pro aliases (`gpt-5.6-*-pro`): merge AFTER the compat policy so the
	// mode survives every policy branch (disabled/omitted effort included) while
	// keeping whatever effort/summary the policy produced — mode and effort are
	// independent wire fields. A row that does not reason (its endpoint says so)
	// sends no mode.
	if (model.reasoningMode && model.reasoning && !options?.forceReasoningOff) {
		params.reasoning = { ...params.reasoning, mode: model.reasoningMode };
	}

	if (model.compat.isVercelGatewayHost) {
		applyVercelResponsesCacheControls(params, model.compat, cacheRetention);
	} else {
		applyOpenAIGatewayRouting(params, model.compat);
	}

	applyOpenAIExtraBody(params, options?.extraBody);
	let prefixControls: ResponsesPrefixControls | undefined;
	if (keptPrefix.main) {
		const requested = params.reasoning && "effort" in params.reasoning ? params.reasoning.effort : undefined;
		let effort: string | undefined = requested ?? undefined;
		if (options?.disableReasoning || options?.forceReasoningOff || requested === "none") {
			const lowest = getSupportedEfforts(model)[0];
			effort = lowest === undefined ? undefined : mapResponsesEffort(model, lowest);
			params.reasoning = effort !== undefined && isResponsesStableEffort(effort) ? { effort } : undefined;
		}
		const state = held?.effort
			? structuredClone(held.effort)
			: createOpenAIEffortControlState<string>(getOpenAIResponsesRoutingSessionId(options) ?? "");
		if (!keptPrefix.records) {
			// It keeps the earlier items in place and sends its own effort in `reasoning`, so the next
			// request that keeps the prefix places the change after this request's input.
			if (sendsConfigurationUpdates(model)) spliceOpenAIEffortTransitions(state, messages);
		} else {
			const nextEffort = effort ?? state.currentEffort;
			if (sendsConfigurationUpdates(model) && typeof nextEffort === "string" && nextEffort !== "none") {
				planStableOpenAIEffort(state, messages, nextEffort, minimizedResponsesEffort(model, options), true);
			}
			if (held) applyResponsesPrefixFields(params, held);
			prefixControls = {
				messageIndex: sourceContext.messages.length,
				reasoning: params.reasoning,
				textFormat: params.text?.format,
				effort: state,
				...(disableStrictTools && { strict: false as const }),
			};
		}
	} else if (held?.effort && sendsConfigurationUpdates(model)) {
		// A side request reads the main request's cached prefix: it replays that effort and its changes, and
		// its own change follows them.
		const state = structuredClone(held.effort);
		const effort = params.reasoning && "effort" in params.reasoning ? params.reasoning.effort : undefined;
		if (params.reasoning && typeof effort === "string" && isResponsesStableEffort(effort)) {
			const base = planStableOpenAIEffort<ResponseInput[number], string>(
				state,
				messages,
				effort,
				minimizedResponsesEffort(model, options),
				true,
			);
			if (isResponsesStableEffort(base)) params.reasoning = { ...params.reasoning, effort: base };
		} else {
			spliceOpenAIEffortTransitions(state, messages);
		}
	} else {
		applyResponsesStableEffort(model, params, messages, options, providerSessionState);
	}
	applyOpenAIResponsesPromptCachePolicy(params, model, options, cacheHeadItem);

	let trailingScaffoldingItems = 0;
	if (!keptPrefix.main && options?.forceReasoningOff && model.compat.requiresReasoningOffJuiceInstruction) {
		const effort = options.reasoning ?? "medium";
		const juice = getJuiceValue(effort);
		messages.push({
			role: "developer",
			content: [{ type: "input_text", text: `# Juice: ${juice} !important` }],
		});
		trailingScaffoldingItems = 1;
	}

	return {
		params,
		trailingScaffoldingItems,
		strictToolsApplied,
		toolNamesByWire: wireToolNames,
		responsesToolControls: toolPlan.record,
		prefixControls,
		// The leading developer items `messages` starts with: see the `systemPrompts` branch above.
		systemPrompt: appendOnly && leadsWithDeveloperItems ? systemPrompts : undefined,
	};
}

/** How a request to `model` treats the append-only prefix of its conversation. */
interface KeptResponsesPrefix {
	/** Set while the model may read only the reasoning of the chain since a prompt replacement. */
	boundary: ResponsesReasoningBoundary | undefined;
	/** The newest record of the conversation this request continues. */
	held: ResponsesPrefixControls | undefined;
	/** A main request: it carries effort changes in its input and never turns reasoning off. */
	main: boolean;
	/**
	 * The reply records what this request sent. Not for one that forces a named function on a host that takes no
	 * named choice: that narrows its catalogue to the function.
	 */
	records: boolean;
}

function keptResponsesPrefix(
	model: Model<"openai-responses">,
	context: Context,
	options: OpenAIResponsesOptions | undefined,
): KeptResponsesPrefix {
	if (!isAppendOnlyModel(model)) return { boundary: undefined, held: undefined, main: false, records: false };
	const boundary = options?.responsesReasoningBoundary;
	const main = options?.cursorRole === "main";
	let records = main;
	if (main && !model.compat.supportsNamedToolChoice) {
		const choice = mapOpenAIResponsesToolChoiceForTools(options?.toolChoice, context.tools ?? [], model);
		if (typeof choice === "object" && choice.type === "function") records = false;
	}
	for (let index = context.messages.length - 1; index >= 0; index--) {
		const message = context.messages[index]!;
		if (message.role !== "assistant" || message.responsesPrefixControls?.messageIndex !== index) continue;
		if (!isSameModelTurn(message, model)) continue;
		if (boundary && message.responsesReasoningEpoch !== boundary.epoch) continue;
		return { boundary, held: message.responsesPrefixControls, main, records };
	}
	return { boundary, held: undefined, main, records };
}

/** `context` without the tool declarations replies of another chain than `boundary`'s recorded. */
function withoutReplacedToolControls(context: Context, boundary: ResponsesReasoningBoundary | undefined): Context {
	if (!boundary) return context;
	return {
		...context,
		messages: context.messages.map(message =>
			message.role === "assistant" &&
			message.responsesToolControls &&
			message.responsesReasoningEpoch !== boundary.epoch
				? { ...message, responsesToolControls: undefined }
				: message,
		),
	};
}

function applyResponsesPrefixFields(params: OpenAIResponsesSamplingParams, prefix: ResponsesPrefixControls): void {
	params.reasoning = prefix.reasoning;
	if (params.text?.format !== prefix.textFormat) {
		params.text = { ...params.text, format: prefix.textFormat };
	}
}

/** The text of a developer item, in the short form {@link buildParams} sends or the explicit `message` form. */
function developerItemText(item: unknown): string | undefined {
	if (!isRecord(item) || item.role !== "developer" || (item.type !== undefined && item.type !== "message")) {
		return undefined;
	}
	if (typeof item.content === "string") return item.content;
	const [part, ...rest] = Array.isArray(item.content) ? item.content : [];
	return rest.length === 0 && isRecord(part) && part.type === "input_text" && typeof part.text === "string"
		? part.text
		: undefined;
}

/**
 * Where a full request's kept system prompt is, given the developer text of each input item: the run of developer
 * items that holds a kept block (found by its text in either form), with any edited blocks before it; with no kept
 * block left, the developer items at the front; with none there either, nowhere.
 */
function keptSystemPromptRun(
	texts: readonly (string | undefined)[],
	systemPrompt: readonly string[],
): { start: number; end: number } | undefined {
	const found = texts.findIndex(text => text !== undefined && systemPrompt.includes(text));
	let start = found >= 0 ? found : texts[0] !== undefined ? 0 : -1;
	if (start < 0) return undefined;
	while (start > 0 && texts[start - 1] !== undefined) start--;
	let end = start;
	while (end < texts.length && texts[end] !== undefined) end++;
	return { start, end };
}

/**
 * Send the kept system prompt as a full request's leading developer items, whatever the hook left: its run
 * ({@link keptSystemPromptRun}) is replaced in place, and the kept items go first only when there is none.
 */
function restoreSystemPrompt(params: OpenAIResponsesSamplingParams, systemPrompt: readonly string[]): void {
	const input = Array.isArray(params.input) ? params.input : [];
	const run = keptSystemPromptRun(input.map(developerItemText), systemPrompt);
	const kept = systemPrompt.map(content => ({ role: "developer" as const, content }));
	if (!run) {
		params.input = [...kept, ...input];
		return;
	}
	const { start, end } = run;
	const unchanged =
		end - start === systemPrompt.length &&
		systemPrompt.every((block, index) => {
			const item = input[start + index];
			return isRecord(item) && item.type === undefined && item.content === block;
		});
	if (!unchanged) params.input = [...input.slice(0, start), ...kept, ...input.slice(end)];
}

function hasRejectedKeptStrictTool(error: unknown, tools: OpenAITool[] | undefined): boolean {
	if (!tools?.length) return false;
	const message =
		error instanceof OpenAIHttpError
			? OpenAIHttpError.parseEnvelope(error.captured.bodyJson, error.captured.bodyText).detail
			: error instanceof OpenAIResponsesRequestRejection
				? error.message
				: undefined;
	const name = message?.match(
		/\b(?:invalid schema for function|invalid tool parameters schema for(?: function)?)\s+(['"`])([^'"`\r\n]+)\1/i,
	)?.[2];
	return (
		name !== undefined && tools.some(tool => tool.type === "function" && tool.strict === true && tool.name === name)
	);
}

/**
 * What an accepted main request keeps, as `sent` after any payload hook. Its leading developer items are the ones of
 * its kept run ({@link keptSystemPromptRun}); where a hook removed a built block or put the built blocks out of their
 * order it keeps nothing. A delta request sends no leading items, so those `held` already names stay.
 */
function acceptedResponsesPrefix(
	prefix: ResponsesPrefixControls,
	held: ResponsesPrefixControls | undefined,
	sent: OpenAIResponsesSamplingParams,
	built: readonly string[] | undefined,
	effortFallback: { fallback: OpenAIReasoningEffortFallback; rejectedEffort: string | undefined } | undefined,
): ResponsesPrefixControls | undefined {
	let leading = held?.leading;
	if (built && sent.previous_response_id == null) {
		const texts = Array.isArray(sent.input) ? sent.input.map(developerItemText) : [];
		const run = keptSystemPromptRun(texts, built);
		const sentLeading = run ? texts.slice(run.start, run.end).filter(text => text !== undefined) : [];
		if (sentLeading.length < built.length) return undefined;
		// An item the hook put before or between the blocks shifts them; only blocks out of their order count as moved.
		let last = -1;
		for (const block of built) {
			const at = sentLeading.indexOf(block, last + 1);
			if (at >= 0) last = at;
			else if (sentLeading.includes(block)) return undefined;
		}
		leading = Bun.deepEquals(sentLeading, built) ? undefined : sentLeading;
	}
	const reasoning = structuredClone(sent.reasoning);
	const effort = prefix.effort;
	if (!held && effort) {
		if (effortFallback) {
			const { fallback, rejectedEffort } = effortFallback;
			applyEffortFallbackToControlState(
				effort,
				rejectedEffort,
				typeof fallback === "string" && isResponsesStableEffort(fallback) ? fallback : null,
			);
		}
		const wireEffort = reasoning && "effort" in reasoning ? reasoning.effort : undefined;
		if (typeof wireEffort === "string") effort.baseEffort = effort.currentEffort = wireEffort;
	}
	return { ...prefix, reasoning, textFormat: structuredClone(sent.text?.format), ...(leading && { leading }) };
}

/**
 * Convert the tools of an `additional_tools` item for a prefix-bound model, for main requests and remote compaction
 * alike.
 */
export function convertResponsesAdditionalTools(
	tools: Tool[],
	model: Model<"openai-responses" | "azure-openai-responses" | "openai-codex-responses">,
	emittedTools?: Tool[],
	includeVideoRead?: boolean,
): OpenAITool[] {
	return convertTools(tools, false, model, undefined, emittedTools, includeVideoRead).map(tool => {
		if (tool.type !== "function") return tool;
		// The gateway only sanitizes schemas in the top-level tools field.
		const { strict: _strict, ...declaration } = tool;
		if (declaration.parameters) declaration.parameters = stripSchemaPatterns(declaration.parameters);
		return declaration as OpenAITool;
	});
}

/**
 * Keep the request-level effort byte-stable across a conversation and carry
 * later changes as `configuration_update` items (GPT-6 family, standard
 * reasoning mode). Requires a routing session id and provider session state to
 * remember the baseline; without them every request stands alone and sends its
 * own effort.
 */
function applyResponsesStableEffort(
	model: Model<"openai-responses">,
	params: OpenAIResponsesSamplingParams,
	input: ResponseInput,
	options: OpenAIResponsesOptions | undefined,
	providerSessionState: OpenAIResponsesProviderSessionState | undefined,
): void {
	if (!sendsConfigurationUpdates(model) || !providerSessionState) return;
	const reasoning = params.reasoning;
	if (!reasoning || !("effort" in reasoning)) return;
	const effort = reasoning.effort;
	if (effort === undefined || effort === null || effort === "none") return;
	const sessionId = getOpenAIResponsesRoutingSessionId(options);
	if (!sessionId) return;
	const fallbackBaseUrl = (model.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
	const rememberedFallback = getOpenAIReasoningEffortFallback(
		providerSessionState,
		createOpenAIReasoningEffortFallbackKey(
			"responses",
			fallbackBaseUrl,
			typeof params.model === "string" ? params.model : model.id,
		),
	);
	if (rememberedFallback === null) return;
	const state = resolveOpenAIEffortControlState(
		providerSessionState.effortControls,
		id => `${model.baseUrl ?? ""}\u0000${model.id}\u0000${id}`,
		sessionId,
		normalizeOpenAIPromptCacheKey(options?.parentSessionId),
		options?.forkEffortControls,
		options?.parentProviderSessionState
			? peekOpenAIResponsesProviderSessionState(model, options.parentProviderSessionState)?.effortControls
			: providerSessionState.effortControls,
	);
	params.reasoning = {
		...reasoning,
		effort: planStableOpenAIEffort(state, input, effort, minimizedResponsesEffort(model, options)),
	};
}

/** The model's lowest effort on the wire when the caller asked to minimize it (`minimizeEffort`). */
function minimizedResponsesEffort(
	model: Model<"openai-responses">,
	options: OpenAIResponsesOptions | undefined,
): ResponsesStableEffort | undefined {
	const lowest = options?.minimizeEffort ? minimumSupportedEffort(model) : undefined;
	if (lowest === undefined) return undefined;
	const wire = mapResponsesEffort(model, lowest);
	return isResponsesStableEffort(wire) ? wire : undefined;
}

/**
 * Whether this model should get the OpenAI custom-tool grammar variant
 * for `apply_patch`. The generated model catalog sets
 * `model.applyPatchToolType` for first-party GPT-5 Responses models; this
 * runtime path only consumes that metadata.
 * @internal Exported for tests.
 */
export function supportsFreeformApplyPatch(
	model: Model<"openai-responses" | "azure-openai-responses" | "openai-codex-responses">,
): boolean {
	return model.applyPatchToolType === "freeform";
}

/**
 * Tool-name rule for the model's host (`compat.toolNamePrefix` plus the catalog
 * name-length limit), or undefined when the host takes names unchanged.
 */
function responsesToolNaming(
	model: Model<"openai-responses" | "azure-openai-responses" | "openai-codex-responses">,
): ResponsesToolNaming | undefined {
	const prefix = model.compat.toolNamePrefix;
	if (!prefix) return undefined;
	const maxLength = resolveCatalogPolicy(model).toolCallNameMaxLength;
	return { prefix, maxLength: typeof maxLength === "number" ? maxLength : undefined };
}

/**
 * The `tool_choice` a Responses request to `model` sends for `choice` with `tools` offered, as the provider maps it:
 * undefined where the host takes no `tool_choice` or the chosen tool is not offered, and `auto` for a forced choice the
 * host takes none of.
 */
export function mapOpenAIResponsesToolChoiceForTools(
	choice: ToolChoice | undefined,
	tools: Tool[],
	model: Model<"openai-responses">,
): OpenAIResponsesToolChoice {
	if (!model.compat.supportsToolChoice) return undefined;
	const naming = responsesToolNaming(model);
	if (isForcedToolChoice(choice) && !model.compat.supportsForcedToolChoice) {
		return "auto";
	}
	if (typeof choice !== "string" && choice?.type === "computer") {
		const computer = tools.find(tool => tool.native?.type === "computer");
		if (!computer) return undefined;
		return model.supportsComputerUse === true
			? { type: "computer" }
			: { type: "function", name: encodeResponsesToolName(computer.name, naming) };
	}
	const mapped = mapToOpenAIResponsesToolChoice(choice);
	if (!mapped || typeof mapped === "string" || mapped.type !== "function") {
		return mapped;
	}

	const directTool = tools.find(tool => tool.name === mapped.name);
	const customTool = supportsFreeformApplyPatch(model)
		? tools.find(tool => tool.customFormat && (tool.name === mapped.name || tool.customWireName === mapped.name))
		: undefined;
	const offeredTool = customTool ?? directTool;
	if (offeredTool?.native?.type === "computer") {
		return model.supportsComputerUse === true
			? { type: "computer" }
			: { type: "function", name: encodeResponsesToolName(offeredTool.name, naming) };
	}
	if (!offeredTool) {
		return undefined;
	}
	return customTool
		? { type: "custom", name: customTool.customWireName ?? customTool.name }
		: { ...mapped, name: encodeResponsesToolName(mapped.name, naming) };
}

/**
 * @internal Exported for tests. `strictMode: false` sends no tool as strict (the request's strict-tools fallback);
 * otherwise each function tool's flag and schema are {@link openAIFunctionTools}'s for the Responses API.
 */
export function convertTools(
	tools: Tool[],
	strictMode: boolean,
	model: Model<"openai-responses" | "azure-openai-responses" | "openai-codex-responses">,
	onQuarantine: (toolName: string, schemaPath: string) => void = (toolName, schemaPath) =>
		logger.warn(
			`Tool "${toolName}" omitted from the openai-responses request: its parameter schema is invalid for this provider at ${schemaPath} (an enum/const value cannot match its declared type). Other tools are unaffected.`,
		),
	/** Filled with the source tool of each returned entry, index-aligned with the result. */
	emittedTools?: Tool[],
	includeVideoRead = false,
): OpenAITool[] {
	const rejectRootObjectUnion = model.compat.rejectRootObjectUnion;
	const toolNaming = responsesToolNaming(model);
	// Models without native computer support get the computer tool as a plain function tool (name, description,
	// schema), so function-calling models can still drive the desktop.
	const request: OpenAIToolsRequest = {
		api: "openai-responses",
		compat: model.compat,
		freeformApplyPatch: supportsFreeformApplyPatch(model),
		computerUse: model.supportsComputerUse === true,
		disableStrictTools: !strictMode,
	};
	const declared = openAIFunctionTools(request, tools);
	const out: OpenAITool[] = [];
	let emittedVideoRead = false;
	for (let index = 0; index < tools.length; index++) {
		const tool = tools[index]!;
		if (tool.native?.type === "video_read") {
			if (model.compat.supportsVideoRead === true && includeVideoRead && !emittedVideoRead) {
				emittedVideoRead = true;
				emittedTools?.push(tool);
				out.push({ type: "video_read", execution: tool.native.execution });
			}
			continue;
		}
		switch (nonFunctionTool(request, tool)) {
			case "computer":
				emittedTools?.push(tool);
				out.push({ type: "computer" });
				continue;
			case "custom": {
				emittedTools?.push(tool);
				const customFormat = tool.customFormat!;
				out.push({
					type: "custom",
					// Tool advertises its wire-level name (e.g. `apply_patch`) — the
					// agent-loop dispatcher will match incoming calls by either the
					// internal `name` or `customWireName`.
					name: tool.customWireName ?? tool.name,
					description: tool.description || "",
					format: {
						type: "grammar",
						syntax: customFormat.syntax,
						definition: wireGrammarDefinition(customFormat),
					},
				} as unknown as OpenAITool);
				continue;
			}
		}
		const { strict, parameters } = declared[index]!;
		// Quarantine a tool whose emitted schema carries a provider-rejecting
		// enum/const-vs-type contradiction: dropping just that tool keeps the rest
		// of the request valid instead of letting one bad MCP schema 400 the whole
		// turn (#2652). Other tools and built-ins are unaffected. Leftover
		// object-root unions are rejected only when declared by compatibility policy.
		const violation = findStrictToolSchemaViolation(parameters, "#", { rejectRootObjectUnion });
		if (violation) {
			onQuarantine(tool.name, violation);
			continue;
		}
		emittedTools?.push(tool);
		out.push({
			type: "function",
			name: encodeResponsesToolName(tool.name, toolNaming),
			description: tool.description || "",
			parameters,
			// `openAIFunctionTools` decides between `strict: false` and no flag, which some backends read differently.
			...(strict === undefined ? {} : { strict }),
		} as OpenAITool);
	}
	return out;
}

export interface OpenAIResponsesCompactionStreamOptions {
	endpoint: string;
	headers: Record<string, string>;
	sessionId: string | undefined;
	providerSessionState: Map<string, ProviderSessionState> | undefined;
	preferWebsockets: boolean | undefined;
	signal: AbortSignal | undefined;
	callerSignal: AbortSignal | undefined;
	timeoutMs: number | undefined;
	/** Awaited before the handshake and before the request frame; see {@link StreamOptions.beforeDispatch}. */
	beforeDispatch: DispatchHold | undefined;
}

/**
 * Read the frozen cache-defining root recorded by the last live main turn on this
 * `openai-responses` scope so forked V2 compaction extends the exact same root.
 */
export function getOpenAIResponsesLivePrefix(
	model: Model<"openai-responses">,
	endpoint: string,
	sessionId: string | undefined,
	providerSessionState: Map<string, ProviderSessionState> | undefined,
): Readonly<Record<string, unknown>> | undefined {
	const routingSessionId = getOpenAIResponsesRoutingSessionId({ sessionId });
	if (!routingSessionId || !providerSessionState) return undefined;
	const state = peekOpenAIResponsesProviderSessionState(model, providerSessionState);
	if (!state) return undefined;
	const scope = { url: new URL(endpoint).href, modelId: model.id, sessionId: routingSessionId };
	return state.transports?.getLiveRoot(scope);
}

/**
 * Open an isolated ephemeral WebSocket stream for `openai-responses` V2 compaction.
 * Returns `undefined` when WebSocket is disabled, sticky SSE-only, or fails pre-send
 * so the caller falls back to HTTP POST. Post-send transport failures mark the scope
 * SSE-only and reject without hidden HTTP replay.
 */
export async function openOpenAIResponsesCompactionEventStream(
	model: Model<"openai-responses">,
	body: Record<string, unknown>,
	options: OpenAIResponsesCompactionStreamOptions,
): Promise<AsyncGenerator<Record<string, unknown>> | undefined> {
	if (model.provider === "stencil" || !resolveResponsesWebSocketPreference(model, options.preferWebsockets)) {
		return undefined;
	}
	const providerSessionState = getOpenAIResponsesProviderSessionState(model, options.providerSessionState);
	const endpointUrl = new URL(options.endpoint);
	const scope = {
		url: endpointUrl.href,
		modelId: model.id,
		sessionId: providerSessionState ? normalizeOpenAIPromptCacheKey(options.sessionId) : undefined,
	};
	let transportSessions = providerSessionState?.transports;
	if (transportSessions?.isSseOnly(scope) || transportSessions?.getActiveTransport(scope) === "sse") {
		return undefined;
	}

	transportSessions ??= new OpenAIResponsesTransportSessions();
	if (providerSessionState) providerSessionState.transports = transportSessions;
	const wsHeaders: Record<string, string> = {};
	for (const [key, value] of Object.entries(options.headers)) {
		if (key.toLowerCase() !== "content-type") wsHeaders[key] = value;
	}
	const lease = transportSessions.acquire({
		scope,
		headers: wsHeaders,
		proxy: getProxyForUrl(model.provider, endpointUrl),
		connectTimeoutMs: Math.min(30_000, options.timeoutMs ?? 30_000),
		role: "fork",
	});
	try {
		const connection = lease.session.connection;
		await dispatchWhenOpen(connection.isOpen() ? undefined : options.beforeDispatch, options.signal, () =>
			connection.connect(options.signal),
		);
	} catch (error) {
		const upgrade = error instanceof ResponsesWebSocketTransportError ? error : undefined;
		try {
			if (!isPreSendTransportFallback(error, options.signal)) {
				if (upgrade?.status !== undefined && !options.signal?.aborted) {
					throw new AIError.ProviderHttpError(upgrade.message, upgrade.status, {
						headers: upgrade.headers,
						cause: upgrade,
					});
				}
				throw error;
			}
			if (upgrade?.status !== undefined) lease.markSseOnly();
			else lease.recordConnectFailure();
			return undefined;
		} finally {
			lease.release();
		}
	}

	const streamSignal = options.signal ?? new AbortController().signal;
	return (async function* (): AsyncGenerator<Record<string, unknown>> {
		try {
			assertModelCallAllowed(model);
			for await (const event of lease.session.events(body as unknown as ResponseCreateParamsStreaming, {
				signal: streamSignal,
				hold: options.beforeDispatch,
				model,
				chain: false,
				supportsImageDetailOriginal: model.compat.supportsImageDetailOriginal,
			})) {
				yield event as unknown as Record<string, unknown>;
			}
		} catch (error) {
			if (isPostSendTransportFailure(error) && !options.signal?.aborted) {
				lease.markSseOnly();
			} else if (options.signal?.aborted && !options.callerSignal?.aborted) {
				lease.markSseOnly();
				throw new ResponsesWebSocketTransportError(
					"timeout",
					"stream",
					"OpenAI responses WebSocket compaction timed out after send",
				);
			}
			throw error;
		} finally {
			lease.release();
		}
	})();
}
