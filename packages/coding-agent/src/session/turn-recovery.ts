import {
	type Agent,
	AgentBusyError,
	type AgentContinueOptions,
	type AgentMessage,
	isExcludedFromContext,
	type AgentRouteStop,
	isSyntheticToolResultMessage,
	lastContextIndex,
	type ThinkingLevel,
} from "@oh-my-pi/pi-agent-core";
import type {
	AssistantMessage,
	AssistantRetryRecovery,
	AssistantRetryRecoveryKind,
	CodexCompactionContext,
	Effort,
	Message,
	Model,
	ModelUsageHealth,
	TextContent,
	ToolChoice,
	AnthropicFallbackCreditHandle,
} from "@oh-my-pi/pi-ai";
import {
	calculateCreditBalanceBackoffMs,
	calculateRateLimitBackoffMs,
	isBillingCapUsageLimit,
	parseRateLimitReason,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import {
	isEmptyErrorTurn,
	shouldDropTruncatedThinkingOnlyAssistant,
} from "@oh-my-pi/pi-ai/providers/transform-messages";
import { extractProviderRetryHint } from "@oh-my-pi/pi-ai/utils/retry-after";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { fallbackCreditTargets } from "@oh-my-pi/pi-catalog/compat/fallback-credit";
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { canCacheTurnEndSideTurn } from "@oh-my-pi/pi-catalog/compat/side-turn-cache";
import { isFireworksFastModelId, toFireworksBaseModelId } from "@oh-my-pi/pi-catalog/fireworks-model-id";
import { getModelPricingStatus, routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import { productIdentityKeys } from "@oh-my-pi/pi-catalog/identity";
import {
	getSupportedEfforts,
	mapEffortToAnthropicAdaptiveEffort,
	minimumSupportedEffort,
} from "@oh-my-pi/pi-catalog/model-thinking";
import { notifyTerminal } from "@oh-my-pi/pi-tui/driver/session";
import {
	isRecord,
	isUnexpectedSocketCloseMessage,
	logger,
	prompt,
	sleepLong,
	sleepUntil,
	untilAborted,
} from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../config/auxiliary-model-policy";
import { isApiKeyCommandFailureMessage } from "../config/api-key-resolver";
import type { ModelRegistry } from "../config/model-registry";
import {
	disabledProviderIds,
	enabledProviderModels,
	formatModelStringWithRouting,
	normalizeModelPatternList,
	resolveConfiguredModelPatterns,
	resolveExplicitModelRole,
	resolveModelOverride,
	resolveSpawnModelIdentity,
} from "../config/model-resolver";
import { formatModelRoleAlias } from "../config/model-roles";

import type { Settings } from "../config/settings";
import type { ExtensionFormDialogResult, ExtensionUIContext } from "../extensibility/extensions";
import type { ContextUsage } from "../extensibility/extensions/types";
import type { RetryErrorUpdate } from "../extensibility/shared-events";
import { cfgAskNotify } from "../modes/settings";
import { cfgSpeechEnabled } from "../tts/settings";
import { vocalizer } from "../tts/vocalizer";
import { cardQuestion, fieldQuestions } from "../tools/html-form/data";
import { isEvalStateContext } from "../eval/state";
import emptyStopRetryTemplate from "../prompts/system/empty-stop-retry.md" with { type: "text" };
import malformedFunctionCallRetryTemplate from "../prompts/system/malformed-function-call-retry.md" with { type: "text" };
import schemaEnforcementRetryTemplate from "../prompts/system/schema-enforcement-retry.md" with { type: "text" };
import preciseModeContinueTemplate from "../prompts/system/precise-mode-continue.md" with { type: "text" };
import rateLimitContinueTemplate from "../prompts/system/rate-limit-continue.md" with { type: "text" };
import streamStallContinueTemplate from "../prompts/system/stream-stall-continue.md" with { type: "text" };
import unexpectedStopRetryTemplate from "../prompts/system/unexpected-stop-retry.md" with { type: "text" };
import modelFallbackNoticeTemplate from "../prompts/system/model-fallback-notice.md" with { type: "text" };
import { previewLine } from "../utils/render-utils";
import { formatModelSelectorValue } from "../config/model-selector";
import { escapeHarnessTags } from "./harness-tags";
import { CLASSIFIER_REFUSAL_SAME_MODEL_RETRIES } from "./refusal-retries";
import { AUTO_THINKING } from "../thinking/levels";
import { type ConfiguredThinkingLevel } from "../utils/render-utils";
import type { EditModeSetting } from "../edit/settings";
import type { AgentSessionEvent } from "./agent-session-events";
import type { ResetRecoveryResult } from "./codex-auto-reset";
import { copyCompactionSummaryEntry } from "./compaction-summary-entry";
import { createTurnAbortRecord } from "./exit-diagnostics";
import type {
	EphemeralTurnOptions,
	EphemeralTurnResult,
	UsageFallbackConfirmation,
	UsageFallbackConfirmer,
} from "./agent-session-types";
import { isModelCooldownHold } from "./model-cooldown-guard";
import {
	type CappedRoute,
	type CoolingRoute,
	ModelCooldownError,
	type ModelRouter,
	noRouteStop,
	type RouteAnswer,
	type RouteCandidate,
	type RouteFailure,
	type RouteRequest,
} from "./model-router";
import { demotedReasoningRefusals } from "./provider-refusal";
import { RefusalWalk } from "@oh-my-pi/pi-ai/refusal-walk";
import {
	getLeftOutTurns,
	kReplyLeftOut,
	type LeftOutTurnsCarrier,
	type ReplyLeftOutCarrier,
	setLeftOutTurns,
} from "@oh-my-pi/pi-ai/utils/block-symbols";
import {
	COMPOSER_PREDICTION_MAX_TOKENS,
	composerPredictionCapFits,
	parseComposerPrediction,
	renderComposerPredictionPrompt,
} from "./composer-prediction";
import { COMPLETION_TEXT_MAX_CHARS, completionRecord } from "./model-usage-journal";
import {
	classifyPreciseStop,
	extractPreciseTurnFacts,
	PRECISE_MAX_CORRECTIONS,
	type PreciseStopVerdict,
} from "./precise-stop-classifier";
import {
	assistantTurnProducedOutput,
	type CustomMessage,
	isEmptyAssistantStop,
	isUserAuthoredMessage,
	MODEL_FALLBACK_NOTICE_TYPE,
	operatorTitleText,
	RETRY_REPLACED_TURN_ENTRY_TYPE,
	withoutLeftOutTurns,
} from "./messages";
import {
	calculateFullJitterRetryDelayMs,
	calculateRetryBackoffDelayMs,
	findRetryFallbackCandidates,
	formatRetryFallbackBaseSelector,
	formatRetryFallbackSelector,
	getRetryFallbackChains,
	type ModelCandidates,
	parseRetryFallbackSelector,
	type RetryFallbackChains,
	type RetryFallbackResolutionContext,
	type RetryFallbackSelector,
	resolveRetryFallbackChainKey,
	retryFallbackAdmits,
	type ServingModel,
	type PreferredModel,
	selectorChainContinuation,
	validateRetryFallbackChains,
} from "./retry-fallback-chains";
import { settleRequestCapture } from "./provider-request-capture";
import {
	describeFallbackCause,
	describeUsageFallback,
	earliestUsageReset,
	failedTurnFallbackCause,
	type RetryFallbackCause,
} from "./retry-fallback-reason";
import { CONTINUE_REMINDER_MESSAGE_TYPE } from "./session-context";
import {
	type CustomMessageEntry,
	EPHEMERAL_MODEL_CHANGE_ROLE,
	type ModelFallbackOf,
	SELECTOR_FALLBACK_SERVED_ENTRY_TYPE,
	type SessionEntry,
} from "./session-entries";
import type { SessionManager } from "./session-manager";
import { isUserQueuedMessage } from "./queued-messages";
import {
	type LastMessage,
	storedLastMessage,
	sameMessageContent,
	sessionMessagePersistenceKey,
} from "./turn-persistence";
import { journalJudgmentUsage, judgeGateOpen } from "../judgment";
import { classifyUnexpectedStop, isUnexpectedStopCandidate } from "./unexpected-stop-classifier";
import { UsageResetWait } from "./usage-reset-wait";
import {
	classifyYieldToAsk,
	extractYieldAskForm,
	extractYieldToAskTurn,
	formatYieldAskAnswer,
	YIELD_TO_ASK_EXTRACT_TIMEOUT_MS,
	YIELD_TO_ASK_JUDGE_TIMEOUT_MS,
	YIELD_TO_ASK_MAX_PER_TURN,
} from "./yield-to-ask";

import {
	cfgFeaturesUnexpectedStopDetection,
	cfgFeaturesYieldToAsk,
	cfgRetry,
	cfgRetryEnabled,
	cfgRetryFallbackChains,
	cfgRetryFallbackNotice,
	cfgRetryModelFallback,
	cfgRetryUsageAwareFallback,
	cfgRetryUsageReserveConfirmTimeout,
	cfgRetryUsageReservePct,
	cfgRetryUsageReservePolicy,
} from "./settings";

/** The answer without content to the last of omp's tries, and what omp says of it. */
export interface AbandonedAnswer {
	message: AssistantMessage;
	error: string;
}

/** A failed turn that `retry.rateLimitMaxTotalDelayMs` ended, and the time (epoch ms) its provider named for a new try. */
export interface RateLimitEnd {
	message: AssistantMessage;
	retryAtMs: number;
}

const MODEL_FALLBACK_REASON_MAX_CHARS = 400;

const UNEXPECTED_STOP_MAX_RETRIES = 3;
// Gateway-routed judges can take ~12s (observed: bifrost judge YES at 12.2s
// while the client aborted at 4s, dropping the verdict and skipping the nudge).
// Matches the 15s judgment-adjacent budgets (auth-gateway strict probe,
// auto-graph pick) so a slow-but-healthy verdict still lands.
const UNEXPECTED_STOP_TIMEOUT_MS = 15_000;
const EMPTY_STOP_MAX_RETRIES = 3;
const MALFORMED_FUNCTION_CALL_MAX_RETRIES = 3;
/** Every attempt is a full billed generation, and a schema the model keeps missing rarely starts matching. */
const SCHEMA_ENFORCEMENT_MAX_RETRIES = 3;
const STREAM_STALL_CONTINUE_MAX_RETRIES = 3;
const KEY_COMMAND_MAX_RETRIES = 3;
const GENERIC_ABORT_MAX_RETRIES = 2;
/** Retry attempts a statusless wire failure keeps on the same model before the fallback chain is consulted. */
const CONNECTION_FAILURE_CHAIN_HOLD_ATTEMPTS = 2;
/** Marker a provider's formatted failure event leaves on the persisted message, e.g. `(code=model_error)`. */
const PROVIDER_FAILURE_EVENT_CODE_RE = /\(code=[^)]+\)/;
const SIBLING_UNBLOCK_BUFFER_MS = 1_000;
/** Bounds best-effort usage-limit bookkeeping so a stalled report or sibling probe cannot hold the terminal agent_end event. */
const USAGE_LIMIT_BOOKKEEPING_TIMEOUT_MS = 3_000;
const NON_WHITESPACE_RE = /\S/;
const USAGE_PREFLIGHT_BLOCKED_PREFIX = "Usage preflight blocked:";
/** A saga's `finalError` when its wait was cancelled, and the reason on the record a user stop ends its turn with. */
export const RETRY_CANCELLED = "Retry cancelled";
const STREAM_STALL_ERROR_RE = /stream stall/i;
const HTTP2_STREAM_RESET_ERROR_RE =
	/stream closed with error code\s+nghttp2_(?:internal_error|refused_stream)|nghttp2_(?:internal_error|refused_stream)|HTTP2(?:StreamReset|RefusedStream)/i;
// Gateway/provider closes a stream mid-generation without its terminal chunk
// (openai-completions "finish_reason", openai/azure responses "terminal
// response event", Codex "terminal completion event", Cursor "turnEnded" —
// an HTTP/2 reset can settle as the stream end rather than the RST error).
// Same transport-failure class as the stall/reset entries: retriable, and
// eligible for preserved-turn continuation on resolved tool turns.
const PREMATURE_STREAM_CLOSE_ERROR_RE =
	/(?:stream closed before a (?:finish_reason|terminal response event)|Codex stream ended before terminal completion event|Cursor stream ended before turnEnded)/i;
// A gateway's in-band error frame standing in for a cut upstream stream
// (`code=upstream_stream_truncated`, as Codex and Anthropic diagnostics render
// it): the transport, not the model, ended the turn.
const GATEWAY_STREAM_TRUNCATION_ERROR_RE = /\bcode=upstream_stream_truncated\b/;

/**
 * Bare abort sentinels with no provider reason: our own `"Request was aborted"`
 * plus Node/Bun `AbortError`s (`"The operation was aborted"`) surfaced by
 * transports when an internal (non-caller) abort fires.
 */
const GENERIC_ABORT_MESSAGES: Record<string, true> = {
	"Request was aborted": true,
	"Request was aborted.": true,
	"The operation was aborted": true,
	"The operation was aborted.": true,
};

/**
 * The cause a route change records when no request of the session failed: the router passed over the routes
 * before (`passedOver`, the router's reason): a provider without a credential (`missing-credential`), a spent
 * usage or one at its reserve (`usage-preflight`: usage health moved the request before it was sent), a model
 * with no effort at or under the session's effort cap (`effort-cap`), or a cooling route.
 */
function passedOverCause(passedOver: string): RetryFallbackCause {
	return {
		trigger: passedOver.startsWith("no credential for ")
			? "missing-credential"
			: passedOver.startsWith("usage ")
				? "usage-preflight"
				: passedOver.startsWith("effort cap ")
					? "effort-cap"
					: "request-error",
		reason: passedOver,
	};
}

/**
 * The reason `retry_fallback_applied` names for a move from `from` to `to` after `failure`. A Fireworks Fast model's
 * move to its Standard model says the tier changes: rejected by the Fast tier, or the loop's own stop.
 */
function fallbackReason(from: Model, to: Model, failure: RetryFallbackCause): string | undefined {
	const standardTier =
		from.provider === "fireworks" &&
		to.provider === "fireworks" &&
		isFireworksFastModelId(from.id) &&
		to.id === toFireworksBaseModelId(from.id);
	if (standardTier && failure.trigger === "agent-loop") {
		return `${describeFallbackCause(failure)?.replace(/\.?$/, ".")} Retrying on the Standard tier.`;
	}
	if (standardTier && failure.trigger === "request-error") {
		return "Request rejected by the Fast tier. Retrying on the Standard tier.";
	}
	return describeFallbackCause(failure);
}

/** How a retry saga ends when its retry failed before any request: `localError`, then the retried turn's own error. */
function retryContinuationFailedLocally(localError: string, retriedTurn: AssistantMessage): string {
	return `Retry continuation failed locally: ${localError}. Original error: ${retriedTurn.errorMessage ?? "Unknown error"}`;
}

function hasNonWhitespace(value: string): boolean {
	return NON_WHITESPACE_RE.test(value);
}

/** Whether `message` streamed text and nothing a continuation could not pick up from (tool calls, images, server tools). */
function isTextOnlyTurn(message: AssistantMessage): boolean {
	let hasText = false;
	for (const block of message.content) {
		if (block.type === "toolCall" || block.type === "image" || block.type === "anthropicServerTool") return false;
		if (block.type === "text" && hasNonWhitespace(block.text)) hasText = true;
	}
	return hasText;
}

/**
 * End of the conversation in `messages`, before trailing context-only messages:
 * eval runtime snapshots (appended at startup and on display-context rebuilds),
 * deliveries folded in without a turn — e.g. an `async-result` landing while a
 * user interrupt suppresses auto-resume, or a `triggerTurn: false` note — custom
 * rows a run took as its input (`startedTurn`) that no answer followed, and rows
 * kept out of context (`!!` runs, excluded extension rows). They trail a failed
 * turn without ending it. A user-authored custom prompt that reaches the model is
 * conversation.
 */
function conversationEnd(messages: readonly AgentMessage[]): number {
	let end = messages.length;
	while (end > 0) {
		const message = messages[end - 1];
		if (!isExcludedFromContext(message) && (message.role !== "custom" || isUserAuthoredMessage(message))) break;
		end--;
	}
	return end;
}

/** Whether the conversation ends on a continuation reminder, ignoring trailing context-only custom messages. */
function endsOnContinueReminder(messages: readonly AgentMessage[]): boolean {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role !== "custom" || isUserAuthoredMessage(message)) return false;
		if (message.customType === CONTINUE_REMINDER_MESSAGE_TYPE) return true;
	}
	return false;
}
/**
 * Expands carried `kLeftOutTurns` inline in conversation order so restored `retry` and `prepareResume` evaluate
 * the exact same tail and `unansweredPrompt` boundary as live; returns `undefined` when no message carries left-out turns.
 */
function expandCarriedTurnsForResume(messages: readonly AgentMessage[]): AgentMessage[] | undefined {
	if (!messages.some(message => (getLeftOutTurns(message)?.length ?? 0) > 0)) return undefined;
	const expanded: AgentMessage[] = [];
	for (const message of messages) {
		expanded.push(message);
		const carried = getLeftOutTurns(message);
		if (carried?.length) expanded.push(...carried);
	}
	return expanded;
}

/**
 * The index in `messages` of the message at `target` once the turns they carry are expanded in place
 * ({@link expandCarriedTurnsForResume}); undefined when `target` is one of the carried turns.
 */
function activeIndexOfExpanded(messages: readonly AgentMessage[], target: number): number | undefined {
	let position = 0;
	for (let index = 0; index < messages.length; index++) {
		if (position === target) return index;
		position += 1 + (getLeftOutTurns(messages[index])?.length ?? 0);
		if (position > target) return undefined;
	}
	return undefined;
}

/** `auto_retry_end.kind` for a failed retry: the error's `AIError` label, absent when the message carries no error id. */
function retryFailureKind(errorId: number | undefined): string | undefined {
	return errorId ? AIError.stringify(errorId) : undefined;
}

/**
 * `auto_retry_end.resetAtMs`: the latest reset the provider stated for the
 * failing credential (error-text hint, complete usage-report window, or an
 * earlier provider-timed block), never the wait recovery computed, which also
 * folds in sibling blocks, merged heuristic blocks and our own backoff. A value
 * outside the `Date` range (an absurd provider hint) is dropped; that bound
 * also keeps it a safe integer and within int64.
 */
function providerStatedResetAtMs(
	parsedRetryAtMs: number | undefined,
	outcome: UsageLimitOutcome | undefined,
): number | undefined {
	const deadlines = [
		parsedRetryAtMs,
		outcome?.reportResetAtMs,
		outcome?.priorBlockedUntilTimed ? outcome.priorBlockedUntilMs : undefined,
	].filter((deadlineMs): deadlineMs is number => deadlineMs !== undefined);
	if (deadlines.length === 0) return undefined;
	const resetAtMs = Math.ceil(Math.max(...deadlines));
	return Number.isNaN(new Date(resetAtMs).getTime()) ? undefined : resetAtMs;
}

function syntheticToolResultTailStart(messages: readonly AgentMessage[]): number {
	let index = conversationEnd(messages);
	while (index > 0 && isSyntheticToolResultMessage(messages[index - 1])) {
		index--;
	}
	return index;
}

/**
 * Index of the assistant turn ending at `tail` (a context index), looking back
 * over the synthetic results the loop paired with its unrun tool calls. A real
 * result means a call ran, so a mixed tail never resolves to the turn.
 */
function failedTurnStart(messages: readonly AgentMessage[], tail: number): number {
	let index = tail;
	while (index > 0 && isSyntheticToolResultMessage(messages[index])) index--;
	const assistant = messages[index];
	if (index === tail || assistant?.role !== "assistant") return index;
	const callIds = new Set(assistant.content.flatMap(block => (block.type === "toolCall" ? [block.id] : [])));
	for (let i = index + 1; i <= tail; i++) {
		const result = messages[i];
		if (result.role !== "toolResult" || !callIds.has(result.toolCallId)) return tail;
	}
	return index;
}

function retryableAssistantTurnEnd(messages: readonly AgentMessage[]): number | undefined {
	const turnEnd = syntheticToolResultTailStart(messages);
	const message = messages[turnEnd - 1];
	if (message?.role !== "assistant") return undefined;
	if (message.stopReason !== "error" && message.stopReason !== "aborted") return undefined;
	return turnEnd;
}
/** An assistant turn cut off before any text or tool call; no provider replays it. */
function isCutOffAssistant(message: AgentMessage): boolean {
	return message.role === "assistant" && shouldDropTruncatedThinkingOnlyAssistant(message);
}

/**
 * The last prompt in `messages[0, end)` that no replayed assistant turn has
 * answered yet: a user prompt, or the operator's `.`/`c` continue directive.
 */
function unansweredPrompt(messages: readonly AgentMessage[], end: number): AgentMessage | undefined {
	for (let index = end - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role === "assistant") {
			if (!isCutOffAssistant(message)) return undefined;
		} else if (isUserQueuedMessage(message) || (message.role === "developer" && message.userInitiated === true)) {
			return message;
		}
	}
	return undefined;
}

/** A result the loop wrote for a call it skipped rather than ran: a pending soft tool requirement refused it, so nothing failed. */
function isSkippedToolResult(message: AgentMessage): boolean {
	return isSyntheticToolResultMessage(message) && message.details?.source === "assistant_stop_skipped";
}

/** Whether `messages` ends in a failed/aborted turn whose most recent activity was a tool call. */
function abortedToolCallTail(messages: readonly AgentMessage[]): boolean {
	const turnEnd = retryableAssistantTurnEnd(messages);
	if (turnEnd === undefined) return false;
	// Synthetic tool results only ever trail a turn that emitted tool calls.
	if (isSyntheticToolResultMessage(messages[turnEnd])) return true;
	const beforeTurn = messages[turnEnd - 2];
	return beforeTurn?.role === "toolResult" && beforeTurn.isError === true && !isSkippedToolResult(beforeTurn);
}
/**
 * Index of the first trailing failed tool result to strip for a tool replay,
 * or undefined when the tail does not qualify.
 *
 * The anchor must have complete arguments (`toolUse`/`stop`) and each
 * result must prove that its call never ran. A failed result alone is not
 * proof: the operation could have written before losing its reply. A batch
 * the loop skipped rather than ran (a pending soft tool requirement refused
 * it) never qualifies either: replaying it would run what the loop refused.
 * A non-eval context delivery after the batch also prevents replay, since
 * stripping the tail would erase the delivery.
 */
function toolReplayStart(messages: readonly AgentMessage[]): number | undefined {
	let end = conversationEnd(messages);
	for (let i = end; i < messages.length; i++) {
		if (!isEvalStateContext(messages[i])) return undefined;
	}
	const tail = messages[end - 1];
	if (tail?.role === "assistant") {
		if (tail.stopReason !== "aborted" && tail.stopReason !== "error") return undefined;
		if (tail.content.some(block => block.type === "toolCall")) return undefined;
		end -= 1;
	}
	let start = end;
	while (start > 0 && messages[start - 1].role === "toolResult") start--;
	if (start === end) return undefined;
	const anchor = messages[start - 1];
	if (anchor?.role !== "assistant") return undefined;
	if (anchor.stopReason !== "toolUse" && anchor.stopReason !== "stop") return undefined;
	const callIds = new Set<string>();
	for (const block of anchor.content) {
		if (block.type === "toolCall") callIds.add(block.id);
	}
	if (end - start !== callIds.size) return undefined;
	for (let i = start; i < end; i++) {
		const result = messages[i];
		if (result.role !== "toolResult" || result.isError !== true || !callIds.delete(result.toolCallId)) {
			return undefined;
		}
		if (isSkippedToolResult(result)) return undefined;
		const details = result.details;
		if (
			!isRecord(details) ||
			!((details.__synthetic === true && details.executed === false) || details.mcpOutcome === "not_sent")
		) {
			return undefined;
		}
	}
	return start;
}

/**
 * The failed turn at the end of the stored display transcript `transcript`, unless an automatic retry replaced it
 * (`retryRecovery`); undefined when the transcript ends in no failed or aborted turn.
 */
function retryableTranscriptTurn(transcript: readonly AgentMessage[]): AssistantMessage | undefined {
	const turnEnd = retryableAssistantTurnEnd(transcript);
	if (turnEnd === undefined) return undefined;
	const turn = transcript[turnEnd - 1] as AssistantMessage;
	return turn.retryRecovery ? undefined : turn;
}

/** What {@link TurnRecovery.retry} does ({@link retryDecision}). */
interface RetryDecision {
	/**
	 * The failed turn's end in the active context; undefined when `retry()` keeps it (before its continue reminder)
	 * or the active context does not hold it (it is carried, or only stored).
	 */
	turnEnd: number | undefined;
	/**
	 * The first failed result `retry()` strips to run the batch again ({@link toolReplayStart}); undefined when it
	 * asks the model again instead.
	 */
	replayStart: number | undefined;
	/** The failed turn `retry()` replaces, when the active context holds or carries it. */
	selected?: AssistantMessage;
	/** The failed turn `retry()` replaces, when only the stored transcript holds it. */
	stored?: AssistantMessage;
}

/**
 * What {@link TurnRecovery.retry} does on `messages` (the active context): undefined when it finds no failed
 * or aborted turn to retry, neither at the end of `messages`, nor in its carried left-out turns (a restored
 * session carries un-retried failed assistant turns on their preceding messages via `kLeftOutTurns`, with
 * `retry-replaced-turn` entries and `retryRecovery` already applied), nor in `storedTurn`: the failed turn at the
 * end of the stored transcript, read only when the live context already dropped it (a payload-413 dead end, an
 * automatic retry whose wait was cancelled) and no assistant turn ends `messages`.
 */
function retryDecision(
	messages: readonly AgentMessage[],
	storedTurn: () => AssistantMessage | undefined,
	prunedTerminalFailure?: AssistantMessage,
	replayTools = true,
): RetryDecision | undefined {
	if (prunedTerminalFailure) return { turnEnd: undefined, replayStart: undefined };
	// A live context that ends on a continue reminder (its continuation was cancelled or failed locally) still holds
	// the kept turn before it: the retry continues from both, as it did when the reminder was a developer message,
	// instead of dropping the turn the reminder asks to pick up from.
	if (endsOnContinueReminder(messages)) {
		const keptEnd = retryableAssistantTurnEnd(messages);
		return keptEnd === undefined
			? undefined
			: {
					turnEnd: undefined,
					replayStart: replayTools ? toolReplayStart(messages) : undefined,
				};
	}
	const turnEnd = retryableAssistantTurnEnd(messages);
	if (turnEnd !== undefined) {
		return {
			turnEnd,
			replayStart: replayTools ? toolReplayStart(messages) : undefined,
			selected: messages[turnEnd - 1] as AssistantMessage,
		};
	}
	const expanded = expandCarriedTurnsForResume(messages);
	const expandedTurnEnd = expanded ? retryableAssistantTurnEnd(expanded) : undefined;
	if (expandedTurnEnd === undefined) {
		// The live context already dropped the failed turn: the stored transcript decides, without the turns a
		// Retry or an automatic retry already replaced.
		if (messages[conversationEnd(messages) - 1]?.role === "assistant") return undefined;
		const stored = storedTurn();
		if (!stored) return undefined;
		// A stored turn with tool calls is asked again; an intact failed batch before it is run again.
		const asksAgain = stored.content.some(block => block.type === "toolCall");
		return {
			turnEnd: undefined,
			replayStart: asksAgain || !replayTools ? undefined : toolReplayStart(messages),
			stored,
		};
	}
	// The failed turns a rebuild carried count as part of the conversation here too: a tool replay is only
	// right when the intact failed batch is the tail of that order, as it is for a live Retry.
	const expandedReplayStart = replayTools ? toolReplayStart(expanded!) : undefined;
	const replayStart =
		expandedReplayStart === undefined ? undefined : activeIndexOfExpanded(messages, expandedReplayStart);
	return {
		turnEnd: undefined,
		replayStart,
		selected: expanded![expandedTurnEnd - 1] as AssistantMessage,
	};
}

/**
 * The reply whose batch {@link TurnRecovery.retry} runs again from `messages` (the active context),
 * or undefined when it runs none (it asks the model again, or finds nothing to retry): the anchor of
 * `retry()`'s own decision ({@link retryDecision}), with the failed turn at the end of `transcript` (the
 * stored display transcript) as the stored turn. `omp --restore` reads a batch's first run only when
 * this names the batch's reply on the context restore builds (`task/restore.ts`, `restoreRunsBatchAgain`).
 */
export function toolReplayAnchor(
	messages: readonly AgentMessage[],
	transcript: () => readonly AgentMessage[],
): AssistantMessage | undefined {
	const start = retryDecision(messages, () => retryableTranscriptTurn(transcript()))?.replayStart;
	const anchor = start === undefined ? undefined : messages[start - 1];
	return anchor?.role === "assistant" ? anchor : undefined;
}

/** The busy failure of a prompt that waited at least 30 s for another run to release the agent. */
export class PromptIdleWaitTimeoutError extends Error {
	constructor() {
		super("Timed out waiting for prior agent run to finish before prompting.");
		this.name = "PromptIdleWaitTimeoutError";
	}
}

/** Result shape shared with automatic maintenance recovery. */
export interface RecoveryCompactionResult {
	continuationScheduled: boolean;
	automaticContinuationBlocked?: boolean;
	historyRewritten?: boolean;
}

type RequestBodyReadTimeoutRecovery = "not-applicable" | "handled-retry" | "handled-terminal";

/**
 * Where streamed text goes: `buffered` until the run settles, `committed` as it streams, or `discardable`: streamed
 * to a consumer that drops a failed attempt (`--mode json`), so it does not block a replay.
 */
export type TextOutputSink = "buffered" | "committed" | "discardable";

/**
 * Whether the model's output never matched a strict tool schema (Anthropic
 * `schema_enforcement_failed`), so nothing in the turn may run. The reason moves
 * to `category` when the agent loop drops an unfinished call.
 */
function isSchemaEnforcementFailure({ stopDetails }: AssistantMessage): boolean {
	return stopDetails?.type === "schema_enforcement_failed" || stopDetails?.category === "schema_enforcement_failed";
}

/** Capabilities borrowed from the owning AgentSession. */
export interface TurnRecoveryHost {
	agent: Agent;
	sessionManager: SessionManager;
	settings: Settings;
	modelRegistry: ModelRegistry;
	configWarnings: string[];
	model(): Model | undefined;
	/**
	 * Whether the live context fits `model`'s usable window. `excludedMessage`
	 * identifies a failed assistant turn that will be removed before retrying, so
	 * selection judges the request that will actually be sent. See
	 * `SessionMaintenance.contextFitsModel`.
	 */
	contextFitsModel(model: Model, excludedMessage?: AssistantMessage): boolean;
	/**
	 * Size of the live context, as the status line reports it: the newest usage
	 * after the latest compaction plus the estimate of the messages after it.
	 * See `AgentSession.getContextUsage`.
	 */
	getContextUsage(): ContextUsage | undefined;
	textOutput(): TextOutputSink;
	thinkingLevel(): ThinkingLevel | undefined;
	/** The effort the serving route runs at: the agent's, `off` when its reasoning is off. */
	servingThinkingLevel?: () => ThinkingLevel | undefined;
	configuredThinkingLevel(): ConfiguredThinkingLevel | undefined;
	setThinkingLevel(level: ConfiguredThinkingLevel | undefined): void;
	/** Hard per-session effort ceiling on `model`; fallback recovery must never raise thinking above it. */
	thinkingLevelCeiling(model: Model): Effort | undefined;
	/** The session never switches to a retry fallback model (a per-call `model` subagent). */
	modelFallbackDisabled?(): boolean;
	/** The session's dispatch policy: throws for a model no request of the session may go to. */
	assertDispatchModel?(model: Model): void;
	/** Whether a person can be asked to confirm reserve spending before a model call (`retry.usageReservePolicy: confirm`). */
	hasUsageFallbackConfirmer?(): boolean;
	/** The model the session asked for; the route serving a run is the agent's ({@link model}). */
	requestedModel(): Model | undefined;
	/** The session's model router (`model-router.ts`), which the agent's route hook asks once per run. */
	modelRouter(): ModelRouter;
	isDisposed(): boolean;
	isStreaming(): boolean;
	isCompacting(): boolean;
	abortInProgress(): boolean;
	streamingEditAbortTriggered(): boolean;
	promptGeneration(): number;
	promptSequence(): number;
	/**
	 * Live post-prompt abort signal; aborted when the user interrupts (Esc),
	 * the turn is superseded, or the session is torn down. The unexpected-stop
	 * judge wait links its timeout to this signal so a slow verdict never
	 * blocks the abort drain. Optional so partial test stubs that never reach
	 * the judge path need not provide it.
	 */
	unexpectedStopAbortSignal?(): AbortSignal;
	sessionId(): string;
	emitSessionEvent(event: AgentSessionEvent, options?: { detachExtensions?: boolean }): Promise<void>;
	queueHiddenNextTurnMessage?(message: {
		customType: string;
		content: string;
		details?: Record<string, unknown>;
	}): Promise<void> | void;
	scheduleAgentContinue(
		options: AgentContinueOptions & {
			source: string;
			delayMs?: number;
			generation?: number;
			shouldContinue?: () => boolean;
			/** Called when the scheduled continuation is dropped without running. */
			onSkip?: () => void;
			onError?: (error: unknown) => void;
		},
	): void;
	/** Waits for `message`'s `message_end` persistence (any role: a refused reply's trailing tool results too). */
	waitForSessionMessagePersistence(message: AgentMessage): Promise<void>;
	appendSessionMessage(message: AssistantMessage): void;
	persistedAssistantEntryId(message: AssistantMessage): string | undefined;
	sessionMessageAlreadyPersisted(message: AssistantMessage): boolean;
	/** Edit mode resolved for the active model and settings, captured before a fallback swap. */
	resolveActiveEditMode(): EditModeSetting;
	/**
	 * A forced head-fold event (account failover): held head changes fold at the next request.
	 */
	forceHeadFold(): Promise<void>;
	resetCurrentResponsesProviderSession(reason: string): void;
	/**
	 * Spend an eligible saved reset for the blocked provider pool.
	 * `activeBlockUnblockAtMs` is the absolute unblock time parsed from the live
	 * usage-limit error and never substitutes for live grant eligibility.
	 */
	maybeAutoRedeemReset(activeBlockUnblockAtMs?: number): Promise<ResetRecoveryResult>;
	runAutoCompaction(
		reason: "overflow" | "threshold" | "idle" | "incomplete",
		willRetry: boolean,
		options?: {
			autoContinue?: boolean;
			triggerContextTokens?: number;
			suppressContinuation?: boolean;
			suppressHandoff?: boolean;
			phase?: CodexCompactionContext["phase"];
			terminalTextAnswer?: boolean;
			/** Skip `snapcompact` — a byte/payload-limit 413 recovery must not
			 *  retry with an even larger, media-heavy request (#11482). */
			excludeMediaMethods?: boolean;
		},
	): Promise<RecoveryCompactionResult>;
	shakeForRequestBodyReadTimeout(generation: number): Promise<boolean>;
	/** Run a persisted leaf move, carrying the bash state and the live model preset to where the branch continues. */
	withBranchTransition<T>(operation: () => T): T;
	preciseModeEnabled?(): boolean;
	canPromptYieldAsk?(): boolean;
	yieldAskUI?(): ExtensionUIContext | undefined;
	agentKind?(): "main" | "sub";
	hasQueuedMessages?(): boolean;
	runEphemeralTurn?(args: EphemeralTurnOptions): Promise<EphemeralTurnResult>;
	ephemeralMaxTokensPreservesRequest?(): boolean;
	emitNotice?(level: "info" | "warning" | "error", message: string, source?: string): void;
}

/** Result of inspecting a text-only turn end for a prose yield that belongs in an interactive `ask` form. */
export type YieldToAskOutcome = "handled" | "superseded" | "pass";

/** Construction-time retry options. */
export interface TurnRecoveryOptions {
	/** Skip construction-time fallback-chain validation; the owner runs {@link TurnRecovery.validateRetryFallbackChains}. */
	deferFallbackChainValidation?: boolean;
	/**
	 * The one chain key the session's own model walks: no model-selector, wildcard, other role or
	 * `default` chain applies to it. A hinted role (the advisor's) still resolves its own chain.
	 */
	exclusiveRetryFallbackRole?: string;
	/** The candidates a list gave the session's requested model (`AgentSessionConfig.modelCandidates`). */
	modelCandidates?: ModelCandidates;
	/**
	 * Override for the unexpected-stop judge verdict budget (default 15s).
	 * Test seam so the slow-verdict boundary runs in milliseconds instead of
	 * seconds; production never sets it.
	 */
	unexpectedStopJudgeTimeoutMs?: number;
}

/** Snapshot of active retry-fallback state for restoring after a withdrawn queued batch's model undo. */
export interface RetryFallbackStateSnapshot {
	fallbackRoutedFor: string | undefined;
	/**
	 * The fallback route the session served on and the run's kept fallback, as the same objects: a turn the fallback
	 * served meanwhile stays served, so its one `retry_fallback_succeeded` does not go out again. The routed fallback
	 * also keeps whether its move was recorded, so rollback preserves the matching return-record decision.
	 * `selectorOf` is set, to the session id, where the route is the requested model serving a selector's fallback,
	 * and `changeId` to the model change that recorded that fallback.
	 */
	routedFallback:
		| { role: string; served: boolean; recorded: boolean; selectorOf?: string; changeId?: string }
		| undefined;
	runFallback:
		| { routed: { role: string; served: boolean; selectorOf?: string; changeId?: string }; sessionId: string }
		| undefined;
	servingChange:
		| { fromSelector: string; fromIdentity: string; reason: string | undefined; sessionId: string }
		| undefined;
}

type PendingRetryError = {
	entryId: string;
	persistenceKey: string;
	recovery: AssistantRetryRecoveryKind;
	attempt: number;
	note: string;
};

/** The session entry of a failed assistant turn on the current branch; a stamp is written through `patchEntries` by its id. */
type RecoveryTarget = {
	entryId: string;
};

/**
 * What a recovery writes on the session entry of a failed assistant turn: a
 * closing retry saga's `retryRecovery`, and `continued` on a turn kept in
 * context that a later turn has continued from (`AssistantMessage.continued`).
 */
type RecoveryStamp = RecoveryTarget & {
	retryRecovery?: AssistantRetryRecovery;
	continued?: true;
};

/**
 * The assistant entry of `branch` that `entryId` names, else the newest one
 * whose message has `persistenceKey`.
 */
function branchAssistantEntry(
	branch: readonly SessionEntry[],
	entryId: string | undefined,
	persistenceKey: string,
): RecoveryTarget | undefined {
	let byKey: RecoveryTarget | undefined;
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index]!;
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		if (entry.id === entryId) return { entryId: entry.id };
		if (byKey || sessionMessagePersistenceKey(entry.message) !== persistenceKey) continue;
		byKey = { entryId: entry.id };
		if (entryId === undefined) break;
	}
	return byKey;
}

export function newestThinkingLevel(
	branch: readonly SessionEntry[],
): { thinkingLevel?: string; configured?: string } | undefined {
	const newest = branch.findLast(entry => entry.type === "thinking_level_change");
	if (newest?.type !== "thinking_level_change") return undefined;
	return { thinkingLevel: newest.thinkingLevel ?? undefined, configured: newest.configured ?? undefined };
}

/** Whether `last` is the assistant entry `entryId` names or one whose message has `persistenceKey`. */
function endsOnTurn(last: LastMessage | undefined, entryId: string | undefined, persistenceKey: string): boolean {
	return last?.assistantKey !== undefined && (last.entryId === entryId || last.assistantKey === persistenceKey);
}

/** How a retry saga's pending error entries are annotated when it closes. */
type RetryErrorCompletion = { status: "recovered"; supersedingMessage: AssistantMessage } | { status: "superseded" };

/** The `auto_retry_end` a closing retry saga publishes; its `retryErrors` come from the close itself. */
type RetrySagaEnd = Omit<Extract<AgentSessionEvent, { type: "auto_retry_end" }>, "type" | "retryErrors">;

/** The holds of a turn's walk that every route choice reads: the models that refused, and the routes the walk left. */
export interface RouteHolds {
	refusedModels: string[];
	heldRoutes: string[];
}

/** How {@link TurnRecovery.handleRetryableError} may recover a failed turn. */
type RetryPolicyOptions = {
	allowModelFallback?: boolean;
	fireworksFastFallback?: boolean;
	hardErrorFallback?: boolean;
	preserveFailedTurn?: boolean;
	/**
	 * A rate limit after visible text ({@link TurnRecovery.isCommittedTextRateLimit}):
	 * keep the failed turn, wait as for any rate limit, then continue the answer
	 * instead of sending the turn again: a text-only turn with the rate-limit
	 * reminder, a turn with tool calls from their synthetic results, as a stream
	 * stall continues it. While the saga's attempts keep failing on a rate limit,
	 * none of them walks `retry.fallbackChains`.
	 */
	continueCommittedText?: boolean;
};

type UsageLimitOutcome = {
	switchedCredential: boolean;
	retryAfterMs: number;
	retryAtMs: number | undefined;
	blockedUntilMs: number | undefined;
	priorBlockedUntilMs: number | undefined;
	priorBlockedUntilTimed: boolean | undefined;
	reportResetAtMs: number | undefined;
};

/** Request-time provider for the main Agent; not serialized into session history. */
export const kUsageLimitRequestProvider = Symbol("usage-limit-request-provider");
type IssuedProviderAssistantMessage = AssistantMessage & { [kUsageLimitRequestProvider]?: string };

/**
 * Whether a usage read says the model's usage is spent: the pool is
 * `depleted`, it lists at least one account, and usage holds every account (an
 * exhausted quota window or a usage-limit block). An empty pool (the plan gate
 * filtered every account out) is not spent. A pool where any account is held
 * only by account-policy, model-policy or 401 blocks (no usage block holds it)
 * is not spent either.
 */
function isUsageSpent(health: ModelUsageHealth): boolean {
	return (
		health.state === "depleted" &&
		health.accounts.length > 0 &&
		health.accounts.every(account => account.depletedBy === "usage")
	);
}

/**
 * What the one record site chose after a failure that walks (`#routeAfterFailure`): go on in a new run
 * on a route that can serve now (`switch`) or once one stops cooling (`await`), retry the failed model
 * (`same`), end the turn on the error (`end`), or stop for an abort (`cancelled`).
 */
type RouteAfterFailure = "switch" | "await" | "same" | "end" | "cancelled";

/** Owns terminal-stop recovery, automatic retries, and fallback routing. */
export class TurnRecovery {
	readonly #host: TurnRecoveryHost;
	readonly #unexpectedStopJudgeTimeoutMs: number;
	readonly #exclusiveRetryFallbackRole: string | undefined;
	/** The session's own list candidates ({@link modelCandidates}); a session switch replaces them. */
	#modelCandidates: ModelCandidates | undefined;
	#retryAbortController: AbortController | undefined;
	/**
	 * Whether the latest {@link abortRetry} stops the turn (the user's Esc, an abort)
	 * rather than cutting it off (a process exit or shutdown). Every cancelled wait
	 * follows an `abortRetry` call: an abort raises `abortInProgress` first and calls
	 * `abortRetry` after it, with nothing awaited between, so a saga that wakes sees
	 * both and reads the call that cancelled it.
	 */
	#retryCancelStopsTurn = false;
	#retryAttempt = 0;
	/**
	 * `abortRetry()` reached an open saga outside a wait (before its backoff, with its
	 * continuation queued, or with the retried request in flight): no further attempt
	 * may start. Reset when the next saga starts.
	 */
	#retryCancelRequested = false;
	/** Identifies the latest scheduled retry continuation; a newer one or a new saga invalidates it. */
	#retryContinuation = 0;
	/** The newest saga whose end is being written and published; `abort()` waits for it, not for its extension observers. */
	#closingRetry: { settled: Promise<void>; releaseExtensionWait: () => void } | undefined;
	/**
	 * Fallbacks the router passed over for context fit in the current retry saga because another candidate that can
	 * serve fit (`routeRequest`'s `unfit`), since the saga's latest walk ({@link #routeAfterFailure}) chose again.
	 */
	#contextFitRejections: string[] = [];
	/**
	 * The retry saga continues an answer a rate limit cut off after its text
	 * rendered ({@link RetryPolicyOptions.continueCommittedText}), so a rate
	 * limit on any attempt of it stays on this model: a continuation refused
	 * with an HTTP 429 at request time fails as a plain retryable error, and
	 * must not walk `retry.fallbackChains` with the cut-off answer. Any other
	 * refusal of a continuation (an overload, a server error, a usage limit)
	 * walks the chain as it would after a stream stall.
	 * Cleared in `resolveRetry()` and wherever `#retryAttempt` goes back to 0.
	 */
	#continuingCommittedText = false;
	/**
	 * Fallback routes (`formatModelStringWithRouting`) whose key a walk of the
	 * current saga resolved to nothing: {@link hasRateLimitFallback} skips them
	 * while the saga lasts. Cleared when a saga starts.
	 */
	#retryWalkKeyless = new Set<string>();
	#genericAbortStreak = 0;
	/**
	 * Selectors a classifier refusal has already moved off in the current retry saga; see the walk
	 * bound below. Cleared when the saga ends: in `resolveRetry()`, which every end of a saga goes through (an
	 * answer, the exhausted budget, a cancelled wait, an abort), and which an end that awaits calls as it takes the
	 * saga (`#takeRetrySaga()`), so no turn inherits another turn's walk and no ending saga clears a newer one's.
	 */
	readonly #refusalWalkTried = new Set<string>();
	/**
	 * Refusal exclusions last the saga so cyclic chains cannot repeatedly resend content to a model that
	 * already rejected it. The provider/id set covers models without catalog product keys; the product
	 * set below also catches other providers and routes.
	 */
	readonly #refusedModels = new Set<string>();
	/**
	 * The catalog's product keys (`productIdentityKeys`) of each such model: the key of the id
	 * its provider is sent and the key of its own catalog id, each when it has one. The same
	 * model on another provider, under another spelling or on a route of it shares one of them,
	 * and different products that share a class, family and revision do not. Cleared with
	 * `#refusalWalkTried`.
	 */
	readonly #refusedIdentities = new Set<string>();
	readonly #refusalRetries = new Map<string, number>();
	/**
	 * The saga's walk after OpenAI's `cyber_policy` refusal (`refusal-walk.ts`): the failed request's retries skip
	 * the OpenAI and unknown-family routes and go on to a model of another family, or the turn ends with the
	 * refusal when none is left. Replaced when the saga ends (`resolveRetry()`), so the next turn's request goes to
	 * the model it asks for.
	 */
	#refusalWalk = new RefusalWalk();
	/**
	 * The provider of a long usage limit the walk after it left. Every run of the saga passes over that
	 * provider's priced models ({@link routeRequest}'s turn tests); `resolveRetry()` clears it.
	 */
	#walkExcludedProvider: string | undefined;
	/**
	 * Why the session moved off the model its context names, kept until a turn is served on another model.
	 * Anchored like {@link #lastServed}: a move made in another transcript says nothing about this one.
	 */
	#servingChange:
		| { fromSelector: string; fromIdentity: string; reason: string | undefined; sessionId: string }
		| undefined;
	/** Identity the context last named as serving it, anchored to that transcript like {@link #lastServed}. */
	#contextServing: { identity: string; sessionId: string } | undefined;
	/**
	 * Ms the turn waited after rate limits since its last answer, on whichever models: a same-model retry's wait, or
	 * the router's for a route that cools after one. Counted while `retry.rateLimitMaxTotalDelayMs` is set.
	 */
	#rateLimitWaitedMs = 0;
	#rateLimitEnd: RateLimitEnd | undefined;
	/**
	 * One mark for each answer that ended a loop, shared by the loop's own message and the copy live history holds. A
	 * history rewrite can change that copy's content, so only the shared mark tells that both are one attempt. It
	 * refers to neither, so neither keeps the other in memory.
	 */
	readonly #attemptMarks = new WeakMap<AssistantMessage, { stopped: boolean }>();
	/** Per-model account walk allowance, snapshotted once and cleared when the retry saga ends. */
	readonly #accountPolicyRotationsRemaining = new Map<string, number>();
	#requestBodyReadTimeoutRecoveryPromptSequence: number | undefined;
	#retryPromise: Promise<void> | undefined;
	#retryResolve: (() => void) | undefined;
	/**
	 * Set while the session serves on a route other than its requested model (`onRouteInstalled`), or on a requested
	 * model that serves a selector's fallback (`selectorOf`, the session id; `changeId`, the model change that recorded
	 * the fallback): the chain key that names it, whether a turn on it has settled (gates the one-shot
	 * `retry_fallback_succeeded`), and whether the transcript recorded a move to it (`recorded`: the return
	 * then records itself too).
	 */
	#routedFallback:
		| { role: string; served: boolean; recorded: boolean; selectorOf?: string; changeId?: string }
		| undefined;
	/**
	 * Routes the saga's walk held back (`#routeAfterFailure`): each route it walked away from (the requested
	 * model only until the next walk, which may go back to it once its cooldown ends), and each route it held
	 * for a signer retry or a refusal credit. Every run of the saga passes over them (`routeRequest`). Cleared
	 * when the saga ends, with the refusal walk.
	 */
	readonly #heldRoutes = new Set<string>();
	/**
	 * Why the session last left a route: the failure the record site recorded (`failedTurnFallbackCause`, or the usage
	 * check's), for the move's notice, event and flagged `model_change`.
	 */
	#lastFailureCause: RetryFallbackCause | undefined;
	/**
	 * When the requested model last changed (epoch ms). A request sent before it went out on the route the run chose
	 * for the model asked for then: its usage limit is the old provider's, not one the new requested model shares.
	 */
	#requestedChangedAt: number | undefined;
	#activeFallbackCreditRedemption?: {
		targetSelector: string;
		handle: AnthropicFallbackCreditHandle;
	};
	#usageReserveApproval: { model: string; sessionId: string } | undefined;
	/**
	 * The requested model's route since a usage reading of it was low, the earliest reset that reading named, and
	 * whether a later reading was healthy. A requested model change and a return to the requested model clear it.
	 */
	#lowUsage: { route: string; resetsAt: number | undefined; recovered: boolean } | undefined;
	#pendingRetryErrors: PendingRetryError[] = [];
	/**
	 * The failed turn whose automatic retry is scheduled or running, until the saga ends: a retry that the usage check
	 * refuses ends on that turn's error as well as the check's.
	 */
	#retriedTurn: AssistantMessage | undefined;
	/**
	 * Failed turns kept in context to be continued from: by a retry
	 * (`preserveFailedTurn`), or by a stream-stall or malformed-call
	 * continuation outside any retry. The next successful settle marks
	 * `continued` those the live context still holds and forgets the rest; a
	 * new prompt forgets them all.
	 */
	#keptTurns: AssistantMessage[] = [];
	#usageLimitOutcomes = new WeakMap<AssistantMessage, Promise<UsageLimitOutcome>>();
	/** Latest known unblock time (epoch ms) of a usage-limit failure, by provider; never a heuristic guess. */
	#usageLimitResetAt = new Map<string, number>();
	/**
	 * Credential rows that failed with a usage limit in the current retry saga.
	 * A claimed credential switch is trusted only when the failure came from a
	 * row not in this set. Cleared when a saga starts, when a new prompt starts,
	 * when the retry is cancelled (`abortRetry`), and when recovery switches the
	 * route (`#routeAfterFailure`, the Fireworks Fast-to-base pair included); a
	 * run that goes back to the requested model starts a new saga. A row whose quota a saved reset
	 * restores is removed, so a later genuine switch away from it is trusted.
	 */
	#usageLimitFailedCredentialIds = new Set<number>();
	#emptyStopRetryCount = 0;
	#unexpectedStopRetryCount = 0;
	#preciseCorrectionCount = 0;
	#lastPrecisePrediction: string | undefined;
	#yieldAskCount = 0;
	#yieldAskAbortController: AbortController | undefined;
	#abandonedAnswer: AbandonedAnswer | undefined;
	#malformedFunctionCallRetryCount = 0;
	#streamStallContinueCount = 0;
	#keyCommandRetryCount = 0;
	#acceptTerminalEmptyStopForPrompt = false;
	// Three fields sit near the word "serve" and are deliberately distinct:
	// `#routedFallback.served` gates the one-shot `retry_fallback_succeeded`
	// event for the current route, `#fallbackRouted` says how the CURRENT model was
	// reached, and `#lastServed` is the session's attribution. A fallback flipping
	// to served does not by itself move attribution — only a settled turn does.
	/**
	 * Attribution of the newest turn that produced output, tagged with the
	 * session it belongs to. A switch changes the session id even when both
	 * sessions are unsaved and their file paths are `undefined`.
	 */
	#lastServed: { attribution: ServingModel; sessionId: string } | undefined;
	/**
	 * Identity of the model an explicit pick moved the session to, until a turn
	 * settles; anchored like {@link #lastServed}. It never moves attribution:
	 * {@link servingModel} adds it as `picked` while the session still runs it.
	 */
	#picked: { identity: string; sessionId: string } | undefined;
	/** Memoized {@link servingModel} answer carrying {@link #picked}. */
	#pickedCache:
		| { base: ServingModel; model: Model; level: ThinkingLevel | undefined; value: ServingModel }
		| undefined;
	/**
	 * Session whose current model was reached by fallback routing rather than by
	 * the configured primary, or `undefined` when it was not. Tracked separately
	 * from {@link #routedFallback}, and anchored like {@link #lastServed}:
	 * switching transcripts in place must not describe a fresh session's model
	 * with how the previous one was routed.
	 */
	#fallbackRoutedFor: string | undefined;
	/**
	 * The fallback the run in flight serves on, kept when the requested model changes during that run
	 * ({@link onRequestedModelChanged}): the run keeps the route its hook chose, so each turn it serves is that
	 * fallback's (its attribution, and the one `retry_fallback_succeeded` of `routed`), while the session's routing
	 * state already follows the new requested model. The next run's route ({@link onRouteInstalled},
	 * {@link onRouteKept}) and a change between runs end it. Anchored like {@link #lastServed}.
	 */
	#runFallback:
		| { routed: { role: string; served: boolean; selectorOf?: string; changeId?: string }; sessionId: string }
		| undefined;
	/**
	 * The model change whose selector fallback ({@link requestedSelectorFallback}) the session announced as
	 * `retry_fallback_applied`, by session id and entry id: it is announced once per change and transcript, as a
	 * runtime fallback is once per move.
	 */
	#selectorFallbackAnnounced: string | undefined;
	/**
	 * The session, by id, whose requested model changed while a run was in flight, until a selector fallback's first
	 * announcement reads it ({@link #announceSelectorFallback}) or the session's next choice between runs. The run in
	 * flight keeps the route its hook chose ({@link onRequestedModelChanged}), so the replies it gives after the
	 * change's entry are the earlier route's, not the fallback's the change names; and no earlier session process acted
	 * on a change this one made. That announcement reads no record from the transcript.
	 */
	#changedDuringRun: string | undefined;
	/**
	 * Memoized {@link #servingSelectorFallback} answer, keyed by the transcript's leaf and the serving and requested
	 * models: `servingModel` is polled per streaming event and per render, and the transcript changes only by an
	 * appended entry, which moves the leaf.
	 */
	#selectorFallbackCache:
		| { leafId: string | null; model: Model | undefined; requested: Model | undefined; value: boolean }
		| undefined;
	/**
	 * Session whose requests leave other models' reasoning out instead of
	 * replaying it as text, after a `reasoning_extraction` refusal of a request
	 * that carried it. Anchored like {@link #fallbackRoutedFor}.
	 */
	#demotedReasoningOmittedFor: string | undefined;
	/**
	 * `provider/id` of models that refused other models' reasoning in that
	 * session. Models the catalog marks as running the classifier are covered by
	 * policy; this covers the rest, such as Claude behind a gateway id the
	 * taxonomy does not recognize.
	 */
	#demotedReasoningRefusedModels = new Set<string>();
	/**
	 * Session whose branch was last checked for such a refusal, so a resumed
	 * session restores {@link #demotedReasoningOmittedFor} once instead of
	 * resending the reasoning and paying for the same refusal again.
	 */
	#demotedReasoningRestoredFor: string | undefined;
	/**
	 * Model that already retried a reasoning-extraction refusal in this saga.
	 */
	#reasoningRefusalRetriedModel?: Model;
	/** Memoized bootstrap answer, for the window before anything has served. */
	#bootstrapCache:
		| { model: Model; level: ThinkingLevel | undefined; routed: boolean; value: ServingModel }
		| undefined;
	/**
	 * Fallback-chain warnings pushed to `configWarnings` by startup validation,
	 * tracked so a post-discovery re-check can retract the ones discovery
	 * resolved (#10048).
	 */
	#fallbackChainWarnings = new Set<string>();
	/** Whether startup validation deferred any warning pending in-flight discovery (#10048). */
	#pendingDiscoveryDeferredValidation = false;
	/** Whether startup fallback-chain validation has run; later checks go through the post-discovery reconcile. */
	#fallbackChainsValidated = false;

	constructor(host: TurnRecoveryHost, options: TurnRecoveryOptions = {}) {
		this.#host = host;
		this.#unexpectedStopJudgeTimeoutMs = options.unexpectedStopJudgeTimeoutMs ?? UNEXPECTED_STOP_TIMEOUT_MS;
		this.#exclusiveRetryFallbackRole = options.exclusiveRetryFallbackRole;
		this.#modelCandidates = options.modelCandidates;
		if (!options.deferFallbackChainValidation) this.validateRetryFallbackChains();
	}

	/** Current automatic retry attempt. */
	get attempt(): number {
		return this.#retryAttempt;
	}

	/**
	 * The candidates a list gave the session's requested model: they lead that model's chains while the session's
	 * last model change records their role, and their tail follows them ({@link routeCandidates}). They are this
	 * session's alone; a session switch sets the destination transcript's (`model-candidates`), or none.
	 */
	get modelCandidates(): ModelCandidates | undefined {
		return this.#modelCandidates;
	}

	set modelCandidates(candidates: ModelCandidates | undefined) {
		this.#modelCandidates = candidates;
	}

	/** Promise settled when the active retry saga finishes. */
	get retryPromise(): Promise<void> | undefined {
		return this.#retryPromise;
	}

	/** Whether the CURRENT session's model was reached by fallback routing. */
	get #fallbackRouted(): boolean {
		return (
			this.#fallbackRoutedFor !== undefined && this.#fallbackRoutedFor === this.#host.sessionManager.getSessionId()
		);
	}

	#markFallbackRouted(): void {
		this.#fallbackRoutedFor = this.#host.sessionManager.getSessionId();
	}

	/**
	 * The selector the session's requested model serves in place of: the session's last model change says so
	 * (`ModelChangeEntry.fallbackOf`: startup, `/model`, `/switch` or a prewalk handoff served that selector's chain,
	 * because it named no model the session may start on) and the session still requests that change's model. The
	 * transcript holds it, so a resume reads it back. A later model change ends it. `role` and `entryId` are that
	 * change's.
	 */
	requestedSelectorFallback(
		requested: Model | undefined = this.#host.requestedModel(),
	): { fallbackOf: ModelFallbackOf; role: string | undefined; entryId: string } | undefined {
		if (!requested) return undefined;
		const change = this.#host.sessionManager.getLastModelChange?.();
		if (!change?.fallbackOf) return undefined;
		if (
			change.model !== formatModelStringWithRouting(requested) &&
			change.model !== `${requested.provider}/${requested.id}`
		) {
			return undefined;
		}
		return { fallbackOf: change.fallbackOf, role: change.role, entryId: change.id };
	}

	/**
	 * Whether the route serving now is the requested model, and that model serves a selector's fallback. A session
	 * manager that cannot say what its last model change was (a test host) records none.
	 */
	#servingSelectorFallback(): boolean {
		const sessionManager = this.#host.sessionManager;
		if (typeof sessionManager.getLastModelChange !== "function") return false;
		const leafId = sessionManager.getLeafId();
		const model = this.#host.model();
		const requested = this.#host.requestedModel();
		const cached = this.#selectorFallbackCache;
		if (cached && cached.leafId === leafId && cached.model === model && cached.requested === requested) {
			return cached.value;
		}
		const value =
			model !== undefined &&
			requested !== undefined &&
			formatModelStringWithRouting(model) === formatModelStringWithRouting(requested) &&
			this.requestedSelectorFallback(requested) !== undefined;
		this.#selectorFallbackCache = { leafId, model, requested, value };
		return value;
	}

	#servingThinkingLevel(): ThinkingLevel | undefined {
		return this.#host.servingThinkingLevel ? this.#host.servingThinkingLevel() : this.#host.thinkingLevel();
	}

	/**
	 * Model this session's produced work is attributed to.
	 *
	 * A model switch is a routing decision, not evidence the target can produce
	 * anything: a candidate that errors on its first request produced none of the
	 * turns already in this session. So attribution only ever names a model that
	 * has settled a turn here, and a switch — into a fallback, back to a restored
	 * primary, or anywhere else — moves it only once the new model answers.
	 *
	 * Before anything has served there is no earlier work to miscredit, so the
	 * configured model is both the only available answer and a safe one.
	 */
	get servingModel(): ServingModel | undefined {
		const served = this.#lastServed;
		if (served && served.sessionId === this.#host.sessionManager.getSessionId()) {
			return this.#withPick(served.attribution);
		}
		const model = this.#host.model();
		if (!model) return undefined;
		// Polled per streaming event and per render, so the pre-first-turn window
		// must not format a selector on every call.
		const level = this.#servingThinkingLevel();
		const routed =
			this.#fallbackRouted ||
			this.#runFallback?.sessionId === this.#host.sessionManager.getSessionId() ||
			this.#servingSelectorFallback();
		const cached = this.#bootstrapCache;
		if (cached && cached.model === model && cached.level === level && cached.routed === routed) {
			return cached.value;
		}
		const value: ServingModel = {
			selector: formatRetryFallbackSelector(model, level),
			modelIdentity: formatModelStringWithRouting(model),
			thinkingLevel: level,
			isFallback: routed,
			contextWindow: model.contextWindow,
		};
		this.#bootstrapCache = { model, level, routed, value };
		return value;
	}

	/**
	 * An explicit selection (model selector, `/switch`, `agent://<id>/model`) landed on the
	 * requested model; a run in flight serves on another model until it ends. Until the pick
	 * answers, {@link servingModel} still names the model that served and carries the pick as
	 * `picked`.
	 */
	notePickedModel(): void {
		const model = this.#host.requestedModel() ?? this.#host.model();
		this.#picked = model && {
			identity: formatModelStringWithRouting(model),
			sessionId: this.#host.sessionManager.getSessionId(),
		};
		this.#pickedCache = undefined;
	}

	/**
	 * `base` with the pending pick, while the session still requests the picked model and it is
	 * not the one that served. A fallback or automatic swap since the pick moved the session
	 * off it, so nothing picked is pending then.
	 */
	#withPick(base: ServingModel): ServingModel {
		const picked = this.#picked;
		const model = this.#host.requestedModel() ?? this.#host.model();
		if (!picked || !model || this.#fallbackRouted) return base;
		if (picked.sessionId !== this.#host.sessionManager.getSessionId()) return base;
		// Polled per streaming event and per render: format only when an input changed.
		const level = this.#host.thinkingLevel();
		const cached = this.#pickedCache;
		if (cached && cached.base === base && cached.model === model && cached.level === level) return cached.value;
		const identity = formatModelStringWithRouting(model);
		const value: ServingModel =
			identity !== picked.identity || identity === base.modelIdentity
				? base
				: {
						...base,
						picked: {
							selector: formatRetryFallbackSelector(model, level),
							modelIdentity: identity,
							thinkingLevel: level,
						},
					};
		this.#pickedCache = { base, model, level, value };
		return value;
	}

	/**
	 * Carries attribution onto a new session id that continues this conversation.
	 *
	 * The session-id anchor assumes a new id means an unrelated transcript, which
	 * holds for `/new` and for resuming something else. A fork breaks that
	 * assumption on purpose: it clones the transcript and keeps running the same
	 * recovery state under a fresh id. Dropping attribution there would bootstrap
	 * an unproven fallback as the primary and re-credit it with the work the
	 * previous model did — the very bug the anchor exists to prevent.
	 *
	 * Only state belonging to `previousSessionId` moves, so an id left behind by
	 * an earlier switch stays expired.
	 */
	reanchorServedAttribution(previousSessionId: string): void {
		const sessionId = this.#host.sessionManager.getSessionId();
		if (this.#lastServed?.sessionId === previousSessionId) {
			this.#lastServed = { ...this.#lastServed, sessionId };
		}
		if (this.#picked?.sessionId === previousSessionId) {
			this.#picked = { ...this.#picked, sessionId };
		}
		if (this.#fallbackRoutedFor === previousSessionId) {
			this.#fallbackRoutedFor = sessionId;
		}
		if (this.#runFallback?.sessionId === previousSessionId) {
			this.#runFallback = { ...this.#runFallback, sessionId };
		}
		// A cloned transcript names what its source named, so a pending move and the named model carry over.
		if (this.#servingChange?.sessionId === previousSessionId) {
			this.#servingChange = { ...this.#servingChange, sessionId };
		}
		if (this.#contextServing?.sessionId === previousSessionId) {
			this.#contextServing = { ...this.#contextServing, sessionId };
		}
		if (this.#demotedReasoningOmittedFor === previousSessionId) {
			this.#demotedReasoningOmittedFor = sessionId;
		}
		if (this.#changedDuringRun === previousSessionId) {
			this.#changedDuringRun = sessionId;
		}
	}

	/** Resets per-prompt recovery counters, terminal-stop acceptance, and the kept turns. */
	resetForNewPrompt(): void {
		this.#emptyStopRetryCount = 0;
		this.#unexpectedStopRetryCount = 0;
		this.#preciseCorrectionCount = 0;
		this.#lastPrecisePrediction = undefined;
		this.#yieldAskCount = 0;
		this.#malformedFunctionCallRetryCount = 0;
		this.#streamStallContinueCount = 0;
		this.#keyCommandRetryCount = 0;
		this.#acceptTerminalEmptyStopForPrompt = false;
		this.#activeFallbackCreditRedemption = undefined;
		this.#keptTurns = [];
		this.#usageLimitFailedCredentialIds.clear();
		this.#rateLimitWaitedMs = 0;
	}

	/** Resets precise-mode auto-correction tracking (on abort or mode exit). */
	resetPreciseCorrectionCount(): void {
		this.#preciseCorrectionCount = 0;
		this.#lastPrecisePrediction = undefined;
	}

	/** Sets whether one terminal empty stop is accepted for the current prompt. */
	setAcceptTerminalEmptyStop(accept: boolean): void {
		this.#acceptTerminalEmptyStopForPrompt = accept;
	}

	/** Consumes any queued Anthropic fallback credit handle for the retry turn. */
	consumeActiveFallbackCreditRedemption(targetModel?: Model): AnthropicFallbackCreditHandle | undefined {
		const active = this.#activeFallbackCreditRedemption;
		if (!active) return undefined;
		if (targetModel && `${targetModel.provider}/${targetModel.id}` !== active.targetSelector) {
			return undefined;
		}
		this.#activeFallbackCreditRedemption = undefined;
		if (Date.now() >= active.handle.expiresAt) {
			return undefined;
		}
		return active.handle;
	}

	/**
	 * Whether a request to `model` leaves other models' reasoning out of its
	 * input: this session turned it off after a refusal (in this process, or
	 * recorded on the branch it resumed), and `model`'s classifier refuses
	 * reasoning replayed as text, per the catalog or because it refused it.
	 */
	omitsDemotedReasoning(model: Model): boolean {
		const sessionManager = this.#host.sessionManager;
		const sessionId = sessionManager.getSessionId();
		if (this.#demotedReasoningRestoredFor !== sessionId) {
			this.#demotedReasoningRestoredFor = sessionId;
			const refusedModels = demotedReasoningRefusals(sessionManager.getBranchView());
			if (refusedModels.size > 0) {
				this.#demotedReasoningOmittedFor = sessionId;
				this.#demotedReasoningRefusedModels = refusedModels;
			}
		}
		return this.#omitsDemotedReasoningFor(model, sessionId);
	}

	#omitsDemotedReasoningFor(model: Model, sessionId: string): boolean {
		return (
			this.#demotedReasoningOmittedFor === sessionId &&
			(resolveCatalogPolicy(model).classifierCotExtraction === true ||
				this.#demotedReasoningRefusedModels.has(`${model.provider}/${model.id}`))
		);
	}

	/**
	 * Records which model produced this turn, re-arms the one-shot Responses
	 * request-body-timeout recovery, marks an active fallback as having served,
	 * marks `continued` the kept turns this turn continued from, and closes a
	 * successful retry saga, annotating recovered persisted errors in the same
	 * write.
	 */
	async onAssistantSettledSuccessfully(message: AssistantMessage): Promise<void> {
		if (!assistantTurnProducedOutput(message)) {
			return;
		}
		// A turn that produced output is forward progress: later history growth is
		// new, so the next exact full-replay body-read timeout gets its own single
		// shake-and-retry. Back-to-back timeouts never reach this point, so the
		// one-shot bound on an unchanged-request loop is unaffected.
		this.#requestBodyReadTimeoutRecoveryPromptSequence = undefined;
		const model = this.#host.model();
		const sessionId = this.#host.sessionManager.getSessionId();
		// A run that kept its fallback past a change of the requested model served this turn on that fallback.
		const runFallback = this.#runFallback?.sessionId === sessionId ? this.#runFallback.routed : undefined;
		if (model) {
			const level = this.#servingThinkingLevel();
			this.#lastServed = {
				attribution: {
					selector: formatRetryFallbackSelector(model, level),
					modelIdentity: formatModelStringWithRouting(model),
					thinkingLevel: level,
					isFallback: this.#fallbackRouted || runFallback !== undefined || this.#servingSelectorFallback(),
					contextWindow: model.contextWindow,
				},
				sessionId,
			};
			// The pick answered, or a later swap served instead: attribution is current again. A turn of the
			// run that was in flight when the pick came leaves it pending.
			if (this.#withPick(this.#lastServed.attribution).picked === undefined) this.#picked = undefined;
			this.#pickedCache = undefined;
		}
		if (model) await this.#announceServingChange(this.#lastServed!.attribution);
		// Independent of the retry saga below: a usage-aware fallback is applied
		// before a request without ever incrementing `#retryAttempt`, and it still
		// owns every turn it serves. Gating this on the saga left such a fallback
		// permanently unproven, hiding it from observers for the whole session.
		const routedFallback = runFallback ?? this.#routedFallback;
		if (routedFallback && !routedFallback.served && model) {
			routedFallback.served = true;
			// A selector's fallback records its first answer, so a resumed session reads it back
			// ({@link #announceSelectorFallback}) and takes no reply another route gave after the change for it.
			if (routedFallback.changeId !== undefined) {
				this.#host.sessionManager.appendCustomEntry(SELECTOR_FALLBACK_SERVED_ENTRY_TYPE, {
					entryId: routedFallback.changeId,
				});
			}
			await this.#host.emitSessionEvent({
				type: "retry_fallback_succeeded",
				model:
					this.#lastServed?.attribution.selector ??
					formatRetryFallbackSelector(model, this.#servingThinkingLevel()),
				role: routedFallback.role,
			});
		}
		if (this.#retryAttempt === 0) {
			this.#rateLimitWaitedMs = 0;
			await this.#writeRecoveryStamps(await this.#continuedStamps());
			return;
		}
		await this.#closeRetrySaga(
			{ success: true, attempt: this.#retryAttempt },
			{ retryErrors: { status: "recovered", supersedingMessage: message } },
		);
	}

	/** Closes a failed retry saga when no compaction continuation took ownership. */
	async onErrorSettledWithoutRetry(message: AssistantMessage, compaction: RecoveryCompactionResult): Promise<void> {
		if (message.stopReason !== "error" || this.#retryAttempt === 0 || compaction.continuationScheduled) return;
		const attempt = this.#retryAttempt;
		// Taking the saga also ends the continuation of a rate-limited answer (`resolveRetry`).
		const retriedTurn = this.#retriedTurn;
		const saga = this.#takeRetrySaga();
		try {
			// The usage check refused the retry before its request, as it does before dispatch: the retry failed locally.
			await this.#host.emitSessionEvent(
				retriedTurn && this.#isUsagePreflightBlocked(message)
					? {
							type: "auto_retry_end",
							success: false,
							attempt,
							finalError: retryContinuationFailedLocally(message.errorMessage ?? "Unknown error", retriedTurn),
						}
					: {
							type: "auto_retry_end",
							success: false,
							attempt,
							finalError: message.errorMessage,
							kind: retryFailureKind(message.errorId),
						},
			);
		} finally {
			saga.release();
		}
	}

	/** Persists an otherwise skipped terminal empty error turn. */
	persistTerminalEmptyErrorTurn(message: AssistantMessage): Promise<void> {
		return this.#persistTerminalEmptyErrorTurn(message);
	}

	/** The latest answer without content that recovery stopped asking again for. */
	get abandonedAnswer(): AbandonedAnswer | undefined {
		return this.#abandonedAnswer;
	}

	/** The latest turn the limit on its rate-limit waits ended after its provider named a time for a new try. */
	get rateLimitEnd(): RateLimitEnd | undefined {
		return this.#rateLimitEnd;
	}

	/** Whether `message` is a failed attempt that a stop ended during its wait for a retry; its turn is aborted, not failed. */
	isStoppedAttempt(message: AssistantMessage): boolean {
		return this.#attemptMarks.get(message)?.stopped === true;
	}

	/** Records that `loopAnswer`, the loop's own message, and `held`, the copy live history holds, are one attempt. */
	noteLoopAnswer(held: AssistantMessage, loopAnswer: AssistantMessage): void {
		this.#attemptMarks.set(loopAnswer, this.#attemptMark(held));
	}

	#attemptMark(message: AssistantMessage): { stopped: boolean } {
		let mark = this.#attemptMarks.get(message);
		if (!mark) {
			mark = { stopped: false };
			this.#attemptMarks.set(message, mark);
		}
		return mark;
	}

	/** Handles empty terminal assistant turns and schedules bounded recovery. */
	handleEmptyAssistantStop(message: AssistantMessage): Promise<"continue" | "terminal" | undefined> {
		return this.#handleEmptyAssistantStop(message);
	}

	/** Classifies suspicious terminal stops and schedules bounded recovery. */
	handleUnexpectedAssistantStop(message: AssistantMessage): Promise<boolean> {
		return this.#handleUnexpectedAssistantStop(message);
	}

	/**
	 * In `/precise` mode, predict the likely user follow-up and ask Jev whether
	 * the turn cut corners; schedules bounded auto-continuation before the run
	 * settles and marks the session done.
	 */
	handlePreciseModeStop(message: AssistantMessage): Promise<boolean> {
		return this.#handlePreciseModeStop(message);
	}

	/** Whether a turn-end yield-to-ask check or dialog is currently active. */
	get hasPendingYieldAsk(): boolean {
		return this.#yieldAskAbortController !== undefined;
	}

	/**
	 * Synchronously abort any in-flight yield-to-ask classification, extraction,
	 * or mounted form dialog (e.g., when the operator sends a new prompt or aborts).
	 */
	cancelPendingYieldAsk(): boolean {
		const controller = this.#yieldAskAbortController;
		if (!controller) return false;
		this.#yieldAskAbortController = undefined;
		controller.abort("superseded");
		return true;
	}

	/**
	 * Continue past a provider-rejected function call that the replay-based
	 * retry declined. Gemini reports `MALFORMED_FUNCTION_CALL` when the model
	 * transcribes the call as text (`call:default_api:read{…}`, a tool_code
	 * fence) instead of emitting a structured call; the text is already
	 * rendered, so {@link isRetryableError} refuses to replay the turn and the
	 * session stopped on a pinned error. Nothing ran and nothing needs
	 * replaying: keep the failed turn in context so the model sees its own
	 * output, append a hidden corrective reminder, and resume; once a
	 * continuation succeeds, the turn is marked `continued` if the live context
	 * still holds it, so a context rebuilt from the session keeps it, and the
	 * reminder after it, too. An Anthropic schema enforcement failure after
	 * committed text takes the same path.
	 * Bounded per prompt; past the cap the error surfaces as before.
	 */
	handleMalformedFunctionCallStop(message: AssistantMessage): boolean {
		if (message.stopReason !== "error") return false;
		const id = this.#classifyRetryMessage(message);
		const schemaEnforcementFailure = isSchemaEnforcementFailure(message);
		if (!schemaEnforcementFailure && !AIError.is(id, AIError.Flag.MalformedFunctionCall)) {
			this.#malformedFunctionCallRetryCount = 0;
			return false;
		}
		if (this.#host.abortInProgress() || this.#host.isDisposed()) return false;

		this.#malformedFunctionCallRetryCount++;
		if (this.#malformedFunctionCallRetryCount > MALFORMED_FUNCTION_CALL_MAX_RETRIES) {
			logger.warn("Assistant kept emitting malformed function calls after retry cap", {
				attempts: this.#malformedFunctionCallRetryCount - 1,
				model: message.model,
				provider: message.provider,
			});
			this.#malformedFunctionCallRetryCount = 0;
			return false;
		}

		logger.info("Malformed function call; continuing with corrective reminder", {
			attempt: this.#malformedFunctionCallRetryCount,
			model: message.model,
			provider: message.provider,
		});
		this.#appendContinueReminder(
			message,
			schemaEnforcementFailure ? schemaEnforcementRetryTemplate : malformedFunctionCallRetryTemplate,
			this.#malformedFunctionCallRetryCount,
			MALFORMED_FUNCTION_CALL_MAX_RETRIES,
		);
		this.#keepTurn(message);
		this.#host.scheduleAgentContinue({
			source: "malformed-function-call-retry",
			generation: this.#host.promptGeneration(),
		});
		return true;
	}

	/**
	 * Continue past a mid-stream transport failure (idle stall, HTTP/2 reset,
	 * premature close, socket closed mid-body) that hit a text-only turn after
	 * its text rendered. {@link isRetryableError} refuses to replay committed
	 * text, and {@link classifyResolvedInterruptedToolTurn} only resumes turns
	 * with tool calls, so the session used to stop on a pinned error. Resuming
	 * from the trailing assistant message would be a prefill, which newer Claude
	 * models reject: keep the partial turn in context, append a hidden reminder
	 * to pick up where the text stopped, and continue; once a continuation
	 * succeeds, the turn is marked `continued` if the live context still holds
	 * it, so a context rebuilt from the session keeps it, and the reminder after
	 * it, too.
	 * Honors `retry.enabled`; bounded per prompt, past the cap the error
	 * surfaces as before.
	 * A socket close counts here but not for tool turns: without tool calls there
	 * is no executed side effect whose resumption policy it could change. So does a
	 * Codex native-lane steer rejection: the server dropped the response over our
	 * own `response.steer`, and the rejected steer drains as ordinary input next.
	 */
	handleCommittedTextStreamStall(message: AssistantMessage): boolean {
		// Only a failure is classified: classification writes `errorId` onto the
		// reply, and a completed turn's reply is already stored without one. A
		// steer rejection is a failure by its text, whatever its stop reason.
		const steerRejected = AIError.isCodexSteerRejection(message);
		if (message.stopReason !== "error" && !steerRejected) {
			this.#streamStallContinueCount = 0;
			return false;
		}
		const id = this.#classifyRetryMessage(message);
		const socketClosed =
			message.stopReason === "error" &&
			AIError.retriable(id) &&
			!this.#host.streamingEditAbortTriggered() &&
			isUnexpectedSocketCloseMessage(message.errorMessage ?? "");
		if (!socketClosed && !steerRejected && !this.#isMidStreamTransportFailure(message, id)) {
			this.#streamStallContinueCount = 0;
			return false;
		}
		if (!this.autoRetryEnabled || this.#host.abortInProgress() || this.#host.isDisposed()) return false;
		if (this.#host.textOutput() === "buffered" || !isTextOnlyTurn(message)) return false;

		this.#streamStallContinueCount++;
		if (this.#streamStallContinueCount > STREAM_STALL_CONTINUE_MAX_RETRIES) {
			logger.warn("Stream kept stalling after committed text past retry cap", {
				attempts: this.#streamStallContinueCount - 1,
				model: message.model,
				provider: message.provider,
			});
			this.#streamStallContinueCount = 0;
			return false;
		}

		logger.info("Stream failed after committed text; continuing with resume reminder", {
			attempt: this.#streamStallContinueCount,
			model: message.model,
			provider: message.provider,
			errorMessage: message.errorMessage,
		});
		this.#appendContinueReminder(
			message,
			streamStallContinueTemplate,
			this.#streamStallContinueCount,
			STREAM_STALL_CONTINUE_MAX_RETRIES,
		);
		this.#keepTurn(message);
		this.#host.scheduleAgentContinue({
			source: "stream-stall-continue",
			generation: this.#host.promptGeneration(),
		});
		return true;
	}

	/**
	 * A rate limit that ended a turn after its text rendered: a text-only turn,
	 * or one whose tool calls all have results: a real one for a call that ran,
	 * a synthetic `executed: false` one the agent loop pairs with a call that
	 * did not, so a continuation reissues only the calls that never ran and
	 * repeats nothing. The turn cannot be sent again, since its text is shown,
	 * so {@link handleRetryableError} with `continueCommittedText` waits the
	 * limit out on this model and then continues the answer.
	 */
	isCommittedTextRateLimit(message: AssistantMessage): boolean {
		if (message.stopReason !== "error" || !this.#isRateLimit(message)) return false;
		if (!this.autoRetryEnabled || this.#host.abortInProgress() || this.#host.isDisposed()) return false;
		if (this.#host.textOutput() === "buffered") return false;
		return isTextOnlyTurn(message) || this.#toolCallsResolved(message);
	}

	/**
	 * Whether `message` failed on a rate limit: an HTTP 429 that is not a usage
	 * limit. `id` is its retry classification, computed here when not given.
	 */
	#isRateLimit(message: AssistantMessage, id?: number): boolean {
		return (
			message.errorStatus === 429 && !AIError.is(id ?? this.#classifyRetryMessage(message), AIError.Flag.UsageLimit)
		);
	}

	/**
	 * Appends the reminder that continues `turn`, a failed turn kept in
	 * context, to the live context: pick up where it stopped, `template` says
	 * why. A hidden custom message, so the model gets it as a developer message
	 * and the transcript draws nothing; recorded after the turn's entry, so a
	 * context rebuilt from the session holds it where the live one does.
	 */
	#appendContinueReminder(turn: AssistantMessage, template: string, retryCount: number, maxRetries: number): void {
		const messages = this.#host.agent.state.messages;
		const previous = messages[messages.length - 1];
		const reminder: CustomMessage = {
			role: "custom",
			customType: CONTINUE_REMINDER_MESSAGE_TYPE,
			content: prompt.render(template, { retryCount, maxRetries }),
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		};
		this.#host.agent.appendMessage(reminder);
		void this.#recordContinueReminder(turn, previous, reminder).catch(error =>
			logger.warn("Failed to record a continue reminder in the session", {
				error: error instanceof Error ? error.message : String(error),
			}),
		);
	}

	/**
	 * Records `reminder` in the session once the entries of `turn` and of
	 * `previous` (the live message before the reminder: the turn, or a tool
	 * result after it) are written. In AgentSession their persistence slots
	 * have settled by the time the run's `agent_end` gets here; the wait guards
	 * a host where a slot has not, so the reminder never lands in front of the
	 * turn. Nothing is recorded when the branch's last message, tool results
	 * aside, is not the turn (it was never written, or the session changed),
	 * since the reminder would follow something else.
	 */
	async #recordContinueReminder(
		turn: AssistantMessage,
		previous: AgentMessage | undefined,
		reminder: CustomMessage,
	): Promise<void> {
		await this.#host.waitForSessionMessagePersistence(turn);
		if (previous && previous !== turn) await this.#host.waitForSessionMessagePersistence(previous);
		const persistenceKey = sessionMessagePersistenceKey(turn);
		if (persistenceKey === undefined) return;
		const sessionManager = this.#host.sessionManager;
		const entryId = this.#host.persistedAssistantEntryId(turn);
		if (!endsOnTurn(storedLastMessage(sessionManager.getBranchView()), entryId, persistenceKey)) return;
		sessionManager.appendCustomMessageEntry(
			reminder.customType,
			reminder.content,
			reminder.display,
			undefined,
			reminder.attribution,
			reminder.timestamp,
		);
	}

	/** Removes a persisted failed assistant turn after its persistence slot settles ({@link discardAssistantTurn}). */
	async dropPersistedAssistantTurn(message: AssistantMessage): Promise<void> {
		await this.#host.waitForSessionMessagePersistence(message);
		this.discardAssistantTurn(message);
	}

	/**
	 * {@link dropPersistedAssistantTurn}, with the move past the turn persisted at once: a branch marker
	 * (`discardEntryDurably`) moves the leaf on disk, so the turn cannot resurface on reload or after a process kill
	 * when this path appends no successor, and the rows kept after the turn follow the marker.
	 */
	async dropPersistedAssistantTurnDurably(message: AssistantMessage): Promise<void> {
		await this.#host.waitForSessionMessagePersistence(message);
		const dropped = this.#takeOutAssistantTurn(message);
		if (dropped) await this.#host.sessionManager.discardEntryDurably(dropped.entryId, dropped.kept);
	}

	/**
	 * Durably records that the live context dropped `message`, a stored failed turn that no retry answers and no later
	 * row records (a `retry-replaced-turn` entry with `dropped: true`), so a rebuild drops it too while a manual Retry
	 * may still select it until Retry's own entry marks it replaced. A no-op for a turn that did not fail, one the
	 * live context still holds, one the session never stored, and one a `retry-replaced-turn` entry already marks.
	 */
	async recordDroppedTurn(message: AssistantMessage): Promise<void> {
		if (message.stopReason !== "error" && message.stopReason !== "aborted") return;
		if (
			this.#host.agent.state.messages.some(
				candidate => candidate.role === "assistant" && this.#isSameAssistantMessage(candidate, message),
			)
		) {
			return;
		}
		await this.#recordRetryReplacedTurn(message, { dropped: true });
	}

	/** Runs recovery compaction and restores the failed turn when no rewrite occurs. */
	runRecoveryCompactionWithRollback(
		reason: "overflow" | "incomplete",
		message: AssistantMessage,
		options: {
			autoContinue: boolean;
			triggerContextTokens?: number;
			excludeMediaMethods?: boolean;
			suppressContinuation?: boolean;
		},
	): Promise<RecoveryCompactionResult> {
		return this.#runRecoveryCompactionWithRollback(reason, message, options);
	}

	/**
	 * When the provider said its usage limit lifts, from the newest usage-limit failure on
	 * `provider`: the error's retry-after hint (merged with the stored credential block) or the
	 * usage report's window reset. Undefined once that moment passed or when only a guess exists.
	 */
	usageLimitResetAt(provider: string, nowMs = Date.now()): number | undefined {
		const at = this.#usageLimitResetAt.get(provider);
		return at !== undefined && at > nowMs ? at : undefined;
	}

	#noteUsageLimitResetAt(provider: string, parsedRetryAfterMs: number | undefined, outcome: UsageLimitOutcome): void {
		const at =
			parsedRetryAfterMs !== undefined
				? (outcome.blockedUntilMs ?? Date.now() + parsedRetryAfterMs)
				: outcome.reportResetAtMs;
		if (at !== undefined) this.#usageLimitResetAt.set(provider, at);
	}

	/**
	 * Applies model fallback policy from live usage health before a model call: a spent route is cooled
	 * (no switch), so the guard holds the call and the next run's route hook serves on the fallback.
	 */
	maybeApplyUsageAwareFallback(signal: AbortSignal, confirmer?: UsageFallbackConfirmer): Promise<boolean> {
		return this.#maybeApplyUsageAwareFallback(signal, confirmer);
	}

	/** Applies automatic retry, credential rotation, and model fallback policy. */
	handleRetryableError(message: AssistantMessage, options?: RetryPolicyOptions): Promise<boolean> {
		return this.#handleRetryableError(message, options);
	}

	/**
	 * Whether the session left `provider`, the provider `message`'s request went to: the route now serving is
	 * another provider's, or the requested model changed after that request went out (a person's choice during the
	 * run, which keeps the run's route) and names another provider, which the next run goes to. A usage limit of
	 * such a request is the old provider's: it marks no credential the session uses and spends none of its retries.
	 */
	#sessionLeftProvider(provider: string, message: AssistantMessage, serving: Model): boolean {
		if (provider !== serving.provider) return true;
		const requested = this.#host.requestedModel();
		return (
			requested !== undefined &&
			requested.provider !== provider &&
			this.#requestedChangedAt !== undefined &&
			this.#requestedChangedAt >= message.timestamp
		);
	}

	/**
	 * Records a usage-limit failure before replay eligibility decides whether the
	 * failed turn may be discarded. Returns whether credential recovery switched
	 * the active account.
	 */
	async recordUsageLimitOutcome(message: AssistantMessage): Promise<boolean> {
		if (message.stopReason !== "error") return false;
		// A `cyber_policy` refusal takes precedence over quota accounting: an error flagged both must not mark or
		// rotate the credential, since the refusal judges the content and no credential cures it.
		if (AIError.isCyberPolicyRefusal(message)) return false;
		const id = this.#classifyRetryMessage(message);
		const activeModel = this.#host.model();
		if (!activeModel || !AIError.is(id, AIError.Flag.UsageLimit)) return false;
		if (AIError.isSignedContentRejection(activeModel.api, message)) return false;
		// Only the request-time provider proves a delayed error belongs to the old pool.
		const requestProvider = (message as IssuedProviderAssistantMessage)[kUsageLimitRequestProvider];
		if (requestProvider !== undefined && this.#sessionLeftProvider(requestProvider, message, activeModel))
			return false;

		let recorded = this.#usageLimitOutcomes.get(message);
		if (!recorded) {
			const errorMessage = message.errorMessage || "Unknown error";
			const parsedRetryAfterMs = this.#parseRetryAfterMsFromError(errorMessage, message.errorRetryAfterMs);
			const retryAfterMs =
				parsedRetryAfterMs ??
				calculateRateLimitBackoffMs(parseRateLimitReason(errorMessage, message.errorRetryAfterMs));
			recorded = (async (): Promise<UsageLimitOutcome> => {
				// This runs on the agent_end path: a stalled usage report or
				// sibling probe must never hold the run's terminal event. Bound the
				// bookkeeping and treat a timeout as "no usage report", so the
				// retry policy falls back to the retry-after hint.
				const bookkeepingTimeout = AbortSignal.timeout(USAGE_LIMIT_BOOKKEEPING_TIMEOUT_MS);
				try {
					const outcome = await this.#host.modelRegistry.authStorage.limits.markReached(
						activeModel.provider,
						this.#host.sessionId(),
						{
							retryAfterMs,
							// Provider-stated timing only when the error text parsed;
							// the 30-minute fallback is a guess.
							providerTimed: parsedRetryAfterMs !== undefined,
							modelScoped: AIError.isModelScopedLimit(message),
							baseUrl: activeModel.baseUrl,
							modelId: activeModel.id,
							signal: bookkeepingTimeout,
						},
					);
					const recordedOutcome: UsageLimitOutcome = {
						switchedCredential: outcome.switched,
						retryAfterMs,
						retryAtMs: outcome.retryAtMs,
						blockedUntilMs: outcome.blockedUntilMs,
						priorBlockedUntilMs: outcome.priorBlockedUntilMs,
						priorBlockedUntilTimed: outcome.priorBlockedUntilTimed,
						reportResetAtMs: outcome.reportResetAtMs,
					};
					this.#noteUsageLimitResetAt(activeModel.provider, parsedRetryAfterMs, recordedOutcome);
					return recordedOutcome;
				} catch (error) {
					if (!bookkeepingTimeout.aborted) throw error;
					const recordedOutcome: UsageLimitOutcome = {
						switchedCredential: false,
						retryAfterMs,
						retryAtMs: undefined,
						blockedUntilMs: undefined,
						priorBlockedUntilMs: undefined,
						priorBlockedUntilTimed: undefined,
						reportResetAtMs: undefined,
					};
					this.#noteUsageLimitResetAt(activeModel.provider, parsedRetryAfterMs, recordedOutcome);
					return recordedOutcome;
				}
			})();
			this.#usageLimitOutcomes.set(message, recorded);
		}
		return (await recorded).switchedCredential;
	}

	/**
	 * A refused pass must not claim the agent or arm ownership of an unrelated run.
	 * `beforeClaim` identifies the next claim attempt; `onClaimed` confirms ownership before that run settles.
	 */
	promptAgentWithIdleRetry(
		messages: AgentMessage[],
		options: { toolChoice?: ToolChoice } | undefined,
		onClaimed: () => void,
		beforeClaim: (() => void) | undefined,
		isClaimRefused: () => boolean,
	): Promise<boolean> {
		return this.#promptAgentWithIdleRetry(messages, options, onClaimed, beforeClaim, isClaimRefused);
	}

	/**
	 * Parses provider retry and rate-limit reset hints into a delay: hints in
	 * the provider's own error text (`errorMessage`, never the display text) and
	 * the delay its response headers asked for (`errorRetryAfterMs`).
	 */
	parseRetryAfterMsFromError(errorMessage: string, headerRetryAfterMs?: number): number | undefined {
		return this.#parseRetryAfterMsFromError(errorMessage, headerRetryAfterMs);
	}

	/**
	 * The selector key a refusal records for `refusalWalkRepeats`: `provider/id` without the
	 * thinking level, so the current selector (`…:high`) matches the same model refused at any level.
	 */
	#refusalWalkKey(selector: string): string {
		const parsed = parseRetryFallbackSelector(selector, this.#host.modelRegistry);
		return parsed ? formatRetryFallbackBaseSelector(parsed) : selector;
	}

	/**
	 * Whether `model` refused in the current retry saga, under any name: by its `provider/id`,
	 * which every spelling and route that resolves to it shares (an alias such as `pi/default`,
	 * an id without the catalog revision suffix, `@upstream`), or by one of its product keys
	 * (`productIdentityKeys`), which the same model served by another provider or on another
	 * route shares.
	 */
	#refusedInTurn(model: Model): boolean {
		if (this.#refusedModels.has(`${model.provider}/${model.id}`)) return true;
		if (this.#refusedIdentities.size === 0) return false;
		return productIdentityKeys(model).some(key => this.#refusedIdentities.has(key));
	}

	/** Records `model`, the model a classifier refusal came from, by every key `#refusedInTurn` reads. */
	#recordRefusedModel(model: Model): void {
		this.#refusedModels.add(`${model.provider}/${model.id}`);
		for (const key of productIdentityKeys(model)) this.#refusedIdentities.add(key);
	}

	/** Undoes {@link #recordRefusedModel} for a model the saga sends one more request to. */
	#forgetRefusedModel(model: Model): void {
		this.#refusedModels.delete(`${model.provider}/${model.id}`);
		for (const key of productIdentityKeys(model)) this.#refusedIdentities.delete(key);
	}

	/** The turn's walk holds every route choice reads (`routeRequest`): the refused models and the held routes, sorted. */
	routeHolds(): RouteHolds {
		return { refusedModels: [...this.#refusedModels].sort(), heldRoutes: [...this.#heldRoutes].sort() };
	}

	/**
	 * Resolve the retry promise; end its refusal walk and continuation of a rate-limited answer. An end of a
	 * saga that awaits takes the saga first ({@link #takeRetrySaga}).
	 */
	resolveRetry(): void {
		this.#refusalWalkTried.clear();
		this.#reasoningRefusalRetriedModel = undefined;
		this.#heldRoutes.clear();
		this.#refusedModels.clear();
		this.#refusedIdentities.clear();
		this.#walkExcludedProvider = undefined;
		this.#refusalWalk = new RefusalWalk();
		this.#accountPolicyRotationsRemaining.clear();
		this.#continuingCommittedText = false;
		this.#rateLimitWaitedMs = 0;
		if (this.#retryResolve) {
			this.#retryResolve();
			this.#retryResolve = undefined;
			this.#retryPromise = undefined;
		}
	}

	/**
	 * Ends the retry saga an abort cut short while its retried request ran. Nothing else closes it:
	 * without this the announced retry never gets its `auto_retry_end`, and the next turn's saga
	 * starts with the aborted one's attempts spent, so a refusal in it gets no same-model retry.
	 * The aborted request already left its own record, so no stopped-turn record is added.
	 */
	async resolveAbortedRetry(aborted: AssistantMessage): Promise<void> {
		if (this.#retryAttempt === 0) {
			this.resolveRetry();
			return;
		}
		await this.#endCancelledRetry(aborted, false);
	}

	/**
	 * Ends a retry saga: records its outcome in the session (the terminal empty
	 * error turn, the annotations on the attempts it retried), publishes
	 * `auto_retry_end`, then resolves `retryPromise`. The close takes the saga
	 * before its first await ({@link #takeRetrySaga}): a reply that settles while
	 * the outcome is written finds no open saga and does not close it a second
	 * time, and a saga that starts meanwhile keeps its own attempt count, errors,
	 * refusal walk and retry promise.
	 * Publishing and releasing run in `finally`, so a session write that throws
	 * (a full disk, an unwritable transcript) still ends the saga before its
	 * error propagates. Left pending, `retryPromise` keeps the in-flight prompt
	 * waiting for a retry that never runs: the session reports streaming for
	 * good and queues every later message as a steer that never drains.
	 */
	async #closeRetrySaga(
		end: RetrySagaEnd,
		record: { terminalTurn?: AssistantMessage; retryErrors?: RetryErrorCompletion },
	): Promise<void> {
		const saga = this.#takeRetrySaga();
		const settled = Promise.withResolvers<void>();
		const extensionWaitReleased = Promise.withResolvers<void>();
		const closing = { settled: settled.promise, releaseExtensionWait: extensionWaitReleased.resolve };
		this.#closingRetry = closing;
		if (this.#host.abortInProgress()) extensionWaitReleased.resolve();
		let retryErrors: RetryErrorUpdate[] | undefined;
		try {
			if (record.terminalTurn) await this.persistTerminalEmptyErrorTurn(record.terminalTurn);
			if (record.retryErrors) {
				retryErrors = await this.#markPendingRetryErrors(saga.pendingRetryErrors, record.retryErrors);
			}
		} finally {
			try {
				const delivery = this.#host.emitSessionEvent({
					type: "auto_retry_end",
					...end,
					...(retryErrors ? { retryErrors } : {}),
				});
				const released = extensionWaitReleased.promise.then(() => {
					// Abort stopped waiting on extension observers; nothing awaits this delivery any more.
					delivery.catch(error => {
						logger.warn("Retry end extension delivery failed after abort", {
							error: error instanceof Error ? error.message : String(error),
						});
					});
				});
				await Promise.race([delivery, released]);
			} finally {
				if (this.#closingRetry === closing) this.#closingRetry = undefined;
				saga.release();
				settled.resolve();
			}
		}
	}

	/**
	 * Takes the current retry saga for an end that awaits (a close that writes the
	 * saga's outcome, a cancelled wait, the publishing of `auto_retry_end`), before
	 * its first await: sets the attempt count to 0, takes the pending errors,
	 * clears the refusal walk and detaches the retry promise. `release` resolves
	 * that promise once the end is done. A reply that settles meanwhile finds no
	 * open saga, and a saga that starts meanwhile makes a promise, a walk and an
	 * attempt count of its own, which this end neither resolves nor clears.
	 */
	#takeRetrySaga(): { pendingRetryErrors: PendingRetryError[]; release: () => void } {
		this.#retryAttempt = 0;
		this.#retriedTurn = undefined;
		const pendingRetryErrors = this.#pendingRetryErrors;
		this.#clearPendingRetryErrors();
		const promise = this.#retryPromise;
		const resolve = this.#retryResolve;
		// Detached first, so resolveRetry() clears only the walk.
		this.#retryResolve = undefined;
		this.resolveRetry();
		return {
			pendingRetryErrors,
			release: () => {
				resolve?.();
				if (this.#retryPromise === promise) this.#retryPromise = undefined;
			},
		};
	}

	#clearPendingRetryErrors(): void {
		this.#pendingRetryErrors = [];
	}

	/**
	 * Each failed reply a walk wrote and then dropped ({@link continueOnNextRoute}), with the failure text it wrote. The
	 * reply is off the branch, where the already-persisted check does not look, and a stop or a failed continuation
	 * would write it again. Only the walk records here: another path that moves the branch past a written turn and then
	 * writes it again on purpose (a recovery compaction that freed nothing, before its dead end) still writes it.
	 */
	readonly #walkDroppedTurns = new WeakMap<AssistantMessage, string | undefined>();

	/**
	 * Durably record a terminal empty error turn (`stopReason: "error"` with no
	 * substantive content) that `#persistSessionMessageIfMissing` skipped, so the
	 * session JSONL keeps a record of why the run stopped instead of ending at the
	 * last tool result. A no-op for non-empty/non-error turns and idempotent via
	 * the already-persisted guard; the turn is dropped from active context by the
	 * caller (or `isProviderRefusalMessage`/`isEmptyErrorTurn` filters) so it is
	 * never replayed on the wire. Used by the retry-lifecycle dead-ends and the
	 * non-retry terminal error tail.
	 */
	async #persistTerminalEmptyErrorTurn(message: AssistantMessage): Promise<void> {
		await this.#host.waitForSessionMessagePersistence(message);
		if (!isEmptyErrorTurn(message)) return;
		if (this.#walkDroppedTurns.has(message) && this.#walkDroppedTurns.get(message) === message.errorMessage) {
			return;
		}
		if (this.#host.sessionMessageAlreadyPersisted(message)) return;
		await settleRequestCapture(message);
		if (this.#host.sessionMessageAlreadyPersisted(message)) return;
		this.#host.appendSessionMessage(message);
	}

	#retryRecoveryKind(
		id: number,
		switchedCredential: boolean,
		switchedModel: boolean,
		delayMs: number,
	): AssistantRetryRecoveryKind {
		if (switchedCredential) return "credential";
		if (switchedModel) return "model";
		if (AIError.is(id, AIError.Flag.UsageLimit) && delayMs > 0) return "wait";
		return "plain";
	}

	#retryRecoveryNote(recovery: AssistantRetryRecoveryKind, rateLimited: boolean): string {
		const parts: string[] = [];
		if (rateLimited) {
			parts.push("rate-limited");
		} else if (recovery === "plain") {
			parts.push("error");
		}
		if (recovery === "credential") {
			parts.push("switched account");
		} else if (recovery === "model") {
			parts.push("switched model");
		} else if (recovery === "wait") {
			parts.push("waited");
		}
		parts.push("retried");
		return parts.join("; ");
	}

	async #recordPendingRetryError(
		message: AssistantMessage,
		id: number,
		options: { switchedCredential: boolean; switchedModel: boolean; delayMs: number },
	): Promise<void> {
		await this.persistTerminalEmptyErrorTurn(message);
		const persistenceKey = sessionMessagePersistenceKey(message);
		if (!persistenceKey) return;
		const isFailedTurnEntry = (entry: SessionEntry): boolean =>
			entry.type === "message" &&
			entry.message.role === "assistant" &&
			sessionMessagePersistenceKey(entry.message) === persistenceKey &&
			(sameMessageContent(entry.message, message) || this.#isSameAssistantMessage(entry.message, message));
		const branch = this.#host.sessionManager.getBranchView();
		const branchEntry = branch.findLast(isFailedTurnEntry);
		if (!branchEntry) return;
		if (this.#pendingRetryErrors.some(error => error.entryId === branchEntry.id)) return;
		const rateLimited = AIError.is(id, AIError.Flag.UsageLimit);
		const recovery = this.#retryRecoveryKind(id, options.switchedCredential, options.switchedModel, options.delayMs);
		const note = this.#retryRecoveryNote(recovery, rateLimited);
		this.#pendingRetryErrors.push({
			entryId: branchEntry.id,
			persistenceKey,
			recovery,
			attempt: this.#retryAttempt,
			note,
		});
	}

	/**
	 * Annotates a closing saga's pending errors with `retryRecovery`. A
	 * recovered saga closes on a successful turn, which also continued from the
	 * kept turns: their `continued` stamps go in the same write.
	 */
	async #markPendingRetryErrors(
		pendingRetryErrors: readonly PendingRetryError[],
		completion: RetryErrorCompletion,
	): Promise<RetryErrorUpdate[]> {
		const stamps = completion.status === "recovered" ? await this.#continuedStamps() : [];
		const branch = this.#host.sessionManager.getBranchView();
		const retryErrors: RetryErrorUpdate[] = [];
		for (const pending of pendingRetryErrors) {
			const target = branchAssistantEntry(branch, pending.entryId, pending.persistenceKey);
			if (!target) continue;
			let retryRecovery: AssistantRetryRecovery;
			if (completion.status === "recovered") {
				retryRecovery = {
					kind: "auto-retry",
					status: "recovered",
					attempt: pending.attempt,
					recoveredAt: new Date().toISOString(),
					recovery: pending.recovery,
					note: pending.note,
					supersededBy: {
						timestamp: completion.supersedingMessage.timestamp,
						...(completion.supersedingMessage.responseId === undefined
							? {}
							: { responseId: completion.supersedingMessage.responseId }),
						provider: completion.supersedingMessage.provider,
						model: completion.supersedingMessage.model,
					},
				};
			} else {
				retryRecovery = {
					kind: "auto-retry",
					status: "superseded",
					attempt: pending.attempt,
					recovery: pending.recovery,
					note: pending.note,
				};
			}
			const stamp = stamps.find(candidate => candidate.entryId === target.entryId);
			if (stamp) {
				stamp.retryRecovery = retryRecovery;
			} else {
				stamps.push({ ...target, retryRecovery });
			}
			retryErrors.push({
				entryId: target.entryId,
				persistenceKey: pending.persistenceKey,
				note: retryRecovery.note,
				retryRecovery,
			});
		}
		await this.#writeRecoveryStamps(stamps);
		return retryErrors;
	}

	/** Remembers `message`, a failed turn kept in context, until a successful turn continues from it. */
	#keepTurn(message: AssistantMessage): void {
		if (!this.#keptTurns.includes(message)) this.#keptTurns.push(message);
	}

	/**
	 * The `continued` stamps for the kept turns a successful turn continued
	 * from: each one the live context still holds (matched by persistence key)
	 * and the current branch records. Forgets every kept turn: one the live
	 * context dropped (a compaction, a switch across a compaction boundary, a
	 * prune) stays unmarked, as the context rebuilt from the session leaves it
	 * out too.
	 */
	async #continuedStamps(): Promise<RecoveryStamp[]> {
		if (this.#keptTurns.length === 0) return [];
		const turns = this.#keptTurns;
		this.#keptTurns = [];
		const liveKeys = new Set<string>();
		for (const message of this.#host.agent.state.messages) {
			if (message.role !== "assistant") continue;
			const key = sessionMessagePersistenceKey(message);
			if (key) liveKeys.add(key);
		}
		const held: { turn: AssistantMessage; persistenceKey: string }[] = [];
		for (const turn of turns) {
			const persistenceKey = sessionMessagePersistenceKey(turn);
			if (persistenceKey === undefined || !liveKeys.has(persistenceKey)) continue;
			await this.#host.waitForSessionMessagePersistence(turn);
			held.push({ turn, persistenceKey });
		}
		const targetOf = (branch: readonly SessionEntry[], { turn, persistenceKey }: (typeof held)[number]) =>
			branchAssistantEntry(branch, this.#host.persistedAssistantEntryId(turn), persistenceKey);
		const branch = this.#host.sessionManager.getBranchView();
		const stamps: RecoveryStamp[] = [];
		for (const turn of held) {
			const target = targetOf(branch, turn);
			if (target && !stamps.some(stamp => stamp.entryId === target.entryId)) {
				stamps.push({ ...target, continued: true });
			}
		}
		return stamps;
	}

	/**
	 * Sets `stamps` on their entries' messages and persists them in one appended
	 * `entry_patch` record (`SessionManager.patchEntries`), whose size follows the
	 * stamps, not the transcript: the write of a closing retry saga's
	 * `retryRecovery`, and of every `continued` mark, whichever continuation kept
	 * the turn.
	 */
	async #writeRecoveryStamps(stamps: readonly RecoveryStamp[]): Promise<void> {
		if (stamps.length === 0) return;
		await this.#host.sessionManager.patchEntries(
			stamps.map(({ entryId, retryRecovery, continued }) => ({ entryId, message: { retryRecovery, continued } })),
		);
	}

	#isRecoverableProviderEmptyOutput(message: AssistantMessage): boolean {
		if (message.stopReason !== "error") return false;
		const id = this.#classifyRetryMessage(message);
		if (!AIError.is(id, AIError.Flag.EmptyResponse)) return false;
		return message.content.every(
			block => block.type === "thinking" || (block.type === "text" && !hasNonWhitespace(block.text)),
		);
	}

	async #handleEmptyAssistantStop(assistantMessage: AssistantMessage): Promise<"continue" | "terminal" | undefined> {
		const providerEmptyOutput = this.#isRecoverableProviderEmptyOutput(assistantMessage);
		if (!isEmptyAssistantStop(assistantMessage) && !providerEmptyOutput) {
			this.#emptyStopRetryCount = 0;
			return undefined;
		}

		if (this.#acceptTerminalEmptyStopForPrompt && assistantMessage.stopReason === "stop") {
			this.#acceptTerminalEmptyStopForPrompt = false;
			await this.#discardAcceptedTerminalEmptyStop(assistantMessage);
			this.#emptyStopRetryCount = 0;
			return undefined;
		}

		this.#emptyStopRetryCount++;
		if (this.#emptyStopRetryCount > EMPTY_STOP_MAX_RETRIES) {
			const attempts = this.#emptyStopRetryCount - 1;
			this.#emptyStopRetryCount = 0;
			const outputTokens = assistantMessage.usage.output;
			const outputTokensExcludingKnownReasoning = Math.max(
				0,
				outputTokens - (assistantMessage.usage.reasoningTokens ?? 0),
			);
			let finalError: string;
			if (providerEmptyOutput) {
				finalError = "Assistant returned no final output after retry cap; try switching models";
			} else if (outputTokensExcludingKnownReasoning > 0 && assistantMessage.content.length === 0) {
				// Report the usage without inferring why no deliverable content arrived.
				const reasoningTokens = assistantMessage.usage.reasoningTokens;
				const reasoningDetail =
					reasoningTokens === undefined
						? ""
						: ` (${reasoningTokens} reasoning token${reasoningTokens === 1 ? "" : "s"})`;
				finalError = `Assistant returned an empty stop after retry cap; provider reported ${outputTokens} output token${outputTokens === 1 ? "" : "s"}${reasoningDetail}, but no text or tool calls were delivered. Usage alone does not establish the cause`;
			} else {
				finalError =
					"Assistant returned empty stop after retry cap; try switching models or `/shake images` to remove archived frames";
			}
			assistantMessage.errorMessage = finalError;
			this.#abandonedAnswer = { message: assistantMessage, error: finalError };
			if (providerEmptyOutput) assistantMessage.errorId = AIError.create();
			logger.warn(finalError, {
				attempts,
				model: assistantMessage.model,
				provider: assistantMessage.provider,
				outputTokens,
			});
			const attempt = this.#retryAttempt > 0 ? this.#retryAttempt : attempts;
			const saga = this.#takeRetrySaga();
			try {
				await this.#host.emitSessionEvent({
					type: "auto_retry_end",
					success: false,
					attempt,
					finalError,
				});
			} finally {
				saga.release();
			}
			// A turn with no actionable output carries no transcript value, while its
			// provider usage can anchor the next prompt at the full failed-request size
			// and re-trigger compaction at the same boundary. Remove every capped
			// empty output; toolUse orphans still need this for Anthropic history.
			await this.dropPersistedAssistantTurnDurably(assistantMessage);
			return "terminal";
		}
		// The reparented leaf must be durably persisted before the retry continues:
		// the loader rebuilds the active branch from the last physical entry, so an
		// in-memory-only reparent lets the empty stop resurface on reload or after
		// a mid-retry process kill.
		await this.dropPersistedAssistantTurnDurably(assistantMessage);
		// The reminder goes to the session too, as the hidden message it is, as the length-stop retry's does
		// (`SessionMaintenance.checkCompaction`): a reopened session sends it where the live requests did.
		const reminder: Message = {
			role: "developer",
			content: [{ type: "text", text: this.#emptyStopRetryReminder() }],
			attribution: "agent",
			timestamp: Date.now(),
		};
		this.#host.agent.appendMessage(reminder);
		this.#host.sessionManager.appendMessage(reminder);
		logger.info("Empty-stop retry scheduled", {
			attempt: this.#emptyStopRetryCount,
			maxAttempts: EMPTY_STOP_MAX_RETRIES,
			model: assistantMessage.model,
			provider: assistantMessage.provider,
			stopReason: assistantMessage.stopReason,
			durationMs: assistantMessage.duration,
			ttftMs: assistantMessage.ttft,
			errorMessage: assistantMessage.errorMessage,
			errorStatus: assistantMessage.errorStatus,
			outputTokens: assistantMessage.usage.output,
		});
		this.#host.scheduleAgentContinue({
			source: "empty-stop-retry",
			generation: this.#host.promptGeneration(),
		});
		return "continue";
	}

	#emptyStopRetryReminder(): string {
		return prompt.render(emptyStopRetryTemplate, {
			retryCount: this.#emptyStopRetryCount,
			maxRetries: EMPTY_STOP_MAX_RETRIES,
		});
	}
	async #handleUnexpectedAssistantStop(assistantMessage: AssistantMessage): Promise<boolean> {
		const mode = cfgFeaturesUnexpectedStopDetection.get(this.#host.settings);
		if (mode === "none") {
			return false;
		}
		if (!isUnexpectedStopCandidate(assistantMessage)) {
			this.#unexpectedStopRetryCount = 0;
			return false;
		}

		const text = assistantMessage.content
			.filter((content): content is TextContent => content.type === "text")
			.map(content => content.text)
			.join("\n");

		// A thinking-only terminal turn has no visible assistant message, so both
		// mechanical and smart modes retry it directly, whether or not the provider
		// exposed its reasoning text. Only a turn with visible text is gated on the
		// mode and the judge. Tool-call turns never reach this path:
		// isUnexpectedStopCandidate excludes them, including forced tools.
		if (hasNonWhitespace(text)) {
			if (mode === "mechanical") {
				this.#unexpectedStopRetryCount = 0;
				return false;
			}
			// This turn answers a stop nudge, which demands the next tool call or
			// the final answer. Visible text without a tool call is that final
			// answer; judging it again only chains no-op "nothing more to add" turns.
			if (this.#unexpectedStopRetryCount > 0) {
				this.#unexpectedStopRetryCount = 0;
				return false;
			}
			const controller = new AbortController();
			const timeout = setTimeout(() => controller.abort(), this.#unexpectedStopJudgeTimeoutMs);
			// Esc/session teardown must interrupt the extended judge wait: link the
			// live session abort so abort() drains agent_end maintenance instead of
			// blocking on a verdict the user no longer wants.
			const sessionSignal = this.#host.unexpectedStopAbortSignal?.();
			const onSessionAbort = (): void => controller.abort();
			sessionSignal?.addEventListener("abort", onSessionAbort, { once: true });
			const stop = { message: text, request: this.#latestOperatorRequest() };
			let classification: boolean | undefined;
			try {
				classification = await classifyUnexpectedStop(stop, {
					settings: this.#host.settings,
					registry: this.#host.modelRegistry,
					sessionId: this.#host.sessionId(),
					model: this.#host.model() ?? undefined,
					metadataResolver: (provider: string) => this.#host.agent.metadataForProvider(provider),
					onUsage: journalJudgmentUsage(this.#host.sessionManager),
					telemetry: this.#host.agent.telemetry,
					signal: controller.signal,
				});
			} finally {
				clearTimeout(timeout);
				sessionSignal?.removeEventListener("abort", onSessionAbort);
			}

			// The classifier maps aborts to undefined (no-retry); a session abort
			// during the wait must also skip the retry counter and the nudge.
			if (classification !== true || sessionSignal?.aborted === true) {
				this.#unexpectedStopRetryCount = 0;
				return false;
			}
		}

		this.#unexpectedStopRetryCount++;
		if (this.#unexpectedStopRetryCount > UNEXPECTED_STOP_MAX_RETRIES) {
			logger.warn("Assistant returned unexpected stop after retry cap", {
				attempts: this.#unexpectedStopRetryCount - 1,
				model: assistantMessage.model,
				provider: assistantMessage.provider,
			});
			// Only a stop with no visible text gets here: one with text ends the nudges above.
			this.#abandonedAnswer = {
				message: assistantMessage,
				error: "Assistant returned only reasoning after retry cap; try switching models",
			};
			this.#unexpectedStopRetryCount = 0;
			return false;
		}

		this.#host.agent.appendMessage({
			role: "developer",
			content: [{ type: "text", text: this.#unexpectedStopRetryReminder() }],
			attribution: "agent",
			timestamp: Date.now(),
		});
		this.#host.scheduleAgentContinue({
			source: "unexpected-stop-retry",
			generation: this.#host.promptGeneration(),
		});
		return true;
	}

	/** The operator's latest typed request, which a text-only stop is judged against. */
	#latestOperatorRequest(): string | undefined {
		const messages = this.#host.agent.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const request = operatorTitleText(messages[i]!);
			if (request !== undefined) return request;
		}
		return undefined;
	}

	#unexpectedStopRetryReminder(): string {
		return prompt.render(unexpectedStopRetryTemplate, {
			retryCount: this.#unexpectedStopRetryCount,
			maxRetries: UNEXPECTED_STOP_MAX_RETRIES,
		});
	}

	async #handlePreciseModeStop(assistantMessage: AssistantMessage): Promise<boolean> {
		if (!this.#host.preciseModeEnabled?.()) return false;
		if (this.#host.agentKind?.() === "sub") return false;
		if (assistantMessage.stopReason !== "stop") return false;
		if (assistantMessage.content.some(block => block.type === "toolCall")) return false;
		if (this.#host.hasQueuedMessages?.() || this.#host.abortInProgress() || this.#host.isDisposed()) {
			return false;
		}
		if (this.#preciseCorrectionCount >= PRECISE_MAX_CORRECTIONS) {
			logger.info("Precise mode reached correction cap; letting turn settle", {
				corrections: this.#preciseCorrectionCount,
				maxCorrections: PRECISE_MAX_CORRECTIONS,
			});
			this.resetPreciseCorrectionCount();
			return false;
		}
		const model = this.#host.model();
		const runEphemeralTurn = this.#host.runEphemeralTurn;
		if (!model || !runEphemeralTurn || !canCacheTurnEndSideTurn(model)) return false;

		const extracted = extractPreciseTurnFacts(this.#host.agent.state.messages, assistantMessage);
		if (!extracted) {
			this.resetPreciseCorrectionCount();
			return false;
		}

		const generation = this.#host.promptGeneration();
		const sessionSignal = this.#host.unexpectedStopAbortSignal?.();
		const isSuperseded = (): boolean =>
			sessionSignal?.aborted === true ||
			this.#host.abortInProgress() ||
			this.#host.isDisposed() ||
			this.#host.promptGeneration() !== generation ||
			!this.#host.preciseModeEnabled?.() ||
			this.#host.hasQueuedMessages?.() === true;

		const leafId = this.#host.sessionManager.getLeafId();
		const sessionId = this.#host.sessionManager.getSessionId();
		const predictionController = new AbortController();
		const predictionTimeout = setTimeout(() => predictionController.abort(), this.#unexpectedStopJudgeTimeoutMs);
		const onPredictionAbort = (): void => predictionController.abort();
		sessionSignal?.addEventListener("abort", onPredictionAbort, { once: true });

		let prediction: string | undefined;
		try {
			const capFits = composerPredictionCapFits({
				model,
				thinkingLevel: this.#host.thinkingLevel(),
				ephemeralMaxTokensPreservesRequest: () => this.#host.ephemeralMaxTokensPreservesRequest?.() === true,
			});
			const { replyText } = await runEphemeralTurn({
				promptText: renderComposerPredictionPrompt(false),
				maxTokens: capFits ? COMPOSER_PREDICTION_MAX_TOKENS : undefined,
				minimizeEffort: true,
				signal: predictionController.signal,
				onUsage: usageMessage => {
					try {
						const completion = completionRecord(undefined, usageMessage);
						if (usageMessage.stopReason === "stop" && usageMessage.content.length > 0) {
							const text = usageMessage.content
								.filter((block): block is TextContent => block.type === "text")
								.map(block => block.text)
								.join("\n");
							if (text.length <= COMPLETION_TEXT_MAX_CHARS) completion.reply = text;
						}
						this.#host.sessionManager.appendModelUsage(
							{
								purpose: "precise-prediction",
								api: usageMessage.api,
								provider: usageMessage.provider,
								model: usageMessage.model,
								usage: usageMessage.usage,
								stopReason: usageMessage.stopReason,
								errorMessage: usageMessage.errorMessage,
								duration: usageMessage.duration,
								ttft: usageMessage.ttft,
								conversationReadAt: usageMessage.timestamp,
								completion,
							},
							{ sessionId, parentId: leafId },
						);
					} catch (error) {
						logger.debug("precise-mode: failed to persist prediction usage", { error: String(error) });
					}
				},
			});
			prediction = parseComposerPrediction(replyText);
		} catch (error) {
			if (!predictionController.signal.aborted) {
				logger.debug("precise-mode: prediction turn failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
			return false;
		} finally {
			clearTimeout(predictionTimeout);
			sessionSignal?.removeEventListener("abort", onPredictionAbort);
		}

		if (isSuperseded()) {
			this.resetPreciseCorrectionCount();
			return false;
		}
		if (!prediction) {
			this.resetPreciseCorrectionCount();
			return false;
		}
		const normalizedPrediction = prediction.toLowerCase();
		if (normalizedPrediction === this.#lastPrecisePrediction) {
			logger.debug("precise-mode: identical prediction repeated; stopping to avoid loop", { prediction });
			this.resetPreciseCorrectionCount();
			return false;
		}

		const judgeController = new AbortController();
		const judgeTimeout = setTimeout(() => judgeController.abort(), this.#unexpectedStopJudgeTimeoutMs);
		const onJudgeAbort = (): void => judgeController.abort();
		sessionSignal?.addEventListener("abort", onJudgeAbort, { once: true });

		let verdict: PreciseStopVerdict | undefined;
		try {
			verdict = await classifyPreciseStop(
				{
					userRequest: extracted.userRequest,
					assistantReply: extracted.assistantReply,
					turnFacts: extracted.turnFacts,
					prediction,
				},
				{
					settings: this.#host.settings,
					registry: this.#host.modelRegistry,
					sessionId: this.#host.sessionId(),
					model,
					metadataResolver: (provider: string) => this.#host.agent.metadataForProvider(provider),
					onUsage: journalJudgmentUsage(this.#host.sessionManager),
					telemetry: this.#host.agent.telemetry,
					signal: judgeController.signal,
				},
			);
		} finally {
			clearTimeout(judgeTimeout);
			sessionSignal?.removeEventListener("abort", onJudgeAbort);
		}

		if (isSuperseded() || !verdict?.shouldContinue) {
			this.resetPreciseCorrectionCount();
			return false;
		}

		this.#preciseCorrectionCount++;
		this.#lastPrecisePrediction = normalizedPrediction;
		const reminder = prompt.render(preciseModeContinueTemplate, {
			prediction,
			attempt: this.#preciseCorrectionCount,
			maxAttempts: PRECISE_MAX_CORRECTIONS,
		});
		this.#host.agent.appendMessage({
			role: "developer",
			content: [{ type: "text", text: reminder }],
			attribution: "agent",
			timestamp: Date.now(),
		});
		this.#host.emitNotice?.(
			"info",
			`Precise mode (${this.#preciseCorrectionCount}/${PRECISE_MAX_CORRECTIONS}): ${prediction}`,
			"precise",
		);
		this.#host.scheduleAgentContinue({
			source: "precise-mode",
			generation,
		});
		return true;
	}

	/**
	 * Classify a text-only turn end with Jev, extract a succinct `ask` form with
	 * `@smol`, and present it before the run settles or is marked complete.
	 */
	async handleYieldToAskStop(assistantMessage: AssistantMessage): Promise<YieldToAskOutcome> {
		const mode = cfgFeaturesYieldToAsk.get(this.#host.settings);
		const model = this.#host.model();
		if (!judgeGateOpen(mode, this.#host.settings, this.#host.modelRegistry, model)) return "pass";
		if (this.#host.agentKind?.() === "sub") return "pass";
		if (!this.#host.canPromptYieldAsk?.()) return "pass";
		const ui = this.#host.yieldAskUI?.();
		const formDialog = ui?.formDialog?.bind(ui);
		if (!formDialog) return "pass";
		if (assistantMessage.stopReason !== "stop") return "pass";
		if (assistantMessage.content.some(block => block.type === "toolCall")) return "pass";
		if (this.#host.hasQueuedMessages?.() || this.#host.abortInProgress() || this.#host.isDisposed()) {
			return "pass";
		}
		if (this.#yieldAskCount >= YIELD_TO_ASK_MAX_PER_TURN) {
			logger.debug("yield-to-ask: reached consecutive ask cap; letting turn settle", {
				count: this.#yieldAskCount,
				max: YIELD_TO_ASK_MAX_PER_TURN,
			});
			return "pass";
		}

		const extractedTurn = extractYieldToAskTurn(this.#host.agent.state.messages, assistantMessage);
		if (!extractedTurn) return "pass";

		const generation = this.#host.promptGeneration();
		const sessionSignal = this.#host.unexpectedStopAbortSignal?.();
		const yieldAskController = new AbortController();
		this.#yieldAskAbortController = yieldAskController;

		const isSuperseded = (): boolean =>
			yieldAskController.signal.aborted ||
			sessionSignal?.aborted === true ||
			this.#host.abortInProgress() ||
			this.#host.isDisposed() ||
			this.#host.promptGeneration() !== generation ||
			this.#host.hasQueuedMessages?.() === true;

		const askSignal = sessionSignal
			? AbortSignal.any([sessionSignal, yieldAskController.signal])
			: yieldAskController.signal;

		try {
			const judgeBudgetMs = Math.min(this.#unexpectedStopJudgeTimeoutMs, YIELD_TO_ASK_JUDGE_TIMEOUT_MS);
			const judgeController = new AbortController();
			const judgeTimeout = setTimeout(() => judgeController.abort(), judgeBudgetMs);
			const judgeSignal = AbortSignal.any([askSignal, judgeController.signal]);
			let verdict;
			try {
				verdict = await classifyYieldToAsk(extractedTurn, {
					settings: this.#host.settings,
					registry: this.#host.modelRegistry,
					sessionId: this.#host.sessionId(),
					model,
					metadataResolver: (provider: string) => this.#host.agent.metadataForProvider(provider),
					onUsage: journalJudgmentUsage(this.#host.sessionManager),
					telemetry: this.#host.agent.telemetry,
					signal: judgeSignal,
				});
			} finally {
				clearTimeout(judgeTimeout);
			}

			if (isSuperseded()) return "superseded";
			if (!verdict?.shouldExtract) return "pass";

			const extractBudgetMs = Math.min(this.#unexpectedStopJudgeTimeoutMs, YIELD_TO_ASK_EXTRACT_TIMEOUT_MS);
			const extractController = new AbortController();
			const extractTimeout = setTimeout(() => extractController.abort(), extractBudgetMs);
			const extractSignal = AbortSignal.any([askSignal, extractController.signal]);
			let extractedForm;
			try {
				extractedForm = await extractYieldAskForm(extractedTurn, {
					settings: this.#host.settings,
					registry: this.#host.modelRegistry,
					sessionId: this.#host.sessionId(),
					activeProvider: model?.provider,
					usageLedger: this.#host.sessionManager,
					signal: extractSignal,
				});
			} finally {
				clearTimeout(extractTimeout);
			}

			if (isSuperseded()) return "superseded";
			if (!extractedForm) return "pass";

			if (cfgAskNotify.get(this.#host.settings) !== "off") {
				notifyTerminal({
					title: "omp",
					body: "Waiting for input",
					type: "ask",
					urgency: "normal",
					actions: "focus",
				});
			}
			if (cfgSpeechEnabled.get(this.#host.settings)) {
				const questions = fieldQuestions(extractedForm.form);
				const namedFields = extractedForm.form.fields.filter(field => field.name);
				const namedCards = extractedForm.form.cards.filter(card => card.name);
				const spoken = [
					...namedFields.map(field => questions.get(field) ?? field.name),
					...namedCards.map(cardQuestion),
				]
					.filter(Boolean)
					.join("\n");
				if (spoken) vocalizer.speak(spoken);
			}

			let answered: ExtensionFormDialogResult | undefined;
			try {
				// No auto-submit timeout: a synthetic ask must never auto-approve side effects if the user steps away.
				answered = await untilAborted(askSignal, () =>
					formDialog(extractedForm.html, {
						timeout: undefined,
						signal: askSignal,
						acceptImages: true,
					}),
				);
			} catch (error) {
				if (error instanceof Error && error.name === "AbortError") return "superseded";
				logger.debug("yield-to-ask: form dialog failed", {
					error: error instanceof Error ? error.message : String(error),
				});
				return "pass";
			}

			if (isSuperseded()) return "superseded";
			if (!answered) return "pass";

			const formatted = formatYieldAskAnswer(extractedForm.form, answered);
			if (!formatted) return "pass";

			this.#yieldAskCount++;
			this.#host.agent.followUp({
				role: "user",
				content: [{ type: "text", text: formatted.text }, ...formatted.images],
				timestamp: Date.now(),
			});
			this.#host.scheduleAgentContinue({
				source: "yield-ask",
				generation,
			});
			return "handled";
		} finally {
			if (this.#yieldAskAbortController === yieldAskController) {
				this.#yieldAskAbortController = undefined;
			}
		}
	}

	removeAssistantMessageFromActiveContext(
		assistantMessage: AssistantMessage,
		reason = "assistant-context-cleanup",
	): void {
		const messages = this.#host.agent.state.messages;
		// Rows kept out of context may trail the failed turn; they stay, the turn goes.
		const index = lastContextIndex(messages);
		const lastMessage = messages[index];
		// Synthetic results for its unrun tool calls trail the turn; drop them with it.
		const start = failedTurnStart(messages, index);
		const candidate = messages[start];
		const lastAssistant: AssistantMessage | undefined = candidate?.role === "assistant" ? candidate : undefined;
		if (lastAssistant !== undefined && this.#isSameAssistantMessage(lastAssistant, assistantMessage)) {
			this.#host.agent.replaceMessages(messages.toSpliced(start, index - start + 1));
			return;
		}
		// A miss means the failed turn is still in active context (or was never
		// there); log just enough to explain why the identity check failed.
		logger.debug("agent active context assistant removal missed", {
			reason,
			lastRole: lastMessage?.role,
			candidateTimestamp: assistantMessage.timestamp,
			lastTimestamp: lastAssistant?.timestamp,
			candidateStopReason: assistantMessage.stopReason,
			lastStopReason: lastAssistant?.stopReason,
		});
	}

	/**
	 * Drop the failed assistant turn from persisted history, run
	 * {@link #runAutoCompaction} for an `overflow` / `incomplete` recovery, and
	 * restore the assistant entry if compaction did not actually commit
	 * anything (no usable model/preparation, hook cancel, compaction error,
	 * or a no-progress automatic-continuation block before any summary was
	 * written).
	 *
	 * Compaction has to see a clean branch — otherwise its `prepareCompaction`
	 * pass would keep the failed turn in the kept region and the retry would
	 * replay it. But a return that was not paired with a fresh compaction
	 * summary or a successful history rewrite means no recovery is in progress,
	 * even if queued user input gets drained next. Restoring the failed turn
	 * before that continuation preserves the visible stop reason and rebuilds the
	 * active assistant tail that `Agent.continue()` needs to dequeue follow-ups.
	 */
	async #runRecoveryCompactionWithRollback(
		reason: "overflow" | "incomplete",
		assistantMessage: AssistantMessage,
		options: {
			autoContinue: boolean;
			triggerContextTokens?: number;
			excludeMediaMethods?: boolean;
			suppressContinuation?: boolean;
		},
	): Promise<RecoveryCompactionResult> {
		const compactionEntryBefore = this.#host.sessionManager.getLatestCompaction();
		await this.#host.waitForSessionMessagePersistence(assistantMessage);
		const droppedEntryId = this.#discardAssistantTurn(assistantMessage);
		const assistantEntry =
			droppedEntryId === undefined ? undefined : this.#host.sessionManager.getEntry(droppedEntryId);
		const result = await this.#host.runAutoCompaction(reason, true, {
			autoContinue: options.autoContinue,
			triggerContextTokens: options.triggerContextTokens,
			phase: "mid_turn",
			excludeMediaMethods: options.excludeMediaMethods,
			suppressContinuation: options.suppressContinuation,
		});
		const compactionEntryAfter = this.#host.sessionManager.getLatestCompaction();
		if (result.historyRewritten !== true && compactionEntryAfter === compactionEntryBefore) {
			this.#restoreFailedAssistantTurn(assistantMessage, assistantEntry);
		}
		return result;
	}

	#restoreFailedAssistantTurn(assistantMessage: AssistantMessage, assistantEntry: SessionEntry | undefined): void {
		if (!isEmptyErrorTurn(assistantMessage)) {
			if (assistantEntry?.type === "message") {
				this.#host.sessionManager.appendEntryCopies([{ ...assistantEntry, message: assistantMessage }]);
			} else {
				this.#host.sessionManager.appendMessage(assistantMessage);
			}
		}
		const lastMessage = this.#host.agent.state.messages.at(-1);
		if (
			lastMessage?.role === "assistant" &&
			this.#isSameAssistantMessage(lastMessage as AssistantMessage, assistantMessage)
		) {
			return;
		}
		this.#host.agent.appendMessage(assistantMessage);
	}

	async #discardAcceptedTerminalEmptyStop(assistantMessage: AssistantMessage): Promise<void> {
		const replyIndex = (branch: readonly SessionEntry[]) =>
			branch.findLastIndex(
				entry =>
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					this.#isSameAssistantMessage(entry.message, assistantMessage),
			);
		const branch = this.#host.sessionManager.getBranchView();
		const branchIndex = replyIndex(branch);
		const branchEntry = branchIndex >= 0 ? branch[branchIndex] : undefined;
		// A branch entry's parent is the entry before it on the branch.
		const parentEntry =
			branchEntry?.parentId === null || branchEntry?.parentId === undefined ? undefined : branch[branchIndex - 1];
		const prunePrompt = parentEntry?.type === "custom_message";

		this.removeAssistantMessageFromActiveContext(assistantMessage, "accepted-terminal-empty-stop");
		const messages = this.#host.agent.state.messages;
		const promptIndex = lastContextIndex(messages);
		if (prunePrompt && messages[promptIndex]?.role === "custom") {
			this.#host.agent.replaceMessages(messages.toSpliced(promptIndex, 1));
		}

		if (!branchEntry) return;
		this.#cutBranchBefore(branch, prunePrompt ? branchIndex - 1 : branchIndex);
		this.#host.sessionManager.appendCustomEntry("accepted-terminal-empty-stop");
	}

	#cutBranchBefore(branch: readonly SessionEntry[], cutIndex: number): void {
		const { parentId } = branch[cutIndex]!;
		const kept = branch
			.slice(cutIndex + 1)
			.filter(
				(entry): entry is CustomMessageEntry =>
					entry.type === "custom_message" && entry.excludeFromContext === true,
			);
		this.#host.withBranchTransition(() => {
			if (parentId === null) {
				this.#host.sessionManager.resetLeaf();
			} else {
				this.#host.sessionManager.branch(parentId);
			}
		});
		for (const entry of kept) {
			this.#host.sessionManager.appendCustomMessageEntry(
				entry.customType,
				entry.content,
				entry.display,
				entry.details,
				entry.attribution,
				new Date(entry.timestamp).getTime(),
				true,
			);
		}
	}

	/**
	 * Drop an assistant turn from BOTH the live agent context and the persisted
	 * session branch (reparenting the leaf to the turn's parent), so a discarded
	 * turn does not resurface on reload. Used for empty/reasoning-only stops, the
	 * recoveries that replace a failed or cut-off turn, and the Gemini
	 * header-runaway interrupt, which must not replay a partial, loop-fueling
	 * thinking block. Every other row stored after the turn stays, in both, in its
	 * place: the branch takes a copy of each ({@link #takeOutAssistantTurn}).
	 */
	discardAssistantTurn(assistantMessage: AssistantMessage): void {
		this.#discardAssistantTurn(assistantMessage);
	}

	#discardAssistantTurn(assistantMessage: AssistantMessage): string | undefined {
		const dropped = this.#takeOutAssistantTurn(assistantMessage);
		if (dropped && dropped.kept.length > 0) this.#host.sessionManager.appendEntryCopies(dropped.kept);
		return dropped?.entryId;
	}

	/**
	 * Takes `assistantMessage` and the results of its tool calls out of the agent's messages, wherever the turn sits,
	 * and moves the stored branch to the turn's parent, as {@link #dropRefusedTurn} does. Every other row stored after
	 * the turn (a resumed session's `session_start` message saved after a stopped last turn, for one) stays in the live
	 * context: it is returned as `kept`, for the caller to copy onto the branch in its place, so a rebuild sends what
	 * the live requests send. Returns the turn's entry id with them, or undefined when the session never stored it.
	 */
	#takeOutAssistantTurn(assistantMessage: AssistantMessage): { entryId: string; kept: SessionEntry[] } | undefined {
		const callIds = new Set(assistantMessage.content.flatMap(block => (block.type === "toolCall" ? [block.id] : [])));
		// A result whose call leaves goes with it: kept alone, it would answer no call.
		const isTurnResult = (candidate: AgentMessage): boolean =>
			candidate.role === "toolResult" && callIds.has(candidate.toolCallId);
		const messages = this.#host.agent.state.messages;
		const index = messages.findLastIndex(
			candidate => candidate.role === "assistant" && this.#isSameAssistantMessage(candidate, assistantMessage),
		);
		if (index >= 0) {
			this.#host.agent.replaceMessages(
				messages.filter((candidate, at) => at < index || (at > index && !isTurnResult(candidate))),
			);
		}
		const branch = this.#host.sessionManager.getBranch();
		const selectedEntry = this.#assistantBranchEntry(branch, assistantMessage);
		if (!selectedEntry) return undefined;
		const entryId = selectedEntry.id;
		// This caller restores every surviving row itself; the older cut helper separately preserves excluded rows.
		this.#host.withBranchTransition(() => {
			if (selectedEntry.parentId === null) this.#host.sessionManager.resetLeaf();
			else this.#host.sessionManager.branch(selectedEntry.parentId);
		});
		const kept = branch
			.slice(branch.findIndex(entry => entry.id === entryId) + 1)
			.filter(entry => entry.type !== "message" || !isTurnResult(entry.message));
		return { entryId, kept };
	}

	/** Moves the stored branch to the parent of `assistantMessage`'s entry; returns that entry's id, if stored. */
	#branchPastAssistantTurn(assistantMessage: AssistantMessage): string | undefined {
		const branchEntry = this.#assistantBranchEntry(this.#host.sessionManager.getBranchView(), assistantMessage);
		if (!branchEntry) {
			return undefined;
		}
		this.#host.withBranchTransition(() => {
			if (branchEntry.parentId === null) {
				this.#host.sessionManager.resetLeaf();
			} else {
				this.#host.sessionManager.branch(branchEntry.parentId);
			}
		});
		return branchEntry.id;
	}

	/** The branch entry persisting `message`: its recorded entry id, else the last assistant entry with the same content. */
	#assistantBranchEntry(branch: readonly SessionEntry[], message: AssistantMessage): SessionEntry | undefined {
		const persistedEntryId = this.#host.persistedAssistantEntryId(message);
		return (
			(persistedEntryId === undefined
				? undefined
				: branch.find(
						entry =>
							entry.id === persistedEntryId && entry.type === "message" && entry.message.role === "assistant",
					)) ??
			branch.findLast(
				entry =>
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					this.#isSameAssistantMessage(entry.message as AssistantMessage, message),
			)
		);
	}

	/** Index of the last assistant message in `messages` that is `message`, or -1. */
	#assistantIndex(messages: readonly AgentMessage[], message: AssistantMessage): number {
		for (let i = messages.length - 1; i >= 0; i--) {
			const candidate = messages[i];
			if (candidate.role === "assistant" && this.#isSameAssistantMessage(candidate, message)) return i;
		}
		return -1;
	}

	#isSameAssistantMessage(left: AssistantMessage, right: AssistantMessage): boolean {
		if (left === right) return true;
		const leftEntryId = this.#host.persistedAssistantEntryId(left);
		const rightEntryId = this.#host.persistedAssistantEntryId(right);
		// Persisted identity survives masking and distinguishes otherwise identical replies.
		if (leftEntryId !== undefined && rightEntryId !== undefined) return leftEntryId === rightEntryId;
		return (
			left.timestamp === right.timestamp &&
			left.provider === right.provider &&
			left.model === right.model &&
			left.stopReason === right.stopReason &&
			left.errorMessage === right.errorMessage &&
			Bun.hash(JSON.stringify(left.content)) === Bun.hash(JSON.stringify(right.content))
		);
	}

	/**
	 * Classify retry decisions against the active session model. Test stream
	 * shims and provider adapters can emit generic assistant metadata, but retry
	 * policy belongs to the model that was actually requested for this turn.
	 */
	#classifyRetryMessage(message: AssistantMessage): number {
		const activeModel = this.#host.model();
		if (!activeModel || message.api === activeModel.api) {
			return AIError.classifyMessage(message);
		}

		const id = AIError.classifyMessage({
			api: activeModel.api,
			errorId: message.errorId,
			errorMessage: message.errorMessage,
			errorStatus: message.errorStatus,
			errorRequiresCompaction: message.errorRequiresCompaction,
			errorRetryAfterMs: message.errorRetryAfterMs,
			// A held call's reply is no provider refusal, against whichever API it is classified.
			heldByModelCallGuard: message.heldByModelCallGuard,
		});
		message.errorId = id;
		return id;
	}

	#isUsagePreflightBlocked(message: AssistantMessage): boolean {
		return message.errorMessage?.startsWith(USAGE_PREFLIGHT_BLOCKED_PREFIX) === true;
	}
	/**
	 * Retry an empty, reason-less provider abort: a turn with no content that
	 * carries the generic sentinel (bare `abort()`), whether the provider
	 * finalized it as `stopReason: "aborted"` or leaked it as `stopReason:
	 * "error"` (a stalled/dropped stream reported as an error rather than an
	 * abort — issue #5375). Only fires while the session is neither aborting nor
	 * tearing down. A user/lifecycle abort (`#abortInProgress`), a dispose-driven
	 * abort (`#isDisposed`), or a session-induced streaming-edit guard abort
	 * (`StreamingEditGuard.abortTriggered` — failed-patch
	 * preview) is deliberate and MUST settle the turn instead: routing it through
	 * retry would orphan `#retryPromise` on a continuation the guard skips
	 * (hanging the in-flight `prompt()`) or silently undo the guard's intended
	 * abort. Deliberate user interrupts (`UserInterrupt`) and silent aborts carry
	 * their own marker, not the generic sentinel, so they never match here.
	 */
	isRetryableReasonlessAbort(message: AssistantMessage): boolean {
		if (
			(message.stopReason !== "aborted" && message.stopReason !== "error") ||
			// A `fallback` boundary is bookkeeping, not output: a stream aborted
			// right after a mid-turn server-side fallback persists `[fallback]`,
			// which is as replay-safe to retry as an empty turn (`isEmptyErrorTurn`
			// already counts the marker as no output).
			message.content.some(block => block.type !== "fallback") ||
			this.#host.abortInProgress() ||
			this.#host.isDisposed() ||
			this.#host.streamingEditAbortTriggered()
		) {
			return false;
		}

		const id = this.#classifyRetryMessage(message);
		if (message.stopReason === "aborted" && AIError.is(id, AIError.Flag.Abort)) return true;
		if (message.errorMessage === undefined || !Object.hasOwn(GENERIC_ABORT_MESSAGES, message.errorMessage)) {
			return false;
		}

		message.errorId = AIError.create(AIError.Flag.Abort);
		return true;
	}

	/**
	 * Own the exact Responses request-body-read timeout so terminal special outcomes
	 * cannot fall through to the generic 408 replay path.
	 */
	async handleResponsesRequestBodyReadTimeout(message: AssistantMessage): Promise<RequestBodyReadTimeoutRecovery> {
		if (message.stopReason !== "error" || !AIError.isResponsesRequestBodyReadTimeout(message)) {
			return "not-applicable";
		}
		const generation = this.#host.promptGeneration();
		const promptSequence = this.#host.promptSequence();
		const replayUnsafe = this.#hasReplayUnsafeOutput(message);
		const terminal = (): RequestBodyReadTimeoutRecovery => {
			if (!replayUnsafe) this.removeAssistantMessageFromActiveContext(message, "request-body-timeout-terminal");
			return "handled-terminal";
		};
		const retrySettings = cfgRetry.get(this.#host.settings);
		if (
			this.#requestBodyReadTimeoutRecoveryPromptSequence === promptSequence ||
			!retrySettings.enabled ||
			retrySettings.maxRetries <= this.#retryAttempt ||
			this.#host.isDisposed() ||
			this.#host.abortInProgress() ||
			this.#host.isCompacting() ||
			replayUnsafe
		) {
			return terminal();
		}

		this.#requestBodyReadTimeoutRecoveryPromptSequence = promptSequence;
		const shook = await this.#host.shakeForRequestBodyReadTimeout(generation);
		if (
			!shook ||
			this.#host.promptGeneration() !== generation ||
			this.#host.isDisposed() ||
			this.#host.abortInProgress()
		) {
			return terminal();
		}
		return (await this.#handleRetryableError(message, { allowModelFallback: false })) ? "handled-retry" : terminal();
	}

	/**
	 * Check if an error is retryable (transient errors, usage limits, or
	 * account-scoped policy denials that can rotate credentials).
	 * Context overflow is NOT retryable (handled by compaction instead).
	 */
	isRetryableError(message: AssistantMessage): boolean {
		if (message.stopReason !== "error") return false;
		if (this.#isUsagePreflightBlocked(message)) return false;
		if (AIError.isResponsesRequestBodyReadTimeout(message)) return false;
		if (AIError.isSignedContentRejection(this.#host.model()?.api, message)) return false;

		const id = this.#classifyRetryMessage(message);
		// Context overflow is handled by compaction, not retry.
		const contextWindow = this.#host.model()?.contextWindow ?? 0;
		if (AIError.isContextOverflow(message, contextWindow)) return false;

		// Credential rotation and classifier fallbacks are safe only before
		// committed text, images, tool calls, or server tools. Thinking-only
		// output remains replay-safe. A classifier refusal, malformed-function
		// response, or retriable transport error (the provider stream died
		// mid-turn after a complete tool call — e.g. a socket close — and every
		// emitted call was paired with a synthetic `executed: false` result) may
		// also be replayed when every emitted tool call is paired with positive
		// proof that it never executed.
		const replaySafeUnexecutedTools =
			(this.isClassifierRefusal(message) ||
				AIError.is(id, AIError.Flag.MalformedFunctionCall) ||
				AIError.retriable(id)) &&
			this.#unexecutedToolCallsReplaySafe(message);
		if (this.#hasReplayUnsafeOutput(message) && !replaySafeUnexecutedTools) return false;
		if (AIError.is(id, AIError.Flag.AccountPolicy) || this.isClassifierRefusal(message)) return true;
		// Admitted only so the retry handler can walk the fallback chain; it treats the
		// flag as this model's spent budget and never replays the same model.
		if (AIError.is(id, AIError.Flag.RetriesExhausted)) return true;
		return AIError.retriable(id);
	}

	/**
	 * True when every emitted tool call provably never executed and no other
	 * replay-unsafe output exists. The caller restricts this exception to
	 * classifier refusals, malformed-function responses, and retriable
	 * transport errors.
	 *
	 * Gemini can report `MALFORMED_FUNCTION_CALL` after streaming an earlier,
	 * well-formed call. Anthropic classifiers can likewise refuse after a call.
	 * The agent loop pairs each emitted-but-unrun call with a synthetic
	 * `executed: false` result, which proves `tool.execute()` never ran.
	 *
	 * Any uncertainty keeps the replay veto in place: the assistant must exist
	 * in state, every call must have a later synthetic result, every result must
	 * say `executed === false`, and the turn must contain no image, server tool,
	 * or committed non-whitespace text.
	 */
	#unexecutedToolCallsReplaySafe(message: AssistantMessage): boolean {
		const emittedToolCallIds = new Set<string>();
		for (const block of message.content) {
			if (block.type === "toolCall") {
				emittedToolCallIds.add(block.id);
				continue;
			}
			if (block.type === "image" || block.type === "anthropicServerTool") return false;
			if (block.type === "text" && this.#textReplayUnsafe(block.text)) return false;
		}
		if (emittedToolCallIds.size === 0) return false;

		// The errored assistant message is NOT the tail of state: the agent loop
		// appends the synthetic results after it before the turn ends, so locate it
		// by walking backwards exactly as `classifyResolvedInterruptedToolTurn` does.
		const messages = this.#host.agent.state.messages;
		const assistantIndex = this.#assistantIndex(messages, message);
		if (assistantIndex < 0) return false;

		const unexecutedToolCallIds = new Set<string>();
		for (let i = assistantIndex + 1; i < messages.length; i++) {
			const candidate = messages[i];
			if (candidate.role !== "toolResult" || !emittedToolCallIds.has(candidate.toolCallId)) continue;
			// Every result for an emitted call is inspected, not just the first: a
			// real result anywhere in the tail means the tool ran.
			if (!isSyntheticToolResultMessage(candidate) || candidate.details?.executed !== false) return false;
			unexecutedToolCallIds.add(candidate.toolCallId);
		}
		return unexecutedToolCallIds.size === emittedToolCallIds.size;
	}

	/**
	 * Classify a reasonless abort, idle stream stall, HTTP/2 stream reset, or
	 * premature stream close whose emitted tool calls all have results. The failed
	 * assistant/tool-result pair stays in context so continuation cannot replay
	 * completed side effects; synthetic results tell the next turn that an
	 * unexecuted call must be reissued.
	 */
	classifyResolvedInterruptedToolTurn(message: AssistantMessage): "reasonless-abort" | "stream-stall" | undefined {
		// Only an aborted or failed turn is classified: classification writes
		// `errorId` onto the reply, and a completed turn's reply is already stored.
		if (message.stopReason !== "aborted" && message.stopReason !== "error") return undefined;
		const id = this.#classifyRetryMessage(message);
		const genericAbort =
			message.errorMessage !== undefined && Object.hasOwn(GENERIC_ABORT_MESSAGES, message.errorMessage);
		const reasonlessAbort =
			!this.#host.abortInProgress() &&
			!this.#host.isDisposed() &&
			!this.#host.streamingEditAbortTriggered() &&
			((message.stopReason === "aborted" && AIError.is(id, AIError.Flag.Abort)) || genericAbort);
		if (!reasonlessAbort && !this.#isMidStreamTransportFailure(message, id)) return undefined;
		if (reasonlessAbort && genericAbort) message.errorId = AIError.create(AIError.Flag.Abort);

		// Idle stall and HTTP/2 RST both close the Cursor Connect stream:
		// the lazy watchdog aborts the request signal, and cursor.ts then
		// calls `h2Request.close()`. There is no in-flight server exec to
		// race, so unmarked MCP/todo blocks can continue once every emitted
		// call has a matching result. A reasonless abort ends the turn and
		// the agent loop pairs leftover calls with `executed: false`.
		if (!this.#toolCallsResolved(message)) return undefined;
		return reasonlessAbort ? "reasonless-abort" : "stream-stall";
	}

	/**
	 * Whether `message` emitted tool calls and every one of them has a result
	 * after it in context.
	 */
	#toolCallsResolved(message: AssistantMessage): boolean {
		const unresolvedToolCallIds = new Set<string>();
		for (const block of message.content) {
			if (block.type === "toolCall") unresolvedToolCallIds.add(block.id);
		}
		if (unresolvedToolCallIds.size === 0) return false;

		const messages = this.#host.agent.state.messages;
		const assistantIndex = this.#assistantIndex(messages, message);
		if (assistantIndex < 0) return false;

		for (let i = assistantIndex + 1; i < messages.length; i++) {
			const candidate = messages[i];
			if (candidate.role === "toolResult") unresolvedToolCallIds.delete(candidate.toolCallId);
		}
		return unresolvedToolCallIds.size === 0;
	}

	/**
	 * Mid-generation transport death: the local idle watchdog's stream stall, an
	 * HTTP/2 stream reset, a gateway close without the terminal event, or a
	 * truncated stream envelope. A premature close (no finish_reason/terminal
	 * event) and an envelope that never reached its terminal frame — including a
	 * gateway's in-band `error` frame, which the provider reports as the same
	 * envelope truncation — are the same failure class as a stall or reset.
	 * Resets and closes are ignored while a deliberate abort, disposal, or
	 * streaming-edit abort owns the stream.
	 */
	#isMidStreamTransportFailure(message: AssistantMessage, id: number): boolean {
		if (message.stopReason !== "error" || !AIError.retriable(id)) return false;
		const errorMessage = message.errorMessage ?? "";
		if (STREAM_STALL_ERROR_RE.test(errorMessage)) return true;
		if (this.#host.abortInProgress() || this.#host.isDisposed() || this.#host.streamingEditAbortTriggered()) {
			return false;
		}
		return (
			AIError.isStreamEnvelopeTruncationText(errorMessage) ||
			HTTP2_STREAM_RESET_ERROR_RE.test(errorMessage) ||
			AIError.PYTHON_HTTP2_STREAM_RESET_PATTERN.test(errorMessage) ||
			AIError.PYTHON_HTTP_INCOMPLETE_CHUNK_PATTERN.test(errorMessage) ||
			PREMATURE_STREAM_CLOSE_ERROR_RE.test(errorMessage)
		);
	}
	/**
	 * Retried turns remove the failed assistant message from active context.
	 * Thinking-only partials are safe to discard and replay: reasoning models
	 * routinely stall after long thinking with no visible output, and duplicated
	 * thinking display is materially lower harm than duplicated final text.
	 * Whitespace-only, buffered and discardable text are likewise safe since
	 * nothing meaningful stays with the user. Committed text, generated images,
	 * server tools, and retained tool calls are NOT safe: each has already
	 * rendered or may have side effects, so replaying the turn can duplicate
	 * user-visible output or work.
	 */
	#hasReplayUnsafeOutput(message: AssistantMessage): boolean {
		return message.content.some(
			block =>
				block.type === "toolCall" ||
				block.type === "image" ||
				block.type === "anthropicServerTool" ||
				(block.type === "text" && this.#textReplayUnsafe(block.text)),
		);
	}

	/** Text the user has already seen and keeps: replaying the turn would duplicate it. */
	#textReplayUnsafe(text: string): boolean {
		return this.#host.textOutput() === "committed" && hasNonWhitespace(text);
	}

	/**
	 * Known provider routes can repeatedly close after completing an expensive
	 * reasoning phase. One retry covers a transient edge failure; the normal
	 * ten-retry budget would otherwise replay the same reasoning cycle unchanged.
	 */
	#isBoundedThinkingStreamClose(message: AssistantMessage): boolean {
		if (!message.content.some(block => block.type === "thinking" && block.thinking.trim().length > 0)) {
			return false;
		}
		const errorMessage = message.errorMessage ?? "";
		return (
			(message.provider === "openrouter" &&
				/server_error:\s*stream closed with reason:\s*error/i.test(errorMessage)) ||
			(message.provider === "github-copilot" &&
				message.model === "grok-4.6" &&
				message.api === "openai-responses" &&
				/OpenAI responses stream closed before a terminal response event was received/i.test(errorMessage))
		);
	}
	/**
	 * Statusless wire failure the fallback chain waits behind: the socket, the
	 * SSE stream or the chunked transfer died ({@link AIError.Flag.Connection}),
	 * or a gateway reported the upstream stream truncated after output had begun,
	 * on a request no layer below turn recovery has replayed. Nothing the model
	 * produced caused it, so an identical replay is worth making before the
	 * chain moves the session to a weaker model.
	 *
	 * "No layer below replayed it" is read two ways, because the layers below
	 * stop for two different reasons.
	 *
	 * - **The model had begun streaming.** Each lower retry ends exactly there:
	 *   the Anthropic provider loop retries only while `firstTokenTime ===
	 *   undefined` and nothing replay-unsafe has streamed (`anthropic.ts`,
	 *   `canRetryProviderFailure`), the OpenAI pre-output retry only while
	 *   `!committed` (`empty-completion-retry.ts`), and `fetchWithRetry` only
	 *   before a response body exists at all.
	 * - **The wording is one no provider loop retries.** Their gate is
	 *   `AIError.isProviderRetryableError`; a diagnostic it rejects — an in-band
	 *   `TransferEncodingError`, `premature close`, `read ECONNRESET`, `write
	 *   EPIPE`, `upstream closed the connection` — was made once and never
	 *   replayed, whether or not anything streamed.
	 *
	 * The converse is what keeps this from multiplying their work: a
	 * contentless failure a provider loop *does* retry has already cost eleven
	 * requests on `anthropic-messages`, twelve on `openai-completions`, or six
	 * on `openai-codex-responses`, and holding the chain for it would run those
	 * loops again. The loops differ in what they read, which is why the second
	 * reading above has two parts: `anthropic-messages` and the OpenAI
	 * pre-output retry (`openai-completions` and `azure-openai-responses` only)
	 * decide from `isProviderRetryableError` on the text, while
	 * `openai-codex-responses` decides from its event's code, which the
	 * `(code=…)` marker on the persisted message betrays. `cursor` resumes a
	 * stream it judges incomplete, and that error never carries this flag.
	 * On `openai-responses`, `google-gemini-cli`, `amazon-bedrock` and `ollama`
	 * nothing below replays a provider error at all.
	 *
	 * The stand-in is close, not exact. A provider loop can spend its whole
	 * budget on contentless failures and then fail *with* content, so the held
	 * attempts land on top of a loop that did run; that costs one further loop
	 * and needs the wire to alternate failure modes, which the gateway's own
	 * failure log does not show.
	 *
	 * Marking the message "retries spent" at each provider instead was the
	 * alternative: it is more direct but needs a new field threaded through
	 * every retrying layer, and `fetchWithRetry` builds no message, so its six
	 * attempts would stay invisible and the signal would be wrong in exactly
	 * the case that matters. Streamed content is one observable fact that every
	 * layer below already agrees on.
	 *
	 * Held for the first {@link CONNECTION_FAILURE_CHAIN_HOLD_ATTEMPTS} retry
	 * attempts, so the failing model is asked three times in all. Each held
	 * retry waits a full-jitter backoff (`[0, min(base × 2^(n-1), 8s))`), so a
	 * fleet that fails together does not re-request together; worst case ~1.5s
	 * of added wait at the 500ms default. Past the hold the failure walks the
	 * chain exactly as a capacity failure does from its first occurrence, so a
	 * route that stays dead still reaches the chain and then the retry budget.
	 *
	 * Excluded on purpose:
	 * - capacity (429, 529, overloaded, a usage limit) — the replay re-hits the
	 *   same cap while a chain entry may sit under a different one;
	 * - a classifier refusal, which has its own same-model retries
	 *   (`CLASSIFIER_REFUSAL_SAME_MODEL_RETRIES`), and an account-policy denial, which reproduces;
	 * - a timeout ({@link AIError.Flag.Timeout}) — each held replay costs a
	 *   whole first-event window, minutes against a wedged route, for evidence
	 *   that already points at the route rather than at the wire.
	 *
	 * Never applies once the retry budget is spent (e.g. `retry.maxRetries: 0`):
	 * there is no same-model retry left, so the fallback-chain consult is the
	 * only recovery.
	 */
	#holdsChainForConnectionRetry(message: AssistantMessage, id: number, retryBudgetExhausted: boolean): boolean {
		if (retryBudgetExhausted || this.#retryAttempt > CONNECTION_FAILURE_CHAIN_HOLD_ATTEMPTS) return false;
		if (message.stopReason !== "error" || !AIError.retriable(id)) return false;
		if (this.#host.streamingEditAbortTriggered()) return false;
		if (AIError.is(id, AIError.Flag.Timeout)) return false;
		if (AIError.is(id, AIError.Flag.AccountPolicy) || this.isClassifierRefusal(message)) return false;
		const errorMessage = message.errorMessage ?? "";
		const gatewayTruncated = GATEWAY_STREAM_TRUNCATION_ERROR_RE.test(errorMessage);
		if (!gatewayTruncated && !AIError.is(id, AIError.Flag.Connection)) return false;
		if (
			message.content.some(
				block =>
					(block.type === "thinking" && block.thinking.trim().length > 0) ||
					block.type === "redactedThinking" ||
					block.type === "toolCall" ||
					(block.type === "text" && block.text.trim().length > 0),
			)
		) {
			return true;
		}
		// Nothing streamed, so the hold rests on the wording naming a failure no
		// provider loop would have replayed. Two things have to be true.
		//
		// A provider that emits a structured failure event decides its own
		// replay from that event's code, not from the text
		// (`openai-codex-responses` keys on `CODEX_RETRYABLE_EVENT_CODES` and
		// retries up to five times while nothing has streamed), so a message
		// carrying a `(code=…)` marker has already been through such a loop
		// whatever the prose around it says.
		if (gatewayTruncated || PROVIDER_FAILURE_EVENT_CODE_RE.test(errorMessage)) return false;
		// Otherwise the text is all there is, and every loop that reads text
		// gates on `AIError.isProviderRetryableError`: a diagnostic it rejects
		// (an in-band `TransferEncodingError`, `premature close`, `read
		// ECONNRESET`) reached here on its first and only request.
		return !AIError.isProviderRetryableError(new Error(errorMessage));
	}

	/** Checks whether a provider error represents a classifier refusal. */
	isClassifierRefusal(message: AssistantMessage): boolean {
		if (message.stopReason !== "error") return false;
		const stopType = message.stopDetails?.type;
		return stopType === "refusal" || stopType === "sensitive";
	}

	#getRetryFallbackResolutionContext(): RetryFallbackResolutionContext {
		const ownRole = this.#host.sessionManager?.getLastModelChangeRole?.({ skipEphemeral: true });
		return {
			chains: this.#getRetryFallbackChains(),
			getModelRole: role => (role === ownRole ? this.#ownRoleSelector(role) : this.#roleSelector(role)),
			modelLookup: this.#host.modelRegistry,
		};
	}

	/**
	 * The configured chains, with the session's own list ({@link modelCandidates}) leading them under its role, as
	 * a role installed ahead of every configured chain: another role assigned the same model cannot capture it.
	 */
	#getRetryFallbackChains(): RetryFallbackChains {
		const configured = getRetryFallbackChains(this.#host.settings);
		const candidates = this.#modelCandidates;
		if (!candidates) return configured;
		const chains: RetryFallbackChains = { [candidates.role]: candidates.chain };
		for (const key in configured) {
			if (key !== candidates.role) chains[key] = configured[key];
		}
		return chains;
	}

	/** The selector `role` is assigned: the session's own list's requested model for its role, else the setting's. */
	#roleSelector(role: string): string | undefined {
		const candidates = this.#modelCandidates;
		return candidates?.role === role ? candidates.primary : this.#host.settings.getModelRole(role);
	}

	/**
	 * What the session's own role (the role its last model change records, as `--model @review` records `review`)
	 * names, as one model however `modelRoles` spells it: a single `provider/id` as that one pattern (a stray comma
	 * dropped: `anthropic/claude-sonnet-4-5,` is anthropic/claude-sonnet-4-5); an alias (`@default`), a bare id
	 * (`gpt-4o`), a list (`openai/gpt-4.1,claude-sonnet-4-5`, whatever its first entry) or, for a role left
	 * unset, the value it inherits (`smol` reads `default`), read as the session's requested model where the role's
	 * patterns resolve to that model as startup resolves them ({@link #resolveRole}), that is, where the role
	 * supplied it. The role's chain key and its chain's first model are then read the same way for every spelling: its
	 * own `retry.fallbackChains` key where it has one, an empty list stopping there, else the `default` chain. A role
	 * whose patterns resolve to another model, or to none (a model chosen apart from the role, recorded under the
	 * implicit `default`), stays as written, so an unparsed `default` value leaves the chain's first model to the
	 * current one, as before. A pattern that only matches the requested model loosely (`gpt-4` for openai/gpt-4o, a
	 * bare id another provider serves first) does not count.
	 */
	#ownRoleSelector(role: string): string | undefined {
		const configured = this.#roleSelector(role);
		const [only, ...more] = normalizeModelPatternList(configured);
		if (only !== undefined && more.length === 0 && parseRetryFallbackSelector(only, this.#host.modelRegistry)) {
			return only;
		}
		const requested = this.#host.requestedModel();
		if (!requested) return configured;
		const alias = formatModelRoleAlias(role);
		const patterns =
			configured !== undefined
				? resolveConfiguredModelPatterns([configured], this.#host.settings)
				: resolveExplicitModelRole(alias, this.#host.settings) !== undefined
					? resolveConfiguredModelPatterns([alias], this.#host.settings)
					: [];
		const resolved = this.#resolveRole(patterns);
		if (!resolved.model || !routedModelsAreEqual(resolved.model, requested)) return configured;
		return formatModelSelectorValue(
			formatModelStringWithRouting(requested),
			resolved.explicitThinkingLevel ? resolved.thinkingLevel : undefined,
		);
	}

	/**
	 * What a role's `patterns` name, in startup's order (`resolveCliModel`): among the models with credentials, else
	 * among every model of an enabled provider. A role whose only model has no key still names that model, so it
	 * still owns the session's model, and its own `retry.fallbackChains` key replaces `default`'s. A model-selector or
	 * `provider/*` key for that model still applies after it.
	 */
	#resolveRole(patterns: string[]) {
		const keyed = resolveModelOverride(patterns, this.#host.modelRegistry, this.#host.settings);
		if (patterns.length === 0 || keyed.model) return keyed;
		const enabled = enabledProviderModels(
			this.#host.modelRegistry.getAll(),
			disabledProviderIds(this.#host.settings),
		);
		return resolveModelOverride(patterns, { getAvailable: () => enabled }, this.#host.settings);
	}

	/**
	 * Validate configured fallback chains, logging each warning and appending it
	 * to `configWarnings`. Runs once: at construction unless deferred by the owner.
	 */
	validateRetryFallbackChains(): void {
		if (this.#fallbackChainsValidated) return;
		this.#fallbackChainsValidated = true;
		let deferred = false;
		validateRetryFallbackChains(
			this.#host.settings,
			this.#host.modelRegistry,
			message => {
				logger.warn(message);
				this.#fallbackChainWarnings.add(message);
				this.#host.configWarnings.push(message);
			},
			{
				isDiscoveryPending: provider => {
					const pending = this.#host.modelRegistry.isProviderDiscoveryPending(provider);
					if (pending) deferred = true;
					return pending;
				},
			},
		);
		this.#pendingDiscoveryDeferredValidation = deferred;
	}

	/** Whether startup fallback-chain validation deferred any warning pending in-flight discovery (#10048). */
	hasPendingDiscoveryDeferredFallbackValidation(): boolean {
		return this.#pendingDiscoveryDeferredValidation;
	}

	/**
	 * Re-run fallback-chain validation once background discovery has settled and
	 * reconcile `configWarnings`. Startup validation suppresses "unknown model"
	 * warnings for selectors whose config-declared discovery provider had not yet
	 * populated the registry (a cold cache after `omp update` bumps the discovery
	 * namespace, #10048). With discovery done, drop any startup warning discovery
	 * resolved and surface warnings for selectors that stayed unknown.
	 *
	 * @returns true when `configWarnings` changed and the header must rebuild.
	 */
	revalidateRetryFallbackChainsAfterDiscovery(): boolean {
		const definitive = new Set<string>();
		validateRetryFallbackChains(this.#host.settings, this.#host.modelRegistry, message => definitive.add(message));
		this.#pendingDiscoveryDeferredValidation = false;
		let changed = false;
		for (const message of Array.from(this.#fallbackChainWarnings)) {
			if (definitive.has(message)) continue;
			const index = this.#host.configWarnings.indexOf(message);
			if (index !== -1) {
				this.#host.configWarnings.splice(index, 1);
				changed = true;
			}
			this.#fallbackChainWarnings.delete(message);
		}
		for (const message of definitive) {
			if (this.#fallbackChainWarnings.has(message)) continue;
			logger.warn(message);
			this.#fallbackChainWarnings.add(message);
			this.#host.configWarnings.push(message);
			changed = true;
		}
		return changed;
	}

	/** Snapshot of active retry-fallback ownership so a withdrawn queued batch's model undo can restore it. */
	snapshotRetryFallbackState(): RetryFallbackStateSnapshot {
		return {
			fallbackRoutedFor: this.#fallbackRoutedFor,
			routedFallback: this.#routedFallback,
			runFallback: this.#runFallback,
			servingChange: this.#servingChange ? { ...this.#servingChange } : undefined,
		};
	}

	/**
	 * Restores retry-fallback ownership captured by {@link snapshotRetryFallbackState}. The undone model change no
	 * longer clears the fallback the session served on, so that fallback's first answer still reports
	 * `retry_fallback_succeeded`.
	 */
	restoreRetryFallbackState(snapshot: RetryFallbackStateSnapshot): void {
		this.#fallbackRoutedFor = snapshot.fallbackRoutedFor;
		this.#routedFallback = snapshot.routedFallback;
		this.#runFallback = snapshot.runFallback;
		this.#servingChange = snapshot.servingChange ? { ...snapshot.servingChange } : undefined;
	}
	/**
	 * The routes a run may go to, in order: `requested`; for a Fireworks Fast model its Standard model
	 * (Fast and Standard are one candidate pair, whatever `retry.modelFallback` says, except for a session
	 * held to its own chain); then the models of `requested`'s fallback chain that resolve and have
	 * configured auth, each with the spelling that named it and the effort that spelling names, and after
	 * them the models of each named model's own chain, so a chain is reachable from the end of another.
	 * A route appears once (routes compare as strings, `@upstream` included). With model fallback off (or
	 * disabled for the session), `requested` and its Standard model alone. While the session serves on a
	 * fallback of `requested`, its requested model, that candidate is a return (`returning`): a walk-only
	 * cooldown holds it. With `pending`, `requested` is a requested model not written yet (a prewalk withdrawal
	 * judges its route before it restores anything): its candidates are named at `pending`'s effort, and it is no
	 * return, since writing it ends any fallback ({@link onRequestedModelChanged}).
	 */
	routeCandidates(
		requested: Model,
		pending?: { readonly thinkingLevel: ThinkingLevel | undefined },
	): RouteCandidate[] {
		const requestedSelector = formatRetryFallbackSelector(
			requested,
			pending ? pending.thinkingLevel : this.#host.thinkingLevel(),
		);
		const first: RouteCandidate = { model: requested, spelling: requestedSelector, requested: true };
		const sessionRequested = this.#host.requestedModel();
		if (
			!pending &&
			this.#fallbackRouted &&
			sessionRequested !== undefined &&
			formatModelStringWithRouting(sessionRequested) === formatModelStringWithRouting(requested)
		) {
			first.returning = true;
		}
		const candidates: RouteCandidate[] = [first];
		const routes = new Set([formatModelStringWithRouting(requested)]);
		const add = (candidate: RouteCandidate): boolean => {
			const route = formatModelStringWithRouting(candidate.model);
			if (routes.has(route) || !this.#dispatchAllows(candidate.model)) return false;
			routes.add(route);
			candidates.push(candidate);
			return true;
		};
		const registry = this.#host.modelRegistry;
		if (
			this.#exclusiveRetryFallbackRole === undefined &&
			requested.provider === "fireworks" &&
			isFireworksFastModelId(requested.id)
		) {
			const standard = registry.find("fireworks", toFireworksBaseModelId(requested.id));
			if (standard) add({ model: standard, spelling: formatModelStringWithRouting(standard) });
		}
		if (!cfgRetryModelFallback.get(this.#host.settings) || this.#host.modelFallbackDisabled?.()) return candidates;
		// A model on a provider the settings disable is no route, as a typed selector's chain reads it
		// (`resolveUnservedSelectorChain`): a chain entry, or a role's model it names, is skipped there.
		const disabled = disabledProviderIds(this.#host.settings);
		const walked: Array<{ selector: string; model: Model }> = [{ selector: requestedSelector, model: requested }];
		// The session's own role (a list's or a spawn's, recorded with the requested model) leads the requested
		// model's chains: its own chain key, possibly empty, does not hide the candidates the list gave it.
		const sessionRole = this.#sessionListRole();
		// While the requested model serves a selector's fallback, the rest of that selector's chain follows it, as when
		// startup served the chain: a failure of the served entry moves on to the selector's next usable entry, not
		// only to the served model's own chain. A session held to its own chain walks that chain alone.
		const selectorFallback =
			this.#exclusiveRetryFallbackRole === undefined ? this.requestedSelectorFallback(requested) : undefined;
		for (let index = 0; index < walked.length; index++) {
			const { selector, model: from } = walked[index];
			if (index === 0 && selectorFallback) {
				for (const { model, candidate } of selectorChainContinuation({
					fallbackOf: selectorFallback.fallbackOf,
					served: requested,
					settings: this.#host.settings,
					modelRegistry: registry,
				})) {
					const autoThinking = candidate.thinkingLevel === AUTO_THINKING;
					const thinkingLevel = candidate.thinkingLevel === AUTO_THINKING ? undefined : candidate.thinkingLevel;
					if (add({ model, spelling: candidate.raw, thinkingLevel, autoThinking }))
						walked.push({ selector: candidate.raw, model });
				}
			}
			const roles =
				index === 0 && sessionRole
					? this.retryFallbackChainKeys(selector, from, { pinnedRole: sessionRole })
					: this.retryFallbackChainKeys(selector, from);
			for (const role of roles) {
				// The session's own role (the role `--model <role>` or a list gave the requested model) starts its chain
				// with that model where the role's value names no model itself (an alias such as `@default`, an unset
				// role that inherits one, a bare id): the rule the `default` chain follows.
				const allowMissingPrimary = index === 0 && role === sessionRole;
				for (const entry of this.findRetryFallbackCandidates(role, selector, from, { allowMissingPrimary })) {
					const model =
						resolveModelOverride([entry.raw], registry, this.#host.settings).model ??
						registry.find(entry.provider, entry.id);
					if (!model || disabled.has(model.provider) || !registry.hasConfiguredAuth(model)) continue;
					const autoThinking = entry.thinkingLevel === AUTO_THINKING;
					const thinkingLevel = entry.thinkingLevel === AUTO_THINKING ? undefined : entry.thinkingLevel;
					if (add({ model, spelling: entry.raw, thinkingLevel, autoThinking }))
						walked.push({ selector: entry.raw, model });
				}
			}
		}
		// After the requested model's chains: the list's tail (a spawn's default chain, the parent's model). A session
		// held to its own chain walks that chain and no other, so it takes no tail.
		const tail = this.#exclusiveRetryFallbackRole === undefined ? this.#modelCandidates?.tail : undefined;
		for (const selector of tail ?? []) {
			const model =
				resolveModelOverride([selector], registry, this.#host.settings).model ??
				resolveSpawnModelIdentity(selector, registry);
			if (model && !disabled.has(model.provider) && registry.hasConfiguredAuth(model))
				add({ model, spelling: selector });
		}
		return candidates;
	}

	/** Whether the session's dispatch policy ({@link TurnRecoveryHost.assertDispatchModel}) lets a request go to `model`. */
	#dispatchAllows(model: Model): boolean {
		try {
			this.#host.assertDispatchModel?.(model);
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * The role a list or a spawn installed the requested model's candidates under (`session:list`, a
	 * `subagent:` role), when the session's last model change records the session's own list's role or one
	 * with a configured chain; a session held to its named models answers its own role.
	 */
	#sessionListRole(): string | undefined {
		if (this.#exclusiveRetryFallbackRole !== undefined) return this.#exclusiveRetryFallbackRole;
		const role = this.#host.sessionManager?.getLastModelChangeRole?.({ skipEphemeral: true });
		if (!role || role === "default") return undefined;
		if (role === this.#modelCandidates?.role) return role;
		return Object.hasOwn(cfgRetryFallbackChains.get(this.#host.settings), role) ? role : undefined;
	}

	/** What the turn may still wait after rate limits (`retry.rateLimitMaxTotalDelayMs`); undefined while that is off. */
	#rateLimitWait(): RouteRequest<RouteCandidate>["rateLimitWait"] {
		const totalMs = cfgRetry.get(this.#host.settings).rateLimitMaxTotalDelayMs;
		if (totalMs <= 0) return undefined;
		const leftMs = Math.max(0, Math.floor(totalMs - this.#rateLimitWaitedMs));
		return { leftMs, name: `the ${leftMs}ms left of retry.rateLimitMaxTotalDelayMs (${totalMs}ms)` };
	}

	/** Counts a wait the run's route hook makes for `cooling`, when that follows a rate limit. */
	noteRouteWait(cooling: CoolingRoute, waitMs: number): void {
		if (cooling.rateLimited && this.#rateLimitWait()) this.#rateLimitWaitedMs += waitMs;
	}

	/**
	 * What the router is asked for a run whose requested model is `requested`: its candidates
	 * ({@link routeCandidates}), the session's effort cap, and the turn's own tests of a candidate. A
	 * candidate the turn passes over (`excludes`): a model that made a classifier refusal in the turn
	 * (under any name: `#refusedInTurn`), a priced model of the provider a long usage limit left
	 * (`#walkExcludedProvider`), and a route the turn's walk held back (`#heldRoutes`: a fallback it left,
	 * the requested model it left until the next walk, a same-provider Anthropic model while the signer of
	 * the replayed thinking is retried, or a model that would forfeit a live refusal credit). With
	 * `retry.usageAwareFallback` on, a candidate whose usage is spent does not
	 * serve (`admits`). The agent's route hook, the side requests and the record site all ask this one
	 * request, so the route the record site counts on is the route the next run takes. `pending`: as for
	 * {@link routeCandidates}.
	 */
	routeRequest(
		requested: Model,
		failed?: AssistantMessage,
		// The request walk whose refusal the choice reads: the saga's own for the turn's walk; a side request (a
		// compaction summary's walk, a handoff) passes its own.
		refusal: RefusalWalk = this.#refusalWalk,
		pending?: { readonly thinkingLevel: ThinkingLevel | undefined },
	): Omit<RouteRequest<RouteCandidate>, "signal"> {
		const usageAware = cfgRetryUsageAwareFallback.get(this.#host.settings);
		const candidates = this.routeCandidates(requested, pending);
		// A candidate whose window cannot hold the context is passed over while another candidate that can serve
		// (not cooling, not held back by the turn) holds it; when none does, each stays a candidate and the run
		// compacts to fit the route it takes (or stops on the overflow).
		const turnExcludes = (model: Model): boolean =>
			this.#refusedInTurn(model) ||
			// A provider quota bills only priced models; OpenCode Go's free models keep
			// answering once its usage limit is reached (issue #23359).
			(this.#walkExcludedProvider === model.provider && getModelPricingStatus(model) === "fixed") ||
			this.#heldRoutes.has(formatModelStringWithRouting(model)) ||
			// OpenAI refused this request with `cyber_policy`: its OpenAI and unknown-family routes are skipped.
			refusal.skips(model);
		const fitting = new Map<string, boolean>();
		const fits = (model: Model): boolean => {
			const route = formatModelStringWithRouting(model);
			let fit = fitting.get(route);
			if (fit === undefined) {
				// Measured as the next run sends it: without the failed reply the record site drops (`failed`).
				fit = this.#host.contextFitsModel(model, failed);
				fitting.set(route, fit);
			}
			return fit;
		};
		let anotherFits: boolean | undefined;
		const unfit = (model: Model): boolean => {
			if (fits(model)) return false;
			const router = this.#host.modelRouter();
			anotherFits ??= candidates.some(
				candidate =>
					!turnExcludes(candidate.model) &&
					// The route the failure came from serves no retry the record site walks away from.
					(failed === undefined ||
						candidate.model.provider !== failed.provider ||
						candidate.model.id !== failed.model) &&
					router.cooldownOf(candidate) === undefined &&
					fits(candidate.model),
			);
			if (anotherFits && this.#retryAttempt > 0) {
				const skipped = `${model.provider}/${model.id}`;
				if (!this.#contextFitRejections.includes(skipped)) this.#contextFitRejections.push(skipped);
			}
			return anotherFits;
		};
		return {
			candidates,
			rateLimitWait: this.#rateLimitWait(),
			ceiling: model => (model ? this.#host.thinkingLevelCeiling(model) : undefined),
			// The requested model is asked first whatever its occupancy: a context over its window compacts for it.
			excludes: candidate =>
				turnExcludes(candidate.model) || (candidate.requested !== true && unfit(candidate.model)),
			// The usage check of a candidate: a spent plan passes over until its reset time; a plan at its reserve,
			// or held by a short account-policy block, serves only when no candidate after it can (`"reserve"`),
			// unless a person confirms reserve spending before the call.
			admits: usageAware
				? async (candidate, signal) => {
						const health = await this.#readCandidateUsage(
							candidate.model,
							() => signal?.aborted === true,
							signal,
						);
						if (health === "stale" || health === undefined) return true;
						this.#noteRequestedUsage(candidate.model, health);
						if (isUsageSpent(health)) {
							const now = Date.now();
							return health.accounts.every(
								account =>
									account.state === "healthy" || (account.resetsAt !== undefined && account.resetsAt <= now),
							)
								? true
								: "spent";
						}
						if (health.state === "depleted") return "reserve";
						if (health.state !== "reserve") return true;
						// Fail-closed refuses reserve spending outright; confirm with a person to ask admits it (the check
						// before the call asks); otherwise the reserve serves only after the candidates after it.
						const policy = cfgRetryUsageReservePolicy.get(this.#host.settings);
						if (policy === "fail-closed") return false;
						return policy === "confirm" && this.#host.hasUsageFallbackConfirmer?.() === true ? true : "reserve";
					}
				: undefined,
		};
	}

	/**
	 * Goes on with a turn whose call the process's guard held because its route cools
	 * (`model-cooldown-guard.ts`): the route already cools, and no same-model retry applies. The failed reply goes into
	 * the session file, as every failed reply the retry path drops does: a hold can end a call whose own requests went
	 * out (a provider's resend reads the guard too, and a sibling session may cool the route meanwhile), and those
	 * requests and their time belong on the record. Then the reply and the synthetic result of each tool call in it leave
	 * the context and the stored branch ({@link #dropRefusedTurn}), and the turn goes on in a new run of the retry saga:
	 * that run's route hook chooses the next model of the requested model's chain that is not cooling, waits for the
	 * soonest within `retry.maxDelayMs`, or ends the turn with the retryable `model_cooldown` stop past it. False, and the
	 * turn ends on the error as before, when retries are off, or no model of the chain can serve and none is cooling.
	 */
	async continueOnNextRoute(message: AssistantMessage): Promise<boolean> {
		if (message.stopReason !== "error") return false;
		const serving = this.#host.model();
		if (!serving) return false;
		if (!isModelCooldownHold(message)) return false;
		const retrySettings = cfgRetry.get(this.#host.settings);
		if (!retrySettings.enabled) return false;
		if (this.#host.abortInProgress() || this.#host.isDisposed()) return false;
		// A saga cancelled while its retried request was in flight makes no further attempt: the turn's error ends it.
		if (this.#retryCancelRequested && this.#retryAttempt > 0) return false;
		const open = await this.#host
			.modelRouter()
			.choose({ ...this.routeRequest(this.#host.requestedModel() ?? serving), admits: undefined, key: false });
		if (open.kind === "none" || open.kind === "aborted") return false;

		const generation = this.#host.promptGeneration();
		this.#beginRetryAttempt();
		const retryAbortController = this.#armRetryWait();
		await this.#host.emitSessionEvent({
			type: "auto_retry_start",
			attempt: this.#retryAttempt,
			maxAttempts: retrySettings.maxRetries,
			delayMs: 0,
			errorMessage: message.errorMessage || "Unknown error",
			errorId: message.errorId,
		});
		if (this.#host.abortInProgress() || this.#host.promptGeneration() !== generation) {
			return this.#endCancelledRetry(message, this.#host.abortInProgress() && this.#retryCancelStopsTurn);
		}
		if (retryAbortController.signal.aborted) {
			if (this.#retryAbortController !== retryAbortController) return false;
			return this.#endCancelledRetry(message, this.#retryCancelStopsTurn);
		}
		this.#lastFailureCause = failedTurnFallbackCause(message);
		try {
			await this.persistTerminalEmptyErrorTurn(message);
			await this.#dropRefusedTurn(message);
			this.#walkDroppedTurns.set(message, message.errorMessage);
		} catch (error) {
			// A write that throws (a full disk, an unwritable transcript) leaves open the saga #beginRetryAttempt began,
			// and nothing else would close it: the prompt would wait for its retry for good.
			if (this.#retryResolve) {
				await this.#closeRetrySaga(
					{ success: false, attempt: this.#retryAttempt, finalError: message.errorMessage },
					{},
				);
			}
			throw error;
		}
		this.#scheduleRetryContinue(message, generation, retryAbortController);
		return true;
	}

	/**
	 * Follows a route the run's hook installed in place of the one before (`from`): while the session
	 * serves on a route other than its requested model, its turns are fallback-routed; the move is noted
	 * for `retry.fallbackNotice` and announced as `retry_fallback_applied`, with the failure the record site
	 * recorded as its reason, else why the router passed over the routes before `to` (`passedOver`). Each
	 * other route the effort cap passed over on the way (`capped`) gets its own record. A run back on the
	 * requested model ends the fallback. A refusal credit the walk queued for `to` stays only while the run
	 * sends the request surface (system prompt, tools) it was refused with (`surfaceKept`, read after the
	 * event's listeners ran: one may rebuild the prompt). The credential rows that failed in this saga were
	 * rows of `from`: a failure on `to` is that model's first, so its claimed credential switch is trusted.
	 */
	async onRouteInstalled(
		from: Model,
		to: Model,
		requested: Model | undefined,
		surfaceKept: () => boolean,
		passedOver?: string,
		capped?: readonly CappedRoute[],
	): Promise<void> {
		this.#runFallback = undefined;
		this.#usageLimitFailedCredentialIds.clear();
		try {
			await this.#announceRouteInstalled(from, to, requested, passedOver, capped);
		} finally {
			const credit = this.#activeFallbackCreditRedemption;
			if (credit && (credit.targetSelector !== `${to.provider}/${to.id}` || !surfaceKept())) {
				this.#activeFallbackCreditRedemption = undefined;
			}
		}
	}

	async #announceRouteInstalled(
		from: Model,
		to: Model,
		requested: Model | undefined,
		passedOver: string | undefined,
		capped: readonly CappedRoute[] | undefined,
	): Promise<void> {
		const fromSelector = formatRetryFallbackSelector(from, this.#host.thinkingLevel());
		const toRoute = formatModelStringWithRouting(to);
		if (!requested || toRoute === formatModelStringWithRouting(requested)) {
			// A return is a move only from a fallback this transcript served on (a new session starts fresh).
			const returning = this.#fallbackRouted;
			const recorded = this.#routedFallback?.recorded === true;
			this.#fallbackRoutedFor = undefined;
			this.#routedFallback = undefined;
			if (returning) {
				this.#noteServingChange(fromSelector, from, "The primary model is available again.");
				if (requested && recorded) this.#recordReturn(toRoute);
				await this.#announceUsageReturn(toRoute);
			}
			// The requested model may itself serve a selector's fallback: that is announced once, whatever route led here.
			const selectorFallback = this.requestedSelectorFallback(requested);
			if (selectorFallback) await this.#announceSelectorFallback(selectorFallback, to);
			return;
		}
		this.#markFallbackRouted();
		const failure = this.#lastFailureCause;
		this.#lastFailureCause = undefined;
		const cause = failure ?? (passedOver ? passedOverCause(passedOver) : undefined);
		const reason = failure ? fallbackReason(from, to, failure) : passedOver;
		this.#routedFallback = {
			role: this.resolveRetryFallbackRole(fromSelector, from) ?? "fallback",
			served: false,
			recorded: cause !== undefined || this.#routedFallback?.recorded === true,
		};
		this.#noteServingChange(fromSelector, from, reason);
		// The transcript keeps the move, flagged `resolvedModelIsFallback` with its cause, under the fallback role, which a
		// restore passes over, so the session's default stays the requested model. Each other model the effort cap passed
		// over before `to` gets a flagged `effort-cap` entry of its own naming `to`; the one whose pass-over is the move's
		// cause (the requested model, when the cap passed it over) has the move's entry. The thinking copy follows the
		// last of them.
		if (cause) {
			this.#host.sessionManager.appendModelChange(toRoute, EPHEMERAL_MODEL_CHANGE_ROLE, {
				fallback: { from: fromSelector, ...cause },
			});
			for (const { route, reason: capReason } of capped ?? []) {
				if (capReason === cause.reason) continue;
				this.#host.sessionManager.appendModelChange(toRoute, EPHEMERAL_MODEL_CHANGE_ROLE, {
					fallback: { from: route, trigger: "effort-cap", reason: capReason },
				});
			}
			this.#repeatThinkingAfterMove();
		}
		await this.#host.emitSessionEvent({
			type: "retry_fallback_applied",
			from: fromSelector,
			to: toRoute,
			role: this.#routedFallback.role,
			reason,
		});
	}

	/**
	 * Follows the route a run's hook kept (`route`, the agent's model already): one that a choice between runs, a
	 * resume or startup installed without a hook. The run's attribution then matches its route, as an installed
	 * route's does ({@link onRouteInstalled}): a route other than the requested model is a fallback of it, the move
	 * announced from the requested model as `retry_fallback_applied`, and a route that is the requested model ends
	 * any routed fallback. Where that requested model serves a selector's fallback
	 * ({@link requestedSelectorFallback}), the run is that fallback's, announced on its first run.
	 */
	async onRouteKept(
		route: Model,
		requested: Model | undefined,
		passedOver?: string,
		capped?: readonly CappedRoute[],
	): Promise<void> {
		this.#runFallback = undefined;
		if (requested && formatModelStringWithRouting(route) !== formatModelStringWithRouting(requested)) {
			if (!this.#fallbackRouted) await this.#announceRouteInstalled(requested, route, requested, passedOver, capped);
			return;
		}
		const returning = this.#fallbackRouted;
		const recorded = this.#routedFallback?.recorded === true;
		this.#fallbackRoutedFor = undefined;
		const selectorFallback = this.requestedSelectorFallback(requested);
		if (!selectorFallback) this.#routedFallback = undefined;
		// A route back on the requested model that no hook installed: the transcript keeps the return all the same.
		if (returning && recorded && requested) this.#recordReturn(formatModelStringWithRouting(route));
		if (returning) await this.#announceUsageReturn(formatModelStringWithRouting(route));
		if (selectorFallback) await this.#announceSelectorFallback(selectorFallback, route);
	}

	/**
	 * The transcript keeps a return to the requested model (`route`) after a recorded move to a fallback: an unflagged
	 * `model_change` under the fallback role, marked `fallbackReturn`, which a restore passes over like the move's
	 * (`isRouterModelChange`). A reader of the newest entry (the Agent Hub's model of a transcript in which no turn
	 * produced output, `persisted-scan.ts`) then reports the requested model, not the fallback.
	 */
	#recordReturn(route: string): void {
		this.#host.sessionManager.appendModelChange(route, EPHEMERAL_MODEL_CHANGE_ROLE, { fallbackReturn: true });
	}

	/**
	 * A thinking entry directly after a flagged move looks fallback-owned during restore. Repeating the person's
	 * latest level prevents their next change from occupying that slot and being discarded.
	 */
	#repeatThinkingAfterMove(): void {
		const newest = newestThinkingLevel(this.#host.sessionManager.getBranchView());
		if (newest) this.#host.sessionManager.appendThinkingLevelChange(newest.thinkingLevel, newest.configured);
	}

	/**
	 * Announces, once per model change and transcript, that `route` serves a selector's fallback: the session's
	 * `retry_fallback_applied` from the selector it was asked for, under the chain that served it, with the notice the
	 * session showed as the reason, and the fallback's first answer reports `retry_fallback_succeeded`, as a runtime
	 * fallback's does. Each run on it owns the route as a runtime fallback's run does (`selectorOf`): a change of the
	 * requested model while the run is in flight keeps that run's attribution ({@link onRequestedModelChanged}). The
	 * first run of a change in this session process reads what an earlier process already did from the transcript,
	 * each item from its own record after the change (`SessionManager.getAfterLastModelChange`; the change is the
	 * branch's newest, {@link requestedSelectorFallback}): the `retry.fallbackNotice` notice is skipped only where a
	 * delivered notice follows the change, and the event and the first answer's success only where the fallback
	 * recorded its first answer (`SELECTOR_FALLBACK_SERVED_ENTRY_TYPE`, naming the change). A notice still queued in
	 * memory, or an answer that never came, is not in the transcript. A change made while a run was in flight is read
	 * from no record ({@link #changedDuringRun}): the replies after its entry are that run's, and no earlier process
	 * acted on a change this one made. No move is recorded for a selector's fallback (`recorded`): its route is the
	 * requested model, so a return from it writes no return record.
	 */
	async #announceSelectorFallback(
		{ fallbackOf, entryId }: { fallbackOf: ModelFallbackOf; entryId: string },
		route: Model,
	): Promise<void> {
		const sessionId = this.#host.sessionManager.getSessionId();
		const key = `${sessionId}\0${entryId}`;
		if (this.#selectorFallbackAnnounced === key) {
			// A later run of the same fallback keeps the route its first run made, with its `served`; one whose route
			// state a move cleared takes it again, already announced, served as far as the transcript records its first
			// answer: a move before that answer left none, and the fallback's first answer reports and records it.
			if (this.#routedFallback?.selectorOf !== sessionId) {
				this.#routedFallback = {
					role: fallbackOf.chainKey,
					served: this.#host.sessionManager.getAfterLastModelChange().served,
					recorded: false,
					selectorOf: sessionId,
					changeId: entryId,
				};
			}
			return;
		}
		this.#selectorFallbackAnnounced = key;
		const changedDuringRun = this.#changedDuringRun === sessionId;
		if (changedDuringRun) this.#changedDuringRun = undefined;
		const record = changedDuringRun
			? { served: false, noticed: false }
			: this.#host.sessionManager.getAfterLastModelChange();
		this.#routedFallback = {
			role: fallbackOf.chainKey,
			served: record.served,
			recorded: false,
			selectorOf: sessionId,
			changeId: entryId,
		};
		// With `retry.fallbackNotice` on, the model is told it answers for the selector, as for a runtime move.
		if (!record.noticed) this.#noteServingChange(fallbackOf.selector, undefined, fallbackOf.notice);
		if (record.served) return;
		await this.#host.emitSessionEvent({
			type: "retry_fallback_applied",
			from: fallbackOf.selector,
			to: formatModelStringWithRouting(route),
			role: fallbackOf.chainKey,
			reason: fallbackOf.notice,
		});
	}

	/**
	 * The requested model changed (a person's, an extension's or prewalk's choice): the session no longer
	 * serves on a fallback of the model before, and a move no turn was served on owes no notice. A run in flight
	 * (`runInFlight`) keeps the route its hook chose: the fallback it serves on stays its own ({@link #runFallback}),
	 * so the turns it still serves are that fallback's, until the next run's route. The replies it gives after the
	 * change's entry are therefore the earlier route's, not a fallback's the change names ({@link #changedDuringRun}).
	 */
	onRequestedModelChanged(runInFlight: boolean): void {
		const sessionId = this.#host.sessionManager.getSessionId();
		if (!runInFlight) {
			this.#runFallback = undefined;
			if (this.#changedDuringRun === sessionId) this.#changedDuringRun = undefined;
		} else {
			this.#changedDuringRun = sessionId;
			if (this.#routedFallback && (this.#fallbackRouted || this.#routedFallback.selectorOf === sessionId)) {
				this.#runFallback = { routed: this.#routedFallback, sessionId };
			}
		}
		this.#fallbackRoutedFor = undefined;
		this.#routedFallback = undefined;
		this.#servingChange = undefined;
		this.#lastFailureCause = undefined;
		this.#lowUsage = undefined;
		this.#requestedChangedAt = Date.now();
	}

	/** Ends a retry saga whose continued run the route hook stopped before any request (`model_cooldown`). */
	async endRetryOnRouteStop(stop: AgentRouteStop): Promise<void> {
		if (this.#retryAttempt === 0) return;
		await this.#closeRetrySaga(
			{ success: false, attempt: this.#retryAttempt, finalError: stop.reason, resetAtMs: stop.retryAtMs },
			{},
		);
	}

	/**
	 * Takes the refused reply, and the synthetic result of each tool call in it, out of the agent's
	 * messages and the stored branch, so the next run sends none of it and a resume brings none of it
	 * back. Every other message after it stays in both, in its place: the branch moves to the reply's
	 * parent and takes a copy of each such entry.
	 */
	async #dropRefusedTurn(message: AssistantMessage): Promise<void> {
		const isReply = (candidate: AgentMessage): boolean =>
			candidate.role === "assistant" && this.#isSameAssistantMessage(candidate, message);
		const callIds = new Set(message.content.flatMap(block => (block.type === "toolCall" ? [block.id] : [])));
		const isRefusedCallResult = (candidate: AgentMessage): boolean =>
			isSyntheticToolResultMessage(candidate) && callIds.has(candidate.toolCallId);
		const written = this.#host.agent.state.messages;
		const writtenIndex = written.findLastIndex(isReply);
		for (const entry of writtenIndex < 0 ? [message] : written.slice(writtenIndex)) {
			await this.#host.waitForSessionMessagePersistence(entry);
		}
		// Read after the waits, so a message appended meanwhile stays.
		const messages = this.#host.agent.state.messages;
		const index = messages.findLastIndex(isReply);
		if (index >= 0) {
			this.#host.agent.replaceMessages(
				messages.filter((candidate, at) => at < index || (at > index && !isRefusedCallResult(candidate))),
			);
		}
		const branch = [...this.#host.sessionManager.getBranchView()];
		const droppedEntryId = this.#branchPastAssistantTurn(message);
		if (droppedEntryId === undefined) return;
		const kept = branch
			.slice(branch.findIndex(entry => entry.id === droppedEntryId) + 1)
			.filter(entry => entry.type !== "message" || !isRefusedCallResult(entry.message));
		// The marker moves the branch past the reply on disk, so a reload neither ends on the reply nor loses the rows
		// after it, which follow the marker as copies. It leaves out the reply's error text, which the stored entry
		// keeps: no part of the reply stays on the branch.
		await this.#host.sessionManager.discardEntryDurably(droppedEntryId, kept, { recordErrorMessage: false });
	}

	/**
	 * Map the failing model selector to the chain key that owns it, by
	 * specificity: an exact model-selector key, then a `provider/*` wildcard,
	 * then a model role whose current assignment matches, then `default`.
	 * Model-oriented keys win over roles so a chain follows the model across
	 * role reassignments.
	 */
	resolveRetryFallbackRole(
		currentSelector: string,
		currentModel: Model | null | undefined = this.#host.model(),
		roleHint?: string,
	): string | undefined {
		if (roleHint === undefined && this.#exclusiveRetryFallbackRole !== undefined) {
			return this.#exclusiveRetryFallbackRole;
		}
		return resolveRetryFallbackChainKey(
			this.#getRetryFallbackResolutionContext(),
			currentSelector,
			currentModel,
			roleHint ?? this.#liveRetryRoleHint(currentModel),
		);
	}

	/**
	 * Chain keys to consult for the active model, most specific walk first: the
	 * chain that owns the current fallback walk, then the chain the CURRENT model
	 * owns when that is a different key.
	 *
	 * The second key is what makes a chain reachable from the end of another one.
	 * `pinnedRole` is the key of the walk's first hop and never re-resolved, so
	 * with it alone a session that lands on the last entry of one chain has no
	 * candidate left and retries the same model until the budget is gone — even
	 * when that entry is itself a chain key with its own fallbacks configured
	 * (`anthropic/claude-opus-5 -> … -> runinfra/deepseek-v4-pro`, whose own
	 * `runinfra/deepseek-v4-pro -> openrouter/deepseek/…` chain was unreachable).
	 *
	 * Two keys is the whole walk per attempt. Chains that point at each other
	 * alternate models instead of looping in place, and every hop still spends a
	 * retry attempt, so the budget terminates either way.
	 */
	retryFallbackChainKeys(
		currentSelector: string,
		currentModel: Model | null | undefined = this.#host.model(),
		options?: { pinnedRole?: string; roleHint?: string },
	): string[] {
		const pinned = options?.pinnedRole;
		const current = this.resolveRetryFallbackRole(currentSelector, currentModel, options?.roleHint);
		if (!pinned) return current ? [current] : [];
		return current && current !== pinned ? [pinned, current] : [pinned];
	}

	/**
	 * Live session role for chain lookup, provided its assignment still matches the active model, however
	 * `modelRoles` spells it ({@link #ownRoleSelector}), and also where that model has no key ({@link #resolveRole}).
	 * Temporary switches record the `fallback` role; skipping them keeps the assigned role (e.g. a subagent's own,
	 * possibly empty, chain) once the session is back on that role's model.
	 */
	#liveRetryRoleHint(currentModel: Model | null | undefined): string | undefined {
		const role = this.#host.sessionManager?.getLastModelChangeRole?.({ skipEphemeral: true });
		if (!role || !currentModel) return undefined;
		const configured = this.#ownRoleSelector(role);
		if (!configured) return undefined;
		const resolved = this.#resolveRole([configured]);
		return resolved.model && routedModelsAreEqual(resolved.model, currentModel) ? role : undefined;
	}

	/** Finds fallback candidates that follow the active selector. */
	findRetryFallbackCandidates(
		role: string,
		currentSelector: string,
		currentModel: Model | null | undefined = this.#host.model(),
		options?: { wrapAround?: boolean; allowMissingPrimary?: boolean },
	): RetryFallbackSelector[] {
		const candidates = findRetryFallbackCandidates(
			this.#getRetryFallbackResolutionContext(),
			role,
			currentSelector,
			currentModel,
			options,
		);
		if (!cfgOffline.get(this.#host.settings)) return candidates;
		const provider = this.#host.model()?.provider;
		return candidates.filter(candidate => provider !== undefined && candidate.provider === provider);
	}

	#modelUsageHealth(model: Model, signal?: AbortSignal): Promise<ModelUsageHealth> {
		return this.#host.modelRegistry.authStorage.health.model(model.provider, {
			modelId: model.id,
			sessionId: this.#host.sessionId(),
			baseUrl: model.baseUrl,
			reserveFraction: cfgRetryUsageReservePct.get(this.#host.settings) / 100,
			signal,
		});
	}

	/**
	 * Whether a rate limit on `model` has another route now: retries and model
	 * fallback are on, `retry.fallbackOn` admits a failure that is no usage limit,
	 * the rate limit walks the chain at once (`retry.rateLimitWalksChain`, and a
	 * context within `retry.rateLimitFallbackMaxContextTokens`: otherwise the turn
	 * holds the model, see `rateLimitHoldsModel`), and the router would now move a
	 * run of the requested model off `model` to a
	 * route whose key a walk of this saga did not find missing: the walk's
	 * synchronous checks ({@link routeRequest}, `ModelRouter.chooseNow`). The
	 * session then asks the provider not to resend a 429 itself, so the refusal
	 * reaches the chain walk after one request.
	 */
	hasRateLimitFallback(model: Model): boolean {
		const retrySettings = cfgRetry.get(this.#host.settings);
		if (!retrySettings.enabled || !retrySettings.modelFallback || this.#host.modelFallbackDisabled?.()) return false;
		if (!retryFallbackAdmits(retrySettings.fallbackOn, false)) return false;
		// A rate limit the turn holds the model on keeps the provider's own resends as its retries.
		if (!retrySettings.rateLimitWalksChain) return false;
		if ((this.#host.getContextUsage()?.tokens ?? 0) > retrySettings.rateLimitFallbackMaxContextTokens) return false;
		const route = formatModelStringWithRouting(model);
		const request = this.routeRequest(this.#host.requestedModel() ?? model);
		const answer = this.#host.modelRouter().chooseNow({
			...request,
			excludes: candidate => {
				const candidateRoute = formatModelStringWithRouting(candidate.model);
				return (
					candidateRoute === route ||
					(this.#retryAttempt > 0 && this.#retryWalkKeyless.has(candidateRoute)) ||
					request.excludes?.(candidate) === true
				);
			},
		});
		return answer.kind === "model";
	}

	async #maybeApplyUsageAwareFallback(signal: AbortSignal, confirmer?: UsageFallbackConfirmer): Promise<boolean> {
		if (!cfgRetryUsageAwareFallback.get(this.#host.settings)) return false;
		const currentModel = this.#host.model();
		if (!currentModel) return false;
		const sessionId = this.#host.sessionManager.getSessionId();
		const currentSelector = formatRetryFallbackSelector(currentModel, this.#host.thinkingLevel());
		let health: ModelUsageHealth;
		try {
			health = await this.#modelUsageHealth(currentModel, signal);
		} catch (error) {
			if (signal.aborted || !routedModelsAreEqual(this.#host.model(), currentModel)) return false;
			logger.debug("Usage-aware runtime preflight failed open", {
				provider: currentModel.provider,
				model: currentModel.id,
				error: String(error),
			});
			return false;
		}
		if (signal.aborted || !routedModelsAreEqual(this.#host.model(), currentModel)) return false;
		this.#noteRequestedUsage(currentModel, health);
		const selectedAccount = health.accounts.find(account => account.selected);
		if (health.state === "healthy") {
			// A healthy sibling does not end the selected account's reserve episode.
			if (selectedAccount?.state === "healthy") this.#usageReserveApproval = undefined;
			if (
				selectedAccount &&
				selectedAccount.state !== "healthy" &&
				health.accounts.some(account => account.state === "healthy")
			) {
				this.#host.modelRegistry.authStorage.sessions.release(currentModel.provider, this.#host.sessionId());
			}
			return false;
		}
		// Missing quota data is not evidence that the reserve episode ended.
		if (health.state === "unknown") return false;
		if (health.state !== "reserve") this.#usageReserveApproval = undefined;

		const reservePolicy = cfgRetryUsageReservePolicy.get(this.#host.settings);
		if (reservePolicy === "fail-closed") {
			// No route may take the turn: the policy spends no reserve or depleted usage, and selects no fallback for it.
			// Before a run, the session hands this `no_route` stop to the run, whose route hook ends it with the stop;
			// inside a run, the refused call ends the run.
			const condition = health.state === "reserve" ? "reserve reached" : "usage depleted";
			throw new ModelCooldownError(
				noRouteStop(
					this.#host.requestedModel() ?? currentModel,
					`${USAGE_PREFLIGHT_BLOCKED_PREFIX} ${condition} for ${currentSelector}; reserve policy is fail-closed.`,
				),
			);
		}
		if (
			reservePolicy === "confirm" &&
			health.state === "reserve" &&
			this.#usageReserveApproval?.sessionId === sessionId &&
			this.#usageReserveApproval.model === formatModelStringWithRouting(currentModel)
		) {
			return false;
		}
		if (!cfgRetryModelFallback.get(this.#host.settings) || this.#host.modelFallbackDisabled?.()) return false;

		// Whether another candidate of the requested model's chain can take the turn: the check before a
		// model call passes over a depleted or reserve fallback, and the model in use.
		const currentRoute = formatModelStringWithRouting(currentModel);
		const request = this.routeRequest(this.#host.requestedModel() ?? currentModel);
		const fallback = await this.#host.modelRouter().choose({
			...request,
			excludes: candidate =>
				formatModelStringWithRouting(candidate.model) === currentRoute || request.excludes?.(candidate) === true,
			admits: async (candidate, candidateSignal) => {
				const candidateHealth = await this.#readCandidateUsage(
					candidate.model,
					() => candidateSignal?.aborted === true,
					candidateSignal,
				);
				return (
					candidateHealth === "stale" ||
					candidateHealth === undefined ||
					(candidateHealth.state !== "depleted" && candidateHealth.state !== "reserve")
				);
			},
			signal,
		});
		if (signal.aborted || fallback.kind !== "model") return false;
		const fallbackSelector = fallback.candidate.spelling ?? formatModelStringWithRouting(fallback.candidate.model);

		let shouldFallback = health.state === "depleted" || reservePolicy === "auto" || !confirmer;
		if (!shouldFallback && health.state === "reserve" && confirmer) {
			const remainingFraction =
				selectedAccount?.remainingFraction ??
				health.accounts.reduce<number | undefined>((minimum, account) => {
					if (account.remainingFraction === undefined) return minimum;
					return minimum === undefined ? account.remainingFraction : Math.min(minimum, account.remainingFraction);
				}, undefined);
			shouldFallback = await this.#confirmUsageFallback(
				confirmer,
				{
					from: currentSelector,
					to: fallbackSelector,
					remainingPercent: remainingFraction === undefined ? undefined : Math.max(0, remainingFraction * 100),
				},
				signal,
			);
			if (
				signal.aborted ||
				this.#host.sessionManager.getSessionId() !== sessionId ||
				!routedModelsAreEqual(this.#host.model(), currentModel)
			)
				return false;
		}
		if (!shouldFallback) {
			// Auto thinking changes effort between turns, not the coding-plan quota.
			this.#usageReserveApproval = { model: formatModelStringWithRouting(currentModel), sessionId };
			return false;
		}
		this.#usageReserveApproval = undefined;
		// No switch here: the spent usage cools the route, so the process's guard sends it no request and the
		// next run's route hook serves the turn on the fallback (the one choice of a run's route).
		// A first hop leaves the model the session returns to; a later hop leaves a fallback of it.
		const usageReason = describeUsageFallback(
			health,
			cfgRetryUsageReservePct.get(this.#host.settings),
			!this.#fallbackRouted,
		);
		this.#lastFailureCause = { trigger: "usage-preflight", reason: usageReason };
		// The route serves again when its first account's usage resets, when the provider says when that is.
		this.#host.modelRouter().recordFailure(currentModel, {
			cause: "usage",
			errorMessage: usageReason,
			untilMs: earliestUsageReset(health, Date.now()),
		});
		return true;
	}

	/**
	 * Whether the next run can be served though `keyless`, the route prompt setup read a key for (the one
	 * serving the session), has no usable credential: the router's answer for the run, its requested model
	 * first, passing over `keyless` alone, finds a candidate with a key, or one that is cooling (the run then
	 * waits for it, or ends with the retryable stop). A requested model that serves again after a fallback
	 * served it counts. Prompt setup reports the missing key only when no candidate can serve.
	 */
	async hasRouteWithoutKeyOf(keyless: Model, signal: AbortSignal): Promise<boolean> {
		const request = this.routeRequest(this.#host.requestedModel() ?? keyless);
		const keylessRoute = formatModelStringWithRouting(keyless);
		const answer = await this.#host.modelRouter().choose({
			...request,
			excludes: candidate =>
				formatModelStringWithRouting(candidate.model) === keylessRoute || request.excludes?.(candidate) === true,
			signal,
		});
		return answer.kind === "model" || answer.kind === "wait" || answer.kind === "blocked";
	}

	/**
	 * Reads the usage health of one fallback candidate. The fallback before a
	 * turn and the fallback walk after a failed request both use it, so the two
	 * read an account the same way. A healthy read releases a sticky account that
	 * is not healthy when a sibling account is healthy. Answers the read,
	 * `undefined` when the read throws (unknown usage fails open), or `"stale"`
	 * when `stale()` is true after the read.
	 */
	async #readCandidateUsage(
		candidateModel: Model,
		stale: () => boolean,
		signal?: AbortSignal,
	): Promise<ModelUsageHealth | "stale" | undefined> {
		try {
			const candidateHealth = await this.#modelUsageHealth(candidateModel, signal);
			if (stale()) return "stale";
			if (candidateHealth.state === "healthy") {
				const selected = candidateHealth.accounts.find(account => account.selected);
				if (
					selected &&
					selected.state !== "healthy" &&
					candidateHealth.accounts.some(account => account.state === "healthy")
				) {
					this.#host.modelRegistry.authStorage.sessions.release(candidateModel.provider, this.#host.sessionId());
				}
			}
			return candidateHealth;
		} catch {
			// Unknown usage fails open for an otherwise valid fallback.
			return stale() ? "stale" : undefined;
		}
	}

	/**
	 * Ask the operator whether to leave the reserve-bound model; cancellation keeps the current model.
	 * With a configured deadline, keep the current model when nobody answers.
	 *
	 * The prompt is a real decision — a lane that pins its model pins it on
	 * purpose — so the deadline never switches models on nobody's authority. It
	 * aborts the dialog, returns "keep the current plan", and the caller records
	 * the reserve approval so the turn goes on and the session does not ask again
	 * for this model. The reserve is then spent down to `depleted`, where the
	 * fallback no longer needs anyone's confirmation.
	 */
	async #confirmUsageFallback(
		confirmer: UsageFallbackConfirmer,
		confirmation: UsageFallbackConfirmation,
		signal: AbortSignal,
	): Promise<boolean> {
		if (signal.aborted) return false;
		const timeoutSeconds = Math.max(0, cfgRetryUsageReserveConfirmTimeout.get(this.#host.settings));
		const unattended = new AbortController();
		const expired = Promise.withResolvers<boolean>();
		// Cancels the deadline in the `finally` below, so a dialog that settles
		// first leaves no pending wait behind.
		const deadlineCancelled = new AbortController();
		if (timeoutSeconds > 0) {
			// `sleepLong` owns the 32-bit chunking and the monotonic deadline: a
			// raw `setTimeout(timeoutSeconds * 1000)` overflows above ~24.9 days
			// and fires a millisecond in. `ref: false` keeps the pending deadline
			// from holding the process open on its own.
			void sleepLong(timeoutSeconds * 1000, deadlineCancelled.signal, { ref: false }).then(
				() => {
					// Close the dialog AND stop waiting on it: a confirmer that ignores
					// its signal must not be able to hold the turn past the deadline.
					unattended.abort();
					expired.resolve(false);
				},
				// Cancelled with the dialog's answer; nothing is owed.
				() => {},
			);
		}
		const aborted = Promise.withResolvers<boolean>();
		const onAbort = () => aborted.resolve(false);
		signal.addEventListener("abort", onAbort, { once: true });
		try {
			const answer = await Promise.race([
				confirmer(confirmation, AbortSignal.any([signal, unattended.signal])),
				aborted.promise,
				expired.promise,
			]);
			if (!unattended.signal.aborted || signal.aborted) return answer;
			await this.#host.emitSessionEvent({
				type: "notice",
				level: "warning",
				source: "usage",
				message: `Nobody answered the reserve prompt for ${confirmation.from} in ${timeoutSeconds}s, so it keeps that model. Switch to ${confirmation.to} with /model.`,
			});
			return false;
		} finally {
			deadlineCancelled.abort();
			signal.removeEventListener("abort", onAbort);
		}
	}

	/**
	 * The one record site's choice after a failure that walks (sami's rule decides which do), made
	 * before anything is recorded, so no same-model retry goes to a route it just cooled:
	 * - `switch`: another candidate of the requested model's chain can serve now (not cooling, its
	 *   effort within the cap, a key): the failed route's cooldown is recorded, and the next run's route
	 *   hook serves the turn on that candidate;
	 * - `await`: none can now but one is cooling, and no same-model retry is worth taking: the cooldown
	 *   is recorded and the next run's hook waits for the soonest cooldown within `retry.maxDelayMs`, or
	 *   ends the turn with the retryable `model_cooldown` stop past it. Like a switch, it takes no
	 *   same-model retry budget: the wait bound and the cooldowns end a saga whose models keep failing;
	 * - `same`: none can serve now and sami's rule retries the failed model: rather than wait for a
	 *   cooling one (`sameModelRetry`), or when no other route can serve at all (`retriesFailedRoute`,
	 *   also for a rate limit that `retry.rateLimitWalksChain` walks): nothing is recorded, since the
	 *   guard would refuse that retry on a cooling route, and the policy retries the failed model;
	 * - `end`: no other route can serve and none is cooling (or there is no other candidate at all), and
	 *   no same-model retry follows: the walk found nothing, the cooldown is recorded, and the policy ends
	 *   the turn. With no other candidate at all, a usage limit (a billing cap included) records a walk-only
	 *   cooldown (`RouteFailure.walkOnly`): the account is the credential store's to hold until its reset, a
	 *   saved reset or a top-up, and the session's next request on that model is sami's same-model recovery
	 *   from it, which the record does not hold; other sessions' walks pass the model over until the record ends;
	 * - `cancelled`: an abort stopped the key reads.
	 * The failed route is the serving model's `provider/id` with its `@upstream`; a classifier refusal
	 * cools it too (`cause: "refusal"`, the fixed 5 minutes), and keeps the refused model out of the rest
	 * of the saga besides. The route the walk leaves is held back (`#heldRoutes`), so the run the walk
	 * chose takes the turn: a fallback for the rest of the saga, so a turn whose fallbacks keep failing
	 * ends; the requested model only until the next walk, which goes back to it once its cooldown ends
	 * (or waits for it within `retry.maxDelayMs`, as for any cooling candidate). While the signer of the
	 * latest reply's thinking is retried, or a live refusal credit can be redeemed, a same-provider
	 * Anthropic model that cannot read that thinking is held back too, and a switch to a credit target
	 * queues the credit's redemption.
	 */
	async #routeAfterFailure(
		failed: AssistantMessage,
		serving: Model,
		options: {
			/** sami's rule takes another attempt on the failed route rather than wait for a cooling one. */
			sameModelRetry: boolean;
			/** sami's rule takes another attempt on the failed route when no other route can serve. */
			retriesFailedRoute: boolean;
			failure: RouteFailure;
			refusalWalk: boolean;
			preserveFailedTurn: boolean;
		},
	): Promise<RouteAfterFailure> {
		const failedRoute = formatModelStringWithRouting(serving);
		const requested = this.#host.requestedModel() ?? serving;
		// The requested model the last walk left is held back only until this walk: the run that walk chose has
		// taken the turn, and this one may go back to it.
		this.#heldRoutes.delete(formatModelStringWithRouting(requested));
		// The walk decides each candidate's eligibility again: only what it (or a later run's hook) passes over for fit
		// is named at the saga's end.
		this.#contextFitRejections.length = 0;
		const request = this.routeRequest(requested, options.preserveFailedTurn ? undefined : failed);
		const candidates = [...request.candidates];
		if (!candidates.some(candidate => formatModelStringWithRouting(candidate.model) !== failedRoute)) {
			if (options.retriesFailedRoute) return "same";
			const { failure } = options;
			if (!AIError.isCyberPolicyRefusal(failed)) {
				this.#host
					.modelRouter()
					.recordFailure(serving, failure.cause === "usage" ? { ...failure, walkOnly: true } : failure);
			}
			return "end";
		}
		const latestAssistant = options.preserveFailedTurn
			? failed
			: this.#host.agent.state.messages.findLast(
					(message): message is AssistantMessage => message.role === "assistant" && message !== failed,
				);
		// Permitted redemption targets are catalog policy on the refused model.
		const creditHandle = failed.fallbackCreditHandle;
		const failedModel = creditHandle ? this.#host.modelRegistry.find(failed.provider, failed.model) : undefined;
		const creditTargets = failedModel ? fallbackCreditTargets(failedModel) : [];
		const canRedeem = (model: Model): boolean =>
			creditHandle !== undefined &&
			model.api === "anthropic-messages" &&
			model.provider === failed.provider &&
			creditTargets.includes(model.id) &&
			Date.now() < creditHandle.expiresAt;
		const refusalCreditLive =
			options.refusalWalk &&
			creditHandle !== undefined &&
			creditTargets.length > 0 &&
			Date.now() < creditHandle.expiresAt;
		const signerRetryRemains =
			options.sameModelRetry &&
			latestAssistant !== undefined &&
			serving.provider === latestAssistant.provider &&
			serving.id === latestAssistant.model;
		const controller = new AbortController();
		this.#retryAbortController?.abort();
		this.#retryAbortController = controller;
		const otherwiseExcluded = (candidate: RouteCandidate): boolean =>
			formatModelStringWithRouting(candidate.model) === failedRoute || request.excludes?.(candidate) === true;
		let held: (model: Model) => boolean = () => false;
		let answer: RouteAnswer<RouteCandidate>;
		try {
			// A refusal credit keeps the refused reply's signed thinking only while one of its targets can serve
			// (not spent, keyed, within the cap, holding the context): with every target passed over, the credit
			// counts as absent and holds no same-provider model back.
			const refusalKeepsCredit =
				refusalCreditLive &&
				(
					await this.#host.modelRouter().choose({
						...request,
						candidates,
						excludes: candidate => !canRedeem(candidate.model) || otherwiseExcluded(candidate),
						signal: controller.signal,
					})
				).kind === "model";
			// Anthropic signatures and redacted blocks are model-bound: while another attempt on the model that
			// signed them follows, or a refusal credit keeps them, a same-provider model switch satisfies neither.
			// A credential probe can outlive the credit, so its hold must recheck the expiry.
			held = model =>
				(signerRetryRemains ||
					(refusalKeepsCredit && creditHandle !== undefined && Date.now() < creditHandle.expiresAt)) &&
				!canRedeem(model) &&
				model.api === "anthropic-messages" &&
				latestAssistant?.api === "anthropic-messages" &&
				latestAssistant.provider === model.provider &&
				latestAssistant.model !== model.id &&
				latestAssistant.content.some(
					block =>
						(block.type === "thinking" && Boolean(block.thinkingSignature?.trim())) ||
						block.type === "redactedThinking",
				);
			const admits = request.admits;
			answer = await this.#host.modelRouter().choose({
				...request,
				candidates,
				throwOnKeyError: true,
				excludes: candidate => otherwiseExcluded(candidate) || held(candidate.model),
				// A walk that passes over a spent model ends a person's approval of the reserve, as the check before a
				// model call does when it reads one: the reserve is asked about again.
				admits:
					admits &&
					(async (candidate, candidateSignal) => {
						const admitted = await admits(candidate, candidateSignal);
						if (admitted === false || admitted === "spent") this.#usageReserveApproval = undefined;
						return admitted;
					}),
				signal: controller.signal,
			});
		} finally {
			if (this.#retryAbortController === controller) this.#retryAbortController = undefined;
		}
		if (answer.kind === "aborted" || controller.signal.aborted) return "cancelled";
		// A route the router passed over for its key alone (`none` names them) is skipped by
		// `hasRateLimitFallback` for the rest of the saga.
		if (answer.kind === "none") {
			for (const candidate of answer.keyless ?? []) {
				this.#retryWalkKeyless.add(formatModelStringWithRouting(candidate.model));
			}
		}
		const outcome: RouteAfterFailure =
			answer.kind === "model"
				? "switch"
				: options.sameModelRetry
					? "same"
					: answer.kind !== "none"
						? "await"
						: options.retriesFailedRoute
							? "same"
							: "end";
		// sami's same-model retry comes first: a route it retries next takes no cooldown, which the guard would hold it
		// by. Every other walk cools the failed route, also one that found no route to go to, except after a
		// `cyber_policy` refusal: its own walk skips the OpenAI routes (`refusal-walk.ts`), and nothing outlives it.
		if (outcome === "same") return outcome;
		if (!AIError.isCyberPolicyRefusal(failed)) this.#host.modelRouter().recordFailure(serving, options.failure);
		if (outcome === "end") return outcome;
		this.#lastFailureCause = failedTurnFallbackCause(failed);
		// The saga does not go back to a fallback it walked away from, even once that route's cooldown ends: a turn
		// whose fallbacks keep failing ends. The requested model is held until the next walk (above).
		this.#heldRoutes.add(failedRoute);
		for (const candidate of candidates) {
			if (held(candidate.model)) this.#heldRoutes.add(formatModelStringWithRouting(candidate.model));
		}
		if (answer.kind === "model" && creditHandle && canRedeem(answer.candidate.model)) {
			this.#activeFallbackCreditRedemption = {
				targetSelector: `${answer.candidate.model.provider}/${answer.candidate.model.id}`,
				handle: creditHandle,
			};
		}
		return outcome;
	}

	/** The active model when it is a Fireworks Fast (`-fast`) variant, else undefined. */
	#activeFireworksFastModel(): Model | undefined {
		const model = this.#host.model();
		return model?.provider === "fireworks" && isFireworksFastModelId(model.id) ? model : undefined;
	}

	/**
	 * True when the current turn failed on a Fireworks Fast (`-fast`) model in a
	 * way that should degrade to the reliable base (Standard) model. Fast is a
	 * speed-optimized router with no SLA, so any *pre-content* failure — a
	 * transient overload/5xx or a hard "router/model not found / unsupported" —
	 * is worth retrying on the base id. Skips failures the base model shares:
	 * context overflow (compaction's job), usage limits and auth errors (same
	 * account/key), and turns that already emitted any replay-unsafe output.
	 * Requires the base model to exist in the registry. Never for a session held
	 * to its own chain (`exclusiveRetryFallbackRole`): its list may not name the
	 * base id, and when it does, the ordered chain walks to it.
	 */
	isFireworksFastFallbackEligible(message: AssistantMessage): boolean {
		if (this.#exclusiveRetryFallbackRole !== undefined) return false;
		const model = this.#activeFireworksFastModel();
		if (!model) return false;
		if (message.stopReason !== "error") return false;
		if (this.#isUsagePreflightBlocked(message)) return false;
		if (this.#hasReplayUnsafeOutput(message)) return false;
		// A content refusal/sensitivity stop is the model's decision, not a route
		// failure — switching to the base model would just re-trigger it.
		if (this.isClassifierRefusal(message)) return false;
		const id = this.#classifyRetryMessage(message);
		if (AIError.isContextOverflow(message, model.contextWindow ?? 0)) return false;
		if (AIError.is(id, AIError.Flag.UsageLimit)) return false;
		if (AIError.is(id, AIError.Flag.AuthFailed)) return false;
		// A thinking loop is the model's behavior, not a router fault: a base-model swap cannot fix it (issue #8760).
		if (AIError.is(id, AIError.Flag.ThinkingLoop)) return false;
		// Byte/media budget 413s fail identically on the base model — swapping cannot fix them (#9235).
		if (AIError.isPayloadRejection(message)) return false;
		return this.#host.modelRegistry.find("fireworks", toFireworksBaseModelId(model.id)) !== undefined;
	}

	/**
	 * True when a turn failed with a hard (non-retryable) provider error but a
	 * configured `retry.fallbackChains` entry covers the active model: the same
	 * model is not worth retrying, yet a DIFFERENT model is a fresh chance, so
	 * the chain is consulted before the error becomes final. Skips failures a
	 * model switch cannot fix or must not replay: cancellations (abort-flavored
	 * errors are not model faults), context overflow the live context actually
	 * exhibits (compaction's job), classifier refusals (the retryable path handles their route walk),
	 * and turns that already emitted replay-unsafe output.
	 */
	isHardErrorFallbackEligible(message: AssistantMessage): boolean {
		if (message.stopReason !== "error") return false;
		if (this.#isUsagePreflightBlocked(message)) return false;
		const model = this.#host.model();
		if (!model) return false;
		if (AIError.isSignedContentRejection(model.api, message)) return false;
		const retrySettings = cfgRetry.get(this.#host.settings);
		if (!retrySettings.enabled || !retrySettings.modelFallback) return false;
		if (this.isClassifierRefusal(message)) return false;
		const id = this.#classifyRetryMessage(message);
		if (AIError.is(id, AIError.Flag.Abort) || AIError.is(id, AIError.Flag.UserInterrupt)) return false;
		if (!retryFallbackAdmits(retrySettings.fallbackOn, AIError.is(id, AIError.Flag.UsageLimit))) return false;
		// Text-ambiguous overflows waive the veto; usage-backed do not — see AIError.isTextAmbiguousContextOverflow (#9235).
		const contextWindow = model.contextWindow ?? 0;
		const textAmbiguousOverflow = AIError.isTextAmbiguousContextOverflow(id, message, contextWindow);
		if (
			!textAmbiguousOverflow &&
			AIError.isContextOverflow(message, contextWindow) &&
			!this.#overflowTextContradictedByFit(message, model, contextWindow)
		) {
			return false;
		}
		if (this.#hasReplayUnsafeOutput(message)) return false;
		const currentSelector = formatRetryFallbackSelector(model, this.#host.thinkingLevel());
		return this.retryFallbackChainKeys(currentSelector).some(
			role => this.findRetryFallbackCandidates(role, currentSelector).length > 0,
		);
	}

	/**
	 * An overflow known only from error text while the live context fits the
	 * model's usable window. The provider rejected the request for another
	 * reason (e.g. a local server's memory guard saying "prompt too large"), so
	 * compaction cannot help but a different model can.
	 */
	#overflowTextContradictedByFit(message: AssistantMessage, model: Model, contextWindow: number): boolean {
		if (message.errorRequiresCompaction === true) return false;
		if (contextWindow <= 0) return false;
		if (AIError.isUsageBackedContextOverflow(message, contextWindow)) return false;
		// Judge the text alone: a provider that attached the overflow flag itself keeps compaction.
		const textEvidence = {
			stopReason: message.stopReason,
			errorMessage: message.errorMessage,
			errorStatus: message.errorStatus,
		};
		if (!AIError.isContextOverflow(textEvidence)) return false;
		return this.#host.contextFitsModel(model, message);
	}

	/**
	 * Records that a runtime move, or a selector's fallback, left `fromSelector`; ignored unless `retry.fallbackNotice`
	 * is on.
	 */
	#noteServingChange(fromSelector: string, fromModel: Model | undefined, reason: string | undefined): void {
		if (!cfgRetryFallbackNotice.get(this.#host.settings)) return;
		const sessionId = this.#host.sessionManager.getSessionId();
		const pending = this.#servingChange?.sessionId === sessionId ? this.#servingChange : undefined;
		this.#servingChange = {
			fromSelector: pending?.fromSelector ?? fromSelector,
			fromIdentity: pending?.fromIdentity ?? (fromModel ? formatModelStringWithRouting(fromModel) : fromSelector),
			reason: pending?.reason ?? reason,
			sessionId,
		};
	}

	/**
	 * Gives the session's context one notice for a change of serving model, once a turn has been served on
	 * the new one. The notice waits for a request the session already owes and leaves the queue when
	 * the session records it. It never lands between a tool call and its result or starts a turn by
	 * itself. A move that ended on the model the context already names, a switch no fallback caused
	 * (`/model`), and a move made in another transcript add nothing.
	 */
	async #announceServingChange(served: ServingModel): Promise<void> {
		if (!cfgRetryFallbackNotice.get(this.#host.settings)) return;
		const identity = served.modelIdentity ?? served.selector;
		const sessionId = this.#host.sessionManager.getSessionId();
		const change = this.#servingChange?.sessionId === sessionId ? this.#servingChange : undefined;
		this.#servingChange = undefined;
		const named =
			(this.#contextServing?.sessionId === sessionId ? this.#contextServing.identity : undefined) ??
			change?.fromIdentity;
		this.#contextServing = { identity, sessionId };
		if (!change || named === identity || !this.#host.queueHiddenNextTurnMessage) return;
		const reason = change.reason?.trim();
		await this.#host.queueHiddenNextTurnMessage({
			customType: MODEL_FALLBACK_NOTICE_TYPE,
			content: prompt.render(modelFallbackNoticeTemplate, {
				from: change.fromSelector,
				to: served.selector,
				reason: reason ? escapeHarnessTags(previewLine(reason, MODEL_FALLBACK_REASON_MAX_CHARS)) : undefined,
			}),
			details: { from: change.fromSelector, to: served.selector },
		});
	}

	/**
	 * The requested model while another route serves in its place, or `undefined` when it serves itself: the
	 * model the session goes back to, so it must read whatever that route writes.
	 */
	retryFallbackPrimary(): Model | undefined {
		const requested = this.#host.requestedModel();
		const serving = this.#host.model();
		if (!requested || !serving) return undefined;
		return formatModelStringWithRouting(requested) === formatModelStringWithRouting(serving) ? undefined : requested;
	}

	/**
	 * The requested model while a fallback serves in its place because its usage is low, or `undefined`
	 * when it serves itself or was left for another reason.
	 */
	get preferredModel(): PreferredModel | undefined {
		const requested = this.#host.requestedModel();
		if (!requested || !this.#fallbackRouted) return undefined;
		const selector = formatModelStringWithRouting(requested);
		if (this.#lowUsage?.route !== selector) return undefined;
		return { selector, returns: true, resetsAt: this.#lowUsage.resetsAt };
	}

	/** Keeps what a usage reading of the requested model says, for {@link preferredModel} and the return's notice. */
	#noteRequestedUsage(model: Model, health: ModelUsageHealth): void {
		const requested = this.#host.requestedModel();
		const route = formatModelStringWithRouting(model);
		if (!requested || route !== formatModelStringWithRouting(requested)) return;
		if (health.state === "healthy") {
			if (this.#lowUsage?.route === route) this.#lowUsage.recovered = true;
		} else if (health.state !== "unknown") {
			this.#lowUsage = { route, resetsAt: earliestUsageReset(health, Date.now()), recovered: false };
		}
	}

	/** Tells the person that the session is back on `route`, the requested model a fallback served for while its usage was low. */
	async #announceUsageReturn(route: string): Promise<void> {
		const lowUsage = this.#lowUsage;
		this.#lowUsage = undefined;
		if (lowUsage?.route !== route || !lowUsage.recovered) return;
		await this.#host.emitSessionEvent({
			type: "notice",
			level: "info",
			message: `Back on ${route}: its usage recovered.`,
		});
	}

	#parseRetryAfterMsFromError(errorMessage: string, headerRetryAfterMs: number | undefined): number | undefined {
		// Single call into the provider-aware parser: it merges every supported
		// form (account resets, retry-after-ms, legacy retry-after /
		// x-ratelimit-reset text, response headers) by longest-wins.
		const model = this.#host.model();
		return extractProviderRetryHint(model?.provider, errorMessage, model?.baseUrl, headerRetryAfterMs);
	}

	/**
	 * Handle retryable errors with exponential backoff, credential rotation, and
	 * model-fallback chains. Also entered for NON-retryable errors when a switch
	 * is the recovery (`fireworksFastFallback`, `hardErrorFallback`): then a
	 * successful model switch retries immediately, and a failed switch surfaces
	 * the error without a same-model backoff retry.
	 * @returns true if retry was initiated, false if max retries exceeded or disabled
	 */
	async #handleRetryableError(message: AssistantMessage, options?: RetryPolicyOptions): Promise<boolean> {
		try {
			return await this.#applyRetryPolicy(message, options);
		} catch (error) {
			// The policy's dead ends close their own saga through
			// #closeRetrySaga, so a write that throws there has already closed
			// it. A throw anywhere else on the way, such as recording an attempt
			// before its retry is scheduled, leaves the saga open, and nothing
			// else would close it.
			if (this.#retryResolve) {
				await this.#closeRetrySaga(
					{ success: false, attempt: this.#retryAttempt, finalError: message.errorMessage },
					{},
				);
			}
			throw error;
		}
	}

	/**
	 * Counts an attempt of the retry saga. Its first resets the per-saga counts and creates
	 * the promise that waitForRetry() awaits.
	 */
	#beginRetryAttempt(): void {
		if (this.#retryAttempt === 0) {
			this.#genericAbortStreak = 0;
			this.#retryCancelRequested = false;
			this.#retryContinuation++;
			this.#refusalRetries.clear();
			this.#contextFitRejections.length = 0;
			this.#usageLimitFailedCredentialIds.clear();
		}
		this.#retryAttempt++;
		// The saga's promise, made on its first attempt, which waitForRetry() awaits. One
		// promise per saga: a saga whose end is still running has given up its resolver
		// (#takeRetrySaga), so a saga that starts meanwhile makes a promise of its own.
		if (!this.#retryResolve) {
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#retryPromise = promise;
			this.#retryResolve = resolve;
		}
	}

	/**
	 * The retry policy {@link #handleRetryableError} applies. A throw outside
	 * its dead ends leaves the saga for the caller to close.
	 */
	async #applyRetryPolicy(message: AssistantMessage, options?: RetryPolicyOptions): Promise<boolean> {
		const retrySettings = cfgRetry.get(this.#host.settings);
		if (this.#host.abortInProgress() || this.#host.isDisposed()) return false;
		// The Fireworks Fast→base degrade is an intrinsic model-selection safety net,
		// not a retry loop, so it runs even when the user disabled retries: it switches
		// the model once and lets the base turn proceed.
		if (!retrySettings.enabled && !options?.fireworksFastFallback) return false;
		const classifierRefusal = this.isClassifierRefusal(message);
		// OpenAI's `cyber_policy` refusal ends the request it answers; the rest of this saga's walk skips the OpenAI
		// and unknown-family routes (`refusal-walk.ts`). The saga ends with the turn, and the walk with it.
		const serving = this.#host.model();
		if (serving) this.#refusalWalk.note(serving, message);

		const generation = this.#host.promptGeneration();
		if (this.#retryCancelRequested && this.#retryAttempt > 0) {
			// The user cancelled this saga while its retried request was in flight: end it with that failure.
			await this.#closeRetrySaga(
				{ success: false, attempt: this.#retryAttempt, finalError: message.errorMessage },
				{ terminalTurn: message },
			);
			return false;
		}
		if (this.#retryAttempt === 0) this.#retryWalkKeyless.clear();
		this.#beginRetryAttempt();
		this.#genericAbortStreak =
			message.errorMessage !== undefined && Object.hasOwn(GENERIC_ABORT_MESSAGES, message.errorMessage)
				? this.#genericAbortStreak + 1
				: 0;

		// All attempts on the current model are spent. Don't fail yet: the
		// fallback chain below gets one last consult. Credential rotation can
		// consume the entire budget without the fallback branch ever running
		// (every rotation sets switchedCredential and skips it), so without
		// this last resort a provider-wide usage cap never fails over to the
		// configured chain.
		// A failing apiKey command has its own cap, like the other per-kind retry
		// limits, counted within this retry run (`#retryAttempt` is 1 on its first failure).
		this.#keyCommandRetryCount = isApiKeyCommandFailureMessage(message.errorMessage)
			? (this.#retryAttempt === 1 ? 0 : this.#keyCommandRetryCount) + 1
			: 0;
		const keyCommandCapReached = this.#keyCommandRetryCount > KEY_COMMAND_MAX_RETRIES;
		if (keyCommandCapReached) {
			logger.warn("apiKey command kept producing no key after retry cap", {
				attempts: this.#keyCommandRetryCount - 1,
				model: message.model,
				provider: message.provider,
			});
			this.#keyCommandRetryCount = 0;
		}
		const errorMessage = message.errorMessage || "Unknown error";
		const id = this.#classifyRetryMessage(message);
		// Stencil has already tried the upstream chain. Allow one fresh generation, not ten
		// repeats of a multi-minute wait. Rate limits keep their own reset and rotation policy.
		const stencilFailure =
			message.provider === "stencil" &&
			message.errorStatus !== 429 &&
			!AIError.is(id, AIError.Flag.UsageLimit) &&
			(AIError.is(id, AIError.Flag.Transient) || AIError.is(id, AIError.Flag.Timeout));
		// Discarded whole and resent, so its unrun calls are never preserved below.
		const schemaEnforcementFailure = isSchemaEnforcementFailure(message);
		const maxRetries =
			stencilFailure || this.#isBoundedThinkingStreamClose(message)
				? Math.min(retrySettings.maxRetries, 1)
				: schemaEnforcementFailure
					? Math.min(retrySettings.maxRetries, SCHEMA_ENFORCEMENT_MAX_RETRIES)
					: retrySettings.maxRetries;
		// The transport already spent this model's retry budget on the status:
		// no same-model replay, but the fallback chain still gets its turn.
		const transportRetriesExhausted = AIError.is(id, AIError.Flag.RetriesExhausted);
		const retryBudgetExhausted =
			transportRetriesExhausted ||
			this.#retryAttempt > maxRetries ||
			keyCommandCapReached ||
			this.#genericAbortStreak > GENERIC_ABORT_MAX_RETRIES;
		const requestProvider = (message as IssuedProviderAssistantMessage)[kUsageLimitRequestProvider];
		const oldProviderLimitFor = (model: Model | undefined): boolean =>
			requestProvider !== undefined &&
			model !== undefined &&
			AIError.is(id, AIError.Flag.UsageLimit) &&
			this.#sessionLeftProvider(requestProvider, message, model);
		const preserveFailedTurn =
			options?.preserveFailedTurn === true ||
			options?.continueCommittedText === true ||
			(!schemaEnforcementFailure &&
				(classifierRefusal || AIError.is(id, AIError.Flag.MalformedFunctionCall) || AIError.retriable(id)) &&
				this.#unexecutedToolCallsReplaySafe(message));
		const rateLimitReason = parseRateLimitReason(errorMessage, message.errorRetryAfterMs);
		// A rate limit waits on this model: a fallback would resend the context to a cold prompt cache.
		// The wait lasts until attempts are spent or the stated wait exceeds retry.maxDelayMs or what is left of
		// retry.rateLimitMaxTotalDelayMs, and a context over retry.rateLimitFallbackMaxContextTokens never walks
		// for a rate limit.
		const rateLimited = this.#isRateLimit(message, id);
		const rateLimitWait = rateLimited ? this.#rateLimitWait() : undefined;
		// retry.rateLimitWalksChain opts out and skips the signed-thinking deferral as well.
		const sourceRateLimited =
			retrySettings.rateLimitWalksChain &&
			(message.errorStatus === 429 || rateLimitReason === "RATE_LIMIT_EXCEEDED");
		const staleOpenAIResponsesReplayError = AIError.is(id, AIError.Flag.StaleResponsesItem);
		const accountPolicyDenial = AIError.is(id, AIError.Flag.AccountPolicy);
		let recordedUsageLimitOutcome = await this.#usageLimitOutcomes.get(message);
		let staleUsageLimit = oldProviderLimitFor(this.#host.model());
		if (staleUsageLimit) recordedUsageLimitOutcome = undefined;
		const limitedModel = this.#host.model();
		// Created before the reset lookup below so a login that lands during it still ends the wait.
		const usageResetWait =
			AIError.is(id, AIError.Flag.UsageLimit) && !staleUsageLimit && limitedModel
				? new UsageResetWait(this.#host.modelRegistry.authStorage, {
						provider: limitedModel.provider,
						modelId: limitedModel.id,
						sessionId: this.#host.sessionId(),
					})
				: undefined;
		let parsedRetryAfterMs = staleUsageLimit
			? undefined
			: this.#parseRetryAfterMsFromError(errorMessage, message.errorRetryAfterMs);
		let parsedRetryAtMs = parsedRetryAfterMs === undefined ? undefined : Date.now() + parsedRetryAfterMs;
		// Spread held wire retries across the whole backoff window.
		const connectionHold = this.#holdsChainForConnectionRetry(message, id, retryBudgetExhausted);
		let delayMs = staleOpenAIResponsesReplayError
			? 0
			: connectionHold
				? calculateFullJitterRetryDelayMs(retrySettings.baseDelayMs, this.#retryAttempt)
				: calculateRetryBackoffDelayMs(retrySettings.baseDelayMs, this.#retryAttempt);
		// Transient rate/concurrency caps stay on the same credential, but must
		// honor their reason-specific windows. The default exponential base
		// (≈500ms, capped at 8s) otherwise re-hits the cap and burns the retry
		// budget before either window can clear. An explicit provider
		// retry-after is authoritative in both directions, so the heuristic
		// window only applies when the error carries no parsed timing. That
		// window is a guess, not a wait the provider stated, so it never runs past
		// retry.maxDelayMs: the fail-fast cap below is for stated waits, and a
		// guess over the cap would end the turn, or walk the chain, on a wait
		// nobody asked for.
		if (
			!staleOpenAIResponsesReplayError &&
			!AIError.is(id, AIError.Flag.UsageLimit) &&
			parsedRetryAfterMs === undefined &&
			(rateLimitReason === "CONCURRENT_LIMIT" ||
				rateLimitReason === "RATE_LIMIT_EXCEEDED" ||
				(rateLimitReason === "MODEL_CAPACITY_EXHAUSTED" &&
					(AIError.isUsageLimitStatus(message.errorStatus) ||
						/\b(?:429|MODEL_CAPACITY_EXHAUSTED|MODEL_CAPACITY_EXCEEDED|resource.?exhausted)\b/i.test(
							errorMessage,
						))))
		) {
			const reasonBackoffMs = calculateRateLimitBackoffMs(rateLimitReason);
			const cappedReasonBackoffMs =
				retrySettings.maxDelayMs > 0 ? Math.min(reasonBackoffMs, retrySettings.maxDelayMs) : reasonBackoffMs;
			if (cappedReasonBackoffMs > delayMs) delayMs = cappedReasonBackoffMs;
		}
		let switchedCredential = false;
		let poolUnavailableReason: string | undefined;
		let switchedModel = false;
		// What the one record site chose after this failure (`#routeAfterFailure`), when the failure walks.
		let routeAfterFailure: RouteAfterFailure | undefined;
		// Set when a usage-limit error pinned the wait to credential
		// availability — suppresses the generic retry-after bump below.
		let usageLimitWaitMs: number | undefined;
		let siblingAvailabilityWaitMs =
			recordedUsageLimitOutcome?.retryAtMs === undefined
				? undefined
				: Math.max(0, recordedUsageLimitOutcome.retryAtMs - Date.now()) + SIBLING_UNBLOCK_BUFFER_MS;

		if (staleOpenAIResponsesReplayError) {
			this.#host.resetCurrentResponsesProviderSession("stale replay error");
		}

		// Rotation can spend the same-route retry budget before the last account
		// hits its quota. Past the budget only a confirmed reset may continue: a
		// rotation that keeps claiming a usable sibling would otherwise retry forever.
		if (!staleOpenAIResponsesReplayError && recordedUsageLimitOutcome) {
			// A failure from a row that already failed in this saga means the
			// previous claimed switch never left that row: selection can refuse a
			// sibling the rotation check calls free (a plan gate, which writes no
			// block) and serve the failed row again. Trusting this claim too
			// would retry that row with no delay until the budget runs out.
			const failedCredentialId = message.credentialId;
			const repeatedCredential =
				failedCredentialId !== undefined && this.#usageLimitFailedCredentialIds.has(failedCredentialId);
			if (failedCredentialId !== undefined) this.#usageLimitFailedCredentialIds.add(failedCredentialId);
			const rotated = recordedUsageLimitOutcome.switchedCredential && !retryBudgetExhausted && !repeatedCredential;
			let restored = false;
			if (!rotated) {
				const resetAbortController = this.#armRetryWait();
				const startedAtMs = Date.now();
				try {
					for (let attempt = 0; ; attempt++) {
						const result = await this.#host.maybeAutoRedeemReset(parsedRetryAtMs);
						resetAbortController.signal.throwIfAborted();
						if (result.restored) {
							restored = true;
							break;
						}
						if (result.retryAfterMs === undefined || attempt >= maxRetries) break;
						// Only retry the safe eligibility read, never the reset mutation or
						// model request. Respect provider pacing within the configured wait cap.
						const readDelayMs = Math.max(
							1_000,
							result.retryAfterMs,
							calculateRetryBackoffDelayMs(retrySettings.baseDelayMs, attempt + 1),
						);
						if (retrySettings.maxDelayMs > 0 && Date.now() - startedAtMs + readDelayMs > retrySettings.maxDelayMs)
							break;
						await sleepLong(readDelayMs, resetAbortController.signal);
					}
				} catch (error) {
					if (!resetAbortController.signal.aborted) throw error;
					if (this.#retryAbortController !== resetAbortController) return false;
					return this.#endCancelledRetry(message, this.#retryCancelStopsTurn);
				} finally {
					if (this.#retryAbortController === resetAbortController) this.#retryAbortController = undefined;
				}
			}
			if (rotated || restored) {
				switchedCredential = true;
				delayMs = 0;
				if (restored && failedCredentialId !== undefined)
					this.#usageLimitFailedCredentialIds.delete(failedCredentialId);
			} else {
				// No sibling credential is usable right now. Wait for whichever
				// comes first: the current account's actual unblock deadline, or
				// the earliest moment a temporarily blocked sibling frees up
				// (e.g. a 60s post-401 block or a 5-min usage-probe block) — the
				// next attempt's getApiKey re-ranks and picks it up. Without the
				// sibling minimum, one short-lived sibling block escalates a
				// recoverable situation into the provider's multi-hour wait and
				// trips the fail-fast cap below.
				// The deadline merges every independent provider signal by
				// longest-wins (mirroring extractRetryHint): the error-text hint
				// (or heuristic fallback when hintless), the credential block
				// the mark call persisted, and — when the usage report is a
				// complete authority — its own reset, which replaces the
				// heuristic instead of sleeping a guess.
				usageLimitWaitMs = recordedUsageLimitOutcome.retryAfterMs;
				if (recordedUsageLimitOutcome.reportResetAtMs !== undefined && parsedRetryAfterMs === undefined) {
					// A hintless error can still carry an authoritative
					// usage-report window: it replaces THIS call's 30-minute
					// heuristic guess in both directions — sleeping the guess
					// past a shorter reported reset overshoots, and vice
					// versa.
					usageLimitWaitMs = Math.max(0, recordedUsageLimitOutcome.reportResetAtMs - Date.now());
				}
				if (
					recordedUsageLimitOutcome.priorBlockedUntilMs !== undefined &&
					recordedUsageLimitOutcome.priorBlockedUntilTimed === true
				) {
					// The merged deadline below masks a pre-existing block
					// shorter than this call's heuristic fallback (longest-wins
					// in the mark). The prior deadline is that block's own
					// provenance — an earlier response's provider-stated
					// window — and must survive this call's heuristic guess:
					// waking before it retries a still-blocked credential. A
					// prior deadline that was itself only a heuristic guess
					// carries no such authority and must not extend the wait
					// past an authoritative report window.
					const priorRemainingMs = Math.max(0, recordedUsageLimitOutcome.priorBlockedUntilMs - Date.now());
					if (priorRemainingMs > usageLimitWaitMs) usageLimitWaitMs = priorRemainingMs;
				}
				if (recordedUsageLimitOutcome.blockedUntilMs !== undefined) {
					// The stored deadline merges every mark call for this
					// credential (longest-wins). Only a deadline past what
					// THIS call requested — a longer report window, or a
					// longer block an earlier sibling-session response stored
					// for the shared credential — may override the wait:
					// retrying before the credential's actual unblock time
					// re-hits the cap, but this call's own heuristic
					// contribution must not re-inflate over the authoritative
					// report window above.
					const requestedBlockedUntilMs = Date.now() + (recordedUsageLimitOutcome.retryAfterMs ?? 0);
					if (recordedUsageLimitOutcome.blockedUntilMs > requestedBlockedUntilMs) {
						const blockedRemainingMs = Math.max(0, recordedUsageLimitOutcome.blockedUntilMs - Date.now());
						if (blockedRemainingMs > usageLimitWaitMs) usageLimitWaitMs = blockedRemainingMs;
					}
				}
				if (siblingAvailabilityWaitMs !== undefined && siblingAvailabilityWaitMs < usageLimitWaitMs) {
					usageLimitWaitMs = siblingAvailabilityWaitMs;
				}
				if (usageLimitWaitMs > delayMs) {
					delayMs = usageLimitWaitMs;
				}
			}
		}

		const currentModel = this.#host.model();
		// The model may have changed while the quota reset lookup awaited.
		if (!staleUsageLimit && oldProviderLimitFor(currentModel)) {
			staleUsageLimit = true;
			recordedUsageLimitOutcome = undefined;
			parsedRetryAfterMs = undefined;
			parsedRetryAtMs = undefined;
			usageLimitWaitMs = undefined;
			siblingAvailabilityWaitMs = undefined;
			switchedCredential = false;
			delayMs = calculateRetryBackoffDelayMs(retrySettings.baseDelayMs, this.#retryAttempt);
		}
		const allowModelFallback =
			options?.allowModelFallback !== false &&
			!(rateLimited && (options?.continueCommittedText || this.#continuingCommittedText)) &&
			!this.#host.modelFallbackDisabled?.();
		const currentSelector = currentModel
			? formatRetryFallbackSelector(currentModel, this.#host.thinkingLevel())
			: undefined;
		if (accountPolicyDenial && currentModel) {
			const accountPolicyKey = `${currentModel.provider}/${currentModel.id}`;
			const rotationsRemaining =
				this.#accountPolicyRotationsRemaining.get(accountPolicyKey) ??
				Math.max(0, this.#host.modelRegistry.authStorage.credentials.list(currentModel.provider).length - 1);
			this.#accountPolicyRotationsRemaining.set(accountPolicyKey, Math.max(0, rotationsRemaining - 1));
			// `rotate` may sleep out a sibling's short block; register its signal
			// as the retry controller so `abortRetry()` cancels that wait exactly
			// like the backoff sleep below.
			const rotateAbortController = this.#armRetryWait();
			try {
				const rotation = await this.#host.modelRegistry.authStorage.limits.rotate(
					currentModel.provider,
					this.#host.sessionId(),
					{
						error: errorMessage,
						retryAfterMs: message.errorRetryAfterMs,
						modelId: currentModel.id,
						baseUrl: currentModel.baseUrl,
						signal: rotateAbortController.signal,
						waitForSibling: rotationsRemaining > 0,
						credentialId: message.credentialId,
					},
				);
				switchedCredential = rotation.switched;
				poolUnavailableReason = rotation.poolUnavailableReason;
				// Rotation is advisory: expired blocks or a repeatedly offered sibling
				// must not retry beyond one pool traversal in this saga.
				switchedCredential &&= rotationsRemaining > 0;
			} catch (error) {
				if (!rotateAbortController.signal.aborted) throw error;
				if (this.#retryAbortController !== rotateAbortController) return false;
				return this.#endCancelledRetry(message, this.#retryCancelStopsTurn);
			} finally {
				if (this.#retryAbortController === rotateAbortController) this.#retryAbortController = undefined;
			}
			if (switchedCredential) delayMs = 0;
		}
		// Another account's prompt cache starts cold: the retry may fold held head changes for free.
		if (switchedCredential) await this.#host.forceHeadFold();
		// A thinking-loop failure is not a provider failure: the model looped even
		// after pi-ai's loop guard cut it and continued. Walking `fallbackChains`
		// (or parking the selector on a cooldown) would swap a healthy planning
		// turn to another family based on chain contents, not model health (issue
		// #8760). Keep it on the same model; the retry budget still bounds a
		// genuinely stuck stream.
		const thinkingLoop = AIError.is(id, AIError.Flag.ThinkingLoop);
		// A Codex steering rejection answers our own `response.steer`, not the
		// model's health, and the provider already stopped steering the session:
		// replay on the same model while same-model retries remain. Once the
		// budget is spent, the chain keeps its last-resort consult.
		const sameModelSteerReplay =
			!retryBudgetExhausted && AIError.isCodexSteerRejection({ api: currentModel?.api, errorMessage });
		const effectiveUsageLimitWaitMs =
			usageLimitWaitMs ??
			(siblingAvailabilityWaitMs === undefined
				? (recordedUsageLimitOutcome?.retryAfterMs ?? parsedRetryAfterMs)
				: Math.min(
						recordedUsageLimitOutcome?.retryAfterMs ?? parsedRetryAfterMs ?? Infinity,
						siblingAvailabilityWaitMs,
					));
		const waitForSiblingCredential =
			!retryBudgetExhausted &&
			siblingAvailabilityWaitMs !== undefined &&
			effectiveUsageLimitWaitMs !== undefined &&
			effectiveUsageLimitWaitMs <= retrySettings.maxDelayMs;
		const longUsageLimitFallback =
			currentModel !== undefined &&
			resolveModelPolicy(currentModel).catalog.longUsageLimitFallback === true &&
			retrySettings.maxDelayMs > 0 &&
			effectiveUsageLimitWaitMs !== undefined &&
			effectiveUsageLimitWaitMs > retrySettings.maxDelayMs &&
			/\bGoUsageLimitError\b/.test(errorMessage) &&
			(!this.#hasReplayUnsafeOutput(message) || this.#unexecutedToolCallsReplaySafe(message));

		// Fail-fast cap: if the provider asks us to wait longer than
		// retry.maxDelayMs and we have no fallback credential or model to
		// switch to, surface the error instead of sleeping. Defends against
		// 3-hour Anthropic rate-limit windows that would otherwise leave a
		// subagent (or interactive session) silently hung. The original
		// assistant error message is preserved in agent state so the caller
		// can act on it.
		// Opt-out: retry.waitForUsageReset lets a provider-stated usage-limit
		// reset (Flag.UsageLimit — 5h/weekly quota windows, CN 使用上限, spend
		// caps, … on any provider) sleep past the cap. Gated on authoritative
		// provider timing: either a parsed reset hint from the error text, or
		// a complete usage-report window (every exhausted limit carries a
		// future reset). Usage-limit errors with neither fall back to the
		// 30-minute QUOTA_EXHAUSTED heuristic, and sleeping on that for a
		// permanent error (402 balance, dead spend cap) would hold the session
		// through repeated heuristic sleeps instead of surfacing it. Bounded
		// by the stated wait so an unrelated large backoff cannot sneak
		// through.
		const maxDelayMs = retrySettings.maxDelayMs;
		// An out-of-credit account has no reset to wait for. Even when the
		// 30-minute quota heuristic fits the cap, only a fallback can recover it.
		const billingCap = !staleUsageLimit && isBillingCapUsageLimit(message.errorStatus, errorMessage);
		const exceedsDelayCap = (waitMs: number): boolean => {
			const waitForUsageReset =
				retrySettings.waitForUsageReset === true &&
				recordedUsageLimitOutcome !== undefined &&
				(parsedRetryAfterMs !== undefined || recordedUsageLimitOutcome.reportResetAtMs !== undefined) &&
				effectiveUsageLimitWaitMs !== undefined &&
				waitMs <= effectiveUsageLimitWaitMs;
			if (rateLimitWait && waitMs > rateLimitWait.leftMs) return true;
			return maxDelayMs > 0 && waitMs > maxDelayMs && !waitForUsageReset;
		};

		const creditBalanceRejection = AIError.isCreditBalanceTooLow(message.errorStatus, errorMessage);
		// A `reasoning_extraction` refusal of a request that replayed other models'
		// reasoning as text: resend it once on this model without that reasoning,
		// and leave it out for the rest of the session, before walking the chain.
		// A refusal of a request that carried none would only be refused again.
		// The category itself proves the classifier, whatever the model id says.
		const sessionId = this.#host.sessionManager.getSessionId();
		const stripDemotedReasoning =
			classifierRefusal &&
			!retryBudgetExhausted &&
			message.stopDetails?.category === "reasoning_extraction" &&
			(message.demotedReasoningBlocks ?? 0) > 0 &&
			currentModel !== undefined &&
			!this.#omitsDemotedReasoningFor(currentModel, sessionId);
		if (stripDemotedReasoning) {
			if (this.#demotedReasoningOmittedFor !== sessionId) this.#demotedReasoningRefusedModels = new Set();
			this.#demotedReasoningOmittedFor = sessionId;
			this.#demotedReasoningRefusedModels.add(`${currentModel.provider}/${currentModel.id}`);
			delayMs = 0;
			logger.info("Classifier refused other models' reasoning replayed as text; retrying without it", {
				model: `${currentModel.provider}/${currentModel.id}`,
				demotedReasoningBlocks: message.demotedReasoningBlocks,
			});
		}

		const previouslyRetried = this.#reasoningRefusalRetriedModel;
		// The unchanged mid-stream resample and the general refusal resends share one per-model allowance.
		// The demoted-reasoning repair above changes the request, so it consumes no unchanged resend.
		const refusalKey = currentSelector ? this.#refusalWalkKey(currentSelector) : undefined;
		const refusalRetries = refusalKey === undefined ? 0 : (this.#refusalRetries.get(refusalKey) ?? 0);
		const sameModelRefusalRetry =
			classifierRefusal &&
			!stripDemotedReasoning &&
			!retryBudgetExhausted &&
			refusalKey !== undefined &&
			!this.#refusalWalkTried.has(refusalKey) &&
			refusalRetries < CLASSIFIER_REFUSAL_SAME_MODEL_RETRIES;
		const resampleMidStreamRefusal =
			sameModelRefusalRetry &&
			!previouslyRetried &&
			message.stopDetails?.category === "reasoning_extraction" &&
			message.content.some(
				block =>
					block.type === "toolCall" ||
					(block.type === "thinking" && hasNonWhitespace(block.thinking)) ||
					(block.type === "text" && hasNonWhitespace(block.text)),
			);
		if (sameModelRefusalRetry) {
			this.#refusalRetries.set(refusalKey, refusalRetries + 1);
			delayMs = 0;
			if (resampleMidStreamRefusal) {
				logger.info("Classifier refused a turn mid-stream; resampling it on the same model", {
					model: currentModel ? `${currentModel.provider}/${currentModel.id}` : undefined,
				});
			}
		}

		if (stripDemotedReasoning || resampleMidStreamRefusal) this.#reasoningRefusalRetriedModel = currentModel;

		// The provider stopped during reasoning, not before generation. If the configured chain
		// cannot take over, give this request one smaller reasoning budget without rewriting history.
		let lowerEffort: AgentContinueOptions["firstRequestEffort"];
		if (
			classifierRefusal &&
			message.stopDetails?.category === "reasoning_extraction" &&
			refusalRetries === CLASSIFIER_REFUSAL_SAME_MODEL_RETRIES &&
			!retryBudgetExhausted &&
			!stripDemotedReasoning &&
			currentModel &&
			previouslyRetried &&
			routedModelsAreEqual(currentModel, previouslyRetried) &&
			message.content.length > 0 &&
			message.content.every(b => b.type === "thinking" || b.type === "redactedThinking")
		) {
			const current = this.#host.agent.state.thinkingLevel;
			const floor = minimumSupportedEffort(currentModel);
			if (
				current &&
				floor &&
				current !== floor &&
				!this.#host.agent.state.disableReasoning &&
				!currentModel.thinking?.unverified &&
				getSupportedEfforts(currentModel).includes(current) &&
				(currentModel.thinking?.mode !== "anthropic-adaptive" ||
					mapEffortToAnthropicAdaptiveEffort(currentModel, current) !==
						mapEffortToAnthropicAdaptiveEffort(currentModel, floor))
			) {
				lowerEffort = { model: currentModel, effort: floor };
			}
		}

		if (
			!staleOpenAIResponsesReplayError &&
			!switchedCredential &&
			!stripDemotedReasoning &&
			!resampleMidStreamRefusal &&
			!sameModelRefusalRetry &&
			currentSelector
		) {
			// The retry budget bounds same-model retries against a failing provider. It does
			// not bound a classifier refusal's walk: once the refused model's own retries above
			// are spent, the next model in the chain is one request away and often answers, and
			// stopping the walk at the budget would end the turn with models left untried.
			//
			// The budget was also what terminated the walk: `retryFallbackChainKeys`
			// consults the current model's own chain as well as the pinned one, so chains
			// that name each other alternate rather than loop in place, and every hop used
			// to spend an attempt. The walk is bounded here instead — a refusal visits any
			// one model at most once per turn, so A -> B -> A terminates whatever the
			// chains say.
			const refusalWalkKey = this.#refusalWalkKey(currentSelector);
			const refusalWalkRepeats = classifierRefusal && this.#refusalWalkTried.has(refusalWalkKey);
			// Whether the code below makes another attempt on this model that can
			// succeed. Each term is a branch below that, with no switch, ends the turn
			// instead: a spent budget, a refusal or account-policy denial, a
			// hard-error or Fast-degrade consult the classifier would not retry, a
			// wait past the fail-fast cap.
			const sameModelRetryAvailable =
				!retryBudgetExhausted &&
				!classifierRefusal &&
				!accountPolicyDenial &&
				!((options?.fireworksFastFallback || options?.hardErrorFallback) && !this.isRetryableError(message)) &&
				!billingCap &&
				!exceedsDelayCap(
					Math.max(
						usageLimitWaitMs === undefined && parsedRetryAfterMs && parsedRetryAfterMs > delayMs
							? parsedRetryAfterMs
							: delayMs,
						// The credit wait below never drops under its floor, so a cap
						// below it ends the turn: defer no fallback for that retry.
						creditBalanceRejection ? AIError.CREDIT_BALANCE_BACKOFF_MS : 0,
					),
				);
			// Deferring a chain candidate only pays when another attempt on this
			// model can succeed: not when `sameModelRetryAvailable` says the turn
			// ends instead, and not under `retry.rateLimitWalksChain` for a rate
			// limit on this model, which the next attempt re-hits.
			const deferToSameModel = sameModelRetryAvailable && !sourceRateLimited;
			// The rate-limit wait (see `rateLimited`), measured on the context the
			// turn sends (see `TurnRecoveryHost.getContextUsage`): a large prompt no
			// request has answered yet counts, and a usage from before a compaction
			// that shrank the context does not. A failed turn the retry removes is
			// never sent again, so its output (thinking, uncommitted text) comes off
			// at the count the measure gave it, as `contextFitsModel` leaves it out.
			// A function, so the `if` below reads the usage only once its earlier
			// terms hold.
			const sentContextTokens = (): number => {
				const tokens = this.#host.getContextUsage()?.tokens ?? 0;
				if (preserveFailedTurn || !this.#host.agent.state.messages.includes(message)) return tokens;
				return Math.max(0, tokens - this.#host.agent.tokenizer.countMessage(message));
			};
			const rateLimitHoldsModel = (): boolean =>
				rateLimited && (deferToSameModel || sentContextTokens() > retrySettings.rateLimitFallbackMaxContextTokens);
			// Which failures walk is sami's rule, unchanged. A Fireworks Fast failure walks to its Standard model
			// (one candidate pair), whatever the role-fallback setting says: degrading to Standard is intrinsic to
			// the Fast contract and triggers on hard router errors the generic classifier would otherwise reject.
			const walks =
				allowModelFallback &&
				((retrySettings.modelFallback &&
					retryFallbackAdmits(retrySettings.fallbackOn, AIError.is(id, AIError.Flag.UsageLimit)) &&
					!staleUsageLimit &&
					!thinkingLoop &&
					!sameModelSteerReplay &&
					(!waitForSiblingCredential || billingCap) &&
					!refusalWalkRepeats &&
					!rateLimitHoldsModel() &&
					!connectionHold) ||
					options?.fireworksFastFallback === true);
			if (walks && currentModel) {
				if (classifierRefusal) {
					this.#refusalWalkTried.add(refusalWalkKey);
					// The walk passes over an entry by the model it resolves to, so the
					// model in use is recorded, not only its selector.
					this.#recordRefusedModel(currentModel);
				}
				// After a long usage limit, every run of the saga passes over that provider's priced models.
				if (longUsageLimitFallback) this.#walkExcludedProvider = currentModel.provider;
				// A usage-limit wait already knows when this provider can serve
				// the session again (report reset, merged credential block,
				// sibling unblock); cooling down for less sends the return back
				// to a still-exhausted primary. A switched credential means a
				// sibling is free now, and that wait covers only the spent one.
				const usageCooldownMs = recordedUsageLimitOutcome?.switchedCredential ? undefined : usageLimitWaitMs;
				routeAfterFailure = await this.#routeAfterFailure(message, currentModel, {
					sameModelRetry: deferToSameModel && !retryBudgetExhausted,
					retriesFailedRoute: sameModelRetryAvailable || lowerEffort !== undefined,
					// A classifier refusal cools the refused route like any failure that walks, for the fixed time.
					failure: classifierRefusal
						? { cause: "refusal", errorMessage }
						: {
								cause: AIError.is(id, AIError.Flag.UsageLimit) ? "usage" : "error",
								retryAfterMs: usageCooldownMs ?? parsedRetryAfterMs,
								errorMessage,
								...(rateLimited && { rateLimited }),
							},
					refusalWalk: classifierRefusal,
					preserveFailedTurn,
				});
				if (routeAfterFailure === "cancelled") {
					return this.#endCancelledRetry(message, this.#retryCancelStopsTurn);
				}
				switchedModel = routeAfterFailure === "switch" || routeAfterFailure === "await";
				if (lowerEffort && !switchedModel) {
					// The refused model takes one more request; its next refusal walks and is recorded again.
					this.#refusalWalkTried.delete(refusalWalkKey);
					this.#forgetRefusedModel(currentModel);
				}
			}
			if (switchedModel) {
				this.#usageLimitFailedCredentialIds.clear();
				delayMs = 0;
			} else if (usageLimitWaitMs === undefined && parsedRetryAfterMs && parsedRetryAfterMs > delayMs) {
				delayMs = parsedRetryAfterMs;
			}
		}

		// The configured chain could not take over: the lower-effort request goes to the refused model.
		const firstRequestEffort = switchedModel || switchedCredential ? undefined : lowerEffort;
		if (firstRequestEffort && refusalKey !== undefined) {
			// Counted past the unchanged resends, so the saga makes this request once.
			this.#refusalRetries.set(refusalKey, refusalRetries + 1);
			delayMs = 0;
			logger.info("Reasoning-only refusal repeated; using lower effort on one request", {
				model: firstRequestEffort.model.id,
				effort: firstRequestEffort.effort,
			});
		}

		const reasoningRefusal = classifierRefusal && message.stopDetails?.category === "reasoning_extraction";
		const withTerminalNotes = (text: string): string => {
			const cause = poolUnavailableReason ? `${text}\n\n${poolUnavailableReason}` : text;
			return reasoningRefusal
				? `${cause}\n\nUse /handoff --local to save your task and recorded tool activity for a fresh session without another model call.`
				: cause;
		};
		const terminalError = withTerminalNotes(errorMessage);

		// Log the skips even when recovery waits or succeeds without a final error.
		const fitSkipped =
			this.#contextFitRejections.length > 0
				? `Fallback skipped for context fit: ${this.#contextFitRejections.join(", ")}.`
				: undefined;
		if (fitSkipped) logger.warn(fitSkipped, { sessionId });
		const withFitSkipped = (error: string): string => (fitSkipped ? `${error}\n\n${fitSkipped}` : error);
		// An empty prepaid balance lifts within minutes: wait at least 30 seconds
		// and add jitter after any provider hint has selected the effective
		// minimum. A fallback changes models immediately and skips this wait.
		if (!switchedModel && creditBalanceRejection) {
			delayMs = calculateCreditBalanceBackoffMs(
				Math.max(delayMs, AIError.CREDIT_BALANCE_BACKOFF_MS),
				retrySettings.maxDelayMs,
			);
		}

		// A turn that ends here while its next wait does not fit the setting: the prompt's error names the time.
		const noteRateLimitEnd = (resetAtMs: number | undefined): void => {
			if (resetAtMs !== undefined && rateLimitWait && delayMs > rateLimitWait.leftMs) {
				this.#rateLimitEnd = { message, retryAtMs: resetAtMs };
			}
		};
		if (retryBudgetExhausted && staleUsageLimit) {
			// The spent attempts and their backoff belong to the replaced provider.
			// Give the selected model its first request without inheriting the old
			// provider's fail-fast cap or reset window.
			this.#retryAttempt = 1;
			delayMs = 0;
		} else if (retryBudgetExhausted) {
			if (!switchedModel && !switchedCredential) {
				const attempt = this.#retryAttempt - 1;
				// A transport-exhausted failure was never retried here; keep its own explanation.
				AIError.editErrorText(message, text => {
					const terminalText = withTerminalNotes(text);
					return transportRetriesExhausted && attempt === 0
						? terminalText
						: `Retry budget exhausted after ${attempt} ${attempt === 1 ? "retry" : "retries"}: ${terminalText || "Unknown error"}`;
				});
				const resetAtMs = providerStatedResetAtMs(parsedRetryAtMs, recordedUsageLimitOutcome);
				noteRateLimitEnd(resetAtMs);
				await this.#closeRetrySaga(
					{
						success: false,
						attempt,
						finalError: withFitSkipped(terminalError),
						kind: retryFailureKind(id),
						resetAtMs,
					},
					{ terminalTurn: message, retryErrors: { status: "superseded" } },
				);
				return false;
			}
			// A fallback model that can serve now gets a fresh retry budget; a wait for a cooling one
			// keeps the count. Credential rotation
			// instead keeps the cumulative attempt count while bypassing the
			// same-route budget: every distinct account must be tried first.
			if (routeAfterFailure === "switch") {
				this.#retryAttempt = 1;
				this.#genericAbortStreak = 0;
			}
		}
		if (
			(accountPolicyDenial ||
				(classifierRefusal && !sameModelRefusalRetry && !stripDemotedReasoning && !resampleMidStreamRefusal)) &&
			!switchedCredential &&
			!switchedModel &&
			!firstRequestEffort
		) {
			if (poolUnavailableReason || reasoningRefusal) AIError.editErrorText(message, withTerminalNotes);
			// A prior attempt in this saga already announced `auto_retry_start`
			// (retryAttempt was incremented for each call to this method, so > 1
			// means at least one earlier attempt started the loop) but this
			// attempt is not going to retry — the saga must close with its own
			// `auto_retry_end` so subscribers tracking retry-outstanding state
			// (e.g. suppressing a duplicate error toast) don't stay latched on
			// an announcement that never resolves.
			if (this.#retryAttempt > 1) {
				await this.#closeRetrySaga(
					{
						success: false,
						attempt: this.#retryAttempt - 1,
						finalError: withFitSkipped(terminalError),
						kind: retryFailureKind(id),
					},
					{ terminalTurn: message },
				);
			} else {
				this.#retryAttempt = 0;
				this.resolveRetry();
			}
			return false;
		}
		// A fallback switch was the whole reason we entered (Fast→base degrade or
		// a hard-error chain consult) but it could not happen (e.g. no candidate
		// has a credential). Don't fall through to backing-off and retrying the
		// failing model for an error the generic classifier wouldn't retry —
		// surface it instead.
		if (
			(options?.fireworksFastFallback || options?.hardErrorFallback) &&
			!switchedModel &&
			!this.isRetryableError(message)
		) {
			// Same auto_retry_end backstop as the classifier-refusal branch above.
			if (this.#retryAttempt > 1) {
				await this.#closeRetrySaga(
					{
						success: false,
						attempt: this.#retryAttempt - 1,
						finalError: withFitSkipped(errorMessage),
						kind: retryFailureKind(id),
					},
					{ terminalTurn: message },
				);
			} else {
				this.#retryAttempt = 0;
				this.resolveRetry();
			}
			return false;
		}

		// The fail-fast cap (`exceedsDelayCap`, defined above the chain consult).
		if (!switchedCredential && !switchedModel && (billingCap || exceedsDelayCap(delayMs))) {
			const attempt = this.#retryAttempt;
			this.#retryAttempt = 0;
			const resetAtMs = providerStatedResetAtMs(parsedRetryAtMs, recordedUsageLimitOutcome);
			noteRateLimitEnd(resetAtMs);
			await this.#closeRetrySaga(
				{
					success: false,
					attempt,
					// A billing cap has no wait to report — the account is out of
					// money — so the message the user acts on is the provider's own.
					finalError: billingCap
						? errorMessage
						: `${delayMs === parsedRetryAfterMs ? "Provider requested" : "Retry requires"} ${Math.ceil(delayMs)}ms wait, exceeds ${rateLimitWait && !(maxDelayMs > 0 && delayMs > maxDelayMs) ? rateLimitWait.name : `retry.maxDelayMs (${maxDelayMs}ms)`}.${fitSkipped ? ` ${fitSkipped}` : ""} Original error: ${errorMessage}`,
					kind: retryFailureKind(id),
					resetAtMs,
				},
				{ terminalTurn: message },
			);
			return false;
		}

		if (rateLimitWait) this.#rateLimitWaitedMs += delayMs;
		await this.#recordPendingRetryError(message, id, { switchedCredential, switchedModel, delayMs });
		if (preserveFailedTurn) this.#keepTurn(message);
		// Quota resets elapse while the machine sleeps; capture the deadline before event delivery.
		const usageResetDeadline = AIError.is(id, AIError.Flag.UsageLimit) ? Date.now() + delayMs : undefined;

		// Registered before the retry is announced: an `abortRetry()` from an `auto_retry_start` listener
		// (the user's Esc as the retry notice appears) cancels this retry instead of finding none.
		const retryAbortController = this.#armRetryWait();
		await this.#host.emitSessionEvent({
			type: "auto_retry_start",
			attempt: this.#retryAttempt,
			maxAttempts: maxRetries,
			delayMs,
			errorMessage,
			errorId: message.errorId,
		});
		if (this.#host.abortInProgress() || this.#host.promptGeneration() !== generation) {
			// A newer prompt alone supersedes the retry: the turn goes on in that prompt.
			return this.#endCancelledRetry(message, this.#host.abortInProgress() && this.#retryCancelStopsTurn);
		}
		if (retryAbortController.signal.aborted) {
			if (this.#retryAbortController !== retryAbortController) return false;
			return this.#endCancelledRetry(message, this.#retryCancelStopsTurn);
		}

		// Resolved stream-stall tools and proven-unexecuted malformed/refused
		// calls keep their assistant/result pair. Continuation then sees explicit
		// synthetic results and cannot repeat a side effect.
		let droppedTurnRecorded: Promise<void> | undefined;
		if (!preserveFailedTurn) {
			this.removeAssistantMessageFromActiveContext(message, "auto-retry");
			// No later live request holds the turn, and a retry that ends without an answer (cancelled during the
			// wait, or failed locally) records nothing on it: record the drop now, without delaying the wait.
			droppedTurnRecorded = this.recordDroppedTurn(message).catch(error =>
				logger.debug("Recording a turn auto-retry dropped failed", { error: String(error) }),
			);
		}

		this.#maybeInjectMalformedFunctionCallRedirect(id, maxRetries, preserveFailedTurn, switchedModel);

		// Quota waits follow the wall clock; ordinary backoff stays monotonic.
		try {
			if (usageResetDeadline !== undefined && usageResetWait && !staleUsageLimit) {
				await usageResetWait.until(usageResetDeadline, retryAbortController.signal);
			} else if (usageResetDeadline !== undefined) {
				await sleepUntil(usageResetDeadline, retryAbortController.signal);
			} else {
				await sleepLong(delayMs, retryAbortController.signal);
			}
		} catch {
			if (this.#retryAbortController !== retryAbortController) {
				return false;
			}
			// Aborted during sleep - emit end event so UI can clean up
			return this.#endCancelledRetry(message, this.#retryCancelStopsTurn);
		}

		// The drop's mark goes before the retried run's entries; it waits for the failed turn to be stored, which can
		// outlast the backoff.
		if (droppedTurnRecorded) await droppedTurnRecorded;

		// The identity-keyed removal above can miss when a context rebuild
		// recreated the failed turn's message object between settle and retry
		// (fresh identity, same failed tail — issue #5382). Agent.continue()
		// rejects any assistant tail, so a missed removal fails the scheduled
		// retry locally before a provider request is ever made. Re-check the
		// tail after the backoff (covering rebuilds during the sleep too) and
		// strip a still-failed assistant tail by position. Never when preserving
		// the failed turn — the kept turn ends in synthetic tool results that
		// continue() accepts, or in the reminder below — and never once a newer
		// prompt owns the session.
		if (!preserveFailedTurn && this.#host.promptGeneration() === generation) {
			this.#stripFailedAssistantTail();
		}
		// A rate limit after visible text continues the answer instead of sending
		// it again, and a rate limit on any later attempt of the saga stays on
		// this model. A text-only turn ends in the rate-limit reminder; a turn
		// with tool calls already ends in their synthetic results, which tell the
		// next turn to reissue them.
		if (options?.continueCommittedText) {
			this.#continuingCommittedText = true;
			if (this.#host.promptGeneration() === generation && isTextOnlyTurn(message)) {
				this.#appendContinueReminder(message, rateLimitContinueTemplate, this.#retryAttempt, maxRetries);
			}
		}

		this.#scheduleRetryContinue(message, generation, retryAbortController, firstRequestEffort);
		return true;
	}

	/**
	 * Retries via continue() outside the agent_end event callback chain. A
	 * continuation that still fails locally must close the retry saga —
	 * otherwise auto_retry_end never fires, retryPromise stays pending, and
	 * the in-flight prompt() (and the TUI retry indicator) hang forever.
	 * `retryAbortController` is the attempt's own controller, whose wait is over:
	 * from here a cancel reaches the retry through `#retryCancelRequested`, which
	 * skips the continuation and closes the saga as cancelled.
	 */
	#scheduleRetryContinue(
		message: AssistantMessage,
		generation: number,
		retryAbortController: AbortController,
		firstRequestEffort?: AgentContinueOptions["firstRequestEffort"],
	): void {
		this.#retriedTurn = message;
		if (this.#retryAbortController === retryAbortController) this.#retryAbortController = undefined;
		const continuation = ++this.#retryContinuation;
		this.#host.scheduleAgentContinue({
			source: "automatic-retry",
			firstRequestEffort,
			delayMs: 1,
			generation,
			shouldContinue: () =>
				this.#retryContinuation === continuation && !this.#retryCancelRequested && this.#retryAttempt > 0,
			// A dropped continuation (cancel, newer prompt, abort, compaction) leaves nothing to end the saga.
			onSkip: () => {
				if (this.#retryContinuation !== continuation || this.#retryAttempt === 0) return;
				const stopped = this.#retryCancelRequested && this.#retryCancelStopsTurn;
				void this.#endCancelledRetry(message, stopped, { detachExtensions: true }).catch(error =>
					logger.error("Closing a retry saga after its continuation was skipped threw", {
						error: error instanceof Error ? error.message : String(error),
					}),
				);
			},
			onError: error =>
				void this.#failRetryAfterLocalContinueError(message, error).catch(failure =>
					logger.error("Closing a retry saga after a failed local continuation threw", {
						error: failure instanceof Error ? failure.message : String(failure),
					}),
				),
		});
	}

	/**
	 * A wait owned by the current retry saga, cancelled by `abortRetry()`; already
	 * aborted when a cancel arrived before the wait began.
	 */
	#armRetryWait(): AbortController {
		const controller = new AbortController();
		this.#retryAbortController?.abort();
		this.#retryAbortController = controller;
		if (this.#retryCancelRequested) controller.abort();
		return controller;
	}

	/**
	 * Closes a retry saga after a cancel; a no-op once another path closed it. A user
	 * stop (`stopped`) ends the turn as well ({@link #recordStoppedTurn}); a process
	 * exit or a newer prompt leaves the turn as its failed attempt left it.
	 */
	async #endCancelledRetry(
		failed: AssistantMessage | undefined,
		stopped: boolean,
		options?: { detachExtensions?: boolean },
	): Promise<false> {
		const attempt = this.#retryAttempt;
		if (attempt === 0) return false;
		this.#retryAbortController = undefined;
		// The saga is taken before the first await, so a saga that starts meanwhile keeps its own state.
		const saga = this.#takeRetrySaga();
		try {
			if (stopped && failed) await this.#recordStoppedTurn(failed);
		} finally {
			try {
				await this.#host.emitSessionEvent(
					{ type: "auto_retry_end", success: false, attempt, finalError: RETRY_CANCELLED },
					options,
				);
			} finally {
				saga.release();
			}
		}
		return false;
	}

	/**
	 * Ends a turn whose retry the user stopped with an aborted record after its failed
	 * attempt, as an abort during a request ends one. Stopping is the user's choice, so
	 * the turn is over: the attempt's key marker (`credentialUnavailable`) must not leave
	 * it for `omp --restore` to send again. The attempt is persisted first, so the record
	 * follows it in the session file.
	 */
	async #recordStoppedTurn(failed: AssistantMessage): Promise<void> {
		this.#attemptMark(failed).stopped = true;
		await this.persistTerminalEmptyErrorTurn(failed);
		this.#host.appendSessionMessage(createTurnAbortRecord(failed, RETRY_CANCELLED, Date.now()));
	}

	/**
	 * Positional backstop for {@link removeAssistantMessageFromActiveContext}:
	 * when the identity check missed, the failed assistant turn is still the
	 * active tail (ahead of any synthetic results for its unrun tool calls) and
	 * the scheduled continue() would reject or replay it. An
	 * error/aborted-stopped assistant tail is never legal continuation input
	 * and no recovery path wants it replayed on the wire, so drop it by
	 * position; any healthy tail is left untouched.
	 */
	#stripFailedAssistantTail(): void {
		const messages = this.#host.agent.state.messages;
		const index = lastContextIndex(messages);
		const start = failedTurnStart(messages, index);
		const tail = messages[start];
		if (tail?.role !== "assistant") return;
		if (tail.stopReason !== "error" && tail.stopReason !== "aborted") return;
		logger.debug("agent active context failed assistant tail stripped positionally", {
			stopReason: tail.stopReason,
			timestamp: tail.timestamp,
		});
		this.#host.agent.replaceMessages(messages.toSpliced(start, index - start + 1));
	}

	/**
	 * Close the retry saga when the scheduled continue() failed locally (no
	 * provider request was made). Mirrors the other retry dead-ends: emit the
	 * closing `auto_retry_end` so subscribers stop showing retry progress, and
	 * resolve the retry promise so the in-flight prompt() unwinds (issue #5382).
	 */
	async #failRetryAfterLocalContinueError(message: AssistantMessage, error: unknown): Promise<void> {
		if (this.#retryAttempt === 0) return;
		const attempt = this.#retryAttempt;
		this.#retryAttempt = 0;
		const localError = error instanceof Error ? error.message : String(error);
		await this.#closeRetrySaga(
			{
				success: false,
				attempt,
				finalError: retryContinuationFailedLocally(localError, message),
			},
			{ terminalTurn: message },
		);
	}

	#maybeInjectMalformedFunctionCallRedirect(
		id: number,
		maxRetries: number,
		preserveFailedTurn: boolean,
		switchedModel: boolean,
	): void {
		if (!AIError.is(id, AIError.Flag.MalformedFunctionCall)) return;
		if (preserveFailedTurn || switchedModel) return;
		// Live context only, not saved: this retry drops the failed turn, so a rebuilt context has no turn for it to follow.
		const reminder = prompt.render(malformedFunctionCallRetryTemplate, {
			retryCount: this.#retryAttempt,
			maxRetries,
		});
		this.#host.agent.appendMessage({
			role: "developer",
			content: [{ type: "text", text: reminder }],
			attribution: "agent",
			timestamp: Date.now(),
		});
	}

	/**
	 * Cancel an in-progress retry. The cancel stops the turn (the user's Esc, an
	 * abort) unless `cutOff`: a process exit or shutdown cuts the turn off instead,
	 * and `omp --restore` goes on with it as its failed attempt left it.
	 */
	abortRetry(options: { cutOff?: boolean } = {}): void {
		this.#retryCancelStopsTurn = options.cutOff !== true;
		this.#retryAbortController?.abort();
		this.#usageLimitFailedCredentialIds.clear();
		if (this.#retryAttempt > 0) this.#retryCancelRequested = true;
		if (this.#host.abortInProgress()) this.#closingRetry?.releaseExtensionWait();
		this.resolveRetry();
	}

	/** Settles a retry abandoned after its wait, once session abort has drained the work. */
	async finishAbortedRetry(): Promise<void> {
		// Wait for a completed attempt to publish its result before the next prompt can retry.
		await this.#closingRetry?.settled;
		// An interrupted wait owns its end event.
		if (this.#retryAttempt > 0 && !this.#retryAbortController) {
			await this.#endCancelledRetry(this.#retriedTurn, false, { detachExtensions: true });
		}
	}

	async #promptAgentWithIdleRetry(
		messages: AgentMessage[],
		options: { toolChoice?: ToolChoice } | undefined,
		onClaimed: () => void,
		beforeClaim: (() => void) | undefined,
		isClaimRefused: () => boolean,
	): Promise<boolean> {
		const deadline = Date.now() + 30_000;
		for (;;) {
			if (isClaimRefused()) return false;
			// A claim whose synchronous prefix throws (busy agent, missing
			// model) returns an already-rejected promise. Probe for that
			// before firing `onClaimed`: a busy-retry parked behind an
			// autonomous run must not report that run's streaming as ours
			// going live. The rejection handler rethrows, so the error
			// still surfaces at the await below.
			let claimFailed = false;
			try {
				beforeClaim?.();
				const claim = this.#host.agent.prompt(messages, options).then(undefined, error => {
					claimFailed = true;
					throw error;
				});
				// One microtask turn: an already-rejected promise's reaction
				// job is queued ahead of this await's continuation, so
				// `claimFailed` is settled by the time we resume.
				await Promise.resolve();
				if (!claimFailed) onClaimed();
				await claim;
				return true;
			} catch (err) {
				if (!(err instanceof AgentBusyError)) {
					throw err;
				}
				if (Date.now() >= deadline) {
					throw new PromptIdleWaitTimeoutError();
				}
				await this.#host.agent.waitForIdle();
			}
		}
	}

	/** Whether auto-retry is currently in progress */
	get isRetrying(): boolean {
		return this.#retryPromise !== undefined;
	}

	/** Whether auto-retry is enabled */
	get autoRetryEnabled(): boolean {
		return cfgRetryEnabled.get(this.#host.settings);
	}

	/**
	 * Toggle auto-retry. When `persist` is false (the default) the change is a
	 * session-scoped runtime override rather than a durable global write, so the
	 * `set_auto_retry` RPC command configures only its own session instead of
	 * mutating the machine-global `config.yml`.
	 */
	setAutoRetryEnabled(enabled: boolean, persist = false): void {
		if (persist) {
			cfgRetryEnabled.set(this.#host.settings, enabled);
			cfgRetryEnabled.clearOverride(this.#host.settings);
		} else {
			cfgRetryEnabled.override(this.#host.settings, enabled);
		}
	}
	/**
	 * Whether the transcript tail is a failed/aborted assistant turn whose most
	 * recent activity was a tool call: synthetic placeholder results trail the
	 * failed turn (stream died mid-tool-call), or the message right before the
	 * aborted boundary is an errored/aborted tool result (Esc landed during
	 * tool execution). Drives the TUI's idle "F5 to Retry" status row;
	 * {@link retry} is the matching action.
	 */
	hasAbortedToolCallTail(prunedTerminalFailure?: AssistantMessage): boolean {
		const active = this.#host.agent.state.messages;
		if (prunedTerminalFailure) {
			if (prunedTerminalFailure.stopReason !== "error" && prunedTerminalFailure.stopReason !== "aborted")
				return false;
			if (prunedTerminalFailure.content.some(block => block.type === "toolCall")) return true;
			const tail = active[conversationEnd(active) - 1];
			return tail?.role === "toolResult" && tail.isError && !isSkippedToolResult(tail);
		}
		if (abortedToolCallTail(active)) return true;
		// A trailing assistant message is authoritative for a live session: a
		// settled successful turn leaves nothing to retry.
		if (active[conversationEnd(active) - 1]?.role === "assistant") return false;
		// A restored session omits the failed turn (and its synthetic results)
		// from provider context, so — mirroring retry() — the persisted display
		// transcript decides whether a retryable tool-call tail exists.
		return abortedToolCallTail(this.#retryTranscript());
	}

	/**
	 * The end of the persisted display transcript, which alone decides what a retry may take: no entry before the
	 * newest compaction is read. A turn before `/clear` is not retryable, so the transcript starts after it.
	 */
	#retryTranscript(): AgentMessage[] {
		const { sessionManager } = this.#host;
		const start = sessionManager
			.getBranchView()
			.findLast(entry => entry.type === "compaction" || entry.type === "reset_boundary");
		return start?.type === "reset_boundary"
			? sessionManager.buildSessionContext({ transcript: true, collapseCompactedHistory: true }).messages
			: sessionManager.buildTranscriptSinceCompaction();
	}

	/**
	 * Manually retry the last failed assistant turn.
	 * Removes the error message from active agent state when present and
	 * re-attempts with a fresh retry budget.
	 *
	 * A stream that stalls or aborts mid-tool-call ends the turn with
	 * `stopReason: "error" | "aborted"` and then appends one synthetic
	 * {@link isSyntheticToolResultMessage tool_result} per emitted tool call to
	 * preserve the provider's tool_use/tool_result pairing (see
	 * `createAbortedToolResult` in `agent-loop.ts`). Those placeholders trail the
	 * failed assistant turn, so the retry lookback walks back over them before
	 * checking the assistant message; it strips both the placeholders and the
	 * failed turn before re-attempting.
	 *
	 * A restored session deliberately omits failed assistant turns from provider
	 * context. In that case, the persisted display transcript remains the source
	 * of truth for whether the current branch has a retryable failed tail.
	 * `prunedTerminalFailure` retains a live failure omitted from both histories;
	 * its context is already ready for continuation and must not be stripped again.
	 *
	 * When the failure is a tool batch with complete arguments whose results
	 * prove no call ran (see {@link toolReplayStart}), the retry strips the failed
	 * results (and the aborted boundary) instead of the whole turn, leaving the
	 * tool-calling assistant as the tail — the continuation then re-executes
	 * the same tool calls directly rather than paying a model call to re-issue
	 * them.
	 *
	 * `replayTools: false` never replays: the model answers from the failed results.
	 *
	 * @returns true if retry was initiated, false if no failed turn to retry or agent is busy
	 */
	async retry(prunedTerminalFailure?: AssistantMessage, options?: { replayTools?: boolean }): Promise<boolean> {
		if (this.#host.isStreaming() || this.#host.isCompacting() || this.isRetrying) return false;

		const replayTools = options?.replayTools !== false;
		const messages = this.#host.agent.state.messages;
		const decision = retryDecision(
			messages,
			() => this.#retryableStoredAssistantTurn(),
			prunedTerminalFailure,
			replayTools,
		);
		if (decision === undefined) return false;
		if (decision.replayStart !== undefined) {
			// The intact failed batch is the tail (in a restored session too, whose boundary is already gone from
			// active context): replay the tools directly.
			await this.#stripForToolReplay(messages, decision.replayStart);
		} else if (decision.turnEnd !== undefined) {
			// Durably record that Retry replaced this failed turn so a later reopen
			// never resurrects it even when a non-turn custom row sits between them.
			if (decision.selected) await this.#recordRetryReplacedTurn(decision.selected);
			// Remove the failed/aborted assistant message plus its synthetic tool
			// results (same as auto-retry does before re-attempting), keeping the
			// trailing context deliveries the continuation is sent with.
			const selectedIndex = decision.turnEnd - 1;
			const selected = messages[selectedIndex] as AssistantMessage;
			const callIds = new Set(selected.content.flatMap(block => (block.type === "toolCall" ? [block.id] : [])));
			this.#host.agent.replaceMessages(
				messages.filter(
					(message, index) =>
						index !== selectedIndex &&
						!(index > selectedIndex && message.role === "toolResult" && callIds.has(message.toolCallId)),
				),
			);
		} else if (decision.selected) {
			await this.#recordRetryReplacedTurn(decision.selected);
			const stripped = this.#removeSelectedLeftOutTurn(messages, decision.selected);
			if (stripped) this.#host.agent.replaceMessages(stripped);
		} else if (decision.stored) {
			// The live context holds nothing of the stored turn: only the mark goes.
			await this.#recordRetryReplacedTurn(decision.stored);
		}
		// Reset retry budget for a fresh attempt
		this.#retryAttempt = 0;
		this.#continuingCommittedText = false;

		// Re-attempt the turn
		this.#host.scheduleAgentContinue({ source: "manual-retry", delayMs: 1 });

		return true;
	}
	/**
	 * Ready a bare resume of the prompt the model still owes a reply — an Esc or
	 * a failure cut its turn off before any text or tool call. Drops the trailing
	 * cut-off turns from active context, as {@link retry} drops a failed turn (no
	 * provider replays them anyway), so `Agent.continue()` answers the prompt as is.
	 *
	 * @returns the prompt to resume; undefined while busy, or when an assistant
	 * turn already answers the last prompt.
	 */
	prepareResume(): AgentMessage | undefined {
		if (this.#host.isStreaming() || this.#host.isCompacting() || this.isRetrying) return undefined;
		const messages = this.#host.agent.state.messages;
		const end = conversationEnd(messages);
		let tail = end;
		while (tail > 0 && isCutOffAssistant(messages[tail - 1])) tail--;
		if (tail < end) {
			// The failed turns a rebuild carried before the cut-off turns stand where the live context held them.
			const before = expandCarriedTurnsForResume(messages.slice(0, tail));
			const prompt = before ? unansweredPrompt(before, before.length) : unansweredPrompt(messages, tail);
			if (prompt) {
				for (let i = tail; i < end; i++) {
					const dropped = messages[i];
					if (dropped?.role === "assistant") this.#appendRetryReplacedEntry(dropped);
				}
				this.#host.agent.replaceMessages([...messages.slice(0, tail), ...messages.slice(end)]);
			}
			return prompt;
		}
		// On a restored session, failed/cut-off turns ride on their preceding carriers via `kLeftOutTurns`.
		// Decide from the conversation order with those carried turns expanded in place, matching live
		// `prepareResume` (so partial failures still stop `unansweredPrompt` and keep trailing cut-off turns).
		const expanded = expandCarriedTurnsForResume(messages);
		if (expanded === undefined) return unansweredPrompt(messages, tail);
		const expandedEnd = conversationEnd(expanded);
		let expandedTail = expandedEnd;
		while (expandedTail > 0 && isCutOffAssistant(expanded[expandedTail - 1])) expandedTail--;
		const prompt = unansweredPrompt(expanded, expandedTail);
		if (prompt && expandedTail < expandedEnd) {
			let current: readonly AgentMessage[] = messages;
			let changed = false;
			for (let i = expandedTail; i < expandedEnd; i++) {
				const cutOff = expanded[i];
				if (cutOff?.role !== "assistant") continue;
				this.#appendRetryReplacedEntry(cutOff);
				const next = this.#removeSelectedLeftOutTurn(current, cutOff);
				if (next) {
					current = next;
					changed = true;
				}
			}
			if (changed) this.#host.agent.replaceMessages([...current]);
		}
		return prompt;
	}

	/**
	 * Durably records that Retry replaced `message` (or, with `dropped: true`, that the live context dropped it without
	 * a Retry replacing it) so later rebuilds never resurrect it.
	 */
	async #recordRetryReplacedTurn(message: AssistantMessage, options?: { dropped?: boolean }): Promise<void> {
		try {
			await this.#host.waitForSessionMessagePersistence(message);
		} catch (err) {
			logger.debug("Retry replaced-turn persistence wait failed", {
				error: err instanceof Error ? err.message : String(err),
			});
		}
		this.#appendRetryReplacedEntry(message, options);
	}

	#appendRetryReplacedEntry(message: AssistantMessage, options?: { dropped?: boolean }): void {
		const branch = this.#host.sessionManager.getBranchView();
		const entry = this.#assistantBranchEntry(branch, message);
		if (!entry) return;
		// One mark per drop: a turn an earlier entry already marks gets no second `dropped` entry.
		if (options?.dropped && this.#hasRetryReplacedEntry(branch, entry.id, true)) return;
		this.#host.sessionManager.appendCustomEntry(
			RETRY_REPLACED_TURN_ENTRY_TYPE,
			options?.dropped ? { entryId: entry.id, dropped: true } : { entryId: entry.id },
		);
	}

	/** Whether `branch` marks the entry `entryId` replaced; a `dropped: true` mark counts only with `countDropped`. */
	#hasRetryReplacedEntry(branch: readonly SessionEntry[], entryId: string, countDropped: boolean): boolean {
		return branch.some(
			candidate =>
				candidate.type === "custom" &&
				candidate.customType === RETRY_REPLACED_TURN_ENTRY_TYPE &&
				isRecord(candidate.data) &&
				candidate.data.entryId === entryId &&
				(countDropped || candidate.data.dropped !== true),
		);
	}

	/**
	 * The newest stored failed assistant turn at the tail of the persisted display transcript that no Retry or
	 * automatic retry has replaced yet (a turn marked only `dropped: true` still qualifies until a Retry replaces it).
	 */
	#retryableStoredAssistantTurn(): AssistantMessage | undefined {
		const selected = retryableTranscriptTurn(this.#retryTranscript());
		if (!selected) return undefined;
		const branch = this.#host.sessionManager.getBranchView();
		const entry = this.#assistantBranchEntry(branch, selected);
		if (!entry || this.#hasRetryReplacedEntry(branch, entry.id, false)) return undefined;
		return selected;
	}

	/**
	 * Removes only the specific failed assistant turn `selected` (and any paired tool results right after it) from the
	 * carrier holding it in `messages`, leaving every earlier carried failure intact.
	 */
	#removeSelectedLeftOutTurn(
		messages: readonly AgentMessage[],
		selected: AssistantMessage,
	): AgentMessage[] | undefined {
		const callIds = new Set<string>();
		for (const block of selected.content) {
			if (block.type === "toolCall") callIds.add(block.id);
		}
		let changed = false;
		const next = messages.map(message => {
			const carried = getLeftOutTurns(message);
			if (!carried?.length) return message;
			const targetIndex = carried.findLastIndex(
				turn => turn.role === "assistant" && this.#isSameAssistantMessage(turn, selected),
			);
			if (targetIndex < 0) return message;
			let end = targetIndex + 1;
			while (end < carried.length) {
				const candidate = carried[end];
				if (candidate.role !== "toolResult" || !callIds.has(candidate.toolCallId)) break;
				end++;
			}
			changed = true;
			const remaining = [...carried.slice(0, targetIndex), ...carried.slice(end)];
			if (remaining.length === 0) {
				const bare: AgentMessage & ReplyLeftOutCarrier = { ...withoutLeftOutTurns(message) };
				delete bare[kReplyLeftOut];
				copyCompactionSummaryEntry(bare, message);
				return bare;
			}
			const updated: AgentMessage & LeftOutTurnsCarrier = { ...withoutLeftOutTurns(message) };
			setLeftOutTurns(updated, remaining);
			copyCompactionSummaryEntry(updated, message);
			return updated;
		});
		return changed ? next : undefined;
	}
	/**
	 * Strip the failed tool batch (and any aborted boundary) for a tool replay:
	 * reparent the persisted leaf onto the anchor assistant entry — so the
	 * dropped results cannot resurface on reload or pair duplicate toolCallIds
	 * on replay — then cut the active context to the same point. Trailing eval
	 * snapshots go too: none may sit between the calls and their re-run results.
	 */
	async #stripForToolReplay(messages: readonly AgentMessage[], replayStart: number): Promise<void> {
		const tail = messages[conversationEnd(messages) - 1];
		if (tail?.role === "assistant") {
			try {
				await this.#host.waitForSessionMessagePersistence(tail);
			} catch (err) {
				logger.debug("Tool replay: boundary persistence wait failed", {
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
		const anchor = messages[replayStart - 1] as AssistantMessage;
		const branch = this.#host.sessionManager.getBranchView();
		const anchorEntry = this.#assistantBranchEntry(branch, anchor);
		if (anchorEntry) {
			this.#host.withBranchTransition(() => {
				this.#host.sessionManager.branch(anchorEntry.id);
			});
		}
		this.#host.agent.replaceMessages(messages.slice(0, replayStart));
	}
}
