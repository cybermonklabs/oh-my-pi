import {
	type Agent,
	AgentBusyError,
	type AgentContinueOptions,
	type AgentMessage,
	agentPauseGate,
	type AgentRouteStop,
	isExcludedFromContext,
	isSyntheticToolResultMessage,
	lastContextIndex,
	type ThinkingLevel,
	Tokenizer,
} from "@oh-my-pi/pi-agent-core";
import { canReplayRemoteCompaction } from "@oh-my-pi/pi-agent-core/compaction";
import type {
	AssistantMessage,
	AssistantMessageEventStream,
	AssistantRetryRecovery,
	AssistantRetryRecoveryKind,
	CodexCompactionContext,
	Effort,
	Message,
	Model,
	ModelUsageHealth,
	SimpleStreamOptions,
	TextContent,
	ToolChoice,
	AnthropicFallbackCreditHandle,
} from "@oh-my-pi/pi-ai";
import {
	calculateCreditBalanceBackoffMs,
	calculateRateLimitBackoffMs,
	isBillingCapUsageLimit,
	isCreditBalanceTooLow,
	parseRateLimitReason,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { shouldDropTruncatedThinkingOnlyAssistant } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { RefusalWalk } from "@oh-my-pi/pi-ai/refusal-walk";
import { presentNarrationAsAnswer } from "@oh-my-pi/pi-ai/utils/narration";
import { extractProviderRetryHint } from "@oh-my-pi/pi-ai/utils/retry-after";
import { cascadeRulesRevision } from "@oh-my-pi/pi-catalog/compat/cascade";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { collapsedVariantAliasRevision } from "@oh-my-pi/pi-catalog/compat/collapse";
import { fallbackCreditTargets } from "@oh-my-pi/pi-catalog/compat/fallback-credit";
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { canCacheTurnEndSideTurn } from "@oh-my-pi/pi-catalog/compat/side-turn-cache";
import { isFireworksFastModelId, toFireworksBaseModelId } from "@oh-my-pi/pi-catalog/fireworks-model-id";
import { productIdentityKeys } from "@oh-my-pi/pi-catalog/identity";
import { getModelPricingStatus, routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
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
	formatModelStringWithRouting,
	resolveConfiguredModelPatterns,
	resolveExplicitModelRole,
	resolveModelOverride,
} from "../config/model-resolver";
import { formatModelRoleAlias } from "../config/model-roles";
import { formatModelSelectorValue } from "../config/model-selector";
import type { Settings } from "../config/settings";
import type { ExtensionFormDialogResult, ExtensionUIContext } from "../extensibility/extensions";
import type { RetryErrorUpdate } from "../extensibility/shared-events";
import { cfgAskNotify } from "../modes/settings";
import { cfgSpeechEnabled } from "../tts/settings";
import { vocalizer } from "../tts/vocalizer";
import { cardQuestion, fieldQuestions } from "../tools/html-form/data";
import { isEvalStateContext } from "../eval/state";
import emptyStopRetryTemplate from "../prompts/system/empty-stop-retry.md" with { type: "text" };
import malformedFunctionCallRetryTemplate from "../prompts/system/malformed-function-call-retry.md" with { type: "text" };
import schemaEnforcementRetryTemplate from "../prompts/system/schema-enforcement-retry.md" with { type: "text" };
import modelFallbackNoticeTemplate from "../prompts/system/model-fallback-notice.md" with { type: "text" };
import preciseModeContinueTemplate from "../prompts/system/precise-mode-continue.md" with { type: "text" };
import rateLimitContinueTemplate from "../prompts/system/rate-limit-continue.md" with { type: "text" };
import streamStallContinueTemplate from "../prompts/system/stream-stall-continue.md" with { type: "text" };
import unexpectedStopRetryTemplate from "../prompts/system/unexpected-stop-retry.md" with { type: "text" };
import { AUTO_THINKING } from "../thinking/levels";
import { type ConfiguredThinkingLevel, previewLine } from "../utils/render-utils";
import type { AgentSessionEvent } from "./agent-session-events";
import { observedPromptCacheTier, resolvePromptCacheTier } from "./cache-warmer";
import type { ResetRecoveryResult } from "./codex-auto-reset";
import { ProviderSilence } from "./compaction/provider-silence";
import type {
	EphemeralTurnOptions,
	EphemeralTurnResult,
	InitialRetryFallbackState,
	UsageFallbackConfirmation,
	UsageFallbackConfirmer,
} from "./agent-session-types";
import {
	COMPOSER_PREDICTION_MAX_TOKENS,
	composerPredictionCapFits,
	parseComposerPrediction,
	renderComposerPredictionPrompt,
} from "./composer-prediction";
import { cfgCompactionEnabled } from "./context-settings";
import { COMPLETION_TEXT_MAX_CHARS, completionRecord } from "./model-usage-journal";
import {
	classifyPreciseStop,
	extractPreciseTurnFacts,
	PRECISE_MAX_CORRECTIONS,
	type PreciseStopVerdict,
} from "./precise-stop-classifier";
import {
	expandLeftOutTurns,
	indexBeforeExpansion,
	RETRY_REPLACED_TURN_ENTRY_TYPE,
	retryReplacedTurn,
	withFailedTurnInPlace,
	withoutFailedTurn,
} from "./left-out-turns";
import { escapeHarnessTags } from "./harness-tags";
import { CONTINUE_REMINDER_MESSAGE_TYPE, keepsFailedTurn } from "./session-context";
import {
	assistantTurnProducedOutput,
	createBranchSummaryMessage,
	type CustomMessage,
	isEmptyAssistantStop,
	isEmptyErrorTurn,
	isUserAuthoredMessage,
	MODEL_FALLBACK_NOTICE_TYPE,
	operatorTitleText,
} from "./messages";
import {
	calculateFullJitterRetryDelayMs,
	calculateRetryBackoffDelayMs,
	findRetryFallbackCandidates,
	formatRetryFallbackBaseSelector,
	formatRetryFallbackSelector,
	getRetryFallbackChains,
	getRetryFallbackRevertPolicy,
	parseRetryFallbackSelector,
	type RetryFallbackChains,
	type RetryFallbackResolutionContext,
	type RetryFallbackSelector,
	resolveRetryFallbackChainKey,
	retryFallbackAdmits,
	type ServingModel,
	type PreferredModel,
	validateRetryFallbackChains,
} from "./retry-fallback-chains";
import {
	describeFallbackCause,
	describeUsageFallback,
	earliestUsageReset,
	failedTurnFallbackCause,
	isUsageSpent,
	type RetryFallbackCause,
} from "./retry-fallback-reason";
import { demotedReasoningRefusals } from "./provider-refusal";
import { settleRequestCapture } from "./provider-request-capture";
import { CLASSIFIER_REFUSAL_SAME_MODEL_RETRIES } from "./refusal-retries";
import {
	type CappedRoute,
	FALLBACK_HOLD_ENDED_ENTRY_TYPE,
	knownCoolingCause,
	MODEL_COOLDOWN_ENTRY_TYPE,
	type ModelCooldownEntryData,
	type ModelRouter,
	noRouteStop,
	type RouteAnswer,
	type RouteCandidate,
	type RouteFailure,
	type RouteRequest,
} from "./model-router";
import {
	type CustomMessageEntry,
	EPHEMERAL_MODEL_CHANGE_ROLE,
	isRouterModelChange,
	type ModelFallbackCause,
	PREWALK_MODEL_CHANGE_ROLE,
	type SessionEntry,
	type SessionMessageEntry,
} from "./session-entries";
import type { SessionManager } from "./session-manager";
import { SHAKE_DELTA_TYPE } from "./shake-delta";
import { customMessageEntryMessage } from "./transcript/transcript-entry";
import { isUserQueuedMessage } from "./queued-messages";
import { sameMessageContent, sessionMessagePersistenceKey } from "./turn-persistence";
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
	cfgProvidersCacheRetention,
	cfgRetry,
	cfgRetryEnabled,
	cfgRetryFallbackNotice,
	cfgRetryFallbackReturn,
	cfgRetryFallbackReturnMaxTokens,
	cfgRetryGiveUpAfterMinutes,
	cfgRetryModelFallback,
	cfgRetryRateLimitFallbackMaxContextTokens,
	cfgRetryUsageAwareFallback,
	cfgRetryUsageReservePct,
	cfgRetryUsageReservePolicy,
} from "./settings";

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
const GENERIC_ABORT_MAX_RETRIES = 2;
const KEY_COMMAND_MAX_RETRIES = 3;
/** Retry attempts a statusless wire failure keeps on the same model before the fallback chain is consulted. */
const CONNECTION_FAILURE_CHAIN_HOLD_ATTEMPTS = 2;
/** Marker a provider's formatted failure event leaves on the persisted message, e.g. `(code=model_error)`. */
const PROVIDER_FAILURE_EVENT_CODE_RE = /\(code=[^)]+\)/;
const SIBLING_UNBLOCK_BUFFER_MS = 1_000;
const MODEL_FALLBACK_REASON_MAX_CHARS = 400;
/** Bounds best-effort usage-limit bookkeeping so a stalled report or sibling probe cannot hold the terminal agent_end event. */
const USAGE_LIMIT_BOOKKEEPING_TIMEOUT_MS = 3_000;
const NON_WHITESPACE_RE = /\S/;
const USAGE_PREFLIGHT_BLOCKED_PREFIX = "Usage preflight blocked:";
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

function hasNonWhitespace(value: string): boolean {
	return NON_WHITESPACE_RE.test(value);
}

/**
 * End of the conversation in `messages`, before trailing context-only messages:
 * eval runtime snapshots (appended at startup and on display-context rebuilds),
 * deliveries folded in without a turn — e.g. an `async-result` landing while a
 * user interrupt suppresses auto-resume — and rows kept out of context (`!!`
 * runs, excluded extension rows). They trail a failed turn without ending it.
 * A user-authored custom prompt that reaches the model is conversation.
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

/** Whether the conversation ends on the reminder that continues a kept failed turn. */
function endsOnContinueReminder(messages: readonly AgentMessage[]): boolean {
	return messages
		.slice(conversationEnd(messages))
		.some(message => message.role === "custom" && message.customType === CONTINUE_REMINDER_MESSAGE_TYPE);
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

/** Whether `model` is another Claude model of the provider that signed thinking in `reply`: it cannot read that thinking. */
function losesSignedThinking(reply: AssistantMessage, model: Model): boolean {
	return (
		model.api === "anthropic-messages" &&
		reply.api === "anthropic-messages" &&
		reply.provider === model.provider &&
		reply.model !== model.id &&
		reply.content.some(
			block =>
				(block.type === "thinking" && Boolean(block.thinkingSignature?.trim())) ||
				block.type === "redactedThinking",
		)
	);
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
 * Qualifies when the transcript ends in a tool batch whose anchor assistant
 * turn completed with runnable arguments (`toolUse`/`stop`) and whose every
 * result proves its call never ran (a synthetic `executed: false` result) —
 * optionally followed by an aborted boundary with no tool calls of its own (a
 * live Esc; a restored session has already dropped it). Stripping from the
 * returned index leaves that assistant as the transcript tail, which
 * `Agent.continue()` resumes by re-executing the calls. A failed result alone
 * is no such proof: the operation could have written before losing its reply,
 * and re-running it would repeat its side effects. Synthetic placeholder tails
 * never qualify either — their anchor is the aborted turn itself and its
 * arguments may be truncated, so those are re-generated via a fresh model call
 * instead. Nor does a batch the loop skipped rather than ran (a pending soft
 * tool requirement refused it): replaying it would run what the loop refused.
 * Nor does a tail carrying a delivery other than an eval snapshot: the strip
 * would erase it from history, while a fresh model call keeps it in context.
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
		if (!isRecord(details) || details.__synthetic !== true || details.executed !== false) return undefined;
	}
	return start;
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

/**
 * Where the rows of a run's end go: the entry id of the stored branch's last message once the run's own messages are
 * stored ({@link TurnRecovery.storedBranchEnd}), read as the end began, on the session's persistence tail
 * (`AgentSession`'s `agent_end`), or, for a prompt's recovery of an older failed turn, as that recovery begins. A row
 * the end stores after dropping its failed turn, a retry's reminder, is stored only while the branch still ended there:
 * a newer turn's input stored past it would read the row as its instruction.
 */
export type EndPlace = Promise<string | undefined>;

/**
 * Whether a stored row moves an end's place ({@link EndPlace}): a message a request carries, tool results aside. A row
 * kept out of context does not: a display-only custom message, or a `!!` shell or `$$` Python result (rows a fork's
 * flush can store while the run ends). The reopened session sends the same requests with it or without it.
 */
function movesEndPlace(entry: SessionEntry): boolean {
	if (entry.type === "custom_message") return entry.excludeFromContext !== true;
	return entry.type === "message" && entry.message.role !== "toolResult" && !isExcludedFromContext(entry.message);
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

/** What the return before a compaction takes off a prompt cache's lifetime: a tenth of it, at most five minutes. */
const FALLBACK_RETURN_CACHE_MARGIN_MS = 5 * 60 * 1000;

/**
 * The end of the reason the router gives when the hold of `retry.fallbackReturn: compaction` passes over the
 * requested model. The move the router then records is the hold's own, not a cause of it.
 */
const FALLBACK_HOLD_WAIT_REASON = " waits for the next compaction (retry.fallbackReturn: compaction)";

/**
 * The `scheduleAgentContinue` sources of a run that continues a failed or broken call: a retry, `/retry`, a stall,
 * an empty, unexpected or length stop, a malformed function call, and a context overflow resent after a shake, a
 * compaction or a context promotion. Such a run is routed as without the hold of `retry.fallbackReturn`, so the
 * setting does not change where a failed call is retried.
 */
export const FAILED_CALL_CONTINUE_SOURCES: ReadonlySet<string> = new Set([
	// TurnRecovery
	"automatic-retry",
	"manual-retry",
	"malformed-function-call-retry",
	"stream-stall-continue",
	"empty-stop-retry",
	"unexpected-stop-retry",
	// SessionMaintenance
	"incomplete-retry",
	"shake-retry",
	"compaction-retry",
	"experimental-context-rollover-retry",
	"context-promotion-overflow",
	"promoted-model-overflow",
	"context-promotion-incomplete",
]);

/** `source` of the warning that the store refused the `continued` mark of a failed turn a retry kept. */
export const KEPT_TURN_NOTICE_SOURCE = "kept-turn";

/** The text `turn` said, as text mode shows it (narration the provider returned as thinking included), on one line. */
function turnText(turn: AssistantMessage): string | undefined {
	const said = presentNarrationAsAnswer(turn)
		.content.flatMap(block => (block.type === "text" ? [block.text] : []))
		.join(" ")
		.replace(/\s+/g, " ")
		.trim();
	return said.length > 0 ? said : undefined;
}

/**
 * Anthropic's error type for an HTTP 429 rate limit, in its own body (`{"type":"rate_limit_error",...}`), escaped in a
 * gateway's wrapper, or in the short form `429 rate_limit_error: ...`.
 */
const ANTHROPIC_RATE_LIMIT_TYPE = /\brate_limit_error\b/;
/** A spend limit, credits or a plan: the allowances a 429 names when it is spent rather than rate-limited. */
const SPENT_ALLOWANCE = /\bspend(?:ing)?[\s_-]?(?:limit|cap)|\bcredit|\b(?:plan|subscription|membership)s?\b/i;

/**
 * Whether the error text of a failed reply is a rate limit or an overload, the failures after which
 * `retry.fallbackReturn: compaction` holds a session on its fallback: an HTTP 429, 529 or 503, or a text the
 * rate-limit parser reads as a rate, concurrency or capacity limit. Anthropic's `rate_limit_error` (with no other
 * status) holds unless it names a spend limit, credits or a plan: its message "would exceed your account's rate limit"
 * is a rate limit, though the parser reads it as a spent quota. Any other quota the parser reads as exhausted (a plan's
 * usage limit, the usage check before a turn) holds nothing, whatever its status, nor does any other status (401,
 * 404, 400, 500).
 */
function holdsFallbackText(text: string): boolean {
	const status = /^\s*(\d{3})\b/.exec(text)?.[1];
	if ((status === undefined || status === "429") && ANTHROPIC_RATE_LIMIT_TYPE.test(text)) {
		return !SPENT_ALLOWANCE.test(text);
	}
	const reason = parseRateLimitReason(text);
	if (reason === "QUOTA_EXHAUSTED") return false;
	if (status !== undefined) return status === "429" || status === "529" || status === "503";
	return reason === "RATE_LIMIT_EXCEEDED" || reason === "CONCURRENT_LIMIT" || reason === "MODEL_CAPACITY_EXHAUSTED";
}

/** The kinds a cooldown of a rate limit or an overload records ({@link ModelRouter}), read when no reply text is at hand. */
const HOLDING_COOLDOWN_KINDS: ReadonlySet<string> = new Set(["rate limit", "too many requests at once", "overloaded"]);

/**
 * Whether a cooldown of the requested model holds the session on its fallback. `cause` is the kind the cooldown's
 * transcript entry records; `failure` is the whole error text of the requested model's newest failed reply there, which
 * decides when present ({@link holdsFallbackText}): the kind of a 429 that carries the usage-limit flag is a usage
 * limit, whatever its text. A refusal and an extension's report hold nothing. Without a reply, the kind decides: a
 * rate limit, a concurrency limit or an overload holds. A transcript of an older build records the provider's text as
 * `<cause>: <text>`, cut after 157 characters; a reply's whole text that the cut text starts decides then.
 */
function holdsFallback(cause: string, failure: string | undefined): boolean {
	const kind = knownCoolingCause(cause);
	if (kind === undefined) {
		const recorded = /^(?:error|usage): ([\s\S]*)$/.exec(cause)?.[1];
		if (recorded === undefined) return false;
		const cut = /^([\s\S]*)\.\.\.$/.exec(recorded)?.[1];
		const whole = failure?.trim();
		return holdsFallbackText(
			cut !== undefined && whole !== undefined && whole.length > cut.length && whole.startsWith(cut)
				? whole
				: recorded,
		);
	}
	if (kind === "content refused" || kind === "reported by an extension") return false;
	if (failure !== undefined) return holdsFallbackText(failure);
	return HOLDING_COOLDOWN_KINDS.has(kind);
}

/** How {@link TurnRecovery.routeRequest} asks for a run. */
export interface RouteRequestOptions {
	/** `false` asks without the hold of `retry.fallbackReturn`. */
	hold?: boolean;
	/**
	 * The run's input no entry records yet, which the hold's early return counts. `"unknown"` before the run has it all:
	 * the early return then waits for the run's own choice, so a prompt too large for it does not move the session twice.
	 */
	pending?: readonly AgentMessage[] | "unknown";
	/** The usage test to put in place of the one of a route choice. */
	admitsUsage?: RouteRequest<RouteCandidate>["admits"];
}

/**
 * The usage check's refusal under the `fail-closed` reserve policy: no route may take the turn, as `stop` (`no_route`,
 * naming the requested model) says. Before a caller's turn the session ends that turn's run with the stop; elsewhere
 * the refusal is the error of the call it stopped.
 */
export class UsageRefusalError extends Error {
	constructor(readonly stop: AgentRouteStop) {
		super(stop.reason);
	}
}

/**
 * A usage refusal that ended a caller's turn as its run: the run started, recorded the turn's input, and ended with
 * `stop`. A send that rejects with it was stored; a plain {@link UsageRefusalError} stored nothing for certain.
 */
export class UsageRefusedRunError extends UsageRefusalError {}

/** Capabilities borrowed from the owning AgentSession. */
export interface TurnRecoveryHost {
	/** `text` of a provider with the session's secrets masked, as its replies have them. */
	maskSecrets(text: string): string;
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
	/** The tokens of the context the next request sends, `excludedMessage` left out as by {@link contextFitsModel}. */
	contextTokens(excludedMessage?: AssistantMessage): number;
	/** Queues a hidden message for the next request the session makes anyway; it starts no turn. */
	queueHiddenNextTurnMessage?(message: Pick<CustomMessage, "customType" | "content" | "details">): void;
	textOutput(): TextOutputSink;
	/** The effort the serving route runs at. */
	thinkingLevel(): ThinkingLevel | undefined;
	/** The requested model's thinking level (the resolved level when `auto`). */
	requestedThinkingLevel(): ThinkingLevel | undefined;
	configuredThinkingLevel(): ConfiguredThinkingLevel | undefined;
	/** Hard per-session effort ceiling on `model`; fallback recovery must never raise thinking above it. */
	thinkingLevelCeiling(model: Model): Effort | undefined;
	/** The session never switches to a retry fallback model (a per-call `model` subagent). */
	modelFallbackDisabled?(): boolean;
	/** The session's dispatch policy: throws for a model no request of the session may go to. */
	assertDispatchModel?(model: Model): void;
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
	scheduleAgentContinue(
		options: AgentContinueOptions & {
			source: string;
			delayMs?: number;
			generation?: number;
			shouldContinue?: () => boolean;
			/** Called with why the scheduled continuation was dropped without running (`AgentSession`'s skip reasons). */
			onSkip?: (reason?: string) => void;
			onError?: (error: unknown) => void;
			/** Called when the continued run ended, with or without a reply. */
			onEnd?: () => void;
		},
	): void;
	waitForSessionMessagePersistence(message: AssistantMessage): Promise<void>;
	appendSessionMessage(message: AssistantMessage): void;
	/** Stores a message appended to the agent's context without a `message_end`, in emission order. */
	persistAppendedMessage(message: CustomMessage): void;
	/** Resolves once every message that ended so far is stored, or its write failed. */
	messagesStored(): Promise<void>;
	/** Keeps a failure whose turn left the context as the run's outcome for its readers, until the next run starts. */
	retainTerminalFailure(message: AssistantMessage): void;
	/**
	 * Whether `message` is the reply the session's latest run ended on: no run has started since that run's `agent_end`,
	 * and no other `agent_end` has arrived since. A newer run of the same prompt (an extension's `triggerTurn`, an IRC
	 * wake, a queued drain) can start while a retry backs off, and its answer is then the run's reply. A run that ends
	 * before it starts (its input commit throws) publishes no `agent_start`, but its `agent_end` still arrives.
	 */
	endedLatestRun(message: AssistantMessage): boolean;
	persistedAssistantEntryId(message: AssistantMessage): string | undefined;
	sessionMessageAlreadyPersisted(message: AssistantMessage): boolean;
	/** A forced head-fold event (account failover): held head changes fold at the next request. */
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
	/** The fallback startup chose for the requested model. */
	initialRetryFallback?: InitialRetryFallbackState;
	/** Skip construction-time fallback-chain validation; the owner runs {@link TurnRecovery.validateRetryFallbackChains}. */
	deferFallbackChainValidation?: boolean;
	/**
	 * The one chain key the session's own model walks: no model-selector, wildcard, other role or `default` chain
	 * applies to it. A hinted role (the advisor's) still resolves its own chain.
	 */
	exclusiveRetryFallbackRole?: string;
	/**
	 * Override for the unexpected-stop judge verdict budget (default 15s).
	 * Test seam so the slow-verdict boundary runs in milliseconds instead of
	 * seconds; production never sets it.
	 */
	unexpectedStopJudgeTimeoutMs?: number;
}

type PendingRetryError = {
	entryId: string;
	persistenceKey: string;
	recovery: AssistantRetryRecoveryKind;
	attempt: number;
	note: string;
};

/** An assistant turn taken off the branch: its entry, the results of its tool calls, and the other rows after it. */
interface DroppedTurn {
	readonly entryId: string;
	readonly results: readonly SessionMessageEntry[];
	readonly kept: readonly SessionEntry[];
}

/** How a retry saga's pending error entries are annotated when it closes. */
type RetryErrorCompletion = { status: "recovered"; supersedingMessage: AssistantMessage } | { status: "superseded" };

/**
 * An assistant reply's end as {@link TurnRecovery.noteReplyEnded} took it, as its `message_end` arrived and before
 * anything the session awaits for that event: what its settle ({@link TurnRecovery.onAssistantSettledSuccessfully})
 * reads, however late that settle runs.
 */
export interface ReplyEnd {
	/** The reply's place in the order replies ended. */
	readonly order: number;
}

/** The `auto_retry_end` a closing retry saga publishes; its `retryErrors` come from the close itself. */
type RetrySagaEnd = Omit<Extract<AgentSessionEvent, { type: "auto_retry_end" }>, "type" | "retryErrors">;

/** How {@link TurnRecovery.handleRetryableError} may recover a failed turn. */
type RetryPolicyOptions = {
	allowModelFallback?: boolean;
	fireworksFastFallback?: boolean;
	hardErrorFallback?: boolean;
	preserveFailedTurn?: boolean;
	/**
	 * A rate limit cut the reply after its text rendered ({@link TurnRecovery.isCommittedTextRateLimit}): the turn
	 * stays, and once the wait is over, or on the next model, the answer goes on from where it stopped.
	 */
	continueCommittedText?: boolean;
};

/** Whether `message` holds visible text and nothing a continuation could repeat: no tool call, image or server tool. */
function isTextOnlyTurn(message: AssistantMessage): boolean {
	let hasText = false;
	for (const block of message.content) {
		if (block.type === "toolCall" || block.type === "image" || block.type === "anthropicServerTool") return false;
		if (block.type === "text" && hasNonWhitespace(block.text)) hasText = true;
	}
	return hasText;
}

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

/** The fallback a session serves on: the chain key that names it, whether it answered, whether its move is recorded. */
interface RoutedFallback {
	role: string;
	/**
	 * Set once a turn on the fallback settles. Until then the switch is only a routing decision: nothing has been
	 * produced by the new model, so no observer may report the run as having used it.
	 */
	served: boolean;
	/** Whether the transcript recorded the move to it: the return then records itself too. */
	recorded: boolean;
}

/** The chain key of a Fireworks Fast model's Standard model, which no configured chain names. */
const FIREWORKS_FAST_ROLE = "fireworks-fast";

/** The reason shown for a Fast-to-Standard move: a turn the loop ended says why, and that the tier still changes. */
function describeFastDegrade(cause: RetryFallbackCause): string {
	return cause.trigger === "agent-loop"
		? `${describeFallbackCause(cause)?.replace(/\.?$/, ".")} Retrying on the Standard tier.`
		: "Request rejected by the Fast tier. Retrying on the Standard tier.";
}

/** A route the session is about to serve on: what it leaves (`fromSelector` with its effort) and why. */
export interface RouteMove {
	from: Model | undefined;
	fromSelector: string;
	candidate: RouteCandidate;
	requested: Model | undefined;
	/** Why the router passed over the first candidate before the one that serves. */
	passedOver?: string;
	capped?: readonly CappedRoute[];
}

/**
 * What the one record site chose after a failure that walks (`#routeAfterFailure`): go on in a new run
 * on a route that can serve now (`switch`) or once one stops cooling (`await`), retry the failed model
 * (`same`), end the turn on the error (`end`), or stop for an abort (`cancelled`).
 */
type RouteAfterFailure = "switch" | "await" | "same" | "end" | "cancelled";

/**
 * The cause a route change records when no request of the session failed: the router passed over the routes
 * before (`passedOver`, the router's reason): a provider without a credential, a spent usage or one at its reserve,
 * a model with no effort at or under the session's effort cap, or a cooling route.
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
 * A host check {@link TurnRecovery.routeCandidates}'s chain walk made, with its answer: a configured-auth check
 * (`hasConfiguredAuth`, which counts credential aliases the available-model array does not) or a dispatch-policy
 * check (`assertDispatchModel`, a session function that may read state of its own).
 */
type RouteWalkCheck = readonly ["auth" | "dispatch", Model, boolean];

/** One kept chain walk of {@link TurnRecovery.routeCandidates}: its candidates after the requested model. */
interface RouteWalk {
	/** Every other input the walk read, by value ({@link TurnRecovery}'s `#routeWalkKey`). */
	key: string;
	rest: readonly RouteCandidate[];
	checks: readonly RouteWalkCheck[];
	/** {@link TurnRecovery.routeReaders}' list for this walk; its first model is the requested model object. */
	readers?: readonly Model[];
}

/** Owns terminal-stop recovery, automatic retries, and fallback routing. */
export class TurnRecovery {
	readonly #host: TurnRecoveryHost;
	readonly #unexpectedStopJudgeTimeoutMs: number;
	#retryAbortController: AbortController | undefined;
	#retryAttempt = 0;
	/** How long the turn's requests have gone without an answer; undefined without `retry.giveUpAfterMinutes`. */
	#silence: ProviderSilence | undefined;
	/**
	 * How many assistant replies the session saw end ({@link noteReplyEnded}), and how many had ended when the
	 * retry saga's latest attempt began. A reply's settle work ({@link onAssistantSettledSuccessfully}) runs after
	 * its `message_end` notifications and its write, which the agent loop does not wait for, so a reply that asked
	 * for a tool can settle after the run ran the tool, met a failure and began an attempt. Only a reply that ended
	 * after that attempt began answers it.
	 */
	#repliesEnded = 0;
	#repliesEndedAtAttempt = 0;
	/**
	 * `abortRetry()` reached an open saga outside a wait (before its backoff, with its
	 * continuation queued, or with the retried request in flight): no further attempt
	 * may start. Reset when the next saga starts.
	 */
	#retryCancelRequested = false;
	/** Whether that cancel stops the turn (a person's stop), rather than cut it off with its session. */
	#retryCancelStopsTurn = false;
	/** The failed attempt that the open saga retries. */
	#retriedFailure: AssistantMessage | undefined;
	/** Failed attempts whose wait for a retry a person stopped. */
	readonly #stoppedAttempts = new WeakSet<AssistantMessage>();
	/** The copy the session holds of a loop's last reply, by the loop's own object. */
	readonly #heldReplies = new WeakMap<AssistantMessage, AssistantMessage>();
	/**
	 * The loop's own object of such a reply, which `agent_end` carries, by the session's copy. The copy stays as the
	 * transcript's entry after a compaction moved its body to the store, so it must not hold the loop's whole object.
	 */
	readonly #loopReplies = new WeakMap<AssistantMessage, WeakRef<AssistantMessage>>();
	/** Identifies the latest scheduled retry continuation; a newer one or a new saga invalidates it. */
	#retryContinuation = 0;
	#closingRetry: { settled: Promise<void>; releaseExtensionWait: () => void } | undefined;
	/**
	 * Fallbacks the current retry saga passed over because their window cannot hold the context
	 * ({@link routeRequest}), since its latest failure.
	 */
	#contextFitRejections: string[] = [];
	#genericAbortStreak = 0;
	#keyCommandFailureStreak = 0;
	/**
	 * Selectors a classifier refusal has already moved off in the current retry saga; see the walk
	 * bound below. Cleared when the saga ends: in `resolveRetry()`, which every end of a saga goes through (an
	 * answer, the exhausted budget, a cancelled wait, an abort), and which an end that awaits calls as it takes the
	 * saga (`#takeRetrySaga()`), so no turn inherits another turn's walk and no ending saga clears a newer one's.
	 */
	readonly #refusalWalkTried = new Set<string>();
	/**
	 * The walk after OpenAI refused the turn's content with `cyber_policy`. It lasts while a fallback stands in for the
	 * model that refused, at most until the next prompt or model choice; else it is replaced when the saga ends.
	 */
	#cyberPolicyWalk = new RefusalWalk();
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
	/** Unchanged resends each model got after its refusals in the current retry saga. Cleared when a saga starts. */
	readonly #refusalRetries = new Map<string, number>();
	/**
	 * Routes the saga's walk left or held back ({@link #routeAfterFailure}): each route it walked away from, the
	 * requested model included, and each route it held for a signer retry or a refusal credit. Every run of the saga
	 * passes over them, so chains that name each other (`A -> B -> A`) end even when a cooldown expires between hops.
	 * Cleared in `resolveRetry()`, and by a long usage limit ({@link #walkStartedOver}).
	 */
	readonly #heldRoutes = new Set<string>();
	/**
	 * Routes the saga's last choice found without a key, so a rate limit has no way to them ({@link hasRateLimitFallback}).
	 * Cleared in `resolveRetry()`.
	 */
	readonly #keylessRoutes = new Set<string>();
	/**
	 * Whether a long usage limit started the saga's walk over: as the last resort, it may then go back to the models
	 * the saga left and to the requested model. Their cooldowns keep that walk finite. Cleared in `resolveRetry()`.
	 */
	#walkStartedOver = false;
	/**
	 * The provider whose quota a long usage limit spent, until the session returns to its requested model: its other
	 * priced models are passed over, and the chain wraps around to the entries before the model.
	 */
	#spentQuotaProvider: string | undefined;
	/** Per-model account walk allowance, snapshotted once and cleared when the retry saga ends. */
	readonly #accountPolicyRotationsRemaining = new Map<string, number>();
	/**
	 * Stored accounts that failed with a usage limit in the current retry saga. A claimed account switch counts only
	 * when the failure came from an account not in this set. Cleared when the saga ends (`resolveRetry()`), when it
	 * moves to another model, and when a new prompt starts. An account whose quota a saved reset restored is removed.
	 */
	readonly #usageLimitFailedCredentialIds = new Set<number>();
	#requestBodyReadTimeoutRecoveryPromptSequence: number | undefined;
	#retryPromise: Promise<void> | undefined;
	#retryResolve: (() => void) | undefined;
	/** Set while the session serves on a route other than its requested model ({@link takeRoute}). */
	#routedFallback: RoutedFallback | undefined;
	/**
	 * The fallback the run in flight serves on, kept when the requested model changes during that run
	 * ({@link onRequestedModelChanged}): the run keeps the route its hook chose, so each turn it serves is that
	 * fallback's, while the session's routing state already follows the new requested model. Anchored like
	 * {@link #lastServed}.
	 */
	#runFallback: { routed: RoutedFallback; sessionId: string } | undefined;
	/**
	 * Why the session moved off the model its context names, kept until a turn is served on another model
	 * (`retry.fallbackNotice`). Anchored like {@link #lastServed}: a move in another transcript says nothing here.
	 */
	#servingChange:
		| { fromSelector: string; fromIdentity: string; reason: string | undefined; sessionId: string }
		| undefined;
	/** Identity the context last named as serving it, anchored to that transcript like {@link #lastServed}. */
	#contextServing: { identity: string; sessionId: string } | undefined;
	readonly #exclusiveRetryFallbackRole: string | undefined;
	/** Whether the requested model changed while a run was in flight, until the next run's route. */
	#requestedChangedDuringRun = false;
	/** When the requested model last changed (epoch ms). */
	#requestedChangedAt: number | undefined;
	/** Why the session last left a route: the record site's failure or the usage check, for the move's record and event. */
	#lastFailureCause: RetryFallbackCause | undefined;
	/**
	 * The model whose low or spent usage a fallback stands in for. Quota can return before its reported reset (a
	 * redeemed reset, a new account) or stay spent after it (another window), so only a healthy reading ends it
	 * ({@link routeRequest}); `recovered` says one did, until the return tells the user.
	 */
	#usageLeft: { route: string; resetsAt: number | undefined; recovered: boolean } | undefined;
	/** The fallback the last usage check chose and no run has started on ({@link usageFallback}). */
	#usageFallback: RouteCandidate | undefined;
	/** The chain key of a startup fallback whose own model the catalog does not hold: the requested model walks it. */
	#pinnedRole: string | undefined;
	/**
	 * The chain walks of {@link routeCandidates} and {@link routeReaders}, per requested route and selector. The
	 * rate-limit check before each model call, the router's requests, compaction's held-fallback check
	 * ({@link heldFallback}), compaction's route readers and the continue hook each ask for the candidates, often
	 * several times per turn event, and each walk resolves every chain entry against the catalog. A walk is valid
	 * while its inputs keep their values ({@link #routeWalkKey}) and the registry keeps its available revision, on
	 * which the walks hang, held weakly ({@link #keptRouteWalk}).
	 */
	#routeWalks = new WeakMap<object, Map<string, RouteWalk>>();
	#activeFallbackCreditRedemption?: {
		targetSelector: string;
		handle: AnthropicFallbackCreditHandle;
	};
	#usageReserveApproval: { model: string; sessionId: string } | undefined;
	#pendingRetryErrors: PendingRetryError[] = [];
	#usageLimitOutcomes = new WeakMap<AssistantMessage, Promise<UsageLimitOutcome>>();
	/** Latest known unblock time (epoch ms) of a usage-limit failure, by provider; never a heuristic guess. */
	#usageLimitResetAt = new Map<string, number>();
	#emptyStopRetryCount = 0;
	#unexpectedStopRetryCount = 0;
	#preciseCorrectionCount = 0;
	#lastPrecisePrediction: string | undefined;
	#yieldAskCount = 0;
	#yieldAskAbortController: AbortController | undefined;
	#malformedFunctionCallRetryCount = 0;
	#streamStallContinueCount = 0;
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
	 * Identity of the model an explicit pick made the requested one, until a turn on
	 * a route chosen for it settles; anchored like {@link #lastServed}. It never moves attribution:
	 * {@link servingModel} adds it as `picked` while the session still asks for it.
	 */
	#picked: { identity: string; sessionId: string } | undefined;
	/** Memoized {@link servingModel} answer carrying {@link #picked}. */
	#pickedCache:
		| { base: ServingModel; model: Model; level: ThinkingLevel | undefined; value: ServingModel }
		| undefined;
	/**
	 * Session whose current model was reached by fallback routing rather than being
	 * the requested model, or `undefined` when it was not. Anchored like {@link #lastServed}:
	 * switching transcripts in place must not describe a fresh session's model
	 * with how the previous one was routed.
	 */
	#fallbackRoutedFor: string | undefined;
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
		if (options.initialRetryFallback) {
			const { role, originalSelector, usageResetAt } = options.initialRetryFallback;
			this.#routedFallback = { role, served: false, recorded: true };
			const original = parseRetryFallbackSelector(originalSelector, host.modelRegistry);
			if (!original || !host.modelRegistry.find(original.provider, original.id)) this.#pinnedRole = role;
			if (original && usageResetAt !== undefined) {
				this.#usageLeft = {
					route: formatRetryFallbackBaseSelector(original),
					resetsAt: usageResetAt ?? undefined,
					recovered: false,
				};
			}
			this.#markFallbackRouted();
		}
		if (!options.deferFallbackChainValidation) this.validateRetryFallbackChains();
	}

	/** Current automatic retry attempt. */
	get attempt(): number {
		return this.#retryAttempt;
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
		const level = this.#host.thinkingLevel();
		const routed = this.#fallbackRouted || this.#currentRunFallback() !== undefined;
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

	/** The fallback a run that outlived a change of the requested model still serves on. */
	#currentRunFallback(): RoutedFallback | undefined {
		const kept = this.#runFallback;
		return kept?.sessionId === this.#host.sessionManager.getSessionId() ? kept.routed : undefined;
	}

	/**
	 * An explicit selection (model selector, `/switch`, `agent://<id>/model`) landed as the
	 * requested model. Until a route chosen for it answers, {@link servingModel} still names the
	 * model that served and carries the pick as `picked`.
	 */
	notePickedModel(): void {
		const model = this.#host.requestedModel();
		this.#picked = model && {
			identity: formatModelStringWithRouting(model),
			sessionId: this.#host.sessionManager.getSessionId(),
		};
		this.#pickedCache = undefined;
	}

	/**
	 * `base` with the pending pick, while the session still asks for the picked model and it is
	 * not the one that served. An automatic switch since the pick moved the session
	 * off it, so nothing picked is pending then.
	 */
	#withPick(base: ServingModel): ServingModel {
		const picked = this.#picked;
		if (!picked || picked.sessionId !== this.#host.sessionManager.getSessionId()) return base;
		const model = this.#host.requestedModel();
		if (!model) return base;
		// Polled per streaming event and per render: format only when an input changed.
		const level = this.#host.requestedThinkingLevel();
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
		// A cloned transcript names what its source named.
		if (this.#servingChange?.sessionId === previousSessionId) {
			this.#servingChange = { ...this.#servingChange, sessionId };
		}
		if (this.#contextServing?.sessionId === previousSessionId) {
			this.#contextServing = { ...this.#contextServing, sessionId };
		}
		if (this.#demotedReasoningOmittedFor === previousSessionId) {
			this.#demotedReasoningOmittedFor = sessionId;
		}
	}

	/** Resets per-prompt recovery counters and terminal-stop acceptance. */
	resetForNewPrompt(): void {
		this.#emptyStopRetryCount = 0;
		this.#unexpectedStopRetryCount = 0;
		this.#preciseCorrectionCount = 0;
		this.#lastPrecisePrediction = undefined;
		this.#yieldAskCount = 0;
		this.#malformedFunctionCallRetryCount = 0;
		this.#streamStallContinueCount = 0;
		this.#acceptTerminalEmptyStopForPrompt = false;
		this.#activeFallbackCreditRedemption = undefined;
		this.#usageLimitFailedCredentialIds.clear();
		this.#cyberPolicyWalk = new RefusalWalk();
		// The run that a session change cut off left its count: no loop end was routed for it.
		this.#silence = undefined;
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
	 * Takes the end of an assistant reply ({@link ReplyEnd}) for {@link onAssistantSettledSuccessfully}: its place
	 * in the order replies ended. The session calls this as the reply's `message_end` arrives, before anything it
	 * awaits for that event, so a retry attempt that begins meanwhile does not change it.
	 */
	noteReplyEnded(): ReplyEnd {
		return { order: ++this.#repliesEnded };
	}

	/**
	 * Records which model produced this turn, re-arms the one-shot Responses
	 * request-body-timeout recovery, marks an active fallback as having served,
	 * then closes a successful retry saga and annotates recovered persisted
	 * errors. `ended` is the reply's end as {@link noteReplyEnded} took it.
	 */
	async onAssistantSettledSuccessfully(message: AssistantMessage, ended: ReplyEnd): Promise<void> {
		if (!assistantTurnProducedOutput(message)) {
			return;
		}
		// A turn that produced output is forward progress: later history growth is
		// new, so the next exact full-replay body-read timeout gets its own single
		// shake-and-retry. Back-to-back timeouts never reach this point, so the
		// one-shot bound on an unchanged-request loop is unaffected.
		this.#requestBodyReadTimeoutRecoveryPromptSequence = undefined;
		const model = this.#host.model();
		// A run that kept its fallback past a change of the requested model served this turn on that fallback.
		const runFallback = this.#currentRunFallback();
		if (model) {
			const level = this.#host.thinkingLevel();
			this.#lastServed = {
				attribution: {
					selector: formatRetryFallbackSelector(model, level),
					modelIdentity: formatModelStringWithRouting(model),
					thinkingLevel: level,
					isFallback: this.#fallbackRouted || runFallback !== undefined,
					contextWindow: model.contextWindow,
				},
				sessionId: this.#host.sessionManager.getSessionId(),
			};
			// The pick answered, or a later swap served instead: attribution is current again. A run that was in flight
			// when the pick was made still answers on its own route, so the pick stays pending.
			if (!this.#requestedChangedDuringRun) this.#picked = undefined;
			this.#pickedCache = undefined;
			this.#announceServingChange(this.#lastServed.attribution);
		}
		// Independent of the retry saga below: a usage-aware fallback is applied
		// before a request without ever incrementing `#retryAttempt`, and it still
		// owns every turn it serves. Gating this on the saga left such a fallback
		// permanently unproven, hiding it from observers for the whole session.
		const routedFallback = runFallback ?? this.#routedFallback;
		if (routedFallback && !routedFallback.served && model) {
			routedFallback.served = true;
			await this.#host.emitSessionEvent({
				type: "retry_fallback_succeeded",
				model:
					this.#lastServed?.attribution.selector ?? formatRetryFallbackSelector(model, this.#host.thinkingLevel()),
				role: routedFallback.role,
			});
		}
		if (this.#retryAttempt === 0) {
			return;
		}
		// A reply that ended before the saga's latest attempt began is not that attempt's answer: its notifications
		// or its write held its settle while the run went on to the failure the attempt retries. Closing the saga here
		// would leave the attempt's scheduled retry no saga to run for: it would be skipped, and the prompt would end
		// with no retry sent. The saga stays open for the attempt's own answer.
		if (ended.order <= this.#repliesEndedAtAttempt) {
			return;
		}
		await this.#closeRetrySaga(
			{ success: true, attempt: this.#retryAttempt },
			{ retryErrors: { status: "recovered", supersedingMessage: message } },
		);
	}

	/** Sends one main-loop request, under the turn's limit without an answer when `retry.giveUpAfterMinutes` sets one. */
	sendTurnRequest(
		options: SimpleStreamOptions,
		send: (options: SimpleStreamOptions) => AssistantMessageEventStream | Promise<AssistantMessageEventStream>,
	): AssistantMessageEventStream | Promise<AssistantMessageEventStream> {
		const minutes = cfgRetryGiveUpAfterMinutes.get(this.#host.settings);
		if (minutes <= 0) {
			this.#silence = undefined;
			return send(options);
		}
		this.#silence ??= new ProviderSilence(this.#host.settings);
		return this.#silence.stream(options, minutes * 60_000, send);
	}

	/** Ends the count of {@link sendTurnRequest} with its turn. */
	endSilenceCount(): void {
		this.#silence = undefined;
	}

	/**
	 * Gives up the turn of the failed `message` once its time without an answer has passed: the failure says so, and an
	 * open retry saga ends with it. What goes on after it all the same, such as a stop hook, gets the whole time again.
	 * @returns false while the time has not passed
	 */
	async giveUpUnanswered(message: AssistantMessage): Promise<boolean> {
		const silence = this.#silence;
		if (!silence?.endedBy || message.stopReason !== "error") return false;
		this.#silence = undefined;
		const cause = silence.lastFailure ? ` Last error: ${this.#host.maskSecrets(silence.lastFailure)}` : "";
		const failureText = `${silence.endedBy.message}, so the turn ended (retry.giveUpAfterMinutes).${cause}`;
		if (this.#retryAttempt === 0) {
			await this.#rewordFailure(message, failureText);
		} else {
			await this.#closeRetrySaga(
				{ success: false, attempt: this.#retryAttempt, finalError: failureText },
				{ terminalTurn: message, failureText, retryErrors: { status: "superseded" } },
			);
		}
		// An RPC client reads the turn's outcome from the loop's own reply.
		const loopReply = this.#loopReplies.get(message)?.deref();
		if (loopReply) loopReply.errorMessage = failureText;
		return true;
	}

	/** Closes a failed retry saga when no compaction continuation took ownership. */
	async onErrorSettledWithoutRetry(message: AssistantMessage, compaction: RecoveryCompactionResult): Promise<void> {
		this.endHoldOnSettledFailure(message, compaction);
		if (message.stopReason !== "error" || this.#retryAttempt === 0 || compaction.continuationScheduled) return;
		const attempt = this.#retryAttempt;
		const saga = this.#takeRetrySaga();
		try {
			await this.#host.emitSessionEvent({
				type: "auto_retry_end",
				success: false,
				attempt,
				finalError: message.errorMessage,
			});
		} finally {
			saga.release();
		}
	}

	/** Whether `message` is a failed attempt that a stop ended during its wait for a retry: its turn is aborted, not failed. */
	isStoppedAttempt(message: AssistantMessage): boolean {
		return this.#stoppedAttempts.has(this.#heldReplies.get(message) ?? message);
	}

	/** Records that `loopReply`, the object a loop ends with, and `held`, the copy recovery works on, are one reply. */
	noteLoopReply(held: AssistantMessage, loopReply: AssistantMessage): void {
		this.#heldReplies.set(loopReply, held);
		this.#loopReplies.set(held, new WeakRef(loopReply));
	}

	/**
	 * Ends the hold of a failed turn that no retry or compaction continuation took over ({@link #endHoldOnFailure}):
	 * the error tail's check, also made by a path that returns before that tail (an active goal's blocked compaction).
	 */
	endHoldOnSettledFailure(message: AssistantMessage, compaction: RecoveryCompactionResult): void {
		if (message.stopReason === "error" && !compaction.continuationScheduled) this.#endHoldOnFailure(message);
	}

	/**
	 * Ends the hold of `retry.fallbackReturn: compaction` when the fallback ended a turn with an error nothing retries
	 * (a 400, 401 or 404 of a model without a chain of its own, a context overflow no compaction cleared): each later
	 * turn, and the handoff that would end the hold, would fail the same way. A rate limit, an overload, a lost
	 * connection, a refusal and an abort keep it.
	 */
	#endHoldOnFailure(message: AssistantMessage): void {
		if (cfgRetryFallbackReturn.get(this.#host.settings) !== "compaction") return;
		const requested = this.#host.requestedModel();
		const serving = this.#host.model();
		if (!requested || !serving) return;
		if (formatModelStringWithRouting(serving) === formatModelStringWithRouting(requested)) return;
		if (this.#isUsagePreflightBlocked(message)) return;
		if (this.isClassifierRefusal(message)) return;
		const id = this.#classifyRetryMessage(message);
		if (
			AIError.retriable(id) ||
			AIError.is(id, AIError.Flag.Abort) ||
			AIError.is(id, AIError.Flag.UserInterrupt) ||
			AIError.is(id, AIError.Flag.AccountPolicy) ||
			holdsFallbackText(message.errorMessage ?? "")
		) {
			return;
		}
		this.#host.sessionManager.appendCustomEntry(FALLBACK_HOLD_ENDED_ENTRY_TYPE);
	}

	/** Persists an otherwise skipped terminal empty error turn. */
	persistTerminalEmptyErrorTurn(message: AssistantMessage): Promise<void> {
		return this.#persistTerminalEmptyErrorTurn(message);
	}

	/**
	 * Handles empty terminal assistant turns and schedules bounded recovery. `place` is the end's own ({@link EndPlace}):
	 * the retry's reminder is stored there, past the dropped turn, or not at all.
	 */
	handleEmptyAssistantStop(message: AssistantMessage, place?: EndPlace): Promise<"continue" | "terminal" | undefined> {
		return this.#handleEmptyAssistantStop(message, place);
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
	 * output, append a hidden corrective reminder, and resume
	 * ({@link #continueFrom}). An Anthropic schema enforcement failure after
	 * committed text takes the same path. Bounded per prompt; past the cap the
	 * error surfaces as before.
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
		this.#continueFrom(
			prompt.render(schemaEnforcementFailure ? schemaEnforcementRetryTemplate : malformedFunctionCallRetryTemplate, {
				retryCount: this.#malformedFunctionCallRetryCount,
				maxRetries: MALFORMED_FUNCTION_CALL_MAX_RETRIES,
			}),
		);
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
	 * to pick up where the text stopped, and continue ({@link #continueFrom}).
	 * Honors `retry.enabled`; bounded per prompt, past the cap the error surfaces
	 * as before.
	 * A socket close counts here but not for tool turns: without tool calls there
	 * is no executed side effect whose resumption policy it could change. So does a
	 * Codex native-lane steer rejection: the server dropped the response over our
	 * own `response.steer`, and the rejected steer drains as ordinary input next.
	 */
	handleCommittedTextStreamStall(message: AssistantMessage): boolean {
		const id = this.#classifyRetryMessage(message);
		const socketClosed =
			message.stopReason === "error" &&
			AIError.retriable(id) &&
			!this.#host.streamingEditAbortTriggered() &&
			isUnexpectedSocketCloseMessage(message.errorMessage ?? "");
		if (!socketClosed && !AIError.isCodexSteerRejection(message) && !this.#isMidStreamTransportFailure(message, id)) {
			this.#streamStallContinueCount = 0;
			return false;
		}
		if (!this.autoRetryEnabled || this.#host.abortInProgress() || this.#host.isDisposed()) return false;
		if (this.#host.textOutput() === "buffered") return false;
		if (!isTextOnlyTurn(message)) return false;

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
		this.#continueFrom(
			prompt.render(streamStallContinueTemplate, {
				retryCount: this.#streamStallContinueCount,
				maxRetries: STREAM_STALL_CONTINUE_MAX_RETRIES,
			}),
		);
		this.#host.scheduleAgentContinue({
			source: "stream-stall-continue",
			generation: this.#host.promptGeneration(),
		});
		return true;
	}

	/**
	 * A rate limit that ended a turn after its text rendered: a text-only turn, or one whose tool calls all have
	 * results, a real one for a call that ran and an `executed: false` one for a call that did not. Its text is shown
	 * and its calls may have run, so {@link isRetryableError} refuses to send it again; {@link handleRetryableError}
	 * with `continueCommittedText` keeps it and goes on from there.
	 */
	isCommittedTextRateLimit(message: AssistantMessage): boolean {
		if (message.stopReason !== "error" || message.errorStatus !== 429) return false;
		if (AIError.is(this.#classifyRetryMessage(message), AIError.Flag.UsageLimit)) return false;
		if (!this.autoRetryEnabled || this.#host.abortInProgress() || this.#host.isDisposed()) return false;
		if (this.#host.textOutput() === "buffered") return false;
		return isTextOnlyTurn(message) || this.#toolCallsResolved(message);
	}

	/** The entry id of the stored branch's last message a request carries ({@link movesEndPlace}): an end's place. */
	storedBranchEnd(): string | undefined {
		return this.#host.sessionManager.getBranchView().findLast(movesEndPlace)?.id;
	}

	/**
	 * Removes a persisted failed assistant turn after its persistence slot settles ({@link discardAssistantTurn}).
	 * `reminder`, the hidden message the caller's retry sends after the dropped turn (the length-stop retry's), is stored
	 * in the same step, after the drop, and only when the stored branch still ended at `place`, the caller's end's own
	 * ({@link EndPlace}), as the drop began: a newer turn's input stored during the end's waits gets no reminder after it.
	 */
	async dropPersistedAssistantTurn(message: AssistantMessage, place?: EndPlace, reminder?: Message): Promise<void> {
		await this.#host.waitForSessionMessagePersistence(message);
		const end = place === undefined ? undefined : await place;
		const atPlace = place === undefined || this.storedBranchEnd() === end;
		this.discardAssistantTurn(message);
		if (reminder && atPlace) this.#host.sessionManager.appendMessage(reminder);
	}

	/**
	 * {@link dropPersistedAssistantTurn}, with the move past the turn persisted at once: a branch marker
	 * (`discardEntryDurably`) moves the leaf on disk, so the turn cannot resurface on reload or after a process kill
	 * when this path appends no successor, and the rows kept after the turn follow the marker. `reminder` is stored after
	 * the drop on the same terms, once the drop is on disk, and only while the branch still ends where the drop left it:
	 * a newer turn's input stored during that write gets no reminder after it either.
	 */
	async dropPersistedAssistantTurnDurably(
		message: AssistantMessage,
		place?: EndPlace,
		reminder?: Message,
	): Promise<void> {
		await this.#host.waitForSessionMessagePersistence(message);
		const end = place === undefined ? undefined : await place;
		const atPlace = place === undefined || this.storedBranchEnd() === end;
		const dropped = this.#takeOutAssistantTurn(message);
		// The marker and the copies are written in this step; only the write to disk is awaited.
		const written = dropped && this.#host.sessionManager.discardEntryDurably(dropped.entryId, dropped.kept);
		const left = this.storedBranchEnd();
		await written;
		if (reminder && atPlace && this.storedBranchEnd() === left) this.#host.sessionManager.appendMessage(reminder);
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
	 * Applies model fallback policy from live usage health before a model call. True when the next run's route hook
	 * must serve the turn on a fallback of the model in use.
	 */
	maybeApplyUsageAwareFallback(
		signal: AbortSignal,
		confirmer?: UsageFallbackConfirmer,
		options?: Pick<RouteRequestOptions, "hold">,
	): Promise<boolean> {
		return this.#maybeApplyUsageAwareFallback(signal, confirmer, options);
	}

	/** Applies automatic retry, credential rotation, and model fallback policy. */
	handleRetryableError(message: AssistantMessage, options?: RetryPolicyOptions): Promise<boolean> {
		return this.#handleRetryableError(message, options);
	}

	/**
	 * Whether the session left `provider`, which `message`'s request went to: another provider serves now, or a person
	 * picked another provider's model after the request went out, which the next run goes to. A usage limit of such a
	 * request is the old provider's affair: it marks no account, spends no saved reset and makes no turn wait.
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
		if (message.stopReason !== "error" || AIError.isCyberPolicyRefusal(message)) return false;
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
			const parsedRetryAfterMs = this.#parseRetryAfterMsFromError(errorMessage);
			const retryAfterMs = parsedRetryAfterMs ?? calculateRateLimitBackoffMs(parseRateLimitReason(errorMessage));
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

	/** Prompts after transient overlap with a prior agent run. `onClaimed` fires synchronously
	 *  right after a successful `agent.prompt` claim (before the run is awaited), letting the
	 *  caller mark the exact moment its own run went live. `refuse` is asked before each claim:
	 *  when it answers true no run starts, and what it adds to `messages` goes with that claim.
	 *  `beforeClaim` fires synchronously right before each claim attempt, so the first run to start
	 *  after its last call is the caller's own.
	 *  Resolves whether a run was claimed. */
	promptAgentWithIdleRetry(
		messages: AgentMessage[],
		options?: { toolChoice?: ToolChoice },
		onClaimed?: () => void,
		refuse?: () => boolean,
		beforeClaim?: () => void,
	): Promise<boolean> {
		return this.#promptAgentWithIdleRetry(messages, options, onClaimed, refuse, beforeClaim);
	}

	/** Parses provider retry and rate-limit reset hints into a delay. */
	parseRetryAfterMsFromError(errorMessage: string): number | undefined {
		return this.#parseRetryAfterMsFromError(errorMessage);
	}

	/**
	 * The model a refusal walk records: `provider/id` without the thinking level, so the current
	 * selector (`…:high`) and the bare chain entries naming the same model match.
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

	/** Resolve the pending retry promise; the saga is over, and so is its fallback walk. */
	resolveRetry(): void {
		this.#refusalWalkTried.clear();
		this.#refusedModels.clear();
		this.#refusedIdentities.clear();
		// The refused content stays in the context of the prompt's further turns, which a fallback serves.
		if (!this.#fallbackRouted) this.#cyberPolicyWalk = new RefusalWalk();
		this.#heldRoutes.clear();
		this.#keylessRoutes.clear();
		this.#walkStartedOver = false;
		this.#accountPolicyRotationsRemaining.clear();
		this.#usageLimitFailedCredentialIds.clear();
		if (this.#retryResolve) {
			this.#retryResolve();
			this.#retryResolve = undefined;
			this.#retryPromise = undefined;
		}
	}

	/**
	 * Ends the retry saga whose retried reply was cut off. A cut-off reply answers nothing, and nothing else closes the
	 * saga: the announced retry would get no `auto_retry_end`, and the next turn would start with its attempts spent.
	 */
	async endCutOffRetry(): Promise<void> {
		if (this.#retryAttempt === 0) this.resolveRetry();
		else await this.#endCancelledRetry({ detachExtensions: this.#host.abortInProgress() });
	}

	/**
	 * Ends a retry saga: records its outcome in the session (the reworded text of a
	 * stored failure, the terminal empty error turn, the annotations on the attempts
	 * it retried), publishes `auto_retry_end`, then resolves `retryPromise`. The close
	 * takes the saga before its first await ({@link #takeRetrySaga}): a reply that
	 * settles while the outcome is written finds no open saga and does not close it a
	 * second time, and a saga that starts meanwhile keeps its own attempt count,
	 * errors, refusal walk and retry promise.
	 * Publishing and releasing run in `finally`, so a session write that throws
	 * (a full disk, an unwritable transcript) still ends the saga before its
	 * error propagates. Left pending, `retryPromise` keeps the in-flight prompt
	 * waiting for a retry that never runs: the session reports streaming for
	 * good and queues every later message as a steer that never drains.
	 */
	async #closeRetrySaga(
		end: RetrySagaEnd,
		record: { terminalTurn?: AssistantMessage; failureText?: string; retryErrors?: RetryErrorCompletion },
		options?: { detachExtensions?: boolean },
	): Promise<void> {
		const saga = this.#takeRetrySaga();
		const settled = Promise.withResolvers<void>();
		const extensionWaitReleased = Promise.withResolvers<void>();
		const closing = { settled: settled.promise, releaseExtensionWait: extensionWaitReleased.resolve };
		this.#closingRetry = closing;
		if (this.#host.abortInProgress()) extensionWaitReleased.resolve();
		let retryErrors: RetryErrorUpdate[] | undefined;
		try {
			if (record.terminalTurn) {
				if (record.failureText !== undefined) await this.#rewordFailure(record.terminalTurn, record.failureText);
				await this.persistTerminalEmptyErrorTurn(record.terminalTurn);
			}
			if (record.retryErrors) {
				retryErrors = await this.#markPendingRetryErrors(saga.pendingRetryErrors, record.retryErrors);
			}
		} finally {
			try {
				const delivery = this.#host.emitSessionEvent(
					{
						type: "auto_retry_end",
						...end,
						...(retryErrors ? { retryErrors } : {}),
					},
					options,
				);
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
		if (this.#host.sessionMessageAlreadyPersisted(message)) return;
		await settleRequestCapture(message);
		if (this.#host.sessionMessageAlreadyPersisted(message)) return;
		this.#host.appendSessionMessage(message);
	}

	/**
	 * Rewords the failure of `message`, also in its entry when the turn was stored with the provider's text: that entry
	 * holds this same message, so without a record a resume shows the first text.
	 */
	async #rewordFailure(message: AssistantMessage, errorMessage: string): Promise<void> {
		if (message.errorMessage === errorMessage) return;
		message.errorMessage = errorMessage;
		const { sessionManager } = this.#host;
		const entryId = this.#host.persistedAssistantEntryId(message);
		if (entryId === undefined || !sessionManager.getEntry(entryId)) return;
		await sessionManager.patchEntries([{ entryId, message: { errorMessage } }]);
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
		const branch = this.#host.sessionManager.getBranchView();
		const branchEntry = branch.findLast(
			entry =>
				entry.type === "message" &&
				entry.message.role === "assistant" &&
				sessionMessagePersistenceKey(entry.message) === persistenceKey &&
				(sameMessageContent(entry.message, message) || this.#isSameAssistantMessage(entry.message, message)),
		);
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

	async #markPendingRetryErrors(
		pendingRetryErrors: readonly PendingRetryError[],
		completion: RetryErrorCompletion,
	): Promise<RetryErrorUpdate[]> {
		if (pendingRetryErrors.length === 0) return [];
		const branch = this.#host.sessionManager.getBranchView();
		const branchById = new Map<string, SessionEntry>();
		for (const entry of branch) {
			branchById.set(entry.id, entry);
		}
		const retryErrors: RetryErrorUpdate[] = [];
		for (const pending of pendingRetryErrors) {
			let entry = branchById.get(pending.entryId);
			if (entry?.type !== "message" || entry.message.role !== "assistant") {
				entry = branch.findLast(
					candidate =>
						candidate.type === "message" &&
						candidate.message.role === "assistant" &&
						sessionMessagePersistenceKey(candidate.message) === pending.persistenceKey,
				);
			}
			if (entry?.type !== "message" || entry.message.role !== "assistant") continue;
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
			retryErrors.push({
				entryId: entry.id,
				persistenceKey: pending.persistenceKey,
				note: retryRecovery.note,
				retryRecovery,
			});
		}
		await this.#host.sessionManager.patchEntries(
			retryErrors.map(({ entryId, retryRecovery }) => ({ entryId, message: { retryRecovery } })),
		);
		return retryErrors;
	}

	#isRecoverableProviderEmptyOutput(message: AssistantMessage): boolean {
		if (message.stopReason !== "error") return false;
		const id = this.#classifyRetryMessage(message);
		if (!AIError.is(id, AIError.Flag.EmptyResponse)) return false;
		return message.content.every(
			block => block.type === "thinking" || (block.type === "text" && !hasNonWhitespace(block.text)),
		);
	}

	async #handleEmptyAssistantStop(
		assistantMessage: AssistantMessage,
		place: EndPlace | undefined,
	): Promise<"continue" | "terminal" | undefined> {
		const providerEmptyOutput = this.#isRecoverableProviderEmptyOutput(assistantMessage);
		if (!isEmptyAssistantStop(assistantMessage) && !providerEmptyOutput) {
			this.#emptyStopRetryCount = 0;
			return undefined;
		}

		if (this.#acceptTerminalEmptyStopForPrompt && assistantMessage.stopReason === "stop") {
			this.#acceptTerminalEmptyStopForPrompt = false;
			this.#discardAcceptedTerminalEmptyStop(assistantMessage);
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
		// The reminder goes to the session too, as the hidden message it is, as the length-stop retry's does
		// (`SessionMaintenance.checkCompaction`): a reopened session sends it where the live requests did. The drop
		// stores it past the dropped turn at the end's place, or not at all once a newer turn's input is stored past it.
		const reminder: Message = {
			role: "developer",
			content: [{ type: "text", text: this.#emptyStopRetryReminder() }],
			attribution: "agent",
			timestamp: Date.now(),
		};
		// The reparented leaf must be durably persisted before the retry continues:
		// the loader rebuilds the active branch from the last physical entry, so an
		// in-memory-only reparent lets the empty stop resurface on reload or after
		// a mid-retry process kill.
		await this.dropPersistedAssistantTurnDurably(assistantMessage, place, reminder);
		this.#host.agent.appendMessage(reminder);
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
			await agentPauseGate.waitOutUserPause(askSignal);
			if (isSuperseded()) return "superseded";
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

			await agentPauseGate.waitOutUserPause(askSignal);
			if (isSuperseded()) return "superseded";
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

	/**
	 * Takes back a reply whose request a guard held (`heldByModelCallGuard`): its model started to cool while a pause
	 * held the run, and nothing was sent. True when the next run must send that request, on the route it chooses.
	 */
	takeBackHeldReply(message: AssistantMessage): boolean {
		if (message.stopReason !== "error" || !message.heldByModelCallGuard || !isEmptyErrorTurn(message)) return false;
		this.removeAssistantMessageFromActiveContext(message, "held-by-cooldown");
		return true;
	}

	removeAssistantMessageFromActiveContext(
		assistantMessage: AssistantMessage,
		reason = "assistant-context-cleanup",
	): void {
		const { messages } = this.#host.agent.state;
		const conversation = expandLeftOutTurns(messages);
		// Rows kept out of context may trail the failed turn; they stay, the turn goes.
		const index = lastContextIndex(conversation);
		const lastMessage = conversation[index];
		// Synthetic results for its unrun tool calls trail the turn; drop them with it.
		const candidate = conversation[failedTurnStart(conversation, index)];
		const lastAssistant: AssistantMessage | undefined = candidate?.role === "assistant" ? candidate : undefined;
		if (lastAssistant !== undefined && this.#isSameAssistantMessage(lastAssistant, assistantMessage)) {
			this.#host.agent.replaceMessages(withoutFailedTurn(messages, lastAssistant));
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
		const dropped = this.#discardAssistantTurn(assistantMessage);
		const result = await this.#host.runAutoCompaction(reason, true, {
			autoContinue: options.autoContinue,
			triggerContextTokens: options.triggerContextTokens,
			phase: "mid_turn",
			excludeMediaMethods: options.excludeMediaMethods,
			suppressContinuation: options.suppressContinuation,
		});
		const compactionEntryAfter = this.#host.sessionManager.getLatestCompaction();
		if (result.historyRewritten !== true && compactionEntryAfter === compactionEntryBefore) {
			this.#restoreFailedAssistantTurn(assistantMessage, dropped);
		}
		return result;
	}

	#restoreFailedAssistantTurn(assistantMessage: AssistantMessage, dropped: DroppedTurn | undefined): void {
		// The results left with the turn, so they return with it: a rebuild drops a stored call that has no result,
		// while the live request sends it.
		const results = dropped?.results ?? [];
		if (!isEmptyErrorTurn(assistantMessage)) {
			const assistantEntry = dropped && this.#host.sessionManager.getEntry(dropped.entryId);
			if (assistantEntry?.type === "message") {
				this.#host.sessionManager.appendEntryCopies([{ ...assistantEntry, message: assistantMessage }, ...results]);
			} else {
				this.#host.sessionManager.appendMessage(assistantMessage);
			}
		}
		const lastMessage = this.#host.agent.state.messages.at(-1);
		if (
			lastMessage?.role !== "assistant" ||
			!this.#isSameAssistantMessage(lastMessage as AssistantMessage, assistantMessage)
		) {
			this.#host.agent.appendMessage(assistantMessage);
		}
		for (const { message } of results) this.#host.agent.appendMessage(message);
	}

	#discardAcceptedTerminalEmptyStop(assistantMessage: AssistantMessage): void {
		const branch = this.#host.sessionManager.getBranchView();
		const replyIndex = branch.findLastIndex(
			entry =>
				entry.type === "message" &&
				entry.message.role === "assistant" &&
				this.#isSameAssistantMessage(entry.message, assistantMessage),
		);
		// The custom prompt the reply answered is the row before it on the branch, past the rows kept out of context
		// stored between them (a fleet row is saved where it showed, mid-run).
		let promptIndex = replyIndex - 1;
		while (promptIndex >= 0) {
			const row = branch[promptIndex]!;
			if (row.type !== "custom_message" || row.excludeFromContext !== true) break;
			promptIndex--;
		}
		const promptRow = promptIndex >= 0 ? branch[promptIndex] : undefined;
		const prompt = promptRow?.type === "custom_message" ? promptRow : undefined;

		this.#takeAcceptedEmptyStopOutOfContext(assistantMessage, prompt);

		if (replyIndex < 0) return;
		this.#cutBranchOut(branch, prompt ? promptIndex : replyIndex, replyIndex);
		this.#host.sessionManager.appendCustomEntry("accepted-terminal-empty-stop");
	}

	/**
	 * Takes the accepted empty reply out of the agent's messages wherever it sits, and the custom prompt it answered
	 * when the stored branch takes that prompt off too: the last context message before the reply, when it is that
	 * stored prompt (same type and time). A message that landed after the reply, such as an advisor card, stays.
	 */
	#takeAcceptedEmptyStopOutOfContext(
		assistantMessage: AssistantMessage,
		prompt: CustomMessageEntry | undefined,
	): void {
		const messages = this.#host.agent.state.messages;
		const conversation = expandLeftOutTurns(messages);
		const at = this.#assistantIndex(conversation, assistantMessage);
		if (at < 0) {
			logger.debug("agent active context assistant removal missed", {
				reason: "accepted-terminal-empty-stop",
				candidateTimestamp: assistantMessage.timestamp,
			});
			return;
		}
		let promptAt: number | undefined;
		if (prompt) {
			let candidate = at - 1;
			while (candidate >= 0 && isExcludedFromContext(conversation[candidate]!)) candidate--;
			const message = conversation[candidate];
			if (
				message?.role === "custom" &&
				message.customType === prompt.customType &&
				message.timestamp === Date.parse(prompt.timestamp)
			) {
				promptAt = indexBeforeExpansion(messages, candidate);
			}
		}
		// Taking the reply out keeps every message before it at its index, the prompt too.
		const remaining = withoutFailedTurn(messages, conversation[at] as AssistantMessage);
		this.#host.agent.replaceMessages(promptAt === undefined ? remaining : remaining.toSpliced(promptAt, 1));
	}

	/**
	 * Move the persisted leaf to the parent of `branch[first]`, taking the entries at `first` and `last` off the
	 * branch, then copy every other row stored after `branch[first]` back onto it, in order. Those rows belong to the
	 * transcript, not to the discarded turn, and active context keeps them too: the rows kept out of context, and a
	 * newer turn's input stored while the run's end waited.
	 */
	#cutBranchOut(branch: readonly SessionEntry[], first: number, last: number): void {
		const parentId = branch[first]!.parentId;
		const kept = branch.filter((_, index) => index > first && index !== last);
		this.#host.withBranchTransition(() => {
			if (parentId === null) {
				this.#host.sessionManager.resetLeaf();
			} else {
				this.#host.sessionManager.branch(parentId);
			}
		});
		if (kept.length > 0) this.#host.sessionManager.appendEntryCopies(kept);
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

	#discardAssistantTurn(assistantMessage: AssistantMessage): DroppedTurn | undefined {
		const dropped = this.#takeOutAssistantTurn(assistantMessage);
		if (dropped && dropped.kept.length > 0) this.#host.sessionManager.appendEntryCopies(dropped.kept);
		return dropped;
	}

	/**
	 * Takes `assistantMessage` and the results of its tool calls out of the agent's messages, wherever the turn sits,
	 * and moves the stored branch to the turn's parent. Every other row stored after
	 * the turn (a resumed session's `session_start` message saved after a stopped last turn, for one) stays in the live
	 * context: it is returned as `kept`, for the caller to copy onto the branch in its place, so a rebuild sends what
	 * the live requests send. Returns the turn's entry id and the entries of those results with them, or undefined when
	 * the session never stored it.
	 */
	#takeOutAssistantTurn(assistantMessage: AssistantMessage): DroppedTurn | undefined {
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
		const kept: SessionEntry[] = [];
		const results: SessionMessageEntry[] = [];
		for (const entry of branch.slice(branch.findIndex(entry => entry.id === entryId) + 1)) {
			if (entry.type === "message" && isTurnResult(entry.message)) results.push(entry);
			else kept.push(entry);
		}
		return { entryId, results, kept };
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
		// The text can differ from the stored one (unmasked secrets), and two failed replies can be equal.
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
		const messages = expandLeftOutTurns(this.#host.agent.state.messages);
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
		const id = this.#classifyRetryMessage(message);
		const genericAbort =
			message.errorMessage !== undefined && Object.hasOwn(GENERIC_ABORT_MESSAGES, message.errorMessage);
		const reasonlessAbort =
			(message.stopReason === "aborted" || message.stopReason === "error") &&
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

	/** Whether `message` emitted tool calls and every one of them has a result after it in the live context. */
	#toolCallsResolved(message: AssistantMessage): boolean {
		const unresolvedToolCallIds = new Set<string>();
		for (const block of message.content) {
			if (block.type === "toolCall") unresolvedToolCallIds.add(block.id);
		}
		if (unresolvedToolCallIds.size === 0) return false;

		const messages = expandLeftOutTurns(this.#host.agent.state.messages);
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
	 * Whether the fallback chain waits for another try on the same model: the wire died
	 * ({@link AIError.Flag.Connection}) on a request that no layer below turn recovery has repeated. Nothing the
	 * model produced caused it, and another model reads the whole context again without a prompt cache.
	 *
	 * Two signs show that no lower layer repeated it. Either the model had begun to stream, which is where every
	 * lower retry ends. Or the text is one that no provider loop repeats, such as `premature close` or an in-band
	 * `TransferEncodingError`. A failure such a loop does repeat has spent the loop's whole budget by now, and a hold
	 * would spend it again.
	 *
	 * Held for the first {@link CONNECTION_FAILURE_CHAIN_HOLD_ATTEMPTS} attempts, so the model is asked three times in
	 * all. Each waits a random part of its backoff window: a gateway that restarts cuts every session at once, and
	 * they must not come back at once.
	 *
	 * Not held: a capacity limit, which the same request meets again; a refusal, which has its own resends
	 * ({@link CLASSIFIER_REFUSAL_SAME_MODEL_RETRIES}); an account-policy denial, which repeats; and a timeout, where
	 * each try costs a whole first-event window. With the budget spent (`retry.maxRetries: 0`) the chain is the only
	 * recovery.
	 */
	#holdsChainForConnectionRetry(message: AssistantMessage, id: number, retryBudgetExhausted: boolean): boolean {
		if (retryBudgetExhausted || this.#retryAttempt > CONNECTION_FAILURE_CHAIN_HOLD_ATTEMPTS) return false;
		if (message.stopReason !== "error" || !AIError.retriable(id)) return false;
		if (this.#host.streamingEditAbortTriggered()) return false;
		if (AIError.is(id, AIError.Flag.Timeout)) return false;
		if (AIError.is(id, AIError.Flag.AccountPolicy) || this.isClassifierRefusal(message)) return false;
		if (!AIError.is(id, AIError.Flag.Connection)) return false;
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
		// Nothing streamed, so the text decides. A `(code=…)` marker comes from a provider that repeats by its
		// event's code (`openai-codex-responses`), whatever the prose around it says.
		if (PROVIDER_FAILURE_EVENT_CODE_RE.test(message.errorMessage ?? "")) return false;
		// Every loop that reads the text gates on `isProviderRetryableError`: what it rejects was sent only once.
		return !AIError.isProviderRetryableError(new Error(message.errorMessage ?? ""));
	}

	/** Checks whether a provider error represents a classifier refusal. */
	isClassifierRefusal(message: AssistantMessage): boolean {
		if (message.stopReason !== "error") return false;
		const stopType = message.stopDetails?.type;
		return stopType === "refusal" || stopType === "sensitive";
	}

	#getRetryFallbackResolutionContext(): RetryFallbackResolutionContext {
		return {
			chains: this.#getRetryFallbackChains(),
			getModelRole: role => this.#chainRoleSelector(role),
			modelLookup: this.#host.modelRegistry,
		};
	}
	#getRetryFallbackChains(): RetryFallbackChains {
		return getRetryFallbackChains(this.#host.settings);
	}

	/** The role the session's model was last chosen as; a temporary switch is passed over. */
	#ownRole(): string | undefined {
		return this.#host.sessionManager?.getLastModelChangeRole?.({ skipEphemeral: true });
	}

	/**
	 * The model `role`'s chain starts with, as `modelRoles` has it. The session's own role can be written as an alias,
	 * a bare name or a list, or take the value of another role: it then reads as the requested model, if it names that.
	 */
	#chainRoleSelector(role: string): string | undefined {
		const { settings, modelRegistry } = this.#host;
		const configured = settings.getModelRole(role);
		if (role !== this.#ownRole()) return configured;
		if (configured && !configured.includes(",") && parseRetryFallbackSelector(configured, modelRegistry)) {
			return configured;
		}
		const requested = this.#host.requestedModel();
		const named = this.#resolveRole(role);
		if (!requested || !named.model || !routedModelsAreEqual(named.model, requested)) return configured;
		return formatModelSelectorValue(
			formatModelStringWithRouting(requested),
			named.explicitThinkingLevel ? named.thinkingLevel : undefined,
		);
	}

	/**
	 * The model `role` names, among the models with a key, else among those of every enabled provider: a role whose
	 * model has lost its key is still that model's role.
	 */
	#resolveRole(role: string) {
		const { settings, modelRegistry } = this.#host;
		const alias = formatModelRoleAlias(role);
		const value = settings.getModelRole(role) ?? (resolveExplicitModelRole(alias, settings) ? alias : undefined);
		const patterns = resolveConfiguredModelPatterns(value, settings);
		const keyed = resolveModelOverride(patterns, modelRegistry, settings);
		if (keyed.model || patterns.length === 0) return keyed;
		const disabled = disabledProviderIds(settings);
		const enabled = modelRegistry.getAll().filter(model => !disabled.has(model.provider));
		return resolveModelOverride(patterns, { getAvailable: () => enabled }, settings);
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

	/**
	 * The routes a run may go to, in order: `requested`; for a Fireworks Fast model its Standard model, whatever
	 * `retry.modelFallback` says; the models of `requested`'s fallback chain that resolve and have configured auth,
	 * and after them the models of each named model's own chain, so a chain is reachable from the end of another.
	 * A route appears once (routes compare as strings, `@upstream` included). While the session serves on a fallback
	 * of `requested`, that candidate is a return (`returning`). With `checks`, each configured-auth and dispatch-policy
	 * check the walk made is added to it with its answer ({@link routeReaders} asks them again at each read).
	 *
	 * With model fallback on and a chain configured, the chain walk is kept per requested route and selector
	 * ({@link #routeWalks}) and walked again once an input it read changes: a value of {@link #routeWalkKey} or the
	 * answer of a host check it made ({@link #sameChecks}). Each caller gets its own list and records. Cooldowns,
	 * usage and context fit are not inputs: the router reads them at each choice. With model fallback off or no
	 * chain configured, nothing is kept and the available models are not read.
	 */
	routeCandidates(requested: Model, checks?: RouteWalkCheck[]): RouteCandidate[] {
		const requestedRoute = formatModelStringWithRouting(requested);
		const requestedSelector = formatRetryFallbackSelector(requested, this.#host.requestedThinkingLevel());
		const first: RouteCandidate = { model: requested, spelling: requestedSelector, requested: true };
		const primary = this.#fallbackRouted ? this.retryFallbackPrimary() : undefined;
		if (primary && formatModelStringWithRouting(primary) === requestedRoute) first.returning = true;
		const walk = this.#walksFallbackChains()
			? this.#keptRouteWalk(requested, requestedRoute, requestedSelector)
			: this.#walkRouteCandidates(requested, requestedRoute, requestedSelector);
		checks?.push(...walk.checks);
		return [first, ...walk.rest.map(candidate => ({ ...candidate }))];
	}

	/**
	 * The kept walk for `requested` when every value of {@link #routeWalkKey} and every host check it made still
	 * answer the same, else a new walk, kept unless the walk itself replaced the registry's available revision (a
	 * role lookup can compose the full catalog). At most 32 walks are kept. They hang off the registry's
	 * `availableRevision`, read after the available models and held weakly: the registry replaces it whenever it
	 * computes the available models again or its catalog generation advances (a load, a registration, a landing, a
	 * composed catalog, other disabled providers, another answer for a provider's keys, logins or keyless marker, the
	 * Vertex address environment, a dated price change), so the walks are walked again then, and the walks and the
	 * models they hold go with the replaced object, though this session asks for no route again (a parked subagent
	 * does not).
	 */
	#keptRouteWalk(requested: Model, requestedRoute: string, requestedSelector: string): RouteWalk {
		const registry = this.#host.modelRegistry;
		registry.getAvailable();
		const revision = registry.availableRevision;
		const key = this.#routeWalkKey(requested);
		let walks = this.#routeWalks.get(revision);
		if (!walks) {
			this.#routeWalks = new WeakMap();
			walks = new Map();
			this.#routeWalks.set(revision, walks);
		}
		const walkId = `${requestedRoute}\u0000${requestedSelector}`;
		const kept = walks.get(walkId);
		if (kept?.key === key && this.#sameChecks(kept.checks)) return kept;
		const walk: RouteWalk = { key, ...this.#walkRouteCandidates(requested, requestedRoute, requestedSelector) };
		if (registry.availableRevision !== revision) return walk;
		if (walks.size >= 32) walks.clear();
		walks.set(walkId, walk);
		return walk;
	}

	/**
	 * Every input of {@link #walkRouteCandidates} besides the requested route and selector (the walk's id: the
	 * selector holds the requested thinking level), the host checks it made ({@link #sameChecks}) and what the
	 * registry's available revision stands for ({@link #keptRouteWalk}), each by value: the requested model's
	 * thinking fields, which the chain match reads; the route of the session's requested model, which decides
	 * whether its own role names it; the settings (chains, roles, `disabledProviders`, `models.offline`, match
	 * preferences), by their revision; the model usage order the resolver ranks matches by (a worker's storage reads
	 * a new array of the same keys); the process-wide selector rules and collapsed-variant aliases, by their
	 * revisions; the stored-login generation; the session's own role; the startup pin; whether a spent usage wraps
	 * the chains around; and, under `models.offline`, the serving model's provider, which keeps only its own chain
	 * entries ({@link findRetryFallbackCandidates}).
	 */
	#routeWalkKey(requested: Model): string {
		const { settings, modelRegistry: registry } = this.#host;
		const session = this.#host.requestedModel();
		return JSON.stringify([
			requested.reasoning ?? null,
			requested.thinking ?? null,
			session ? formatModelStringWithRouting(session) : null,
			settings.revision,
			settings.getStorage()?.getModelUsageOrder() ?? null,
			cascadeRulesRevision(),
			collapsedVariantAliasRevision(),
			registry.authStorage.credentials.generation,
			this.#ownRole() ?? null,
			this.#pinnedRole ?? null,
			this.#spentQuotaProvider !== undefined,
			cfgOffline.get(settings) ? (this.#host.model()?.provider ?? null) : null,
		]);
	}

	/** Whether each host check of a cached walk still answers the same ({@link RouteWalkCheck}). */
	#sameChecks(checks: readonly RouteWalkCheck[]): boolean {
		const registry = this.#host.modelRegistry;
		return checks.every(
			([kind, model, answer]) =>
				(kind === "auth" ? registry.hasConfiguredAuth(model) : this.#dispatchAllows(model)) === answer,
		);
	}

	/**
	 * The candidates {@link routeCandidates} lists after `requested`, read from the settings and the registry, and
	 * each host check the walk made, with its answer.
	 */
	#walkRouteCandidates(
		requested: Model,
		requestedRoute: string,
		requestedSelector: string,
	): { rest: RouteCandidate[]; checks: RouteWalkCheck[] } {
		const { settings, modelRegistry: registry } = this.#host;
		const candidates: RouteCandidate[] = [];
		const checks: RouteWalkCheck[] = [];
		const walk = { rest: candidates, checks };
		const routes = new Set([requestedRoute]);
		const offline = cfgOffline.get(settings);
		const disabled = disabledProviderIds(settings);
		const add = (candidate: RouteCandidate): boolean => {
			const { model } = candidate;
			const route = formatModelStringWithRouting(model);
			if (routes.has(route) || (offline && model.provider !== requested.provider)) return false;
			const allowed = this.#dispatchAllows(model);
			checks.push(["dispatch", model, allowed]);
			if (!allowed) return false;
			routes.add(route);
			candidates.push(candidate);
			return true;
		};
		// Fast to Standard changes the wire model id: a session held to its named model stays on Fast.
		if (
			requested.provider === "fireworks" &&
			isFireworksFastModelId(requested.id) &&
			this.#exclusiveRetryFallbackRole === undefined &&
			this.#host.modelFallbackDisabled?.() !== true
		) {
			const standard = registry.find("fireworks", toFireworksBaseModelId(requested.id));
			if (standard) {
				add({ model: standard, spelling: formatModelStringWithRouting(standard), role: FIREWORKS_FAST_ROLE });
			}
		}
		if (!this.#walksFallbackChains()) return walk;
		const usable = (model: Model | undefined): model is Model => {
			if (model === undefined || disabled.has(model.provider)) return false;
			const configured = registry.hasConfiguredAuth(model);
			checks.push(["auth", model, configured]);
			return configured;
		};
		const walked: Array<{ selector: string; model: Model }> = [{ selector: requestedSelector, model: requested }];
		for (let index = 0; index < walked.length; index++) {
			const { selector, model: from } = walked[index]!;
			const pinnedRole = index === 0 ? this.#pinnedRole : undefined;
			for (const role of this.retryFallbackChainKeys(selector, from, { pinnedRole })) {
				// After a long usage limit the entries before the model are the last resort.
				const wrapAround = this.#spentQuotaProvider !== undefined;
				for (const entry of this.findRetryFallbackCandidates(role, selector, from, { wrapAround })) {
					const model =
						resolveModelOverride([entry.raw], registry, settings).model ??
						registry.find(entry.provider, entry.id);
					if (!usable(model)) continue;
					const autoThinking = entry.thinkingLevel === AUTO_THINKING;
					const thinkingLevel = entry.thinkingLevel === AUTO_THINKING ? undefined : entry.thinkingLevel;
					if (add({ model, spelling: entry.raw, role, thinkingLevel, autoThinking })) {
						walked.push({ selector: entry.raw, model });
					}
				}
			}
		}
		return walk;
	}

	/**
	 * The models of {@link routeCandidates} for `requested`, kept between calls: compaction asks on every read of its
	 * settings. The list is the kept chain walk's ({@link #keptRouteWalk}), so it is built again when a value of
	 * {@link #routeWalkKey} changes or a host check the walk made answers otherwise: a configured-auth answer changes
	 * with no stored login for a runtime API key (`--api-key`, bound to the shared auth storage at an ACP
	 * `session/new`), an alias environment key or a pause of a provider with no stored credential, and a dispatch
	 * policy may read live state. Its first model is the requested model object itself: a model at the same route can
	 * have another API, which the remote check reads. With no chain to walk the list is built on each call.
	 */
	routeReaders(requested: Model): readonly Model[] {
		const fireworksFast = requested.provider === "fireworks" && isFireworksFastModelId(requested.id);
		if (!this.#walksFallbackChains()) {
			return fireworksFast ? this.routeCandidates(requested).map(candidate => candidate.model) : [requested];
		}
		const requestedRoute = formatModelStringWithRouting(requested);
		const requestedSelector = formatRetryFallbackSelector(requested, this.#host.requestedThinkingLevel());
		const walk = this.#keptRouteWalk(requested, requestedRoute, requestedSelector);
		if (walk.readers?.[0] !== requested) walk.readers = [requested, ...walk.rest.map(candidate => candidate.model)];
		return walk.readers;
	}

	/** Whether {@link routeCandidates} walks the fallback chains: `retry.modelFallback` on, fallback not disabled, a chain set. */
	#walksFallbackChains(): boolean {
		return (
			cfgRetryModelFallback.get(this.#host.settings) &&
			!this.#host.modelFallbackDisabled?.() &&
			Object.keys(this.#getRetryFallbackChains()).length > 0
		);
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

	/** Whether a fallback serves and the session stays on it ({@link #staysOnFallback}). */
	get staysOnFallback(): boolean {
		const requested = this.#host.requestedModel();
		return requested !== undefined && this.#staysOnFallback(requested);
	}

	/**
	 * The one decision whether a session on a fallback goes back to `requested`: not under the revert policy
	 * `never`, nor to a model it left for its usage once nothing reads that usage. {@link routeRequest} then passes
	 * over every candidate before the one that serves.
	 */
	#staysOnFallback(requested: Model): boolean {
		if (!this.#fallbackRouted) return false;
		const { settings } = this.#host;
		if (getRetryFallbackRevertPolicy(settings) === "never") return true;
		return (
			this.#usageLeft?.route === formatModelStringWithRouting(requested) && !cfgRetryUsageAwareFallback.get(settings)
		);
	}

	/**
	 * With `retry.fallbackReturn: compaction`, the position in `candidates` of the fallback the session stays on
	 * after a rate limit or an overload of `requested`, its requested model; undefined when it may return. Read from
	 * the transcript, so a resume, a fork and a revived subagent answer alike: the newest reply came from a fallback,
	 * and since `requested` last answered there was no compaction `requested` reads, no `/clear` and no model
	 * choice, or it failed again after it. The failure is the newest cooldown of `requested` recorded there
	 * ({@link holdsFallback}); with none recorded there, another session's cooldown of `requested` moved this one,
	 * and that holds too, unless the router's newest move to a fallback there names another trigger than a failed or
	 * cooling request (the usage check before a turn, a missing credential, the effort cap) or `requested` refused the
	 * content: those hold nothing. With no cooldown and no move of the router recorded there, nothing moved the
	 * session: the other model's replies came from where it was before it chose `requested` (a prewalk's planner in a
	 * session `/new` opened, which records no model), and hold nothing, also after a failed request of `requested` that
	 * left it where it was (a thinking loop, a rate limit kept on its model). The move the router records when the hold
	 * passes over `requested` ({@link FALLBACK_HOLD_WAIT_REASON}) is the hold's own, and counts as no move. The
	 * router's own records of its moves and returns ({@link isRouterModelChange}) are no choice: they end nothing and
	 * are read past. A compaction `requested` cannot read (an OpenAI native one) would
	 * hand it the messages before it, so it ends nothing, and the read goes on past it (the whole branch, not the
	 * cut: such a compaction is the serving model's cut) with no early return after it: the next automatic compaction
	 * writes none while `requested` reads the session's routes. An automatic switch (a prewalk or a context promotion)
	 * is no choice and ends nothing, whichever model it names, unless it switched to the model the newest reply came
	 * from: those replies are not a fallback's. No hold with compaction off, which nothing would end, or with
	 * usage-aware fallback under `fail-closed`, whose check before a call ends the turn on a held fallback at its
	 * reserve. `retry.fallbackReturnMaxTokens` lets a session return while `requested`'s prompt cache still holds the
	 * prompt it last answered ({@link #promptCacheLifeMs}), no history it read was rewritten since (a shake, a
	 * tool-result prune, an image drop), and what was added since, `pending` (the run's input no entry records yet)
	 * included, is at most that many tokens as `requested` counts them; with `pending` `"unknown"` it does not.
	 */
	#stayingOn(
		requested: Model,
		candidates: readonly RouteCandidate[],
		pending: readonly AgentMessage[] | "unknown",
	): number | undefined {
		const settings = this.#host.settings;
		if (cfgRetryFallbackReturn.get(settings) !== "compaction" || !cfgCompactionEnabled.get(settings)) {
			return undefined;
		}
		if (cfgRetryUsageAwareFallback.get(settings) && cfgRetryUsageReservePolicy.get(settings) === "fail-closed") {
			return undefined;
		}
		const requestedRoute = formatModelStringWithRouting(requested);
		const asked = this.#host.requestedModel();
		if (asked && formatModelStringWithRouting(asked) !== requestedRoute) return undefined;
		const branch = this.#host.sessionManager.getBranchView();
		let staying: number | undefined;
		let released = false;
		let unreadable = false;
		// A shake or an image drop after the newest answer of `requested` rewrote the history it read.
		let rewritten = false;
		let cause: string | undefined;
		// The newest failed reply of `requested`: it has the whole error text, which the cooldown's record does not keep.
		let failed: AssistantMessage | undefined;
		let switchChecked = false;
		// The trigger of the router's newest move to a fallback: `null` when that move records none. A move writes its
		// own cause first, then one entry for each candidate the effort cap passed over on the way (`#moveToFallback`),
		// all adjacent and naming the same model: the trigger is the first entry's. `moveAt` is the entry read last.
		let moveTrigger: string | null | undefined;
		let moveAt: { index: number; model: string } | undefined;
		let answer: AssistantMessage | undefined;
		let answerIndex = 0;
		const added: AgentMessage[] = [];
		for (let index = branch.length - 1; index >= 0; index--) {
			const entry = branch[index]!;
			// `/clear` drops the context: `requested` is sent only what follows it.
			if (entry.type === "reset_boundary") {
				released = true;
				break;
			}
			if (entry.type === "compaction") {
				if (!canReplayRemoteCompaction(entry.preserveData, requested)) {
					unreadable = true;
					continue;
				}
				released = true;
				break;
			}
			if (entry.type === "model_change") {
				// The router's move to a fallback, or its return, is the route serving the session, not a choice.
				if (isRouterModelChange(entry)) {
					if (
						entry.resolvedModelIsFallback === true &&
						(moveAt === undefined || (moveAt.index === index + 1 && moveAt.model === entry.model))
					) {
						// The hold's own move, with the entries the effort cap added to it, is no cause of a hold.
						if (entry.fallback?.reason?.endsWith(FALLBACK_HOLD_WAIT_REASON)) {
							moveTrigger = undefined;
							moveAt = undefined;
							continue;
						}
						moveTrigger = entry.fallback?.trigger ?? null;
						moveAt = { index, model: entry.model };
					}
					continue;
				}
				if (entry.role === PREWALK_MODEL_CHANGE_ROLE || entry.role === EPHEMERAL_MODEL_CHANGE_ROLE) {
					// Only the newest automatic switch before the newest reply chose the model that reply came from.
					if (staying !== undefined && !switchChecked) {
						switchChecked = true;
						const serving = candidates[staying]!.model;
						if (entry.model === `${serving.provider}/${serving.id}`) return undefined;
					}
					continue;
				}
				released = true;
				break;
			}
			if (entry.type === "custom") {
				// The fallback failed for good and nothing served since ({@link #endHoldOnFailure}).
				if (entry.customType === FALLBACK_HOLD_ENDED_ENTRY_TYPE) {
					if (staying === undefined) return undefined;
				} else if (entry.customType === MODEL_COOLDOWN_ENTRY_TYPE) {
					const data = entry.data as ModelCooldownEntryData | undefined;
					if (data?.route === requestedRoute && data.cause !== undefined) cause ??= data.cause;
				} else if (entry.customType === SHAKE_DELTA_TYPE) {
					rewritten = true;
				}
				continue;
			}
			// An extension's message and a branch summary are sent with the conversation, so they count.
			if (entry.type === "custom_message") {
				const message = customMessageEntryMessage(entry);
				if (message) added.push(message);
				continue;
			}
			if (entry.type === "branch_summary") {
				if (entry.summary) added.push(createBranchSummaryMessage(entry.summary, entry.fromId, entry.timestamp));
				continue;
			}
			if (entry.type !== "message") continue;
			const { message } = entry;
			if (
				message.role === "assistant" &&
				message.stopReason === "error" &&
				message.provider === requested.provider &&
				message.model === requested.id
			) {
				failed ??= message;
			}
			if (message.role === "assistant" && message.stopReason !== "error") {
				const { provider, model } = message;
				if (provider === requested.provider && model === requested.id) {
					answer = message;
					answerIndex = index;
					break;
				}
				if (staying === undefined) {
					staying = candidates.findIndex(({ model: route }) => route.provider === provider && route.id === model);
					if (staying < 1) return undefined;
				}
			}
			added.push(message);
		}
		// A run compacts after its return gate, so the fallback may answer once more: only a new failure holds again.
		if (staying === undefined || (released && cause === undefined)) return undefined;
		if (cause !== undefined && !holdsFallback(cause, failed?.errorMessage)) return undefined;
		if (cause === undefined) {
			// A verdict on the content records no cooldown and holds nothing, as any refusal.
			if (failed && AIError.isCyberPolicyRefusal(failed)) return undefined;
			// Another session's cooldown moved this one: only a move after a failed or cooling request holds.
			if (moveTrigger && moveTrigger !== "request-error") return undefined;
			// Nothing moved this session: the replies are those of the model it was on before it chose `requested`.
			if (moveTrigger === undefined) return undefined;
		}
		const maxTokens = cfgRetryFallbackReturnMaxTokens.get(settings);
		if (pending === "unknown" || maxTokens <= 0 || answer === undefined || unreadable || rewritten) return staying;
		const lifeMs = this.#promptCacheLifeMs(requested, answer);
		if (lifeMs === undefined || Date.now() - answer.timestamp >= lifeMs) return staying;
		// The prompt `requested` cached is gone once the history it read was rewritten (a prune, an image drop): a
		// return would write it again.
		for (let index = 0; index < answerIndex; index++) {
			const entry = branch[index]!;
			if (entry.type !== "message") continue;
			const { message } = entry;
			const rewrittenAt =
				message.role === "toolResult"
					? message.prunedAt
					: message.role === "user"
						? message.historyRewriteAt
						: undefined;
			if (rewrittenAt !== undefined && rewrittenAt >= answer.timestamp) return staying;
		}
		const tokenizer = this.#tokenizerFor(requested);
		let tokens = 0;
		for (const messages of [pending, added]) {
			for (const message of messages) {
				tokens += tokenizer.countMessage(message);
				if (tokens > maxTokens) return staying;
			}
		}
		return undefined;
	}

	/**
	 * How long after `answer`, its last reply, `requested`'s prompt cache is taken to hold the prompt: the lifetime of
	 * the tier the reply wrote, else of the tier its requests ask for (the model's own, else Anthropic's five minutes
	 * or hour), less {@link FALLBACK_RETURN_CACHE_MARGIN_MS}; undefined when its requests cache nothing.
	 */
	#promptCacheLifeMs(requested: Model, answer: AssistantMessage): number | undefined {
		const retention = cfgProvidersCacheRetention.get(this.#host.settings);
		const isOAuth = requested.api === "anthropic-messages" && this.#host.modelRegistry.isUsingOAuth(requested);
		const tier =
			(answer.usage ? observedPromptCacheTier(answer.usage) : undefined) ??
			resolvePromptCacheTier(requested, { cacheRetention: retention === "auto" ? undefined : retention }, isOAuth);
		if (tier === undefined) return undefined;
		const lifeMs = (requested.promptCache?.[tier] ?? (tier === "long" ? 3600 : 300)) * 1000;
		return lifeMs - Math.min(FALLBACK_RETURN_CACHE_MARGIN_MS, lifeMs / 10);
	}

	/** A tokenizer that counts as `model`'s requests do: the agent's when it counts alike, else one kept for it. */
	#tokenizerFor(model: Model): Tokenizer {
		const live = this.#host.agent.tokenizer;
		if (live.countsAlike(model)) return live;
		if (!this.#returnTokenizer?.countsAlike(model)) this.#returnTokenizer = new Tokenizer(model);
		return this.#returnTokenizer;
	}

	#returnTokenizer: Tokenizer | undefined;

	/**
	 * The fallback a session held by `retry.fallbackReturn: compaction` stays on ({@link #stayingOn}), read as the next
	 * run's route request reads it; undefined when nothing holds the session (nothing is held while a retry saga is
	 * open) or when that fallback cools, so the router lets another model serve. A compaction is written there, so
	 * the requested model is not sent the whole context the hold keeps from it. `pending` is the request's own input
	 * (a handoff's instructions), which the hold's early return counts as it counts a run's.
	 */
	heldFallback(pending: readonly AgentMessage[] = []): Model | undefined {
		// The setting is read first: the compaction settings ask this, and a session without the hold builds no candidates.
		if (cfgRetryFallbackReturn.get(this.#host.settings) !== "compaction") return undefined;
		const requested = this.#host.requestedModel();
		if (!requested || this.#retryAttempt > 0) return undefined;
		const candidates = this.routeCandidates(requested);
		const held = this.#stayingOn(requested, candidates, pending);
		if (held === undefined || this.#host.modelRouter().cooldownOf(candidates[held]!) !== undefined) return undefined;
		return candidates[held]!.model;
	}

	/**
	 * What the router is asked for a run whose requested model is `requested`: its candidates
	 * ({@link routeCandidates}), the session's effort cap, and the session's own tests of a candidate. The agent's
	 * route hook and the record site ask this one request, so the route the record site
	 * counts on is the route the next run takes. `failed` is the reply the record site drops: the next run sends the
	 * context without it. While the session stays on a fallback ({@link #stayingOn}), the candidates before that
	 * fallback, the requested model first, serve only when no other can: among the candidates the usage check admits,
	 * so a held candidate's own usage still decides first. The hold leaves a failed call alone, which the setting must
	 * not change: nothing is held while a retry saga is open (`#retryAttempt`: the walk after a failure and the route
	 * of each retried run), and `options.hold: false` asks without the hold (the run of a continuation of a failed call,
	 * {@link FAILED_CALL_CONTINUE_SOURCES}).
	 */
	routeRequest(
		requested: Model,
		failed?: AssistantMessage,
		options?: RouteRequestOptions,
	): Omit<RouteRequest<RouteCandidate>, "signal"> {
		const candidates = this.routeCandidates(requested);
		const held =
			options?.hold === false || this.#retryAttempt > 0
				? undefined
				: this.#stayingOn(requested, candidates, options?.pending ?? []);
		const staying = new Set(candidates.slice(0, held ?? 0));
		const serving = this.#host.model();
		const servingRoute = serving && formatModelStringWithRouting(serving);
		const left = new Set<RouteCandidate>();
		if (this.#staysOnFallback(requested)) {
			const at = candidates.findIndex(candidate => formatModelStringWithRouting(candidate.model) === servingRoute);
			for (const candidate of candidates.slice(0, Math.max(0, at))) left.add(candidate);
		}
		const turnExcludes = (candidate: RouteCandidate): boolean => {
			const { model } = candidate;
			const route = formatModelStringWithRouting(model);
			return (
				left.has(candidate) ||
				this.#refusedInTurn(model) ||
				this.#heldRoutes.has(route) ||
				this.#cyberPolicyWalk.skips(model) ||
				// The retries of a turn are that turn, and a return belongs to the next one.
				(candidate.returning === true && this.isRetrying && !this.#walkStartedOver) ||
				// A provider quota bills only priced models; OpenCode Go's free models keep
				// answering once its usage limit is reached (issue #23359).
				(this.#spentQuotaProvider === model.provider &&
					candidate.requested !== true &&
					getModelPricingStatus(model) === "fixed")
			);
		};
		// A fallback whose window cannot hold the context is not moved to (issue #8065). The requested model and the
		// route that serves are asked whatever their occupancy: a context over their window compacts for them. A new
		// turn that no fitting model can serve now goes to another one too, where automatic compaction makes room.
		const router = this.#host.modelRouter();
		const usageAware = cfgRetryUsageAwareFallback.get(this.#host.settings);
		const mayCompact = !this.isRetrying && cfgCompactionEnabled.get(this.#host.settings);
		const fitting = new Map<RouteCandidate, boolean>();
		const fits = (candidate: RouteCandidate): boolean => {
			if (candidate.requested || formatModelStringWithRouting(candidate.model) === servingRoute) return true;
			let fit = fitting.get(candidate);
			if (fit === undefined) {
				fit = this.#host.contextFitsModel(candidate.model, failed);
				fitting.set(candidate, fit);
			}
			return fit;
		};
		let anotherFits: boolean | undefined;
		const unfit = (candidate: RouteCandidate): boolean => {
			if (fits(candidate)) return false;
			if (this.isRetrying) {
				const skipped = `${candidate.model.provider}/${candidate.model.id}`;
				if (!this.#contextFitRejections.includes(skipped)) this.#contextFitRejections.push(skipped);
			}
			if (!mayCompact) return true;
			anotherFits ??= candidates.some(
				other =>
					// A held session compacts on its fallback; it does not take the whole context back.
					!staying.has(other) && !turnExcludes(other) && router.cooldownOf(other) === undefined && fits(other),
			);
			return anotherFits;
		};
		const admitsUsage =
			options?.admitsUsage ??
			(usageAware
				? (candidate: RouteCandidate, signal: AbortSignal | undefined) => this.#admitsUsage(candidate, signal)
				: undefined);
		return {
			candidates,
			ceiling: model => (model ? this.#host.thinkingLevelCeiling(model) : undefined),
			excludes: candidate => turnExcludes(candidate) || unfit(candidate),
			// A candidate the hold puts back serves only when no candidate after it can, once its usage admits it, and
			// the hold is the reason it was passed over.
			admits:
				admitsUsage || staying.size > 0
					? async (candidate, signal) => {
							const admitted = admitsUsage ? await admitsUsage(candidate, signal) : true;
							if (admitted !== true || !staying.has(candidate)) return admitted;
							return {
								reserve: `${formatModelStringWithRouting(candidate.model)}${FALLBACK_HOLD_WAIT_REASON}`,
							};
						}
					: undefined,
		};
	}

	/**
	 * Whether the context the retry of a rate-limited request sends (without `dropped`, the failed turn it replaces) is
	 * too large to go to another model for that limit.
	 */
	#staysOnRateLimit(dropped?: AssistantMessage): boolean {
		return this.#host.contextTokens(dropped) > cfgRetryRateLimitFallbackMaxContextTokens.get(this.#host.settings);
	}

	/**
	 * Whether a rate limit on `model` would give the turn to another route now. The provider is then asked to hand a
	 * 429 back after one request (`StreamOptions.retryRateLimits`) instead of repeating it. It asks the router what the
	 * failed turn would ask ({@link #routeAfterFailure}), but reads no key, so a chain without one is found out by the
	 * first failure of a saga.
	 */
	hasRateLimitFallback(model: Model): boolean {
		const retrySettings = cfgRetry.get(this.#host.settings);
		if (!retrySettings.enabled || !retrySettings.modelFallback || this.#host.modelFallbackDisabled?.()) return false;
		if (!retryFallbackAdmits(retrySettings.fallbackOn, false) || this.#staysOnRateLimit()) return false;
		const route = formatModelStringWithRouting(model);
		const latest = this.#host.agent.state.messages.findLast(
			(message): message is AssistantMessage => message.role === "assistant",
		);
		const signer =
			!retrySettings.rateLimitWalksChain && latest?.provider === model.provider && latest.model === model.id
				? latest
				: undefined;
		const request = this.routeRequest(this.#host.requestedModel() ?? model, undefined, { hold: false });
		const answer = this.#host.modelRouter().chooseNow({
			...request,
			excludes: candidate => {
				const candidateRoute = formatModelStringWithRouting(candidate.model);
				return (
					candidateRoute === route ||
					this.#keylessRoutes.has(candidateRoute) ||
					(signer !== undefined && losesSignedThinking(signer, candidate.model)) ||
					request.excludes?.(candidate) === true
				);
			},
		});
		return answer.kind === "model";
	}

	/**
	 * The usage test of a route choice. The check before a model call judges the requested model
	 * ({@link maybeApplyUsageAwareFallback}); while a fallback serves, it is judged here as well, and after a move for
	 * its usage it is back as before only on a healthy reading. A model whose accounts have all spent their usage gets
	 * no request. One at its reserve, or held by a block that is no usage limit, serves when no candidate after it can.
	 */
	async #admitsUsage(
		candidate: RouteCandidate,
		signal: AbortSignal | undefined,
	): Promise<boolean | "reserve" | "spent"> {
		const route = formatModelStringWithRouting(candidate.model);
		const left = candidate.requested && this.#usageLeft?.route === route ? this.#usageLeft : undefined;
		if (candidate.requested && !left && !candidate.returning) return true;
		const health = await this.#readCandidateUsage(candidate.model, signal);
		if (left) {
			if (health) left.resetsAt = earliestUsageReset(health, Date.now());
			left.recovered = health?.state === "healthy";
		}
		if (health?.state !== "depleted" && health?.state !== "reserve") return !left || left.recovered || "spent";
		if (isUsageSpent(health)) return "spent";
		if (!candidate.requested && this.#usageReserveApproval?.model === route) return true;
		if (health.state === "depleted") return "reserve";
		return cfgRetryUsageReservePolicy.get(this.#host.settings) === "fail-closed" ? false : "reserve";
	}

	/** The requested model while another route serves: the session goes back to it, so it must read what that route writes. */
	retryFallbackPrimary(): Model | undefined {
		const requested = this.#host.requestedModel();
		return requested && !routedModelsAreEqual(requested, this.#host.model()) ? requested : undefined;
	}

	/** Checks whether a fallback selector remains in cooldown. */
	isRetryFallbackSelectorSuppressed(selector: RetryFallbackSelector): boolean {
		return this.#host.modelRegistry.isSelectorSuppressed(selector.raw);
	}

	/** Records the cooldown that should suppress a failing selector. */
	noteRetryFallbackCooldown(currentSelector: string, retryAfterMs: number | undefined, errorMessage: string): void {
		this.#host.modelRouter().recordFailure(currentSelector, { cause: "error", retryAfterMs, errorMessage });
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
	 * role the caller pins (by default the one of the fallback that serves), then the
	 * chain the CURRENT model owns when that is a different key.
	 */
	retryFallbackChainKeys(
		currentSelector: string,
		currentModel: Model | null | undefined = this.#host.model(),
		options?: { pinnedRole?: string; roleHint?: string },
	): string[] {
		// An explicitly supplied pin (even undefined) belongs to a separate owner, e.g. an advisor;
		// never inherit the main session's active fallback role for it.
		const pinned = options && "pinnedRole" in options ? options.pinnedRole : this.#routedFallback?.role;
		const current = this.resolveRetryFallbackRole(currentSelector, currentModel, options?.roleHint);
		if (!pinned) return current ? [current] : [];
		return current && current !== pinned ? [pinned, current] : [pinned];
	}

	/**
	 * Live session role for chain lookup, provided its assignment still matches the active model.
	 * Temporary switches record the `fallback` role; skipping them keeps the assigned role (e.g. a
	 * subagent's own, possibly empty, chain) once the session is back on that role's model.
	 */
	#liveRetryRoleHint(currentModel: Model | null | undefined): string | undefined {
		const role = this.#ownRole();
		if (!role || !currentModel) return undefined;
		const { model } = this.#resolveRole(role);
		return model && routedModelsAreEqual(model, currentModel) ? role : undefined;
	}

	/** Finds fallback candidates that follow the active selector. */
	findRetryFallbackCandidates(
		role: string,
		currentSelector: string,
		currentModel: Model | null | undefined = this.#host.model(),
		options?: { wrapAround?: boolean },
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
	 * The fallback the last usage check chose for the next run, its usage and key read: that run serves on it without
	 * asking the router again. Undefined once it cools.
	 */
	get usageFallback(): RouteCandidate | undefined {
		const fallback = this.#usageFallback;
		return fallback && this.#host.modelRouter().cooldownOf(fallback) === undefined ? fallback : undefined;
	}

	/** {@link usageFallback}, for the run that starts on it. */
	takeUsageFallback(): RouteCandidate | undefined {
		const fallback = this.usageFallback;
		this.#usageFallback = undefined;
		return fallback;
	}

	async #maybeApplyUsageAwareFallback(
		signal: AbortSignal,
		confirmer?: UsageFallbackConfirmer,
		options?: Pick<RouteRequestOptions, "hold">,
	): Promise<boolean> {
		this.#usageFallback = undefined;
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
			const condition = health.state === "reserve" ? "reserve reached" : "usage depleted";
			// The stop names the requested model, as the route hook's own `no_route` stop does.
			throw new UsageRefusalError(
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

		const currentRoute = formatModelStringWithRouting(currentModel);
		const request = this.routeRequest(this.#host.requestedModel() ?? currentModel, undefined, {
			...options,
			admitsUsage: async (candidate, candidateSignal) => {
				const state = (await this.#readCandidateUsage(candidate.model, candidateSignal))?.state;
				return state !== "depleted" && state !== "reserve";
			},
		});
		const fallback = await this.#host.modelRouter().choose({
			...request,
			excludes: candidate =>
				formatModelStringWithRouting(candidate.model) === currentRoute || request.excludes?.(candidate) === true,
			signal,
		});
		if (signal.aborted) return false;
		if (fallback.kind !== "model") {
			// No fallback stands in for this model any more, so its usage holds no run off it.
			if (!this.#fallbackRouted) this.#usageLeft = undefined;
			return false;
		}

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
					to: fallback.candidate.spelling ?? formatModelStringWithRouting(fallback.candidate.model),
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
		this.#usageFallback = fallback.candidate;
		const requested = this.#host.requestedModel() ?? currentModel;
		const returns =
			currentRoute === formatModelStringWithRouting(requested) &&
			getRetryFallbackRevertPolicy(this.#host.settings) === "cooldown-expiry";
		if (currentRoute === formatModelStringWithRouting(requested)) {
			this.#usageLeft = {
				route: currentRoute,
				resetsAt: earliestUsageReset(health, Date.now()),
				recovered: false,
			};
		}
		this.#lastFailureCause = {
			trigger: "usage-preflight",
			reason: describeUsageFallback(health, cfgRetryUsageReservePct.get(this.#host.settings), returns),
		};
		return true;
	}

	/** Whether the session serves on a fallback of its requested model. */
	get servesFallback(): boolean {
		return this.#fallbackRouted;
	}

	/**
	 * Reads the usage health of a candidate; undefined when the read fails (unknown usage fails open). A healthy
	 * read releases a sticky account that is not healthy when a sibling account is.
	 */
	async #readCandidateUsage(model: Model, signal?: AbortSignal): Promise<ModelUsageHealth | undefined> {
		let health: ModelUsageHealth;
		try {
			health = await this.#modelUsageHealth(model, signal);
		} catch (error) {
			logger.debug("Usage check of a route failed", {
				route: formatModelStringWithRouting(model),
				error: String(error),
			});
			return undefined;
		}
		if (signal?.aborted || health.state !== "healthy") return health;
		const selected = health.accounts.find(account => account.selected);
		if (selected && selected.state !== "healthy" && health.accounts.some(account => account.state === "healthy")) {
			this.#host.modelRegistry.authStorage.sessions.release(model.provider, this.#host.sessionId());
		}
		return health;
	}

	async #confirmUsageFallback(
		confirmer: UsageFallbackConfirmer,
		confirmation: UsageFallbackConfirmation,
		signal: AbortSignal,
	): Promise<boolean> {
		if (signal.aborted) return false;
		const aborted = Promise.withResolvers<boolean>();
		const onAbort = () => aborted.resolve(false);
		signal.addEventListener("abort", onAbort, { once: true });
		try {
			return await Promise.race([confirmer(confirmation, signal), aborted.promise]);
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	}

	/**
	 * Takes the route the next run goes to. While that is another than the requested model, the session's turns are
	 * fallback-routed; back on it, the fallback ends. The state moves at once, so a subscriber the switch notifies
	 * reads the new attribution. The returned step follows once the session serves the route: it records the move and
	 * announces it as `retry_fallback_applied`, with the failure the record site or the usage check left as its reason,
	 * else why the router passed over the routes before. A refusal credit the walk queued stays only while the run
	 * sends the request surface (system prompt, tools) it was refused with (`surfaceKept`, read after the event's
	 * listeners ran: one may rebuild the prompt).
	 */
	takeRoute(move: RouteMove): (surfaceKept: () => boolean) => Promise<void> {
		const { from, candidate, requested } = move;
		const failure = this.#lastFailureCause;
		this.#runFallback = undefined;
		this.#requestedChangedDuringRun = false;
		this.#lastFailureCause = undefined;
		const route = formatModelStringWithRouting(candidate.model);
		let follow: (() => Promise<void>) | undefined;
		if (!requested || route === formatModelStringWithRouting(requested)) {
			if (!routedModelsAreEqual(from, candidate.model)) follow = this.#returnToRequested(route, move);
		} else if (!this.#fallbackRouted || !from || formatModelStringWithRouting(from) !== route) {
			follow = this.#moveToFallback(route, move, requested, failure);
		}
		return async surfaceKept => {
			try {
				await follow?.();
			} finally {
				const { model } = candidate;
				const credit = this.#activeFallbackCreditRedemption;
				if (credit && (credit.targetSelector !== `${model.provider}/${model.id}` || !surfaceKept())) {
					this.#activeFallbackCreditRedemption = undefined;
				}
			}
		};
	}

	#moveToFallback(
		route: string,
		{ from, fromSelector, candidate, passedOver, capped }: RouteMove,
		requested: Model,
		failure: RetryFallbackCause | undefined,
	): () => Promise<void> {
		// A model the session served for an earlier request was not left for this fallback: the requested one was.
		const leavesServing = this.#fallbackRouted || routedModelsAreEqual(from, requested);
		const left = leavesServing
			? fromSelector
			: formatRetryFallbackSelector(requested, this.#host.requestedThinkingLevel());
		const cause = failure ?? (passedOver ? passedOverCause(passedOver) : undefined);
		const role = candidate.role ?? "fallback";
		const recorded = this.#routedFallback?.recorded === true || cause !== undefined;
		this.#markFallbackRouted();
		this.#routedFallback = { role, served: false, recorded };
		const reason =
			cause && (role === FIREWORKS_FAST_ROLE ? describeFastDegrade(cause) : describeFallbackCause(cause));
		this.#noteServingChange(left, leavesServing ? from : requested, reason);
		return async () => {
			if (cause) {
				this.#recordMove(route, { from: left, ...cause });
				for (const { route: cappedRoute, reason } of capped ?? []) {
					if (reason !== cause.reason)
						this.#recordMove(route, { from: cappedRoute, trigger: "effort-cap", reason });
				}
				// A thinking entry directly after a move reads as the fallback's own on a restore, so the person's level
				// takes that place before their next choice can.
				const newest = this.#host.sessionManager
					.getBranchView()
					.findLast(entry => entry.type === "thinking_level_change");
				if (newest?.type === "thinking_level_change") {
					this.#host.sessionManager.appendThinkingLevelChange(
						newest.thinkingLevel ?? undefined,
						newest.configured ?? undefined,
					);
				}
			}
			this.#host.settings.getStorage()?.recordModelUsage(route);
			await this.#host.emitSessionEvent({
				type: "retry_fallback_applied",
				from: left,
				to: candidate.spelling ?? route,
				role,
				reason,
			});
		};
	}

	/** The transcript keeps a move under the fallback role, which a restore passes over. */
	#recordMove(route: string, fallback: ModelFallbackCause): void {
		this.#host.sessionManager.appendModelChange(route, EPHEMERAL_MODEL_CHANGE_ROLE, { fallback });
	}

	/**
	 * Ends the fallback the session served on. The transcript keeps the return after a recorded move, so a reader
	 * of the newest entry reports the requested model, not the fallback.
	 */
	#returnToRequested(route: string, { from, fromSelector }: RouteMove): (() => Promise<void>) | undefined {
		const returning = this.#fallbackRouted;
		const recorded = this.#routedFallback?.recorded === true;
		const recovered = this.#usageLeft?.recovered === true;
		this.endFallback();
		if (!returning) return undefined;
		this.#noteServingChange(fromSelector, from, "The primary model is available again.");
		return async () => {
			if (recorded) {
				this.#host.sessionManager.appendModelChange(route, EPHEMERAL_MODEL_CHANGE_ROLE, { fallbackReturn: true });
			}
			this.#host.settings.getStorage()?.recordModelUsage(route);
			if (!recovered) return;
			await this.#host.emitSessionEvent({
				type: "notice",
				level: "info",
				message: `Back on ${route}: its usage recovered.`,
			});
		};
	}

	/** Records that a fallback's move left `fromSelector`, for the notice {@link #announceServingChange} gives. */
	#noteServingChange(fromSelector: string, from: Model | undefined, reason: string | undefined): void {
		if (!cfgRetryFallbackNotice.get(this.#host.settings)) return;
		const sessionId = this.#host.sessionManager.getSessionId();
		const pending = this.#servingChange?.sessionId === sessionId ? this.#servingChange : undefined;
		this.#servingChange = pending ?? {
			fromSelector,
			fromIdentity: from ? formatModelStringWithRouting(from) : fromSelector,
			reason,
			sessionId,
		};
	}

	/**
	 * Gives the session's context one notice for a change of serving model, once a turn has been served on the new
	 * one. A move that ended on the model the context already names, a switch no fallback caused (`/model`), and a
	 * move made in another transcript add nothing.
	 */
	#announceServingChange(served: ServingModel): void {
		if (!cfgRetryFallbackNotice.get(this.#host.settings)) return;
		const identity = served.modelIdentity ?? served.selector;
		const sessionId = this.#host.sessionManager.getSessionId();
		const change = this.#servingChange?.sessionId === sessionId ? this.#servingChange : undefined;
		this.#servingChange = undefined;
		const named =
			(this.#contextServing?.sessionId === sessionId ? this.#contextServing.identity : undefined) ??
			change?.fromIdentity;
		this.#contextServing = { identity, sessionId };
		if (!change || named === identity) return;
		const reason = change.reason?.trim();
		this.#host.queueHiddenNextTurnMessage?.({
			customType: MODEL_FALLBACK_NOTICE_TYPE,
			content: prompt.render(modelFallbackNoticeTemplate, {
				from: change.fromSelector,
				to: served.selector,
				reason: reason ? escapeHarnessTags(previewLine(reason, MODEL_FALLBACK_REASON_MAX_CHARS)) : undefined,
			}),
			details: { from: change.fromSelector, to: served.selector },
		});
	}

	/** Forgets the fallback the session served on: another transcript or another requested model has none yet. */
	endFallback(): void {
		this.#fallbackRoutedFor = undefined;
		this.#routedFallback = undefined;
		this.#usageLeft = undefined;
		this.#spentQuotaProvider = undefined;
	}

	/**
	 * The requested model changed: the session no longer serves on a fallback of the model before. A run in flight
	 * keeps the route its hook chose, so the turns it still serves stay that fallback's ({@link #runFallback}).
	 */
	onRequestedModelChanged(runInFlight: boolean): void {
		const routed = this.#routedFallback;
		if (!runInFlight) {
			this.#runFallback = undefined;
		} else if (routed && this.#fallbackRouted) {
			this.#runFallback = { routed, sessionId: this.#host.sessionManager.getSessionId() };
		}
		this.#requestedChangedDuringRun = runInFlight;
		this.#requestedChangedAt = Date.now();
		this.#usageFallback = undefined;
		this.#pinnedRole = undefined;
		this.#cyberPolicyWalk = new RefusalWalk();
		this.endFallback();
		this.#lastFailureCause = undefined;
		this.#servingChange = undefined;
	}

	/**
	 * Reads the route state that {@link onRequestedModelChanged} resets and {@link takeRoute} moves, for a requested model
	 * whose route may still fail to install. The returned step puts that state back, so the session keeps the fallback it
	 * served on; the step a route's announcement takes after it serves never ran.
	 */
	holdRouteState(): () => void {
		const runFallback = this.#runFallback;
		const requestedChangedDuringRun = this.#requestedChangedDuringRun;
		const requestedChangedAt = this.#requestedChangedAt;
		const usageFallback = this.#usageFallback;
		const pinnedRole = this.#pinnedRole;
		const cyberPolicyWalk = this.#cyberPolicyWalk;
		const fallbackRoutedFor = this.#fallbackRoutedFor;
		const routedFallback = this.#routedFallback;
		const usageLeft = this.#usageLeft;
		const spentQuotaProvider = this.#spentQuotaProvider;
		const lastFailureCause = this.#lastFailureCause;
		const servingChange = this.#servingChange;
		return () => {
			this.#runFallback = runFallback;
			this.#requestedChangedDuringRun = requestedChangedDuringRun;
			this.#requestedChangedAt = requestedChangedAt;
			this.#usageFallback = usageFallback;
			this.#pinnedRole = pinnedRole;
			this.#cyberPolicyWalk = cyberPolicyWalk;
			this.#fallbackRoutedFor = fallbackRoutedFor;
			this.#routedFallback = routedFallback;
			this.#usageLeft = usageLeft;
			this.#spentQuotaProvider = spentQuotaProvider;
			this.#lastFailureCause = lastFailureCause;
			this.#servingChange = servingChange;
		};
	}

	/** Ends the turn the route hook stopped before any request: `message` is kept, and an open retry saga closes. */
	async endTurnOnRouteStop(message: AssistantMessage, stop: AgentRouteStop): Promise<void> {
		if (this.#retryAttempt === 0) return this.persistTerminalEmptyErrorTurn(message);
		await this.#closeRetrySaga(
			{ success: false, attempt: this.#retryAttempt, finalError: stop.reason },
			{ terminalTurn: message, retryErrors: { status: "superseded" } },
		);
	}

	/**
	 * The one record site's choice after a failure that walks, made before anything is recorded, so no
	 * same-model retry goes to a route it just cooled:
	 * - `switch`: another candidate of the requested model's chain can serve now: the failed route's cooldown is
	 *   recorded, and the next run's route hook serves the turn on that candidate;
	 * - `await`: none can now but one is cooling, and no same-model retry is worth taking: the cooldown
	 *   is recorded and the next run's hook waits for the soonest cooldown within `retry.maxDelayMs`, or
	 *   ends the turn with the retryable `model_cooldown` stop past it;
	 * - `same`: none can serve now and the policy retries the failed model, rather than wait for a cooling one
	 *   (`sameModelRetry`) or when no other route can serve at all (`retriesFailedRoute`): nothing is recorded,
	 *   since the hook would pass the cooling route over;
	 * - `end`: no other route can serve and none is cooling, and no same-model retry follows: the cooldown is
	 *   recorded, and the policy ends the turn. With no other candidate at all, a usage limit is recorded as walk-only
	 *   (`RouteFailure.walkOnly`), so the session's next prompt goes to its model;
	 * - `cancelled`: an abort stopped the key reads.
	 *
	 * The route the walk leaves, the requested model included, is held back for the rest of the saga (`#heldRoutes`),
	 * so a turn whose routes keep failing ends; after a long usage limit alone the walk starts over, on what is left
	 * once it cools down. While the signer of the latest reply's thinking is retried, or a live refusal credit can be
	 * redeemed, a same-provider Anthropic model that cannot read that thinking is held back too, and a switch to a
	 * credit target queues the credit's redemption.
	 */
	async #routeAfterFailure(
		failed: AssistantMessage,
		serving: Model,
		options: {
			/** The policy takes another attempt on the failed route rather than wait for a cooling one. */
			sameModelRetry: boolean;
			/** The policy takes another attempt on the failed route when no other route can serve. */
			retriesFailedRoute: boolean;
			failure: RouteFailure;
			refusalWalk: boolean;
			preserveFailedTurn: boolean;
		},
	): Promise<RouteAfterFailure> {
		const router = this.#host.modelRouter();
		// A verdict on the content says nothing of the model: it takes no cooldown.
		const contentRefused = AIError.isCyberPolicyRefusal(failed);
		const failedRoute = formatModelStringWithRouting(serving);
		const requested = this.#host.requestedModel() ?? serving;
		const request = this.routeRequest(requested, options.preserveFailedTurn ? undefined : failed);
		const candidates = [...request.candidates];
		if (!candidates.some(candidate => formatModelStringWithRouting(candidate.model) !== failedRoute)) {
			if (options.retriesFailedRoute) return "same";
			const { failure } = options;
			if (!contentRefused) {
				router.recordFailure(serving, failure.cause === "usage" ? { ...failure, walkOnly: true } : failure);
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
		const creditLive = (): boolean => creditHandle !== undefined && Date.now() < creditHandle.expiresAt;
		// Redeeming Anthropic fallback credit replays the refused request's frozen
		// body; the server validates thinking blocks across the boundary itself
		// using the credit token.
		const canRedeem = (model: Model): boolean =>
			creditLive() &&
			model.api === "anthropic-messages" &&
			model.provider === failed.provider &&
			creditTargets.includes(model.id);
		// Holding a sibling Anthropic candidate back is only worth it while another
		// attempt on the model that signed the replayed thinking follows. Any other
		// failure has no source model to go back to.
		const signerRetryRemains =
			options.sameModelRetry &&
			latestAssistant !== undefined &&
			serving.provider === latestAssistant.provider &&
			serving.id === latestAssistant.model;
		// The credit holds the other Claude models back only while one of its targets can serve now.
		let creditTargetServes = false;
		const refusalKeepsCredit = (): boolean => creditTargetServes && creditLive();
		const excluded = (candidate: RouteCandidate): boolean =>
			formatModelStringWithRouting(candidate.model) === failedRoute || request.excludes?.(candidate) === true;
		// Anthropic signatures and redacted blocks are model-bound, while the latest
		// assistant response must remain byte-identical: a same-provider model switch
		// satisfies neither constraint, and a cross-provider candidate's message
		// transform can demote the foreign thinking safely. A refusal makes no
		// attempt on the signer: Anthropic's documented retry for one resends
		// the history unchanged on another Claude model, which drops the thinking
		// blocks it cannot read (preserved thinking, "Switching models
		// mid-conversation"). While its fallback credit can still be redeemed, only
		// the credit's targets pass, so an earlier non-target entry cannot forfeit it.
		// An Anthropic-compatible proxy that will not verify a sibling model's
		// signature is covered by the transport: the `Invalid signature in thinking
		// block` 400 escalates to a retry that replays no thinking and succeeds.
		const held = (model: Model): boolean =>
			(signerRetryRemains || refusalKeepsCredit()) &&
			!canRedeem(model) &&
			!!latestAssistant &&
			losesSignedThinking(latestAssistant, model);
		const controller = this.#armRetryWait();
		let answer: RouteAnswer<RouteCandidate>;
		try {
			if (options.refusalWalk && creditLive()) {
				const redeemer = await router.choose({
					...request,
					candidates,
					excludes: candidate => !canRedeem(candidate.model) || excluded(candidate),
					signal: controller.signal,
				});
				creditTargetServes = redeemer.kind === "model";
			}
			answer = await router.choose({
				...request,
				candidates,
				throwOnKeyError: true,
				excludes: candidate => excluded(candidate) || held(candidate.model),
				signal: controller.signal,
			});
		} finally {
			if (this.#retryAbortController === controller) this.#retryAbortController = undefined;
		}
		if (answer.kind === "aborted" || controller.signal.aborted) return "cancelled";
		if (answer.kind === "none") {
			for (const { model } of answer.keyless ?? []) this.#keylessRoutes.add(formatModelStringWithRouting(model));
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
		if (outcome === "same") return outcome;
		if (!contentRefused) router.recordFailure(serving, options.failure);
		if (outcome === "end") return outcome;
		this.#lastFailureCause = failedTurnFallbackCause(failed);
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
	 * Requires the base model to exist in the registry, and a session that is
	 * not held to its own chain: that list may not name the base model. A session
	 * held to its named model (fallback disabled) never leaves Fast either.
	 */
	isFireworksFastFallbackEligible(message: AssistantMessage): boolean {
		const model = this.#activeFireworksFastModel();
		if (!model || this.#exclusiveRetryFallbackRole !== undefined || this.#host.modelFallbackDisabled?.() === true) {
			return false;
		}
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
	 * exhibits (compaction's job), classifier refusals (chain consult is handled
	 * on the retryable path with `pinFallback`), and turns that already emitted
	 * replay-unsafe output.
	 */
	isHardErrorFallbackEligible(message: AssistantMessage): boolean {
		if (message.stopReason !== "error" || message.heldByModelCallGuard) return false;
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
		const route = formatModelStringWithRouting(model);
		return this.routeCandidates(this.#host.requestedModel() ?? model).some(candidate => {
			const candidateRoute = formatModelStringWithRouting(candidate.model);
			return candidateRoute !== route && !this.#heldRoutes.has(candidateRoute);
		});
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
	 * The model a usage fallback stands in for while the session runs the fallback, or
	 * `undefined` when no usage fallback is active.
	 */
	get preferredModel(): PreferredModel | undefined {
		const left = this.#usageLeft;
		const requested = this.#host.requestedModel();
		if (!left || !requested || !this.#fallbackRouted) return undefined;
		if (left.route !== formatModelStringWithRouting(requested)) return undefined;
		return { selector: left.route, returns: !this.#staysOnFallback(requested), resetsAt: left.resetsAt };
	}

	#parseRetryAfterMsFromError(errorMessage: string): number | undefined {
		// Single call into the provider-aware parser: it merges every supported
		// form (account resets, retry-after-ms, legacy retry-after /
		// x-ratelimit-reset text) by longest-wins, so a shorter reset phrase
		// can never shadow a longer retry signal carried in the same message.
		const model = this.#host.model();
		return extractProviderRetryHint(model?.provider, errorMessage, model?.baseUrl);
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
		const serving = this.#host.model();
		if (serving) this.#cyberPolicyWalk.note(serving, message);

		const generation = this.#host.promptGeneration();
		if (this.#retryCancelRequested && this.#retryAttempt > 0) {
			// The user cancelled this saga while its retried request was in flight: end it with that failure.
			await this.#closeRetrySaga(
				{ success: false, attempt: this.#retryAttempt, finalError: message.errorMessage },
				{ terminalTurn: message },
			);
			return false;
		}
		if (this.#retryAttempt === 0) {
			this.#genericAbortStreak = 0;
			this.#keyCommandFailureStreak = 0;
			this.#refusalRetries.clear();
			this.#retryCancelRequested = false;
			this.#retryContinuation++;
		}
		this.#retryAttempt++;
		this.#retriedFailure = message;
		// A reply that ended before this point settles as an older one (onAssistantSettledSuccessfully).
		this.#repliesEndedAtAttempt = this.#repliesEnded;
		this.#genericAbortStreak =
			message.errorMessage !== undefined && Object.hasOwn(GENERIC_ABORT_MESSAGES, message.errorMessage)
				? this.#genericAbortStreak + 1
				: 0;
		this.#keyCommandFailureStreak = isApiKeyCommandFailureMessage(message.errorMessage)
			? this.#keyCommandFailureStreak + 1
			: 0;

		// The saga's promise, made on its first attempt, which waitForRetry() awaits. One
		// promise per saga: a saga whose end is still running has given up its resolver
		// (#takeRetrySaga), so a saga that starts meanwhile makes a promise of its own.
		if (!this.#retryResolve) {
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#retryPromise = promise;
			this.#retryResolve = resolve;
		}

		// All attempts on the current model are spent. Don't fail yet: the
		// fallback chain below gets one last consult. Credential rotation can
		// consume the entire budget without the fallback branch ever running
		// (every rotation sets switchedCredential and skips it), so without
		// this last resort a provider-wide usage cap never fails over to the
		// configured chain.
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
		const sessionRetriesExhausted =
			this.#retryAttempt > maxRetries ||
			this.#genericAbortStreak > GENERIC_ABORT_MAX_RETRIES ||
			this.#keyCommandFailureStreak > KEY_COMMAND_MAX_RETRIES;
		const retryBudgetExhausted = transportRetriesExhausted || sessionRetriesExhausted;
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
		const rateLimitReason = parseRateLimitReason(errorMessage);
		// A rate limit is a cap the next attempt on this model re-hits, so
		// retry.rateLimitWalksChain lets it skip the signed-thinking deferral in
		// #routeAfterFailure and walk the chain at once. A chain entry may sit
		// under a different cap; when it shares this one, its own failure walks the
		// chain on. Off (the default) the deferral holds for a rate limit too.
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
		let parsedRetryAfterMs = staleUsageLimit ? undefined : this.#parseRetryAfterMsFromError(errorMessage);
		// `x-should-retry: false` on a rate limit rules out a replay before its wait, not after it: with no other route
		// to serve, the turn waits on its model, the stated time or the limit's usual window, within the session's budget.
		const waitsOutRateLimit =
			transportRetriesExhausted &&
			!sessionRetriesExhausted &&
			message.errorStatus === 429 &&
			!AIError.is(id, AIError.Flag.UsageLimit);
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
		// window is a guess, so it never runs past retry.maxDelayMs: the fail-fast
		// cap below is for stated waits, and a guess over the cap would end the
		// turn, or walk the chain, on a wait that nobody asked for.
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
		let routeAfterFailure: RouteAfterFailure | undefined;
		// The next run's route hook moves the turn off this model.
		let switchedModel = false;
		this.#contextFitRejections = [];
		// Set when a usage-limit error pinned the wait to credential
		// availability — suppresses the generic retry-after bump below.
		let usageLimitWaitMs: number | undefined;
		// Whether a provider gave that wait (its error text, a usage report, an earlier timed block), rather than a heuristic.
		let usageLimitWaitStated = false;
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
			// A second failure of the same account means that the switch claimed before never left it: selection can
			// refuse a sibling that the rotation check calls free (a plan gate, which writes no block) and serve this
			// account again. To trust the claim again would ask it without a wait until the budget is spent.
			const failedCredentialId = message.credentialId;
			const repeatedCredential =
				failedCredentialId !== undefined && this.#usageLimitFailedCredentialIds.has(failedCredentialId);
			if (failedCredentialId !== undefined) this.#usageLimitFailedCredentialIds.add(failedCredentialId);
			const rotated = recordedUsageLimitOutcome.switchedCredential && !retryBudgetExhausted && !repeatedCredential;
			let restored = false;
			if (!rotated) {
				const resetAbortController = this.#armRetryWait();
				const startedAtMs = Date.now();
				const unblockAtMs = parsedRetryAfterMs === undefined ? undefined : startedAtMs + parsedRetryAfterMs;
				try {
					for (let attempt = 0; ; attempt++) {
						const result = await this.#host.maybeAutoRedeemReset(unblockAtMs);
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
					return this.#endCancelledRetry();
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
				usageLimitWaitStated =
					parsedRetryAfterMs !== undefined || recordedUsageLimitOutcome.reportResetAtMs !== undefined;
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
					if (priorRemainingMs > usageLimitWaitMs) {
						usageLimitWaitMs = priorRemainingMs;
						usageLimitWaitStated = true;
					}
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
						if (blockedRemainingMs > usageLimitWaitMs) {
							usageLimitWaitMs = blockedRemainingMs;
							usageLimitWaitStated =
								recordedUsageLimitOutcome.reportResetAtMs !== undefined ||
								recordedUsageLimitOutcome.priorBlockedUntilTimed === true;
						}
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
			usageLimitWaitMs = undefined;
			siblingAvailabilityWaitMs = undefined;
			switchedCredential = false;
			delayMs = calculateRetryBackoffDelayMs(retrySettings.baseDelayMs, this.#retryAttempt);
		}
		const allowModelFallback = options?.allowModelFallback !== false && !this.#host.modelFallbackDisabled?.();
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
						error: message.errorClassificationMessage ?? errorMessage,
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
				return this.#endCancelledRetry();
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
		// An empty Anthropic balance is asked again on its own short wait, not after the quota heuristic's.
		const emptyBalance = !staleUsageLimit && isCreditBalanceTooLow(errorMessage);
		if (emptyBalance && !switchedCredential) {
			delayMs = calculateCreditBalanceBackoffMs(parsedRetryAfterMs, maxDelayMs);
		}
		// Any other out-of-credit account has no reset to wait for. Even when the
		// 30-minute quota heuristic fits the cap, only a fallback can recover it.
		const billingCap = !staleUsageLimit && !emptyBalance && isBillingCapUsageLimit(message.errorStatus, errorMessage);
		const exceedsDelayCap = (waitMs: number): boolean => {
			const waitForUsageReset =
				retrySettings.waitForUsageReset === true &&
				recordedUsageLimitOutcome !== undefined &&
				(parsedRetryAfterMs !== undefined || recordedUsageLimitOutcome.reportResetAtMs !== undefined) &&
				effectiveUsageLimitWaitMs !== undefined &&
				waitMs <= effectiveUsageLimitWaitMs;
			return maxDelayMs > 0 && waitMs > maxDelayMs && !waitForUsageReset;
		};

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

		// A refusal before any output and one mid-stream share this per-model allowance. The demoted-reasoning
		// repair above changes the request, so it consumes no unchanged resend.
		const refusalWalkKey = currentSelector === undefined ? undefined : this.#refusalWalkKey(currentSelector);
		const refusalRetries = refusalWalkKey === undefined ? 0 : (this.#refusalRetries.get(refusalWalkKey) ?? 0);
		const sameModelRefusalRetry =
			classifierRefusal &&
			!accountPolicyDenial &&
			!stripDemotedReasoning &&
			!retryBudgetExhausted &&
			refusalWalkKey !== undefined &&
			!this.#refusalWalkTried.has(refusalWalkKey) &&
			refusalRetries < CLASSIFIER_REFUSAL_SAME_MODEL_RETRIES;
		if (sameModelRefusalRetry) {
			this.#refusalRetries.set(refusalWalkKey, refusalRetries + 1);
			delayMs = 0;
			logger.info("Classifier refusal; resending the request unchanged to the same model", {
				model: refusalWalkKey,
				resend: refusalRetries + 1,
			});
		}

		if (
			!staleOpenAIResponsesReplayError &&
			!switchedCredential &&
			!stripDemotedReasoning &&
			!sameModelRefusalRetry &&
			refusalWalkKey !== undefined &&
			currentModel
		) {
			// The retry budget bounds same-model retries against a failing provider. It does
			// not bound a classifier refusal's walk: once the refused model's own retries above
			// are spent, the next model in the chain is one request away and often answers, and
			// stopping the walk at the budget would end the turn with models left untried.
			//
			// The budget was also what terminated the walk: chains that name each other
			// alternate rather than loop in place, and every hop used
			// to spend an attempt. The walk is bounded here instead — a refusal visits any
			// one model at most once per turn, so A -> B -> A terminates whatever the
			// chains say. Outside refusals `#heldRoutes` bounds the same walk, so an
			// expired cooldown cannot route back to a model the saga left
			// once its switch has reset the retry budget.
			const refusalWalkRepeats = classifierRefusal && this.#refusalWalkTried.has(refusalWalkKey);
			// Whether the code below makes another attempt on this model that can
			// succeed. Each term is a branch below that, with no switch, ends the turn
			// instead: a spent budget, a refusal or account-policy denial, a
			// hard-error or Fast-degrade consult the classifier would not retry, a
			// wait past the fail-fast cap.
			const sameModelRetryAvailable =
				(!retryBudgetExhausted || waitsOutRateLimit) &&
				!classifierRefusal &&
				!accountPolicyDenial &&
				!((options?.fireworksFastFallback || options?.hardErrorFallback) && !this.isRetryableError(message)) &&
				!billingCap &&
				!exceedsDelayCap(
					usageLimitWaitMs === undefined && parsedRetryAfterMs && parsedRetryAfterMs > delayMs
						? parsedRetryAfterMs
						: delayMs,
				);
			const rateLimited = message.errorStatus === 429 && !AIError.is(id, AIError.Flag.UsageLimit);
			// A Fireworks Fast failure walks to its Standard model whatever the role-fallback
			// setting says: degrading to Standard is intrinsic to the Fast contract (speed
			// best-effort) and triggers on hard router errors the generic retry
			// classifier would otherwise reject.
			const walks =
				allowModelFallback &&
				((retrySettings.modelFallback &&
					retryFallbackAdmits(retrySettings.fallbackOn, AIError.is(id, AIError.Flag.UsageLimit)) &&
					!staleUsageLimit &&
					!thinkingLoop &&
					!sameModelSteerReplay &&
					(!waitForSiblingCredential || billingCap || emptyBalance) &&
					!refusalWalkRepeats &&
					!(rateLimited && this.#staysOnRateLimit(preserveFailedTurn ? undefined : message)) &&
					!connectionHold) ||
					options?.fireworksFastFallback === true);
			if (walks) {
				if (classifierRefusal) {
					this.#refusalWalkTried.add(refusalWalkKey);
					// The walk passes over an entry by the model it resolves to, so the
					// model in use is recorded, not only its selector.
					this.#recordRefusedModel(currentModel);
				}
				if (longUsageLimitFallback) {
					this.#spentQuotaProvider = currentModel.provider;
					this.#heldRoutes.clear();
					this.#walkStartedOver = true;
				}
				// A usage-limit wait already knows when this provider can serve
				// the session again (report reset, merged credential block,
				// sibling unblock); cooling down for less sends the return back
				// to a still-exhausted primary. A switched credential means a
				// sibling is free now, and that wait covers only the spent one.
				const usageCooldownMs = recordedUsageLimitOutcome?.switchedCredential ? undefined : usageLimitWaitMs;
				routeAfterFailure = await this.#routeAfterFailure(message, currentModel, {
					// Under `retry.rateLimitWalksChain` a rate limit counts as no attempt:
					// the retry re-hits the same cap, while a chain entry may sit under a
					// different one.
					sameModelRetry: sameModelRetryAvailable && !sourceRateLimited && !waitsOutRateLimit,
					retriesFailedRoute: sameModelRetryAvailable,
					failure: classifierRefusal
						? { cause: "refusal", errorMessage }
						: {
								cause: AIError.is(id, AIError.Flag.UsageLimit) ? "usage" : "error",
								retryAfterMs: usageCooldownMs ?? parsedRetryAfterMs,
								estimated: usageCooldownMs !== undefined && !usageLimitWaitStated,
								errorMessage,
							},
					refusalWalk: classifierRefusal,
					preserveFailedTurn,
				});
				if (routeAfterFailure === "cancelled") return this.#endCancelledRetry();
				switchedModel = routeAfterFailure === "switch" || routeAfterFailure === "await";
			}
			if (switchedModel) {
				this.#usageLimitFailedCredentialIds.clear();
				delayMs = 0;
			} else if (usageLimitWaitMs === undefined && parsedRetryAfterMs && parsedRetryAfterMs > delayMs) {
				delayMs = parsedRetryAfterMs;
			}
		}

		const terminalCause = poolUnavailableReason ? `${errorMessage}\n\n${poolUnavailableReason}` : errorMessage;
		const reasoningRefusal = classifierRefusal && message.stopDetails?.category === "reasoning_extraction";
		const terminalError = reasoningRefusal
			? `${terminalCause}\n\nUse /handoff --local to save your task and recorded tool activity for a fresh session without another model call.`
			: terminalCause;

		// Log the skips even when recovery waits or succeeds without a final error.
		const fitSkipped =
			this.#contextFitRejections.length > 0
				? `Fallback skipped for context fit: ${this.#contextFitRejections.join(", ")}.`
				: undefined;
		if (fitSkipped) logger.warn(fitSkipped, { sessionId });
		const withFitSkipped = (error: string): string => (fitSkipped ? `${error}\n\n${fitSkipped}` : error);
		if (retryBudgetExhausted && staleUsageLimit) {
			// The spent attempts and their backoff belong to the replaced provider.
			// Give the selected model its first request without inheriting the old
			// provider's fail-fast cap or reset window.
			this.#retryAttempt = 1;
			delayMs = 0;
		} else if (retryBudgetExhausted) {
			if (!switchedModel && !switchedCredential && !waitsOutRateLimit) {
				const attempt = this.#retryAttempt - 1;
				await this.#closeRetrySaga(
					{ success: false, attempt, finalError: withFitSkipped(terminalError) },
					{
						terminalTurn: message,
						// A transport-exhausted failure was never retried here; its own message already says what happened.
						failureText:
							transportRetriesExhausted && attempt === 0
								? terminalError
								: `Retry budget exhausted after ${attempt} ${attempt === 1 ? "retry" : "retries"}: ${terminalError}`,
						retryErrors: { status: "superseded" },
					},
				);
				return false;
			}
			// A fallback model that can serve now gets a fresh retry budget; a wait for
			// a cooling one keeps the count. Credential rotation
			// instead keeps the cumulative attempt count while bypassing the
			// same-route budget: every distinct account must be tried first.
			if (routeAfterFailure === "switch") {
				this.#retryAttempt = 1;
				this.#genericAbortStreak = 0;
				this.#keyCommandFailureStreak = 0;
			}
		}
		if (
			(accountPolicyDenial || (classifierRefusal && !sameModelRefusalRetry && !stripDemotedReasoning)) &&
			!switchedCredential &&
			!switchedModel
		) {
			const failureText = poolUnavailableReason || reasoningRefusal ? terminalError : undefined;
			// A prior attempt in this saga already announced `auto_retry_start`
			// (retryAttempt was incremented for each call to this method, so > 1
			// means at least one earlier attempt started the loop) but this
			// attempt is not going to retry — the saga must close with its own
			// `auto_retry_end` so subscribers tracking retry-outstanding state
			// (e.g. suppressing a duplicate error toast) don't stay latched on
			// an announcement that never resolves.
			if (this.#retryAttempt > 1) {
				await this.#closeRetrySaga(
					{ success: false, attempt: this.#retryAttempt - 1, finalError: withFitSkipped(terminalError) },
					{ terminalTurn: message, failureText },
				);
			} else {
				const saga = this.#takeRetrySaga();
				try {
					if (failureText !== undefined) await this.#rewordFailure(message, failureText);
				} finally {
					saga.release();
				}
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
					{ success: false, attempt: this.#retryAttempt - 1, finalError: withFitSkipped(errorMessage) },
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
			await this.#closeRetrySaga(
				{
					success: false,
					attempt,
					// A billing cap has no wait to report — the account is out of
					// money — so the message the user acts on is the provider's own.
					finalError: billingCap
						? errorMessage
						: `${delayMs === parsedRetryAfterMs ? "Provider requested" : "Retry requires"} ${Math.ceil(delayMs)}ms wait, exceeds retry.maxDelayMs (${maxDelayMs}ms).${fitSkipped ? ` ${fitSkipped}` : ""} Original error: ${errorMessage}`,
				},
				{ terminalTurn: message },
			);
			return false;
		}

		await this.#recordPendingRetryError(message, id, { switchedCredential, switchedModel, delayMs });
		// Quota resets elapse while the machine sleeps; capture the deadline before event delivery.
		const usageResetDeadline = AIError.is(id, AIError.Flag.UsageLimit) ? Date.now() + delayMs : undefined;

		await this.#host.emitSessionEvent({
			type: "auto_retry_start",
			attempt: this.#retryAttempt,
			maxAttempts: maxRetries,
			delayMs,
			errorMessage,
			errorId: message.errorId,
		});
		if (this.#retryCancelRequested || this.#host.abortInProgress() || this.#host.promptGeneration() !== generation) {
			return this.#endCancelledRetry();
		}

		// Resolved stream-stall tools and proven-unexecuted malformed/refused
		// calls keep their assistant/result pair. Continuation then sees explicit
		// synthetic results and cannot repeat a side effect.
		let droppedTurnRecorded: Promise<void> | undefined;
		// A committed-text 429 stores a continue reminder once the backoff ends. Where it follows the kept turn, it keeps
		// the turn in every rebuilt context whether or not its mark was stored, so the lost mark is told only after the
		// reminder is placed, and only when the reminder does not keep the turn (a stop during the wait, a newer prompt,
		// or a run that answered during the backoff and stands between them). The reminder is an appended record, whose
		// failed write `flush()` and `close()` report like every entry's.
		const continuesWithReminder = options?.continueCommittedText === true && isTextOnlyTurn(message);
		let untoldMarkLoss: string | undefined;
		if (preserveFailedTurn) {
			const lost = await this.#recordKeptTurn(message);
			if (lost !== undefined && continuesWithReminder) untoldMarkLoss = lost;
			else if (lost !== undefined) this.#tellKeptTurnLost(message, lost);
		} else {
			this.removeAssistantMessageFromActiveContext(message, "auto-retry");
			// A retry that ends without an answer records nothing on the turn, so the drop is recorded now. It waits
			// for the turn to be stored, which must not delay the backoff.
			droppedTurnRecorded = this.recordTurnIfDropped(message);
		}

		this.#maybeInjectMalformedFunctionCallRedirect(id, maxRetries, preserveFailedTurn, switchedModel);

		// Quota waits follow the wall clock; ordinary backoff stays monotonic.
		const retryAbortController = this.#armRetryWait();
		const backOff = (signal: AbortSignal): Promise<unknown> => {
			if (usageResetDeadline === undefined) return sleepLong(delayMs, signal);
			if (usageResetWait && !staleUsageLimit) return usageResetWait.until(usageResetDeadline, signal);
			return sleepUntil(usageResetDeadline, signal);
		};
		const providerAskedForWait =
			usageResetDeadline !== undefined || (parsedRetryAfterMs !== undefined && parsedRetryAfterMs >= delayMs);
		const silence = this.#silence;
		try {
			if (silence && !providerAskedForWait) {
				await silence.bound(retryAbortController.signal, (signal, pause) => {
					pause.sent();
					return backOff(signal);
				});
			} else {
				await backOff(retryAbortController.signal);
			}
		} catch {
			if (untoldMarkLoss !== undefined) this.#tellKeptTurnLost(message, untoldMarkLoss);
			if (this.#retryAbortController !== retryAbortController) {
				return false;
			}
			if (silence?.over && !retryAbortController.signal.aborted) {
				this.#retryAbortController = undefined;
				await droppedTurnRecorded;
				// The turn left the context for its retry: without this, `omp -p` reads a run without an error.
				this.#host.retainTerminalFailure(message);
				await this.giveUpUnanswered(message);
				return false;
			}
			// Aborted during sleep - emit end event so UI can clean up
			return this.#endCancelledRetry();
		}
		if (this.#retryAbortController === retryAbortController) {
			this.#retryAbortController = undefined;
		}

		await droppedTurnRecorded;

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
		if (this.#host.promptGeneration() === generation) {
			if (!preserveFailedTurn) {
				this.#stripFailedAssistantTail();
			} else if (continuesWithReminder) {
				this.#continueFrom(
					prompt.render(rateLimitContinueTemplate, { retryCount: this.#retryAttempt, maxRetries }),
				);
				// The same-generation guard lets through a run that answered during the backoff (an extension's
				// `triggerTurn`, an IRC wake, a queued drain): the reminder then lands after that run, not after the turn.
				const conversation = expandLeftOutTurns(this.#host.agent.state.messages);
				const at = this.#assistantIndex(conversation, message);
				if (at >= 0 && keepsFailedTurn(conversation, at)) untoldMarkLoss = undefined;
			}
		}
		if (untoldMarkLoss !== undefined) this.#tellKeptTurnLost(message, untoldMarkLoss);

		const continuation = ++this.#retryContinuation;
		// Of this attempt: a failure of its run begins the next attempt before that run's `onEnd` may be heard.
		const repliesEndedBefore = this.#repliesEndedAtAttempt;
		// Retry via continue() outside the agent_end event callback chain. A
		// continuation that still fails locally must close the retry saga —
		// otherwise auto_retry_end never fires, retryPromise stays pending, and
		// the in-flight prompt() (and the TUI retry indicator) hang forever.
		this.#host.scheduleAgentContinue({
			source: "automatic-retry",
			delayMs: 1,
			generation,
			shouldContinue: () =>
				this.#retryContinuation === continuation && !this.#retryCancelRequested && this.#retryAttempt > 0,
			// A dropped continuation (cancel, newer prompt, abort, compaction) leaves nothing to end the saga.
			onSkip: reason => {
				if (this.#retryContinuation !== continuation) return;
				// Nothing sent this retry, and compaction or a handoff that owns the session as the backoff ends
				// (`session-unavailable`) sends none either: where the retry still owns the turn, the run ends on the failure.
				if (
					!this.#retryCancelRequested &&
					(reason === "should-continue-false" || reason === "session-unavailable") &&
					this.#endDroppedRetry(message, generation)
				) {
					return;
				}
				if (this.#retryAttempt === 0) return;
				void this.#endCancelledRetry({ detachExtensions: true }).catch(error =>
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
			// A run can end before it asks the model: a gate such as the cost cap stops it, or its deadline passed during
			// the backoff. Then no reply ends the saga. A reply that ended since the attempt began does, however late its
			// settle runs.
			onEnd: () => {
				if (this.#retryContinuation !== continuation || this.#repliesEnded !== repliesEndedBefore) return;
				const closed: Promise<unknown> = this.#retryCancelRequested
					? this.#endCancelledRetry({ detachExtensions: true })
					: this.#failRetryAfterLocalContinueError(message, new Error("the run ended without a reply"));
				void closed.catch(failure =>
					logger.error("Closing a retry saga after a run without a reply threw", {
						error: failure instanceof Error ? failure.message : String(failure),
					}),
				);
			},
		});

		return true;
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

	/** Closes the retry saga after a cancel; a no-op once another path closed it. */
	async #endCancelledRetry(options?: { detachExtensions?: boolean }): Promise<false> {
		const attempt = this.#retryAttempt;
		if (attempt === 0) return false;
		this.#retryAbortController = undefined;
		if (this.#retriedFailure && this.#retryCancelRequested && this.#retryCancelStopsTurn) {
			this.#stoppedAttempts.add(this.#retriedFailure);
		}
		// The saga is taken before the first await, so a saga that starts meanwhile keeps its own state.
		const saga = this.#takeRetrySaga();
		try {
			await this.#host.emitSessionEvent(
				{ type: "auto_retry_end", success: false, attempt, finalError: "Retry cancelled" },
				options,
			);
		} finally {
			saga.release();
		}
		return false;
	}

	/**
	 * Ends the run on a scheduled retry that nothing sent, where the retry still owns the turn: no newer prompt, run,
	 * abort or dispose took it. The failed reply the retry would have replaced is the run's answer: the session keeps it
	 * as the last reply (`AgentSession.getLastAssistantMessage`), and a saga still open ends with its error. Without this
	 * the run ends on the reply before the failure, and a subagent reports that it ended without answering. Returns
	 * whether it ended the run; a retry that does not own the turn is left to the cancel path.
	 *
	 * The prompt generation does not tell a newer run apart: during the backoff the session reads as idle, and an
	 * extension's `triggerTurn`, an IRC wake or a queued drain starts a run of the same prompt that answers and ends the
	 * saga. The skip must then leave that answer, so the failure must still be the latest run's reply
	 * ({@link TurnRecoveryHost.endedLatestRun}: no run has started, and no run has ended, since the run that met it).
	 * `isStreaming` is no part of owning the turn: it reads true at every live skip inside the retry's own wait. The
	 * saga's `auto_retry_end` goes to extensions detached, as the cancel path's does: a slow extension handler does not
	 * hold the prompt open.
	 */
	#endDroppedRetry(failed: AssistantMessage, generation: number): boolean {
		const attempt = this.#retryAttempt;
		const ownsTurn =
			this.#host.promptGeneration() === generation &&
			!this.#host.abortInProgress() &&
			!this.#host.isDisposed() &&
			this.#host.endedLatestRun(failed);
		logger.warn("A scheduled retry was dropped", {
			ownsTurn,
			attempt,
			streaming: this.#host.isStreaming(),
			sagaOpen: this.#retryPromise !== undefined,
			retriedTurn: this.#retriedFailure === failed,
			errorMessage: failed.errorMessage,
		});
		if (!ownsTurn) return false;
		// `#recordPendingRetryError` wrote the failed reply before the retry was scheduled, so the session file already
		// holds it: this end adds the reader's copy, and the `auto_retry_end` of a saga still open.
		this.#host.retainTerminalFailure(failed);
		if (attempt === 0) return true;
		void this.#closeRetrySaga(
			{ success: false, attempt, finalError: failed.errorMessage },
			{},
			{ detachExtensions: true },
		).catch(error =>
			logger.error("Closing the saga of a dropped retry threw", {
				error: error instanceof Error ? error.message : String(error),
			}),
		);
		return true;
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
		// A turn an earlier attempt kept to continue from is no leftover of the attempt that failed now.
		if (tail?.role !== "assistant" || tail.continued) return;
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
		// The retry dropped the failed turn before it asked again: without this, `omp -p` reads a run without an error.
		this.#host.retainTerminalFailure(message);
		const localError = error instanceof Error ? error.message : String(error);
		await this.#closeRetrySaga(
			{
				success: false,
				attempt,
				finalError: `Retry continuation failed locally: ${localError}. Original error: ${message.errorMessage ?? "Unknown error"}`,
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
	 * Cancel in-progress retry. The cancel stops the turn (a person's stop) unless `cutOff`: a session that goes away
	 * leaves the turn as its failed attempt left it.
	 */
	abortRetry(options?: { cutOff?: boolean }): void {
		this.#retryAbortController?.abort();
		if (this.#retryAttempt > 0) {
			this.#retryCancelRequested = true;
			this.#retryCancelStopsTurn = options?.cutOff !== true;
		}
		if (this.#host.abortInProgress()) this.#closingRetry?.releaseExtensionWait();
		this.resolveRetry();
	}

	/** Settles a retry abandoned after its wait, once session abort has drained the work. */
	async finishAbortedRetry(): Promise<void> {
		// Wait for a completed attempt to publish its result before the next prompt can retry.
		await this.#closingRetry?.settled;
		// An interrupted wait owns its end event.
		if (this.#retryAttempt > 0 && !this.#retryAbortController) {
			await this.#endCancelledRetry({ detachExtensions: true });
		}
	}

	async #promptAgentWithIdleRetry(
		messages: AgentMessage[],
		options?: { toolChoice?: ToolChoice },
		onClaimed?: () => void,
		refuse?: () => boolean,
		beforeClaim?: () => void,
	): Promise<boolean> {
		const deadline = Date.now() + 30_000;
		for (;;) {
			if (refuse?.()) return false;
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
				if (!claimFailed) onClaimed?.();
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
		const transcript = this.#retryTranscript();
		return this.#retryableStoredAssistantTurn(transcript) !== undefined && abortedToolCallTail(transcript);
	}

	/** A failed turn may be absent from provider context, but one before /clear is not retryable. */
	#retryTranscript(): AgentMessage[] {
		return this.#host.sessionManager.buildSessionContext({ transcript: true, collapseCompactedHistory: true })
			.messages;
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
	 * A restored session carries failed assistant turns on the messages before
	 * them instead of ending on them, and a dead end drops one from the live
	 * context: the retry finds both, the second in the persisted display
	 * transcript. It removes only the turn it selected, and records that it
	 * replaced it, so no later rebuild brings the turn back.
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
		if (!prunedTerminalFailure) {
			const decision = this.#retryDecision(replayTools);
			if (!decision) return false;
			const { messages } = this.#host.agent.state;
			if (decision.replayStart !== undefined) {
				await this.#stripForToolReplay(messages, decision.replayStart);
			} else if (decision.replaced) {
				this.#host.agent.replaceMessages(withoutFailedTurn(messages, decision.replaced));
				await this.#host.messagesStored();
				this.#appendRetryReplacedEntry(decision.replaced);
			}
		}

		// Reset retry budget for a fresh attempt
		this.#retryAttempt = 0;

		// Re-attempt the turn
		this.#host.scheduleAgentContinue({ source: "manual-retry", delayMs: 1 });

		return true;
	}

	/**
	 * What {@link retry} does: run the failed tool batch again from `replayStart` ({@link toolReplayStart}), else ask
	 * the model again without `replaced`. Undefined when nothing failed.
	 */
	#retryDecision(replayTools: boolean): { replayStart?: number; replaced?: AssistantMessage } | undefined {
		const messages = this.#host.agent.state.messages;
		const conversation = expandLeftOutTurns(messages);
		const turnEnd = retryableAssistantTurnEnd(conversation);
		if (turnEnd !== undefined) {
			// A later failure the context dropped (a request too large) is the last one all the same: the failed turn the
			// context ends in came before it, and stays.
			const latest = this.#retryableStoredAssistantTurn(this.#retryTranscript());
			const branch = this.#host.sessionManager.getBranchView();
			const latestId = latest && this.#assistantBranchEntry(branch, latest)?.id;
			const isLatestDropped = branch.some(entry => {
				const mark = retryReplacedTurn(entry);
				return mark?.dropped === true && mark.entryId === latestId;
			});
			if (latest && isLatestDropped) return { replaced: latest };
			const replayStart = replayTools ? toolReplayStart(conversation) : undefined;
			return {
				replayStart: replayStart === undefined ? undefined : indexBeforeExpansion(messages, replayStart),
				// The reminder of a continuation that never ran asks to pick up from the turn before it: both stay.
				replaced: endsOnContinueReminder(conversation)
					? undefined
					: (conversation[turnEnd - 1] as AssistantMessage),
			};
		}
		const last = messages.findLast(message => !isExcludedFromContext(message) && !isEvalStateContext(message));
		if (last?.role === "assistant") return undefined;
		const stored = this.#retryableStoredAssistantTurn(this.#retryTranscript());
		if (!stored) return undefined;
		// A failed turn with calls of its own came after the batch at the end of the context: the model is asked again.
		const asksAgain = stored.content.some(block => block.type === "toolCall");
		return { replayStart: asksAgain || !replayTools ? undefined : toolReplayStart(messages), replaced: stored };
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
		const conversation = expandLeftOutTurns(messages);
		const end = conversationEnd(conversation);
		let tail = end;
		while (tail > 0 && isCutOffAssistant(conversation[tail - 1])) tail--;
		const prompt = unansweredPrompt(conversation, tail);
		if (prompt && tail < end) {
			let remaining = messages;
			for (const turn of conversation.slice(tail, end)) {
				if (turn.role !== "assistant") continue;
				this.#appendRetryReplacedEntry(turn);
				remaining = withoutFailedTurn(remaining, turn);
			}
			this.#host.agent.replaceMessages(remaining);
		}
		return prompt;
	}

	/**
	 * Has the model pick up from the failed turn at the end of the context, whose text the user has seen. `reminder` is a
	 * hidden custom message, which the model gets as a developer message. Stored right after the turn, it also keeps the
	 * turn in every rebuilt context.
	 */
	#continueFrom(reminder: string): void {
		const message: CustomMessage = {
			role: "custom",
			customType: CONTINUE_REMINDER_MESSAGE_TYPE,
			content: reminder,
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		};
		this.#host.agent.appendMessage(message);
		this.#host.persistAppendedMessage(message);
	}

	/**
	 * Marks `turn`, which an automatic retry continues from, where it is stored, then in the live context. A mark the
	 * store refuses, or does not hold once the patch settles (the whole write that carries an oversized line's patch
	 * failed), leaves the live turn unmarked, as a reload finds it, and answers why: the caller warns with the turn's
	 * text ({@link #tellKeptTurnLost}) unless a continue reminder keeps the turn instead. The stored entry can hold the
	 * live turn itself, whose field the patch then set before its write failed: the field is cleared again.
	 */
	async #recordKeptTurn(turn: AssistantMessage): Promise<string | undefined> {
		const { messages } = this.#host.agent.state;
		const conversation = expandLeftOutTurns(messages);
		const live = conversation[this.#assistantIndex(conversation, turn)];
		if (live?.role === "assistant") {
			const placed = withFailedTurnInPlace(messages, live);
			if (placed !== messages) this.#host.agent.replaceMessages(placed);
		}
		const { sessionManager } = this.#host;
		const entry = this.#assistantBranchEntry(sessionManager.getBranchView(), turn);
		if (entry?.type !== "message" || entry.message.role !== "assistant") return undefined;
		let lost: string | undefined;
		try {
			await sessionManager.patchEntries([{ entryId: entry.id, message: { continued: true } }]);
			if (sessionManager.lacksPatchOf(entry.id)) {
				lost = sessionManager.getPersistenceFailure()?.message ?? "the write that carries it did not land";
			}
		} catch (error) {
			lost = error instanceof Error ? error.message : String(error);
		}
		if (lost === undefined) {
			if (live?.role === "assistant") live.continued = true;
			return undefined;
		}
		if (live?.role === "assistant") delete live.continued;
		delete turn.continued;
		logger.warn("Storing the mark of a kept turn failed", { entryId: entry.id, error: lost });
		return lost;
	}

	/**
	 * Warns that the mark of `turn`, a kept turn nothing else keeps, was `lost`, and names the turn with its text:
	 * `omp -p` prints only the kept turns a reload keeps.
	 */
	#tellKeptTurnLost(turn: AssistantMessage, lost: string): void {
		const said = turnText(turn);
		this.#host.emitNotice?.(
			"warning",
			`The retry continues from the failed turn (${turn.errorMessage || "no error text"})` +
				(said === undefined ? "" : ` with the text "${said}"`) +
				`, but the session could not save that it does (${lost}). A reloaded session leaves the turn out.`,
			KEPT_TURN_NOTICE_SOURCE,
		);
	}

	/**
	 * Records that `message`, a turn the live context drops without a retry that answers it, stays out of every rebuilt
	 * context too, while a manual Retry may still select it. The turn and its results must be stored by now.
	 */
	recordDroppedTurn(message: AssistantMessage): void {
		this.#appendRetryReplacedEntry(message, { dropped: true });
	}

	/** {@link recordDroppedTurn}, unless the live context still holds `message`. */
	async recordTurnIfDropped(message: AssistantMessage): Promise<void> {
		if (this.#assistantIndex(expandLeftOutTurns(this.#host.agent.state.messages), message) >= 0) return;
		await this.#host.messagesStored();
		this.recordDroppedTurn(message);
	}

	/** A mark that cannot be stored costs the rebuilt context its accuracy, never the retry that wrote it. */
	#appendRetryReplacedEntry(message: AssistantMessage, options?: { dropped: true }): void {
		const branch = this.#host.sessionManager.getBranchView();
		const entry = this.#assistantBranchEntry(branch, message);
		if (!entry) return;
		if (options?.dropped && branch.some(candidate => retryReplacedTurn(candidate)?.entryId === entry.id)) return;
		try {
			this.#host.sessionManager.appendCustomEntry(RETRY_REPLACED_TURN_ENTRY_TYPE, { entryId: entry.id, ...options });
		} catch (error) {
			logger.warn("Storing the mark of a replaced turn failed", { entryId: entry.id, error: String(error) });
		}
	}

	/** The failed turn `transcript` ends in, unless an automatic retry or an earlier Retry already replaced it. */
	#retryableStoredAssistantTurn(transcript: readonly AgentMessage[]): AssistantMessage | undefined {
		const turnEnd = retryableAssistantTurnEnd(transcript);
		if (turnEnd === undefined) return undefined;
		const turn = transcript[turnEnd - 1] as AssistantMessage;
		if (turn.retryRecovery) return undefined;
		const branch = this.#host.sessionManager.getBranchView();
		const entry = this.#assistantBranchEntry(branch, turn);
		const replaced = branch.some(candidate => {
			const mark = retryReplacedTurn(candidate);
			return mark !== undefined && mark.entryId === entry?.id && !mark.dropped;
		});
		return entry && !replaced ? turn : undefined;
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
