import { AsyncLocalStorage } from "node:async_hooks";
import {
	type Agent,
	AgentBusyError,
	type AgentEventOrder,
	type AgentMessage,
	type AgentRouteStop,
	type AgentRunObserver,
	isLaterEventOrder,
	isSyntheticToolResultMessage,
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
import { fallbackCreditTargets } from "@oh-my-pi/pi-catalog/compat/fallback-credit";
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { isFireworksFastModelId, toFireworksBaseModelId } from "@oh-my-pi/pi-catalog/fireworks-model-id";
import { productIdentityKeys } from "@oh-my-pi/pi-catalog/identity";
import { modelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import { isRecord, isUnexpectedSocketCloseMessage, logger, prompt, sleepLong, sleepUntil } from "@oh-my-pi/pi-utils";
import { isApiKeyCommandFailureMessage } from "../config/api-key-resolver";
import type { ModelRegistry } from "../config/model-registry";
import {
	formatModelStringWithRouting,
	isSameServingRoute,
	resolveModelOverride,
	resolveSpawnModelIdentity,
	servingRouteKey,
} from "../config/model-resolver";

import type { Settings } from "../config/settings";
import type { ContextUsage } from "../extensibility/extensions/types";
import type { RetryErrorUpdate } from "../extensibility/shared-events";
import { isEvalStateContext } from "../eval/state";
import emptyStopRetryTemplate from "../prompts/system/empty-stop-retry.md" with { type: "text" };
import malformedFunctionCallRetryTemplate from "../prompts/system/malformed-function-call-retry.md" with { type: "text" };
import rateLimitContinueTemplate from "../prompts/system/rate-limit-continue.md" with { type: "text" };
import streamStallContinueTemplate from "../prompts/system/stream-stall-continue.md" with { type: "text" };
import thinkingLoopRedirectTemplate from "../prompts/system/thinking-loop-redirect.md" with { type: "text" };
import unexpectedStopRetryTemplate from "../prompts/system/unexpected-stop-retry.md" with { type: "text" };
import modelFallbackNoticeTemplate from "../prompts/system/model-fallback-notice.md" with { type: "text" };
import { previewLine } from "@oh-my-pi/pi-tui/render/render-utils";
import { escapeHarnessTags } from "./harness-tags";
import { AUTO_THINKING, type ConfiguredThinkingLevel } from "@oh-my-pi/pi-tui/thinking";
import type { EditModeSetting } from "../edit/settings";
import type { AgentSessionEvent } from "./agent-session-events";
import type { ResetRecoveryResult } from "./codex-auto-reset";
import { copyCompactionSummaryEntry } from "./compaction-summary-entry";
import type { ContinuationClaim, ContinuationRequest } from "./continuation-sources";
import { createTurnAbortRecord } from "./exit-diagnostics";
import { KeptTurnMarksUnpreparedError } from "./kept-turn-marks-error";
import type { UsageFallbackConfirmation, UsageFallbackConfirmer } from "./agent-session-types";
import { isModelCooldownHold } from "./model-cooldown-guard";
import {
	ModelCooldownError,
	type ModelRouter,
	noRouteStop,
	type RouteAnswer,
	type RouteCandidate,
	type RouteFailure,
	type RouteRequest,
} from "./model-router";
import { RefusalWalk } from "@oh-my-pi/pi-ai/refusal-walk";
import {
	getLeftOutTurns,
	kReplyLeftOut,
	type LeftOutTurn,
	type LeftOutTurnsCarrier,
	type ReplyLeftOutCarrier,
	setLeftOutTurns,
} from "@oh-my-pi/pi-ai/utils/block-symbols";
import {
	assistantTurnProducedOutput,
	type CustomMessage,
	isEmptyAssistantStop,
	isExcludedFromContext,
	isFromOutsideRuns,
	isReplyOutsideRuns,
	isResultOfTurn,
	isUserAuthoredMessage,
	operatorTitleText,
	RETRY_REPLACED_TURN_ENTRY_TYPE,
	runIdOf,
	withoutLeftOutTurns,
	withoutTrailingRepliesOutsideRuns,
} from "./messages";
import { CLASSIFIER_REFUSAL_SAME_MODEL_RETRIES } from "./refusal-retries";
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
	validateRetryFallbackChains,
} from "./retry-fallback-chains";
import { settleRequestCapture } from "./provider-request-capture";
import { describeUsageFallback } from "./retry-fallback-reason";
import { CONTINUE_REMINDER_MESSAGE_TYPE, getLatestCompactionEntry } from "./session-context";
import type { EntryPatch } from "./entry-patches";
import type { SessionEntry } from "./session-entries";
import type { SessionSend } from "./provider-send";
import { type SessionRequestPath, StaleRequestError } from "./session-request-census";
import { DISCARDED_ENTRY_BRANCH_MARKER, type SessionJournalView, type SessionManager } from "./session-manager";
import { isUserQueuedMessage } from "./queued-messages";
import { resolveKimiApiFormat } from "./settings-stream-fn";
import {
	type LastMessage,
	lastMessageOf,
	lastMessageReducer,
	sameMessageContent,
	sessionMessagePersistenceKey,
} from "./turn-persistence";
import { isTurnOnRoute } from "./turn-route";
import { type JudgeDeps, journalJudgmentUsage } from "../judgment";
import { classifyUnexpectedStop, isUnexpectedStopCandidate } from "./unexpected-stop-classifier";
import {
	type RetryActor,
	type RetryAnswer,
	type RetryDecision as OwnershipDecision,
	type RetryEvent,
	type RetryOwner,
	RetryOwnership,
	retryOwnershipChecks,
	type RetryResume,
	type RetrySettlement,
} from "./retry-ownership";

import {
	cfgFeaturesUnexpectedStopDetection,
	cfgModelLoopGuardEnabled,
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

/** Custom message type of the hidden notice naming the model that now serves the session. */
export const MODEL_FALLBACK_NOTICE_TYPE = "model-fallback-notice";
const MODEL_FALLBACK_REASON_MAX_CHARS = 400;

const THINKING_LOOP_REDIRECT_TYPE = "thinking-loop-redirect";
const UNEXPECTED_STOP_MAX_RETRIES = 3;
// Gateway-routed judges can take ~12s (observed: bifrost judge YES at 12.2s
// while the client aborted at 4s, dropping the verdict and skipping the nudge).
// Matches the 15s judgment-adjacent budgets (auth-gateway strict probe,
// auto-graph pick) so a slow-but-healthy verdict still lands.
const UNEXPECTED_STOP_TIMEOUT_MS = 15_000;
const EMPTY_STOP_MAX_RETRIES = 3;
const MALFORMED_FUNCTION_CALL_MAX_RETRIES = 3;
const STREAM_STALL_CONTINUE_MAX_RETRIES = 3;
const KEY_COMMAND_MAX_RETRIES = 3;
const GENERIC_ABORT_MAX_RETRIES = 2;
/** Retry attempts a statusless wire failure keeps on the same model before the fallback chain is consulted. */
const CONNECTION_FAILURE_CHAIN_HOLD_ATTEMPTS = 2;
/** Marker a provider's formatted failure event leaves on the persisted message, e.g. `(code=model_error)`. */
const PROVIDER_FAILURE_EVENT_CODE_RE = /\(code=[^)]+\)/;
const SIBLING_UNBLOCK_BUFFER_MS = 1_000;
const NON_WHITESPACE_RE = /\S/;
const USAGE_PREFLIGHT_BLOCKED_PREFIX = "Usage preflight blocked:";
/** A saga's `finalError` when its wait was cancelled, and the reason on the record a user stop ends its turn with. */
export const RETRY_CANCELLED = "Retry cancelled";
/**
 * `notice` source of a warning that the end of a retry could not save a record of the turn (the failed turn, the
 * user's stop); the non-interactive modes write these to stderr too.
 */
export const RETRY_NOTICE_SOURCE = "retry";
/** Why a retry's continuation that claimed nothing ended its attempt (its `completed` outcome). */
const CONTINUATION_ENDED_WITHOUT_RUN = "The retry's continuation ended without starting a run";
/** How many runs with evidence the ownership's pre-send check remembers. */
const SENT_RUN_MEMORY = 64;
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
 * `messages` with each failed reply from outside the agent's runs ({@link isReplyOutsideRuns}, stopped by an error or
 * an abort) right before `reply`, and the results of its own calls ({@link isResultOfTurn}), moved onto the message
 * before them ({@link getLeftOutTurns}), as a rebuild of the session leaves such a reply out (`buildSessionContext`).
 * `reply` came after them without them, so the next request carries none of them, live or after a reload: the
 * conversion puts a carried turn back only where no assistant turn follows it. They stay in the context, on that
 * message. A run's result between them ({@link runIdOf}: a placeholder the loop wrote after the reply arrived at the
 * run's turn's message_end) is no part of such a reply, also when the reply copied its call's id: it stays in the list,
 * where it is. Undefined when no such reply sits right before `reply`.
 */
export function withFailedRepliesOutsideRunsLeftOut(
	messages: readonly AgentMessage[],
	reply: AgentMessage,
): AgentMessage[] | undefined {
	const replyIndex = messages.lastIndexOf(reply);
	const leftOut: LeftOutTurn[] = [];
	const runResults: AgentMessage[] = [];
	let start = replyIndex;
	while (start > 0) {
		let index = start - 1;
		while (index >= 0 && messages[index]!.role === "toolResult") index--;
		const candidate = messages[index];
		if (candidate?.role !== "assistant" || !isReplyOutsideRuns(candidate) || candidate.continued === true) break;
		if (candidate.stopReason !== "error" && candidate.stopReason !== "aborted") break;
		const between = messages.slice(index + 1, start);
		const results: LeftOutTurn[] = [];
		const runs: AgentMessage[] = [];
		for (const result of between) {
			if (isResultOfTurn(candidate, result)) results.push(result);
			else if (runIdOf(result) !== undefined) runs.push(result);
		}
		if (results.length + runs.length !== between.length) break;
		leftOut.unshift(candidate, ...results);
		runResults.unshift(...runs);
		start = index;
	}
	if (leftOut.length === 0) return undefined;
	const kept = [...messages.slice(0, start), ...runResults, ...messages.slice(replyIndex)];
	// With no message before them, a rebuild drops them too.
	const previous = messages[start - 1];
	if (previous) kept[start - 1] = withTurnsCarried(previous, leftOut);
	return kept;
}

/** A copy of `message` that carries `turns` after the turns it carries already ({@link getLeftOutTurns}). */
function withTurnsCarried(message: AgentMessage, turns: readonly LeftOutTurn[]): AgentMessage {
	const carrier: AgentMessage & LeftOutTurnsCarrier = { ...message };
	copyCompactionSummaryEntry(carrier, message);
	setLeftOutTurns(carrier, [...(getLeftOutTurns(message) ?? []), ...turns]);
	return carrier;
}

/**
 * `messages` without the turn at `index`. The turns it carries ({@link getLeftOutTurns}: the failed replies from outside
 * the runs a later reply came after, {@link withFailedRepliesOutsideRunsLeftOut}) are no part of it and stay: they move
 * onto the message before it, where a rebuild of the session, which leaves the turn out, carries them
 * (`buildSessionContext`). With no message before it, a rebuild drops them too.
 */
function withoutTurnAt(messages: readonly AgentMessage[], index: number): AgentMessage[] {
	const kept = [...messages.slice(0, index), ...messages.slice(index + 1)];
	const carried = getLeftOutTurns(messages[index]!);
	const previous = messages[index - 1];
	if (carried?.length && previous) kept[index - 1] = withTurnsCarried(previous, carried);
	return kept;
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

/**
 * Whether the conversation in `messages` ends on a continue reminder, trailing
 * context-only custom messages aside: what {@link conversationEnd} skips over
 * in front of the kept turn the reminder follows.
 */
function endsOnContinueReminder(messages: readonly AgentMessage[]): boolean {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role !== "custom" || isUserAuthoredMessage(message)) return false;
		if (message.customType === CONTINUE_REMINDER_MESSAGE_TYPE) return true;
	}
	return false;
}

/**
 * The end of the run's failed or aborted turn that ends `messages`, past the replies and the tool results from outside
 * the runs ({@link isFromOutsideRuns}: they record no run's id, though they copy one) and the synthetic tool results
 * after it, in any order: a reply from outside the runs can arrive at the turn's message_end, before the loop writes
 * the placeholder results of its calls. Undefined when no such turn ends them. A message from outside the runs is never
 * the turn a retry asks again, nor a result that shows the turn's calls ran, as the automatic retry finds the run's
 * turn behind it; it is no part of that turn, and a retry keeps it. A turn that records no run id and has no outside
 * stamp (stored before run ids, or the session's own abort record) is a run's turn here, as before run ids.
 */
function retryableAssistantTurnEnd(messages: readonly AgentMessage[]): number | undefined {
	let turnEnd = conversationEnd(messages);
	for (; turnEnd > 0; turnEnd--) {
		const last = messages[turnEnd - 1]!;
		if (!isFromOutsideRuns(last) && !isSyntheticToolResultMessage(last)) break;
	}
	const message = messages[turnEnd - 1];
	if (message?.role !== "assistant") return undefined;
	if (message.stopReason !== "error" && message.stopReason !== "aborted") return undefined;
	return turnEnd;
}

/**
 * The synthetic tool results in `messages` of the run's turn that ends at `turnEnd`
 * ({@link retryableAssistantTurnEnd}): the placeholders after it that are the results of its calls
 * ({@link isResultOfTurn}: written by its run, with the id of one of its calls). They belong to the turn wherever they
 * sit, also past a reply from outside the runs; a placeholder of another run, or from outside the runs, is none of
 * them though it has one of its calls' ids, nor is one of its run's placeholders for a call the turn did not make.
 */
function syntheticResultsOf(messages: readonly AgentMessage[], turnEnd: number): Set<AgentMessage> {
	const turn = messages[turnEnd - 1];
	const results = new Set<AgentMessage>();
	if (!turn) return results;
	for (const message of messages.slice(turnEnd)) {
		if (isSyntheticToolResultMessage(message) && isResultOfTurn(turn, message)) results.add(message);
	}
	return results;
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

/** Whether `messages` ends in a failed/aborted turn whose most recent activity was a tool call. */
function abortedToolCallTail(messages: readonly AgentMessage[]): boolean {
	const turnEnd = retryableAssistantTurnEnd(messages);
	if (turnEnd === undefined) return false;
	if (syntheticResultsOf(messages, turnEnd).size > 0) return true;
	const beforeTurn = messages[turnEnd - 2];
	return beforeTurn?.role === "toolResult" && beforeTurn.isError === true;
}
/**
 * Index of the first trailing failed tool result to strip for a tool replay,
 * or undefined when the tail does not qualify.
 *
 * Qualifies when the transcript ends in a fully failed/aborted tool batch
 * whose anchor assistant turn completed with runnable arguments
 * (`toolUse`/`stop`) — optionally followed by an aborted boundary with no tool
 * calls of its own (a live Esc; a restored session has already dropped it).
 * Stripping from the returned index leaves that assistant as the transcript
 * tail, which `Agent.continue()` resumes by re-executing the calls. A
 * partially successful batch never qualifies: re-running a completed call
 * would repeat its side effects. Synthetic placeholder tails never qualify
 * either — their anchor is the aborted turn itself and its arguments may be
 * truncated, so those are re-generated via a fresh model call instead. Nor
 * does a tail carrying a delivery other than an eval snapshot: the strip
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
		if (result.role !== "toolResult" || result.isError !== true || !callIds.has(result.toolCallId)) {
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

/** The busy failure of a prompt that waited at least 30 s for another run to release the agent. */
export class PromptIdleWaitTimeoutError extends Error {
	constructor() {
		super("Timed out waiting for prior agent run to finish before prompting.");
		this.name = "PromptIdleWaitTimeoutError";
	}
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
): RetryDecision | undefined {
	// A live context that ends on a continue reminder (its continuation was cancelled or failed locally) still holds
	// the kept turn before it: the retry continues from both, as it did when the reminder was a developer message,
	// instead of dropping the turn the reminder asks to pick up from.
	if (endsOnContinueReminder(messages)) {
		const keptEnd = retryableAssistantTurnEnd(messages);
		return keptEnd === undefined ? undefined : { turnEnd: undefined, replayStart: toolReplayStart(messages) };
	}
	const turnEnd = retryableAssistantTurnEnd(messages);
	if (turnEnd !== undefined) {
		return { turnEnd, replayStart: toolReplayStart(messages), selected: messages[turnEnd - 1] as AssistantMessage };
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
		return { turnEnd: undefined, replayStart: asksAgain ? undefined : toolReplayStart(messages), stored };
	}
	// The failed turns a rebuild carried count as part of the conversation here too: a tool replay is only
	// right when the intact failed batch is the tail of that order, as it is for a live Retry.
	const expandedReplayStart = toolReplayStart(expanded!);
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

/** Result shape shared with automatic maintenance recovery. */
export interface RecoveryCompactionResult {
	continuationScheduled: boolean;
	automaticContinuationBlocked?: boolean;
	historyRewritten?: boolean;
}

/**
 * How the Responses request-body-read timeout ended: no such timeout, a retry, the terminal outcome, its decision parked
 * on a newer live run, decided elsewhere (the turn stays where it is), or a cancelled end that decides nothing.
 */
export type RequestBodyReadTimeoutRecovery =
	| "not-applicable"
	| "handled-retry"
	| "handled-terminal"
	| "parked"
	| "decided-elsewhere"
	| "cancelled";

/** Capabilities borrowed from the owning AgentSession. */
export interface TurnRecoveryHost {
	agent: Agent;
	/**
	 * The session's journal, typed without the members that move its leaf or change its file. Recovery reads it through
	 * a {@link RecoverySessionView}: only the {@link RecoveryJournal}, which holds the writer {@link TurnRecovery} is
	 * given, appends to it or moves its leaf.
	 */
	sessionManager: SessionJournalView;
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
	/** Whether streamed text has already been committed to the active output sink. */
	textOutputCommitted(): boolean;
	thinkingLevel(): ThinkingLevel | undefined;
	/** The effort the serving route runs at: the agent's, `off` when its reasoning is off. */
	servingThinkingLevel?: () => ThinkingLevel | undefined;
	configuredThinkingLevel(): ConfiguredThinkingLevel | undefined;
	setThinkingLevel(level: ConfiguredThinkingLevel | undefined): void;
	/** Hard per-session effort ceiling; fallback recovery must never raise thinking above it. */
	thinkingLevelCeiling(): Effort | undefined;
	/** The session never switches to a retry fallback model (a per-call `model` subagent). */
	modelFallbackDisabled?(): boolean;
	/** Whether a person can be asked to confirm reserve spending before a model call (`retry.usageReservePolicy: confirm`). */
	hasUsageFallbackConfirmer?(): boolean;
	/**
	 * Whether `reason` is the message of a request the session's cost cap refused, at any time
	 * (`AgentSession.reportCostCapRefusal`), read without reading the cap again: a held reply with that reason is the
	 * cap's hold, though a later refusal names another spend.
	 */
	isCostCapRefusal?(reason: string): boolean;
	/** The model the session asked for; the route serving a run is the agent's ({@link model}). */
	requestedModel(): Model | undefined;
	/** The session's model router (`model-router.ts`), which the agent's route hook asks once per run. */
	modelRouter(): ModelRouter;
	isDisposed(): boolean;
	isStreaming(): boolean;
	isCompacting(): boolean;
	/**
	 * Whether a stop that is still unwinding ended the work of `generation`. A stop names the
	 * generation it closed, so a run admitted while it unwinds — which carries a newer generation —
	 * is not its work and keeps its retry.
	 */
	stopEnded(generation: number): boolean;
	/**
	 * The generation of the run whose events are being handled, which is the live run's between runs.
	 * A decision about the turn in hand asks about this, not about the session's newest generation: a
	 * stop bumps that past the run it ended before the run's own end is handled.
	 */
	activeRunGeneration(): number;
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
	/**
	 * Build a request of `path` from the committed conversation and send it with `send`, built once more on a stale
	 * refusal; a second refusal rejects with it (`AgentSession.sendFromCommitted`). The smart unexpected-stop judgment
	 * reads the conversation only through this.
	 */
	sendFromCommitted<T>(path: SessionRequestPath, send: (request: SessionSend) => Promise<T>): Promise<T>;
	sessionId(): string;
	emitSessionEvent(event: AgentSessionEvent): Promise<void>;
	/** Queues a hidden, agent-attributed context message for the session's next prompt (`retry.fallbackNotice`). */
	queueHiddenNextTurnMessage?(message: {
		customType: string;
		content: string;
		details?: Record<string, unknown>;
	}): Promise<void>;
	scheduleAgentContinue(
		options: ContinuationRequest<{
			delayMs?: number;
			generation?: number;
			shouldContinue?: () => boolean;
			/** The continued run's view of the agent's messages (`AgentContinueOptions.requestHistory`). */
			requestHistory?: (messages: readonly AgentMessage[]) => AgentMessage[];
			/** The continuation was skipped (`reason`, the scheduler's): one of its terminal callbacks, called once. */
			onSkip?: (reason?: string) => void;
			onError?: (error: unknown) => void;
			/** The continuation's claim ran to its end: its third terminal callback. */
			onCompleted?: () => void;
		}>,
	): void;
	waitForSessionMessagePersistence(message: AgentMessage): Promise<void>;
	/** Only the {@link RecoveryJournal} calls it. */
	appendSessionMessage(message: AssistantMessage): void;
	persistedAssistantEntryId(message: AssistantMessage): string | undefined;
	sessionMessageAlreadyPersisted(message: AssistantMessage): boolean;
	/** Edit mode resolved for the active model and settings, captured before a fallback swap. */
	resolveActiveEditMode(): EditModeSetting;
	/**
	 * Rebuilds the model-dependent base system prompt after a swap from `previousModel`, the model the requests went
	 * to. Retry fallback passes `retryFallback`, which rebuilds only for an edit-mode change so the cached prompt
	 * survives.
	 */
	syncAfterModelChange(
		previousEditMode: EditModeSetting,
		previousModel: Model | undefined,
		options?: { retryFallback?: boolean },
	): Promise<void>;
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
	withBashBranchTransition<T>(operation: () => T): T;
	/** Tracks recovery work the session's post-prompt wait waits for: the resume of a parked failure's routine. */
	trackRecoveryTask?(task: Promise<unknown>): void;
}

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
	 * served meanwhile stays served, so its one `retry_fallback_succeeded` does not go out again.
	 */
	routedFallback: { role: string; served: boolean } | undefined;
	runFallback: { routed: { role: string; served: boolean }; sessionId: string } | undefined;
	servingChange:
		| { fromSelector: string; fromIdentity: string; reason: string | undefined; sessionId: string }
		| undefined;
}

/** The holds of a turn's walk that every route choice reads: the models that refused, and the routes the walk left. */
export interface RouteHolds {
	refusedModels: string[];
	heldRoutes: string[];
}

/** A refusal's Anthropic fallback credit, queued by the walk for the route it chose. */
interface ActiveFallbackCreditRedemption {
	/** The route the credit redeems on: a request on another API of its model reads no handle. */
	target: Model;
	handle: AnthropicFallbackCreditHandle;
	/**
	 * What a request may redeem the credit on, read when the walk queued it (`canRedeem`): the refused model's
	 * provider, the model ids the refused model's catalog policy permits (`fallbackCreditTargets`), and the endpoint
	 * the queued target reaches. The redemption reads them again on the route a request goes out on
	 * (`TurnRecovery.#creditRedeemableOn`), which a host resolver may have moved off them.
	 */
	eligible: { provider: string; ids: readonly string[]; baseUrl: string | undefined };
}

type PendingRetryError = {
	entryId: string;
	persistenceKey: string;
	recovery: AssistantRetryRecoveryKind;
	attempt: number;
	note: string;
	/** The failed turn's error, to name it to the user when its outcome cannot be written. */
	errorMessage: string | undefined;
};

/** The session entry of a failed assistant turn on the current branch; a stamp is written through `patchEntries` by its id. */
type RecoveryTarget = {
	entryId: string;
};

/**
 * What a recovery writes on the session entry of a failed assistant turn: a
 * closing retry saga's `retryRecovery`, and `continued` on a turn kept in
 * context that a later turn has continued from (`AssistantMessage.continued`):
 * only on the entry whose message records the turn's run id ({@link runIdOf}).
 */
type RecoveryStamp = RecoveryTarget & {
	retryRecovery?: AssistantRetryRecovery;
	continued?: true;
	/** The stamped turn's error, to name it to the user when the stamp cannot be written; not written itself. */
	turnError?: string;
};

/**
 * A failed turn whose outcome an end did not save because it could not find the turn in the stored session: the
 * turn's error, and each outcome it lacks (`recovered` or `superseded`, `continued from`).
 */
type UnsavedOutcome = { error: string; outcomes: string[] };

/** Why an end could not find the failed turns it records its outcome on, and each turn left without its outcome. */
type UnreadOutcome = { error: unknown; turns: UnsavedOutcome[]; deferred: string[] };

/**
 * The assistant entry of `branch` that `entryId` names, else the newest one
 * whose message has `persistenceKey` and is a run's reply: every caller looks
 * for a run's turn, and a reply from outside the runs is never one, even with
 * the same key and content ({@link isReplyOutsideRuns}). With `runId`, only an
 * entry whose message records that run's id ({@link runIdOf}) is the turn's:
 * another run's turn with the same key, or the entry an id of another run's
 * turn names, is not.
 */
function branchAssistantEntry(
	branch: readonly SessionEntry[],
	entryId: string | undefined,
	persistenceKey: string,
	runId?: string,
): RecoveryTarget | undefined {
	let byKey: RecoveryTarget | undefined;
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index]!;
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		if (runId !== undefined && runIdOf(entry.message) !== runId) continue;
		if (entry.id === entryId) return { entryId: entry.id };
		if (byKey || sessionMessagePersistenceKey(entry.message) !== persistenceKey) continue;
		if (isReplyOutsideRuns(entry.message)) continue;
		byKey = { entryId: entry.id };
		if (entryId === undefined) break;
	}
	return byKey;
}

/**
 * The {@link LastMessage} of the stored branch. Of a session read from its newest compaction on whose older entries
 * are not read, the resume record's fold gives it (`core.last-message`): a compaction appended while the turn runs can
 * put its cut past every message (the cut may be any entry, and `SessionManager.appendCompaction` is public), and a
 * read of the history here would race the turn going on, since the continue reminder is recorded unawaited.
 */
function storedLastMessage(sessionManager: RecoverySessionView): LastMessage | undefined {
	if (sessionManager.isHistoryLoaded?.() === false) return sessionManager.readReducer(lastMessageReducer);
	const branch = sessionManager.getBranchView();
	for (let index = branch.length - 1; index >= 0; index--) {
		const last = lastMessageOf(branch[index]!);
		if (last) return last;
	}
	return undefined;
}

/** Whether `last` is the assistant entry `entryId` names or one whose message has `persistenceKey`. */
function endsOnTurn(last: LastMessage | undefined, entryId: string | undefined, persistenceKey: string): boolean {
	return last?.assistantKey !== undefined && (last.entryId === entryId || last.assistantKey === persistenceKey);
}

/**
 * The stored branch a recovery of the turn running now searches from the leaf back for an entry
 * ({@link branchAssistantEntry}, a newest match by persistence key), so that the search gives the answer the whole
 * branch gives. That is the whole branch; of a session read from its newest compaction on whose older entries are not
 * read, it is the branch from the newest compaction's cut on (`SessionManager.getBranchFromCut`) when that part holds
 * what `holds` looks for: the search then stops inside it. The turn running now is usually written after that cut, but
 * a compaction appended while it runs can put its cut past the turn's entries. When the newest part does not hold the
 * entry, the history is read first and the whole branch is searched: each caller awaits this before the turn goes on.
 *
 * It is a copy of the branch as it stood at the call, to the leaf of that moment. The manager's views grow when an
 * entry is appended, and the caller searches only after its await, so an entry appended meanwhile (a later reply equal
 * to the one the recovery looks for) must not be in what it searches.
 */
async function storedBranchFor(
	sessionManager: RecoverySessionView,
	holds: (newest: readonly SessionEntry[]) => boolean,
): Promise<readonly SessionEntry[]> {
	if (sessionManager.isHistoryLoaded?.() !== false) return sessionManager.getBranchView().slice();
	const newest = sessionManager.getBranchFromCut();
	if (holds(newest)) return newest.slice();
	const leafId = sessionManager.getLeafId();
	await sessionManager.loadHistory();
	return leafId === null ? [] : sessionManager.getBranch(leafId);
}

/**
 * The session as recovery code reads it ({@link TurnRecovery}): the session manager's reads that recovery makes, and
 * nothing that changes the session. Every row recovery adds and every move of the branch's leaf go through
 * {@link RecoveryJournal}, which alone holds the whole manager, so an append, a leaf move (`branch`, `resetLeaf`), a
 * title write (`setSessionName`) or any other change anywhere else on a recovery or retry path does not type-check
 * (`test/turn-recovery-session-view.types.ts`). The view names what it keeps, so a method added to the session manager
 * is not in it until it is named here. `loadHistory` reads the entries before the newest compaction's cut into memory;
 * it adds no row and moves no leaf. It is picked from the host's own view ({@link SessionJournalView}), which holds no
 * writer, so it names the full type nowhere.
 */
export type RecoverySessionView = Pick<
	SessionJournalView,
	| "buildTranscriptSinceCompaction"
	| "getBranch"
	| "getBranchFromCut"
	| "getBranchView"
	| "getEntry"
	| "getLastModelChangeRole"
	| "getLeafId"
	| "getSessionId"
	| "isHistoryLoaded"
	| "loadHistory"
	| "readReducer"
>;

/** The host as recovery code holds it: its session read-only, no `appendSessionMessage` ({@link RecoveryJournal}). */
type RecoveryHostView = Omit<TurnRecoveryHost, "sessionManager" | "appendSessionMessage"> & {
	readonly sessionManager: RecoverySessionView;
};

/** A recovery compaction's options: `place` is the deciding end's own ({@link JournalPlace}), where the turn goes back. */
export interface RecoveryCompactionOptions {
	autoContinue: boolean;
	triggerContextTokens?: number;
	excludeMediaMethods?: boolean;
	place: JournalPlace;
}

/**
 * What the {@link RecoveryJournal} holds of the host: its message write and its leaf moves. The whole session is the
 * writer {@link TurnRecovery} is given (its `leafWriter`), never the host's view of it.
 */
type RecoveryJournalHost = Pick<TurnRecoveryHost, "appendSessionMessage" | "withBashBranchTransition">;

/**
 * Where a decision's rows belong in the journal: the stored branch's end (the entry id of its last message; undefined:
 * no message yet) once the deciding end's run had stored its own messages, read on the session's persistence tail as
 * the end began (`AgentSession`'s failure route), then past each row the decision's writers appended. One place serves
 * the end, every retry policy it calls and every close of an attempt those policies begin. It is never the tail read
 * later: a newer turn's input stored during the end's waits would pass for the end's own, and an old failure appended
 * after it reads as that newer turn's outcome. Made by {@link journalPlace} or {@link RecoveryJournal.here}.
 */
export interface JournalPlace {
	/** Where the decision's next row goes: the end as first read (pending until read), then past each row it wrote. */
	end: string | undefined | Promise<string | undefined>;
	/**
	 * The end as first read, before any row of the decision's own. The branch is back there only when the decision took
	 * its own rows out again (the recovery compaction of a failed turn the end wrote), never after a newer turn's input,
	 * so a row is admitted there too.
	 */
	start: string | undefined | Promise<string | undefined>;
	/**
	 * Set when the first read of the end threw (a session read from its newest compaction on whose resume record no
	 * longer holds, a storage failure): no row is checked against this place, and each is admitted or refused as its
	 * guard says of an end it cannot read ({@link JournalGuard.unread}).
	 */
	readFailure?: { error: unknown };
}

/** A place whose end is read once `end` settles; a row is checked only against a read end ({@link RecoveryJournal}). */
export function journalPlace(end: string | undefined | Promise<string | undefined>): JournalPlace {
	const place: JournalPlace = { end, start: end };
	if (end instanceof Promise) {
		const pending = end;
		pending.then(
			read => readPlace(place, pending, read),
			error => failPlace(place, pending, error),
		);
	}
	return place;
}

/** Puts the end `pending` read as `read` into each field of `place` that still holds the pending read. */
function readPlace(place: JournalPlace, pending: Promise<string | undefined>, read: string | undefined): void {
	if (place.end === pending) place.end = read;
	if (place.start === pending) place.start = read;
}

/** Notes on `place` that its pending read `pending` threw `error`, while the place still waits for that read. */
function failPlace(place: JournalPlace, pending: Promise<string | undefined>, error: unknown): void {
	if (place.end === pending || place.start === pending) place.readFailure ??= { error };
}

/** Who may write a decision's rows, and where they belong ({@link RecoveryJournal}). */
export interface JournalGuard {
	/** Whether the writer still owns the decision its rows record. */
	readonly owns: () => boolean;
	readonly place: JournalPlace;
	/**
	 * Whether a row is appended when where the stored branch ends cannot be read, at the check or by the place's own
	 * first read; the read's error says why. Without it the row is refused and the failure logged: a row that cannot be
	 * checked against its place is not written. A user's stop admits it (Esc is durable); an end's failed turn refuses
	 * it and names the turn to the user.
	 */
	readonly unread?: (error: unknown) => boolean;
}

/**
 * How many places of unwritten empty turns a session holds before it says so, once ({@link TurnRecovery}
 * `#unwrittenEmptyTurnPlaces`): a sanity bound, not a cap. A place leaves only with its turn.
 */
const UNWRITTEN_EMPTY_TURN_PLACES_SANITY_BOUND = 10_000;

/**
 * Where a content-less error turn its message_end did not write belongs
 * ({@link TurnRecovery.noteUnwrittenEmptyTurn}).
 */
interface UnwrittenEmptyTurnPlace {
	/** The stored branch's end as the session's persistence reached the turn. */
	readonly after: string | undefined;
	/** Whether the turn's run is over: its end routine ended, the conversation changed or the session is going. */
	ended: boolean;
}

/**
 * The owner of rows whose ownership nothing takes back once held: a retry close took its saga before its first await
 * (`TurnRecovery.#takeRetrySaga`); a reminder follows the turn it continues; an edit is made in the step that read the
 * branch it edits. Its place is its whole guard.
 */
const HELD = (): boolean => true;

/**
 * A turn {@link RecoveryJournal.discardTurn} takes out: its entry, the entry the leaf moves back to (`null`: the
 * session's root), and the rows after it the branch keeps.
 */
interface TakenOutTurn {
	entryId: string;
	parentId: string | null;
	kept: SessionEntry[];
}

/**
 * The one writer of the session journal on the recovery and retry paths. {@link TurnRecovery} keeps its host's session
 * as a {@link RecoverySessionView} and its host without `appendSessionMessage`; only this writer holds them (the
 * session's writer is its own constructor argument, never a field of a declared host), and only it moves the branch's
 * leaf. A row that records an outcome at a place (a failed turn, an abort record, a reminder, a restored turn) is
 * checked at the moment it is appended, with nothing awaited between the check and the append: its writer still owns
 * the decision (`owns`), and the stored branch still ends at the decision's place. The place then moves past the row,
 * so a write of several rows across awaits (a failed attempt, then the abort record after it) checks again before each
 * one and finds its own rows where it left them. A row its guard refuses is not written. A check that cannot read
 * where the branch ends throws nothing: the row's guard says whether it is written ({@link JournalGuard.unread}).
 */
export class RecoveryJournal {
	readonly #host: RecoveryJournalHost;
	readonly #leafWriter: SessionManager;

	constructor(host: RecoveryJournalHost, leafWriter: SessionManager) {
		this.#host = host;
		this.#leafWriter = leafWriter;
	}

	/** Where the stored branch ends now: the entry id of its last message ({@link storedLastMessage}). */
	branchEnd(): string | undefined {
		return storedLastMessage(this.#leafWriter)?.entryId;
	}

	/**
	 * The place the branch ends at now, read into `into` when given: for rows written in the same synchronous step as
	 * the reads they rest on. A failed earlier read of `into` is superseded.
	 */
	here(into?: JournalPlace): JournalPlace {
		const end = this.branchEnd();
		if (!into) return { end, start: end };
		into.end = end;
		into.start = end;
		delete into.readFailure;
		return into;
	}

	/**
	 * The wait until `place`'s end is read, or undefined when it is: a caller awaits only an end still being read. A
	 * read that throws is noted on the place ({@link JournalPlace.readFailure}); the wait never rejects.
	 */
	settle(place: JournalPlace): Promise<void> | undefined {
		const pending = place.end;
		if (!(pending instanceof Promise)) return undefined;
		return pending.then(
			read => readPlace(place, pending, read),
			error => failPlace(place, pending, error),
		);
	}

	/**
	 * Whether a row under `guard` may be appended now: its owner owns the decision, and the branch ends at its place
	 * (or where the place began, the decision's own rows taken out again). Where the end cannot be read, now or by the
	 * place's own read, the guard decides ({@link JournalGuard.unread}).
	 */
	admits(guard: JournalGuard): boolean {
		if (!guard.owns()) return false;
		const { end, start, readFailure } = guard.place;
		if (readFailure) return this.#unread(guard, readFailure.error);
		if (end instanceof Promise || start instanceof Promise) return false;
		let now: string | undefined;
		try {
			now = this.branchEnd();
		} catch (error) {
			return this.#unread(guard, error);
		}
		return now === end || now === start;
	}

	/** Whether `guard`'s row is written though the end of the stored branch could not be read (`error`). */
	#unread(guard: JournalGuard, error: unknown): boolean {
		if (guard.unread) return guard.unread(error);
		logger.warn("A recovery row was not written: the end of the stored branch could not be read", {
			error: error instanceof Error ? error.message : String(error),
		});
		return false;
	}

	#row(guard: JournalGuard, append: () => void): boolean {
		if (!this.admits(guard)) return false;
		append();
		try {
			guard.place.end = this.branchEnd();
		} catch {
			// The place stays where it was: the next row's check reads the end again, and its guard decides then.
		}
		return true;
	}

	/** A failed turn or an abort record, through the host's message write, which marks the turn as stored. */
	appendTurn(guard: JournalGuard, message: AssistantMessage): boolean {
		return this.#row(guard, () => this.#host.appendSessionMessage(message));
	}

	/**
	 * A failed turn its message_end did not write, appended in its own place: after `after`, where the stored branch
	 * ended as the session's persistence reached the turn (its input and the run's earlier rows). Checked as
	 * {@link appendTurn} is, against the decision's place. A message stored on the branch past `after` and before the
	 * decision's place (a reply from outside the run, written at its own message_end while the turn waited for its end)
	 * stays after the turn, as the live context holds them: in one step the leaf moves back to the entry before the
	 * first such message, the turn is appended, and each row from that message on is copied back after it, as
	 * {@link moveLeaf} keeps later rows. With no such message, or `after` not on the branch read, the turn is appended.
	 *
	 * A refused append of the turn, or of a copy, throws with the branch as it ended before the step: the leaf moves
	 * back to that end, so the rows stored after `after` stay on the branch. A reload builds the branch from the last
	 * row in the file, so when the step wrote a row before the refusal (the turn, or some of the copies), the move
	 * back is recorded by a metadata-only marker that discards the turn ({@link SessionManager.discardEntryDurably}
	 * writes the same kind), and the turn stays off the branch.
	 */
	appendTurnAt(guard: JournalGuard, message: AssistantMessage, after: string | undefined): boolean {
		return this.#row(guard, () => {
			// `after` was read in this process: the part of the branch the manager holds has it, as in moveLeaf.
			const branch = this.#leafWriter.getLoadedBranch();
			const at = after === undefined ? -1 : branch.findLastIndex(entry => entry.id === after);
			const first = at < 0 ? -1 : branch.findIndex((entry, index) => index > at && lastMessageOf(entry));
			if (first < 0) {
				this.#host.appendSessionMessage(message);
				return;
			}
			const end = branch[branch.length - 1]!.id;
			const parent = branch[first - 1]!.id;
			this.#moveLeaf(parent);
			let turnEntry: string | null = null;
			try {
				this.#host.appendSessionMessage(message);
				turnEntry = this.#leafWriter.getLeafId();
				this.#leafWriter.appendEntryCopies(branch.slice(first));
			} catch (error) {
				const written = this.#leafWriter.getLeafId();
				this.#moveLeaf(end);
				if (written !== parent) {
					this.#leafWriter.branchWithSummary(end, "", {
						kind: DISCARDED_ENTRY_BRANCH_MARKER,
						discardedEntryId: turnEntry ?? written,
					});
				}
				throw error;
			}
		});
	}

	/** A hidden reminder, or a failed turn restored after a recovery compaction that committed nothing. */
	appendMessage(guard: JournalGuard, message: Message): boolean {
		return this.#row(guard, () => {
			this.#leafWriter.appendMessage(message);
		});
	}

	/** A restored turn's entry, copied. */
	appendEntryCopies(guard: JournalGuard, entries: readonly SessionEntry[]): boolean {
		return this.#row(guard, () => this.#leafWriter.appendEntryCopies(entries));
	}

	/** A retry's hidden redirect. */
	appendCustomMessage(guard: JournalGuard, message: CustomMessage): boolean {
		return this.#row(guard, () => {
			this.#leafWriter.appendCustomMessage(message);
		});
	}

	/** A continue reminder, recorded with the fields its live message has. */
	appendCustomMessageEntry(guard: JournalGuard, message: CustomMessage): boolean {
		return this.#row(guard, () => {
			this.#leafWriter.appendCustomMessageEntry(
				message.customType,
				message.content,
				message.display,
				undefined,
				message.attribution,
				message.timestamp,
			);
		});
	}

	/**
	 * A mark naming its entry by id (a retry-replaced or dropped turn) or recording a leaf move made in the same step
	 * (an accepted terminal empty stop): where it lands does not change what it records, so only ownership is checked.
	 */
	appendMark(owns: () => boolean, customType: string, data?: unknown): boolean {
		if (!owns()) return false;
		this.#leafWriter.appendCustomEntry(customType, data);
		return true;
	}

	/**
	 * Moves the branch's leaf back to `parentId` (the session's root when null), taking out the rows after it: an
	 * accepted terminal empty stop and its prompt, a tool replay's failed results. The caller found `parentId` on the
	 * branch it read ending at `guard.place`; the move is checked in its own step. While the branch still ends at the
	 * place, every row after `parentId` goes, as the decision read them. Past the place, a row was stored since (a newer
	 * turn's input, stored during the decision's waits), and no decision takes it out: with `keepLater`, the leaf moves
	 * and each row stored after the place's end is copied back in its place, as {@link discardTurn} keeps the rows after
	 * a taken-out turn; without it, nothing moves. False when nothing moved.
	 */
	moveLeaf(guard: JournalGuard, parentId: string | null, keepLater: boolean): boolean {
		if (!guard.owns()) return false;
		if (this.admits(guard)) {
			this.#moveLeaf(parentId);
			return true;
		}
		const { end } = guard.place;
		if (!keepLater || end === undefined || end instanceof Promise) return false;
		// The place's end was read in this process, so the part of the branch the manager holds has it, with no
		// history read: of a session read from its newest compaction on, the whole branch's view would need one.
		const branch = this.#leafWriter.getLoadedBranch();
		const at = branch.findLastIndex(entry => entry.id === end);
		if (at < 0) return false;
		const later = branch.slice(at + 1);
		this.#moveLeaf(parentId);
		this.#leafWriter.appendEntryCopies(later);
		return true;
	}

	#moveLeaf(parentId: string | null): void {
		this.#host.withBashBranchTransition(() => {
			if (parentId === null) this.#leafWriter.resetLeaf();
			else this.#leafWriter.branch(parentId);
		});
	}

	/**
	 * Takes a turn out of the stored branch: `takeOut` takes it out of the live context and names its entry, its parent
	 * and the rows after it to keep; in the same step the leaf moves back to the parent and the rows written then keep
	 * every other row in its place (the durable discard's marker and copies, else the copies alone). An edit that
	 * records no outcome, so only ownership is checked; the place moves past the rows only when the branch ended at it,
	 * so a newer turn's input never becomes the decision's place. `flushed` settles once a durable discard is on disk.
	 */
	discardTurn(
		guard: JournalGuard,
		takeOut: () => TakenOutTurn | undefined,
		durably: false | { recordErrorMessage?: boolean },
	): { entryId: string; flushed: Promise<void> | undefined } | undefined {
		if (!guard.owns()) return undefined;
		const atPlace = this.admits(guard);
		const turn = takeOut();
		if (!turn) return undefined;
		this.#moveLeaf(turn.parentId);
		let flushed: Promise<void> | undefined;
		if (durably) flushed = this.#leafWriter.discardEntryDurably(turn.entryId, turn.kept, durably);
		else if (turn.kept.length > 0) this.#leafWriter.appendEntryCopies(turn.kept);
		if (atPlace) {
			try {
				guard.place.end = this.branchEnd();
			} catch {
				// As at a row: the next check reads the end again.
			}
		}
		return { entryId: turn.entryId, flushed };
	}

	/**
	 * Stamps on stored entries (`SessionManager.patchEntries`): one `entry_patch` record naming each entry by id, which
	 * records no turn and moves no leaf. A store that refuses the write latches the failure and resolves the call (the
	 * entries are kept in memory alone): undefined when the write landed, else the failure latched now (undefined when
	 * the store holds none to name). Whether it landed is read from the store's count of failures, which moves for each
	 * one: an indeterminate failure stays latched over every refusal after it, so the latched error does not tell.
	 */
	async patch(patches: readonly EntryPatch[]): Promise<{ failure: Error | undefined } | undefined> {
		const before = this.#leafWriter.getPersistenceFailureCount();
		await this.#leafWriter.patchEntries(patches);
		if (this.#leafWriter.getPersistenceFailureCount() === before) return undefined;
		return { failure: this.#leafWriter.getPersistenceFailure() };
	}

	/**
	 * Where a judge's usage is recorded: an accounting row on the branch it began on, which moves no leaf and records
	 * no turn (`SessionManager.appendModelUsage`), so no decision's guard applies to it.
	 */
	judgmentUsage(): JudgeDeps["onUsage"] {
		return journalJudgmentUsage(this.#leafWriter);
	}
}

/** How a retry saga's pending error entries are annotated when it closes. */
type RetryErrorCompletion = { status: "recovered"; supersedingMessage: AssistantMessage } | { status: "superseded" };

/** The `auto_retry_end` a closing retry saga publishes; its `retryErrors` come from the close itself. */
type RetrySagaEnd = Omit<Extract<AgentSessionEvent, { type: "auto_retry_end" }>, "type" | "retryErrors">;

/**
 * What a closed attempt leaves its end: the budget count to report, the failed reply it retried (or parked), and where
 * that decision's rows belong ({@link JournalPlace}): the close writes its records there.
 */
interface SettleContext {
	readonly attempt: number;
	readonly failure: AssistantMessage | undefined;
	readonly place: JournalPlace | undefined;
}

/** How the end of a closed attempt is written ({@link TurnRecovery}'s step). */
interface SagaClose {
	/** The `auto_retry_end` to publish; without one the saga closes quietly. */
	end?: RetrySagaEnd;
	record?: { terminalTurn?: AssistantMessage; retryErrors?: RetryErrorCompletion };
	/** The failed turn a stop's aborted record follows. */
	stopRecord?: AssistantMessage;
	/** The reply with output that answered the attempt: its own handling publishes the end. */
	answered?: AssistantMessage;
	/** Why the attempt ended, for the kept failure when that is its retried turn and has no reason yet. */
	reason?: string;
}

/** The end a step writes for the attempt it closed; undefined: the default for why it closed. */
type SagaCloser = (settled: RetrySettlement, context: SettleContext) => SagaClose | undefined;

/** How a retry decision may park on a newer live run that has not sent yet, and how the decision went. */
export interface RetryPark {
	/** Whether the decision may park; a failure parks a bounded number of times. */
	readonly mayDefer: boolean;
	/** Runs the parked routine from its checkpoint when the park resumes, under the resume's token. */
	readonly resume: (token: number) => Promise<void>;
	/** Set when the policy did not retry because the decision went elsewhere (parked, superseded, cancelled, …). */
	outcome?: OwnershipDecision;
	/** The body-read timeout's checkpoint: whether the failed turn holds output a replay would repeat. */
	replayUnsafe?: boolean;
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
	/**
	 * Where `message` stands among the agent's runs and requests ({@link eventOrderOf}): its decision compares it with
	 * newer runs' evidence. A caller with no event passes none: the failure stands where the agent is now.
	 */
	order?: AgentEventOrder;
	/** The end routine (or resume) deciding the failure: its token. None: the session decides (a direct caller). */
	end?: number;
	/** How the decision may park, and where the policy reports how the decision went. */
	park?: RetryPark;
	/**
	 * Where the deciding end's rows belong ({@link JournalPlace}): the policy's own rows and the closes of the attempt
	 * it begins are checked against it. None (a direct caller): the branch as it stands once the failed turn's own
	 * write has settled.
	 */
	journalPlace?: JournalPlace;
};

/** A retry's provider error that no newer reply has answered ({@link TurnRecovery.unresolvedRetryFailure}). */
export type UnresolvedRetryFailure = {
	/** The failed reply the retry started from; the retry took it out of the replay transcript. */
	readonly error: AssistantMessage;
	/** Where {@link error} stands among the agent's runs and requests ({@link eventOrderOf}). */
	readonly order: AgentEventOrder;
	/**
	 * Why the retry could not run, when something ended it before its request: the stop a route walk or the retry run's
	 * route hook ended it with, the usage check's refusal before or inside the retry's run, or how the retry's run ended
	 * before it sent anything (a setup failure, a stop).
	 */
	readonly reason?: string;
	/** The reply the retry's own run ended with before it sent anything, which carries {@link reason}: part of this failure. */
	readonly retryRunEnd?: AssistantMessage;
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
type RouteAfterFailure = "switch" | "await" | "same" | "end" | "cancelled" | "lost";

/** Whether two cache keys hold the same inputs, entry by entry (`Object.is`). */
function sameEntries(a: readonly unknown[], b: readonly unknown[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
	return true;
}

/** Owns terminal-stop recovery, automatic retries, and fallback routing. */
export class TurnRecovery {
	/** The host, its session read-only: the journal's rows go through {@link #journal} alone. */
	readonly #host: RecoveryHostView;
	/** The one writer of recovery's rows, with the host's journal with every member: it moves the leaf too. */
	readonly #journal: RecoveryJournal;
	readonly #unexpectedStopJudgeTimeoutMs: number;
	readonly #exclusiveRetryFallbackRole: string | undefined;
	/** The session's own list candidates ({@link modelCandidates}); a session switch replaces them. */
	#modelCandidates: ModelCandidates | undefined;
	/**
	 * The chain walk of {@link routeCandidates} per requested route and selector:
	 * the candidates after the requested model, the configured-auth checks the walk
	 * made, and the key of every other input it read ({@link #routeWalkKey}). A
	 * rate-limit check, the compaction window and the continue hook each ask for the
	 * candidates, often several times per turn event, and each walk resolves every
	 * chain entry.
	 */
	#routeWalks = new Map<
		string,
		{
			key: readonly unknown[];
			rest: readonly RouteCandidate[];
			authChecks: ReadonlyArray<readonly [Model, boolean]>;
		}
	>();
	/** The available-model snapshot {@link #routeWalks} were read from, held weakly: a replaced catalog can go. */
	#routeWalksSnapshot: WeakRef<readonly Model[]> | undefined;
	#retryAbortController: AbortController | undefined;
	/**
	 * The prompt generation of the work the open retry attempt retries, recorded where the attempt is
	 * announced. A stop names the generation it ended, so it can tell its own run's retry from one a
	 * run admitted while it unwinds opened. Cleared whenever the attempt closes.
	 */
	#retryGeneration: number | undefined;
	/**
	 * Whether the latest {@link abortRetry} stops the turn (the user's Esc, an abort)
	 * rather than cutting it off (a process exit or shutdown). Every cancelled wait
	 * follows an `abortRetry` call: an abort records its stop first and calls
	 * `abortRetry` after it, with nothing awaited between, so a saga that wakes sees
	 * both and reads the call that cancelled it.
	 */
	#retryCancelStopsTurn = false;
	#retryAttempt = 0;
	/** Who answers for the open retry attempt, and the one transition every exit reports to ({@link #step}). */
	readonly #ownership = new RetryOwnership(violation => this.#ownershipViolation(violation));
	/** The end routine (or resume) whose decisions and follow-up work the running code carries ({@link withinEnd}). */
	readonly #endScope = new AsyncLocalStorage<number>();
	/**
	 * The end writes of taken sagas still running ({@link #endTakenSaga}), answered or not: a newer saga can take the
	 * retry promise while one runs. A new prompt's marks of the kept turns it forgets ({@link resetForNewPrompt}) run
	 * here too. Only the session's idle wait waits for them ({@link waitForSagaEndWrites}); an abort does not, so a
	 * held write never makes an abort wait.
	 */
	readonly #sagaEndWrites = new Set<Promise<void>>();
	/** Each parked failure's resume routine, failed reply and its decision's place, by park ({@link #startResumes}). */
	readonly #parkedRoutines = new Map<
		number,
		{ resume: (token: number) => Promise<void>; failure: AssistantMessage; place: JournalPlace }
	>();
	/** The resumes of parked failures, chained in failure order: the oldest decides first. */
	#resumeChain: Promise<void> = Promise.resolve();
	/** The failed reply the open attempt retries: a cancellation's stop record follows it. */
	#attemptFailure: AssistantMessage | undefined;
	/** Where the rows of the open attempt's decision belong: its policy's place, which the attempt's close takes. */
	#attemptPlace: JournalPlace | undefined;
	/**
	 * The newest runs that had evidence a request of theirs left, bounded: a reply of a run in it is not that run's
	 * pre-send end ({@link #keepRetryRunEnd}), whatever its request number says.
	 */
	readonly #sentRuns = new Set<number>();
	/**
	 * Reports what happens to each run of the agent ({@link Agent.setRunObserver}): a run that starts, has evidence its
	 * request left, is left behind by a reset, or ends. A run's end hands an attempt it owns back to the continuation
	 * that claimed it, or closes it; its end or retirement without a send wakes a failure parked on it.
	 */
	readonly runObserver: AgentRunObserver = {
		started: run => void this.#step({ type: "run-started", run }),
		sent: run => {
			this.#sentRuns.add(run);
			if (this.#sentRuns.size > SENT_RUN_MEMORY) this.#sentRuns.delete(this.#sentRuns.values().next().value!);
			this.#step({ type: "run-sent", run });
		},
		retired: run => void this.#step({ type: "run-retired", run }),
		ended: run => void this.#step({ type: "run-ended", run }),
	};
	/**
	 * The provider error a retry attempt started from, with its order, and why that retry could not run, if something
	 * ended it before its request ({@link unresolvedRetryFailure}). A newer reply that produces output clears it.
	 */
	#unresolvedFailure:
		| { order: AgentEventOrder; error: AssistantMessage; reason?: string; retryRunEnd?: AssistantMessage }
		| undefined;
	/**
	 * The retry a reply answered, taken from the saga as that reply's message_end arrived ({@link noteReplyEnd}): the
	 * taken saga, its attempt count, the kept turns the answer continued from, and the publication of its end
	 * ({@link publishAnsweredRetry}: settled once its `auto_retry_end` is out) once one began. Cleared when that end,
	 * its stamps write included, is over.
	 */
	#answeredRetry:
		| {
				message: AssistantMessage;
				attempt: number;
				saga: { pendingRetryErrors: PendingRetryError[]; release: () => void };
				keptTurns: AssistantMessage[];
				/** Whether its sequence announced a start: a never-announced one closes quietly, stamps aside. */
				announced: boolean;
				published?: Promise<void>;
				/**
				 * The one pending write of the `continued` marks of `keptTurns`, set as that end begins and settled
				 * with the write, not with the publication: a rebuild that lands meanwhile awaits it rather than
				 * marking the same turns again ({@link markKeptTurns}).
				 */
				marks?: Promise<void>;
		  }
		| undefined;
	/**
	 * The retry saga continues an answer a rate limit cut off after its text
	 * rendered ({@link RetryPolicyOptions.continueCommittedText}), so a rate
	 * limit on any attempt of it stays on this model: a continuation refused
	 * with an HTTP 429 at request time fails as a plain retryable error, and
	 * must not walk `retry.fallbackChains` with the cut-off answer. Any other
	 * refusal of a continuation (an overload, a server error, a usage limit)
	 * walks the chain as it would after a stream stall.
	 * Cleared when the saga's walk ends (`#clearSagaWalk()`: its release or its taking by an end) and wherever
	 * `#retryAttempt` goes back to 0.
	 */
	#continuingCommittedText = false;
	/**
	 * Fallback routes (`formatModelStringWithRouting`) whose key a walk of the
	 * current saga resolved to nothing: {@link hasRateLimitFallback} skips them
	 * while the saga lasts. Cleared when a saga starts. By name, without the API:
	 * the key read takes no API (`ModelRegistry.getApiKey`).
	 */
	#retryWalkKeyless = new Set<string>();
	#genericAbortStreak = 0;
	/**
	 * Selectors a classifier refusal has already moved off in the current retry saga; see the walk
	 * bound below. Cleared when the saga's walk ends: in `#clearSagaWalk()`, which every end of a saga goes through (an
	 * answer, the exhausted budget, a cancelled wait, an abort) as it takes the saga (`#takeRetrySaga()`), and which its
	 * owner's release runs, so no turn inherits another turn's walk and no ending saga clears a newer one's.
	 */
	readonly #refusalWalkTried = new Set<string>();
	/**
	 * `provider/id` of each model a classifier refusal came from in the current retry saga,
	 * which every spelling and route that resolves to that model shares. Every fallback search
	 * in the saga passes over an entry that resolves to one (`#refusedInTurn`): the walk after a
	 * failed request, whatever failed, the step past a spent fallback, and the check before a
	 * model call. Cleared with `#refusalWalkTried`.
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
	/**
	 * The saga's walk after OpenAI's `cyber_policy` refusal (`refusal-walk.ts`): the failed request's retries skip
	 * the OpenAI and unknown-family routes and go on to a model of another family, or the turn ends with the
	 * refusal when none is left. Replaced when the saga's walk ends (`#clearSagaWalk()`), so the next turn's request goes to
	 * the model it asks for.
	 */
	#refusalWalk = new RefusalWalk();
	/**
	 * The provider of a long usage limit when the walk after it switched with that provider passed
	 * over. It binds only the check before the call that switch leads to
	 * (`#maybeApplyUsageAwareFallback`), which passes over that provider's models too and clears it
	 * as it starts. Each retry policy clears it before its walk, and `#clearSagaWalk()` clears it.
	 */
	#walkExcludedProvider: string | undefined;
	/**
	 * Same-model retries each model has had for a classifier refusal in the current retry saga,
	 * keyed as `#refusalWalkKey` keys `#refusalWalkTried`. Cleared when a saga starts (its first
	 * attempt in `#applyRetryPolicy`), not when one ends: a close that is still writing the
	 * outcome of the last saga when the next one starts would otherwise clear the new saga's
	 * counts in its `#clearSagaWalk()`, and give a refused model more retries than the bound.
	 */
	readonly #refusalRetries = new Map<string, number>();
	/** Per-model account walk allowance, snapshotted once and cleared when the retry saga ends. */
	readonly #accountPolicyRotationsRemaining = new Map<string, number>();
	#requestBodyReadTimeoutRecoveryPromptSequence: number | undefined;
	#retryPromise: Promise<void> | undefined;
	#retryResolve: (() => void) | undefined;
	/**
	 * How long this saga has already slept out failures that asked to be retried later
	 * ({@link #asksToBeRetriedLater}), in ms: the waits it took, not the time that passed, so a slow provider
	 * request or a wall-clock change spends none of the bound. Such a failure outlives `retry.maxRetries`, so time,
	 * not an attempt count, is what bounds it: `retry.retryAfterTotalWaitMs`. Cleared with the saga
	 * ({@link #takeRetrySaga}).
	 */
	#retryLaterWaitedMs = 0;
	/**
	 * The routes a walk of this saga handed back to the policy (`#routeAfterFailure` answered `same`), by their
	 * serving keys (`servingRouteKey`: the API with the route): a usable route was left, so the policy spends the
	 * turn's remaining attempts there. When any of them fails again with nothing but the budgets stopping the next
	 * send, its attempt budget ends the turn with the provider's text, not a dead-end alternate's `model_cooldown`.
	 * A later walk that hands back another route adds it and keeps the earlier ones: a retry the model resolver
	 * moves to another API and back still fails on a route this saga handed back. The same selector on another
	 * API is another route, which counts only once a walk hands it back. A walk with any other answer empties
	 * the set, as does the end of the saga's walk (`#clearSagaWalk()`).
	 */
	#handedBackRoutes = new Set<string>();
	/**
	 * Set while the session serves on a route other than its requested model (`onRouteInstalled`): the
	 * chain key that names it, and whether a turn on it has settled (gates the one-shot
	 * `retry_fallback_succeeded`).
	 */
	#routedFallback: { role: string; served: boolean } | undefined;
	/**
	 * Routes the saga's walk held back (`#routeAfterFailure`), by {@link servingRouteKey} of the route a run serves on
	 * (the agent's adopted model, `#adopted`; the same model on another API is another route), each with its route
	 * string for {@link routeHolds}: each route it
	 * walked away from (the requested model only until the next walk, which may go back to it once its cooldown ends),
	 * and each route it held for a signer retry or a refusal credit. Every run of the saga passes over them
	 * (`routeRequest`). Cleared when the saga ends, with the refusal walk.
	 */
	readonly #heldRoutes = new Map<string, string>();
	/** Why the session last left a route: the failure the record site recorded, for the move's notice and event. */
	#lastFailureReason: string | undefined;
	/**
	 * When the requested model last changed (epoch ms). A request sent before it went out on the route the run chose
	 * for the model asked for then: its usage limit is the old provider's, not one the new requested model shares.
	 */
	#requestedChangedAt: number | undefined;
	#activeFallbackCreditRedemption?: ActiveFallbackCreditRedemption;
	#usageReserveApproval: { model: string; sessionId: string } | undefined;
	#pendingRetryErrors: PendingRetryError[] = [];
	/**
	 * The failed turn whose automatic retry is scheduled or running, until the saga ends: a retry that the usage check
	 * refuses ends on that turn's error as well as the check's.
	 */
	#retriedTurn: AssistantMessage | undefined;
	/**
	 * Failed turns kept in context to be continued from: by a retry
	 * (`preserveFailedTurn`), or by a stream-stall or malformed-call
	 * continuation outside any retry. The next successful settle, the end of
	 * the retry saga that kept them (recovered, spent or cancelled), or the end
	 * of the run ({@link markKeptTurnsAtRunEnd}: every way a run stops, with no
	 * saga left open) marks `continued` those the live context still holds and
	 * forgets the rest: the live context keeps them, and every later request
	 * sends them. A new prompt forgets them all.
	 */
	#keptTurns: AssistantMessage[] = [];
	#usageLimitOutcomes = new WeakMap<AssistantMessage, Promise<UsageLimitOutcome>>();
	/**
	 * Credential rows that failed with a usage limit in the current retry saga.
	 * A claimed credential switch is trusted only when the failure came from a
	 * row not in this set. Cleared when a saga starts, when a new prompt starts,
	 * when the retry is cancelled (`abortRetry`), and whenever the model changes:
	 * a fallback applied by recovery or the usage-aware preflight
	 * (`applyRetryFallbackCandidate`), the Fireworks Fast-to-base switch, and the
	 * primary restore after its cooldown. A row whose quota a saved reset
	 * restores is removed, so a later genuine switch away from it is trusted.
	 */
	#usageLimitFailedCredentialIds = new Set<number>();
	#emptyStopRetryCount = 0;
	#unexpectedStopRetryCount = 0;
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
	 * session it belongs to. Anchoring rather than resetting follows
	 * `#ensurePersistedMessageKeys`: every real switch mints a new session id, so
	 * stale attribution drops itself and no mutation call site has to remember to
	 * clear it. The id — not the file — is the anchor because an unpersisted
	 * session has no file, and comparing two `undefined`s would never invalidate.
	 */
	#lastServed: { attribution: ServingModel; sessionId: string } | undefined;
	/**
	 * Why the session moved off the model its context names, kept until a turn is served on another
	 * model (`retry.fallbackNotice`). A refused attempt that moves on keeps the first cause and `from`,
	 * so the one notice names the model that finally serves and the move that left the last served one.
	 * Anchored like {@link #lastServed}: a move made in another transcript says nothing about this one.
	 */
	#servingChange:
		| { fromSelector: string; fromIdentity: string; reason: string | undefined; sessionId: string }
		| undefined;
	/**
	 * Identity of the model the session's context last named as serving it; set by the first served turn.
	 * Anchored like {@link #lastServed}.
	 */
	#contextServing: { identity: string; sessionId: string } | undefined;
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
	#runFallback: { routed: { role: string; served: boolean }; sessionId: string } | undefined;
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

	constructor(host: TurnRecoveryHost, options: TurnRecoveryOptions, leafWriter: SessionManager) {
		this.#host = host;
		this.#journal = new RecoveryJournal(host, leafWriter);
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

	/** Whether a taken saga's end write still runs ({@link waitForSagaEndWrites}). */
	get hasSagaEndWrites(): boolean {
		return this.#sagaEndWrites.size > 0;
	}

	/**
	 * Waits until no taken saga's end write runs: re-checks after each wait, since a write can start meanwhile. For the
	 * session's idle wait only; a write's failure was logged where it ended.
	 */
	async waitForSagaEndWrites(): Promise<void> {
		while (this.#sagaEndWrites.size > 0) await Promise.allSettled(this.#sagaEndWrites);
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
		if (served && served.sessionId === this.#host.sessionManager.getSessionId()) return served.attribution;
		const model = this.#host.model();
		if (!model) return undefined;
		// Polled per streaming event and per render, so the pre-first-turn window
		// must not format a selector on every call.
		const level = this.#servingThinkingLevel();
		const routed = this.#fallbackRouted || this.#runFallback?.sessionId === this.#host.sessionManager.getSessionId();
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
	}

	/**
	 * Resets per-prompt recovery counters, terminal-stop acceptance, and the kept turns. The new prompt's request sends
	 * the kept turns the live context still holds, with the reminders after them: those are marked `continued` as they
	 * are forgotten. A newer prompt can run before the end of the run or saga that kept them is published, and that end
	 * then finds none to mark.
	 */
	resetForNewPrompt(): void {
		this.#emptyStopRetryCount = 0;
		this.#unexpectedStopRetryCount = 0;
		this.#malformedFunctionCallRetryCount = 0;
		this.#streamStallContinueCount = 0;
		this.#keyCommandRetryCount = 0;
		this.#acceptTerminalEmptyStopForPrompt = false;
		this.#activeFallbackCreditRedemption = undefined;
		this.#usageLimitFailedCredentialIds.clear();
		const marks = this.markKeptTurns();
		if (!marks) return;
		const marked = marks.catch(error =>
			logger.error("Marking the kept turns a new prompt forgets failed", {
				error: error instanceof Error ? error.message : String(error),
			}),
		);
		this.#sagaEndWrites.add(marked);
		void marked.then(() => this.#sagaEndWrites.delete(marked));
	}

	/**
	 * Marks `continued` the kept turns the live context holds, and forgets them: every later request sends them, also
	 * from a live context rebuilt from the file. For what forgets the kept turns or rebuilds the live context before
	 * the end of the run or saga that kept them: a new prompt ({@link resetForNewPrompt}), and a compaction or a
	 * `/shake` that rebuilds the live context from the file (`SessionMaintenanceHost.markKeptTurns`). Nothing kept
	 * returns `undefined`.
	 *
	 * The turns a reply continued from move onto the answered retry as that reply ends ({@link noteReplyEnd}), and
	 * their marks go out with its end ({@link publishAnsweredRetry}). A rebuild between the two marks them here, so
	 * the context it rebuilds holds the first half of the answer and its reminder whichever lands first. They are
	 * taken, so that end writes each mark once. Once that end holds them, its write is the one pending write of
	 * their marks: a rebuild awaits it (`#answeredRetry.marks`) rather than marking turns it already took, which
	 * would write a second `continued` patch for the same entry while the first was still being written.
	 */
	markKeptTurns(): Promise<void> | undefined {
		const answered = this.#answeredRetry;
		const pending = answered?.marks;
		// Taken before the first await, as `#continuedStamps` takes the kept turns.
		const taken =
			!pending && answered?.keptTurns.length
				? [...answered.keptTurns.splice(0), ...this.#keptTurns.splice(0)]
				: undefined;
		if (!taken && this.#keptTurns.length === 0) return pending;
		const marking = [...(taken ?? this.#keptTurns)];
		// `#continuedStamps` forgets the kept turns before its first await. A preparation that threw before the
		// write carries its own name, as it does where an end of a saga prepares them: nothing was refused.
		const written = this.#continuedStamps(taken)
			.catch(error => {
				throw new KeptTurnMarksUnpreparedError(error);
			})
			.then(stamps => this.#writeRecoveryStamps(stamps))
			.catch(error => {
				this.#keepUnmarkedTurns(marking);
				throw error;
			});
		return pending ? Promise.all([pending, written]).then(() => {}) : written;
	}

	/**
	 * Keeps turns whose `continued` marks a write did not make durable, so the next mark (the run's end, a
	 * compaction, a new prompt) writes them again: a live context rebuilt from the file drops a turn the file does
	 * not mark, which is the first half of an answer its continuation finished.
	 */
	#keepUnmarkedTurns(turns: readonly AssistantMessage[]): void {
		for (const turn of [...turns].reverse()) {
			if (!this.#keptTurns.includes(turn)) this.#keptTurns.unshift(turn);
		}
	}

	/** Sets whether one terminal empty stop is accepted for the current prompt. */
	setAcceptTerminalEmptyStop(accept: boolean): void {
		this.#acceptTerminalEmptyStopForPrompt = accept;
	}

	/**
	 * Consumes any queued Anthropic fallback credit handle for the retry turn: only for a request whose route the credit
	 * redeems on. `targetModel` is the model the request goes out as: the caller hands this method the model the agent
	 * already adopted for the run and dispatches that same object (`Agent.#chooseRunRoute` writes `run.model` through
	 * `setModel`, `agent-loop.ts` reads it as `config.getModel()`, and `sdk.ts`'s `streamFn` passes it here and to the
	 * transport). So the credit's eligibility is read on `targetModel` itself ({@link #creditRedeemableOn}: the
	 * permitted API, provider, model id and endpoint), never on a second resolver pass, which may answer for another
	 * route than the one the frozen request body and token would reach. The queued target is a catalog candidate the
	 * resolver never adopted, so the route question keeps the resolver ({@link #servesOn}). A target the resolver moved
	 * off the eligible route reads no handle, and the queued credit stays for a later eligible request.
	 */
	consumeActiveFallbackCreditRedemption(targetModel?: Model): AnthropicFallbackCreditHandle | undefined {
		const active = this.#activeFallbackCreditRedemption;
		if (!active) return undefined;
		if (
			targetModel &&
			(!this.#servesOn(active.target, targetModel) || !this.#creditRedeemableOn(targetModel, active))
		) {
			return undefined;
		}
		this.#activeFallbackCreditRedemption = undefined;
		if (Date.now() >= active.handle.expiresAt) {
			return undefined;
		}
		return active.handle;
	}

	/** `order`, or for a caller with no event (a direct call) the agent's place now: a run started now that sent nothing. */
	#orderOf(order: AgentEventOrder | undefined): AgentEventOrder {
		if (order) return order;
		const ordinal = this.#host.agent.eventOrdinal;
		return { run: ordinal, ordinal };
	}

	/**
	 * The provider error the newest retry started from, while no reply to a newer request has produced output, with
	 * the route refusal that ended that retry when no route could take it. A retry takes its error out of the replay
	 * transcript, so when the retry cannot run (no route takes it, its run cannot start, its continuation is skipped)
	 * this is the outcome. No prompt clears it, a compaction's continuation included: a reader of one task's result
	 * compares it with its value when the task started. It stays the same object until the next retry or newer reply.
	 */
	get unresolvedRetryFailure(): UnresolvedRetryFailure | undefined {
		return this.#unresolvedFailure;
	}

	/**
	 * Starts the end routine of a run's `agent_end` (`order`, as the agent stamped it; none or external: no run's), before
	 * the routine's first await: the token its decisions, releases and follow-up work carry ({@link withinEnd}).
	 */
	beginRunEnd(order: AgentEventOrder | undefined): number {
		const run = order && !order.external ? order.run : undefined;
		const { answer } = this.#step({ type: "end-begin", run });
		if (answer.kind !== "token") throw new Error("A run's end began without a token");
		return answer.token;
	}

	/**
	 * Ends end routine (or resume) `token`; `failure` holds what its maintenance threw. An attempt it still owns goes to
	 * the follow-up work it registered, else closes; a failure it parked may resume from here.
	 */
	async endRunEnd(token: number, failure?: { error: unknown }): Promise<void> {
		const { closed } = this.#step({ type: "end-done", token, failed: failure !== undefined }, (settled, context) => {
			if (settled.why !== "end-failed" || !failure) return undefined;
			const reason = `Post-turn maintenance failed: ${failure.error instanceof Error ? failure.error.message : String(failure.error)}`;
			return {
				reason,
				end: settled.announced ? { success: false, attempt: context.attempt, finalError: reason } : undefined,
			};
		});
		try {
			await closed;
		} finally {
			this.#retireEndedEmptyTurnPlaces();
		}
	}

	/** Runs `routine` as end routine (or resume) `token`: what it decides and schedules is that end's. */
	withinEnd<T>(token: number, routine: () => T): T {
		return this.#endScope.run(token, routine);
	}

	/** Runs `work` outside every end routine: follow-up work it schedules belongs to no end. */
	outsideEnds<T>(work: () => T): T {
		return this.#endScope.exit(work);
	}

	/** The end routine (or resume) whose scope runs now, if any. */
	get currentEnd(): number | undefined {
		return this.#endScope.getStore();
	}

	/** Whether end `token` was cancelled: it decides nothing from now on. */
	isEndCancelled(token: number): boolean {
		return this.#ownership.isCancelled(token);
	}

	/**
	 * Where the stored branch ends now: the entry id of its last message ({@link storedLastMessage}). A run's end reads
	 * it once the run's own messages are stored, before any write queued after the end began: its {@link JournalPlace},
	 * which the end's own writes, its policies and the closes of their attempts check every row against.
	 */
	storedBranchEnd(): string | undefined {
		return this.#journal.branchEnd();
	}

	/**
	 * Whether a retry close took the stop record of `failed` ({@link #cancelClose}): that close writes the failed turn
	 * and the abort record after it together, so no other writer writes the failed turn.
	 */
	stopRecordTaken(failed: AssistantMessage): boolean {
		return this.#stopRecordsTaken.has(failed);
	}

	/**
	 * Registers follow-up work of end `token` (by default the end whose scope runs now): its receipt, or undefined when no
	 * live end, nor one with follow-up work pending, takes it. Report the work's end with {@link successorDone}.
	 */
	registerSuccessor(token = this.currentEnd): number | undefined {
		if (token === undefined) return undefined;
		const { answer } = this.#step({ type: "successor", token });
		return answer.kind === "receipt" ? answer.receipt : undefined;
	}

	/** Follow-up work with `receipt` ended: an end that handed its attempt to such work closes with the last of it. */
	successorDone(receipt: number): void {
		this.#step({ type: "successor-done", receipt });
	}

	/** Whether follow-up work with `receipt` was cancelled with the retry it carries on: it starts and claims nothing. */
	isSuccessorCancelled(receipt: number): boolean {
		return this.#ownership.isReceiptCancelled(receipt);
	}

	/**
	 * Registers `work` as follow-up work of end `token` until it settles (a TTSR interruption's task and child): its
	 * receipt ({@link isSuccessorCancelled}), or undefined when no end takes it.
	 */
	holdEnd(token: number, work: Promise<unknown>): number | undefined {
		const receipt = this.registerSuccessor(token);
		if (receipt === undefined) return undefined;
		const done = () => this.successorDone(receipt);
		void work.then(done, done);
		return receipt;
	}

	/** The session began its disposal: an attempt no live run owns waits for the disposal's cancellation to settle it. */
	beginDispose(): void {
		this.#step({ type: "dispose-begin" });
	}

	/**
	 * The end routine of a run is over, and the run's own messages (`agent_end`'s, `messages`) are stored, so the places
	 * of its unwritten empty turns are noted ({@link noteUnwrittenEmptyTurn}). Each such place goes as soon as no retry
	 * can still write its turn ({@link #retireEndedEmptyTurnPlaces}).
	 */
	retireRunTurns(messages: readonly AgentMessage[]): void {
		for (const message of messages) {
			if (message.role !== "assistant" || message.turnId === undefined) continue;
			const place = this.#unwrittenEmptyTurnPlaces.get(message.turnId);
			if (place) place.ended = true;
		}
		this.#retireEndedEmptyTurnPlaces();
	}

	/**
	 * The conversation changes (a session transition) or the session is being disposed: the run of every turn whose
	 * place the session holds is over, and each place goes as soon as no retry can still write its turn.
	 */
	retireAllTurns(): void {
		for (const place of this.#unwrittenEmptyTurnPlaces.values()) place.ended = true;
		this.#retireEndedEmptyTurnPlaces();
	}

	/** How many places of unwritten empty turns the session holds ({@link noteUnwrittenEmptyTurn}): a test seam. */
	get unwrittenEmptyTurnPlaceCount(): number {
		return this.#unwrittenEmptyTurnPlaces.size;
	}

	/**
	 * Drops the place of each turn whose run is over, once nothing can write such a turn: no retry attempt is open or
	 * parked, no end routine, resume or follow-up work runs, and no retry's end write runs. The writers of a failed turn
	 * are its run's end routine and the retry that took the failure; with both over, the turn is never written.
	 */
	#retireEndedEmptyTurnPlaces(): void {
		if (this.#unwrittenEmptyTurnPlaces.size === 0) return;
		const ownership = this.#ownership;
		if (ownership.open || ownership.parked > 0 || ownership.liveEnds > 0 || ownership.pendingSuccessors > 0) return;
		if (this.#sagaEndWrites.size > 0 || this.#parkedRoutines.size > 0) return;
		for (const [turnId, place] of this.#unwrittenEmptyTurnPlaces) {
			if (place.ended) this.#unwrittenEmptyTurnPlaces.delete(turnId);
		}
	}

	/**
	 * The terminal check of a failure no policy retried (at `order`, its decider end `end`): `superseded` once a newer
	 * run's evidence followed it, `cancelled` for a cancelled end or a session being disposed.
	 */
	decideTerminal(order: AgentEventOrder | undefined, end?: number): OwnershipDecision {
		const { answer } = this.#step({
			type: "decide",
			actor: this.#actor(end),
			failureOrdinal: this.#orderOf(order).ordinal,
			mayDefer: false,
			terminal: true,
		});
		return answer.kind === "decision" ? answer.decision : "not-owner";
	}

	/** The decider end `end` names, or the session's own authority (a direct caller). */
	#actor(end: number | undefined): RetryActor {
		return end === undefined ? { kind: "session" } : { kind: "end", token: end };
	}

	/**
	 * The one transition: steps the ownership, takes the saga of the attempt the step closed in the same synchronous
	 * block and starts writing its end (`close`, else the default for why it closed), checks that an attempt is open
	 * exactly while the saga counts one, then starts the resumes the step made ready, oldest failure first. The caller
	 * acts on the answer; a resume runs only after the caller's synchronous block.
	 */
	#step(
		event: RetryEvent,
		close?: SagaCloser,
	): { answer: RetryAnswer; settled?: RetrySettlement; closed?: Promise<void> } {
		const result = this.#ownership.step(event);
		const closed = result.settled ? this.#closeSettled(result.settled, close) : undefined;
		this.#checkAttemptMirror(event.type);
		this.#startResumes(result.resumes);
		return { answer: result.answer, settled: result.settled, closed };
	}

	/** Settles the open attempt as `actor`, its owner, with the end `close` writes; nothing when `actor` does not own it. */
	#closeOwned(actor: RetryActor, close: SagaCloser): Promise<void> {
		return this.#step({ type: "settle", actor }, close).closed ?? Promise.resolve();
	}

	/** Takes the saga of the attempt `settled` closed, now, and starts writing its end; an answered one waits for its reply. */
	#closeSettled(settled: RetrySettlement, close: SagaCloser | undefined): Promise<void> | undefined {
		const owner = settled.owner;
		const parked = owner.kind === "parked" ? this.#parkedRoutines.get(owner.park) : undefined;
		const context: SettleContext = {
			attempt: this.#retryAttempt,
			failure: parked?.failure ?? this.#attemptFailure,
			place: parked?.place ?? this.#attemptPlace,
		};
		const plan = close?.(settled, context) ?? this.#defaultClose(settled, context);
		if (plan.answered) {
			const keptTurns = this.#keptTurns;
			this.#keptTurns = [];
			this.#answeredRetry = {
				message: plan.answered,
				attempt: context.attempt,
				saga: this.#takeRetrySaga(),
				keptTurns,
				announced: settled.announced,
			};
			return undefined;
		}
		const unresolved = this.#unresolvedFailure;
		if (plan.reason && unresolved && unresolved.error === context.failure && unresolved.reason === undefined) {
			unresolved.reason = plan.reason;
		}
		const end = this.#endTakenSaga(this.#takeRetrySaga(), plan, context.place);
		end.done.catch(error =>
			logger.error("Writing the end of a retry saga threw", {
				why: settled.why,
				error: error instanceof Error ? error.message : String(error),
			}),
		);
		// An awaiter of the close waits for its publication: the stamps write and the release run on, and only the
		// session's idle wait waits for them ({@link waitForSagaEndWrites}). A failure the end told the user of does not
		// stop the awaiter's route: it goes on to its terminal step.
		return end.routed;
	}

	/**
	 * The end of an attempt an exit closed with no end of its own: a cancellation's, or a failure naming the exit (a run
	 * that ended or was reset, an end routine that failed or decided nothing, follow-up work that answered nothing, a
	 * policy or continuation that ended without going on). Published only once its sequence announced a start.
	 */
	#defaultClose(settled: RetrySettlement, context: SettleContext): SagaClose {
		if (settled.why === "cancelled") {
			return this.#cancelClose(settled, context, context.failure, settled.stopped === true);
		}
		const reason = {
			owner: undefined,
			recovered: undefined,
			superseded: undefined,
			cancelled: undefined,
			"policy-ended": "The retry policy ended without retrying.",
			"continuation-ended": `${CONTINUATION_ENDED_WITHOUT_RUN}.`,
			"run-ended": settled.sent
				? "The retry's run ended without a reply."
				: "The retry's run ended before it sent a request.",
			"run-retired": "The retry's run was reset before it ended.",
			"end-failed": "Post-turn maintenance failed.",
			"end-undecided": "The retry's run ended without an answer.",
			"handoff-dropped": "The retry's follow-up work ended without an answer.",
		}[settled.why];
		const finalError = reason ?? context.failure?.errorMessage;
		return { reason, end: settled.announced ? { success: false, attempt: context.attempt, finalError } : undefined };
	}

	/**
	 * Starts each resume a step made ready as a tracked recovery task, chained in failure order so the oldest decides
	 * first; a park the ownership dropped (superseded, cancelled) resumes nothing.
	 */
	#startResumes(resumes: readonly RetryResume[]): void {
		for (const resume of resumes) {
			const routine = this.#parkedRoutines.get(resume.park)?.resume;
			this.#parkedRoutines.delete(resume.park);
			const task = this.#resumeChain.then(() => this.#runResume(resume.token, routine));
			this.#resumeChain = task;
			this.#host.trackRecoveryTask?.(task);
		}
		if (this.#ownership.parked === 0) this.#parkedRoutines.clear();
	}

	/**
	 * Runs a parked failure's routine from its checkpoint under its resume token, then ends the resume. A resume cancelled
	 * before it ran decides nothing: it ends at once.
	 */
	async #runResume(token: number, routine: ((token: number) => Promise<void>) | undefined): Promise<void> {
		let failure: { error: unknown } | undefined;
		try {
			if (routine && !this.#ownership.isCancelled(token)) await this.#endScope.run(token, () => routine(token));
		} catch (error) {
			failure = { error };
			logger.error("The resumed routine of a parked failure threw", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
		try {
			await this.endRunEnd(token, failure);
		} catch (error) {
			logger.error("Ending the resume of a parked failure threw", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/** An attempt is open exactly while the saga counts one: otherwise an ownership violation. */
	#checkAttemptMirror(after: string): void {
		if ((this.#ownership.open !== undefined) === this.#retryAttempt > 0) return;
		this.#ownershipViolation(
			`attempt ${this.#ownership.open?.id ?? "none"} open while the saga counts ${this.#retryAttempt} (after ${after})`,
		);
	}

	#ownershipViolation(violation: string): void {
		logger.error("Retry ownership violation", { violation });
		retryOwnershipChecks.onViolation?.(violation);
	}

	/**
	 * Asks whether the failure `failed` (at `options.order`) is decided now by its decider (`options.end`, else the
	 * session): `eligible` to begin an attempt. Otherwise the deciding routine learns how it went (`park.outcome`), and a
	 * parked decision registers what its resume runs, with `place`, where its decision's rows belong.
	 */
	#decide(failed: AssistantMessage, options: RetryPolicyOptions | undefined, place: JournalPlace): OwnershipDecision {
		const park = options?.park;
		const { answer } = this.#step({
			type: "decide",
			actor: this.#actor(options?.end),
			failureOrdinal: this.#orderOf(options?.order).ordinal,
			mayDefer: park?.mayDefer === true,
		});
		if (answer.kind !== "decision") return "not-owner";
		if (answer.decision === "deferred" && answer.park !== undefined && park) {
			this.#parkedRoutines.set(answer.park, { resume: park.resume, failure: failed, place });
		}
		if (answer.decision !== "eligible" && park) park.outcome = answer.decision;
		return answer.decision;
	}

	/**
	 * Begins an attempt for `failed` as its decider, in the synchronous block of its eligible decision: the attempt's id
	 * (its owner the policy until the policy schedules or settles), or undefined when the decider may not begin one.
	 * `place` is where the decision's rows belong: the attempt's close takes it.
	 */
	#beginAttempt(
		failed: AssistantMessage,
		options: RetryPolicyOptions | undefined,
		place: JournalPlace,
	): number | undefined {
		const order = this.#orderOf(options?.order);
		const result = this.#ownership.step({
			type: "begin",
			actor: this.#actor(options?.end),
			failureOrdinal: order.ordinal,
		});
		if (result.answer.kind !== "began") return undefined;
		this.#beginRetryAttempt(failed, order);
		this.#attemptFailure = failed;
		this.#attemptPlace = place;
		this.#checkAttemptMirror("begin");
		this.#startResumes(result.resumes);
		return result.answer.attempt;
	}

	/**
	 * Where a policy's decision writes ({@link RetryPolicyOptions.journalPlace}); for a direct caller, the branch as it
	 * stands once `failed`'s own write settles, read from the policy's call on, before anything the policy awaits.
	 */
	#decisionPlace(failed: AssistantMessage, options: RetryPolicyOptions | undefined): JournalPlace {
		if (options?.journalPlace) return options.journalPlace;
		const read = (): string | undefined => this.#journal.branchEnd();
		return journalPlace(this.#host.waitForSessionMessagePersistence(failed).then(read, read));
	}

	/**
	 * Whether policy `attempt` lost its attempt while it awaited: a newer run's evidence took it, a cancellation or a
	 * disposal closed it, or a newer attempt advanced it. The failure was decided elsewhere, so the policy writes nothing
	 * more; the deciding routine learns how ({@link #noteOutcome}).
	 */
	#policyLost(attempt: number, options: RetryPolicyOptions | undefined): boolean {
		if (this.#ownership.owns({ kind: "policy", attempt })) return false;
		this.#noteOutcome(options, "superseded");
		return true;
	}

	/** Tells the deciding routine that its failure decides nothing: `cancelled` when its end was cancelled, else `otherwise`. */
	#noteOutcome(options: RetryPolicyOptions | undefined, otherwise?: OwnershipDecision): void {
		const park = options?.park;
		if (!park || park.outcome !== undefined) return;
		if (options?.end !== undefined && this.#ownership.isCancelled(options.end)) park.outcome = "cancelled";
		else if (otherwise) park.outcome = otherwise;
	}

	/**
	 * Takes `reply`, the reply the open attempt's own run ended with before it sent any request (a setup failure, a
	 * refused call, a stop), as part of the kept failure: why that retry could not run. That run's end owned the attempt
	 * (`owner`), and the run had no evidence a request left: a request number alone (one numbered before its key or its
	 * transport refused it) is no send. Returns whether it took it.
	 */
	#keepRetryRunEnd(reply: AssistantMessage, order: AgentEventOrder | undefined, owner: RetryOwner): boolean {
		const unresolved = this.#unresolvedFailure;
		if (!unresolved || unresolved.error !== this.#retriedTurn || owner.kind !== "end" || owner.run === undefined) {
			return false;
		}
		if (!order || order.external || order.run !== owner.run) return false;
		if (owner.sent || this.#sentRuns.has(owner.run)) return false;
		unresolved.reason = reply.errorMessage?.trim() || undefined;
		unresolved.retryRunEnd = reply;
		return true;
	}

	/**
	 * Ends the open attempt when its own run ended with no reply at all (a deadline that passed before its first
	 * request), its end `end` owning it: nothing else ends it, and its task would wait on it for good. The kept failure
	 * goes with why.
	 */
	async endRetryRunWithoutReply(end?: number): Promise<void> {
		await this.#closeOwned(this.#actor(end), (settled, context) => {
			const reason =
				settled.owner.kind === "end" && settled.owner.sent
					? "The retry's run ended without a reply."
					: "The retry's run ended before it sent a request.";
			const unresolved = this.#unresolvedFailure;
			if (unresolved && unresolved.error === this.#retriedTurn) unresolved.reason = reason;
			return { end: { success: false, attempt: context.attempt, finalError: reason } };
		});
	}

	/**
	 * Takes an assistant reply as its message_end arrives, before any await (at `order`, {@link eventOrderOf}): a reply
	 * with output from the run that owns the open attempt answered it, and the attempt is over here (an external reply
	 * never is). The saga is taken at once, with the kept turns the answer continued from, so no later reply or failure
	 * can close it a second time or count against it; its end is published by the answer's own handling, which can end
	 * late (an extension hook holds its message_end), or first by a newer failure of the task
	 * ({@link publishAnsweredRetry}). A cancellation left to that run settles here, whatever the reply says.
	 */
	noteReplyEnd(message: AssistantMessage, order: AgentEventOrder | undefined): void {
		const external = order?.external === true;
		this.#step(
			{
				type: "reply",
				run: external ? undefined : order?.run,
				external,
				output: assistantTurnProducedOutput(message),
			},
			settled => (settled.why === "recovered" ? { answered: message } : undefined),
		);
	}

	/**
	 * Publishes the end of the retry a reply answered ({@link noteReplyEnd}): its `auto_retry_end` with the recovered
	 * annotations, then (once their stamps are written) the release of its promise. Once: every caller awaits the same
	 * publication, which settles as the `auto_retry_end` is out, not when the stamps write ends. With `message`, only
	 * the retry that reply answered. The answer's own handling publishes it where a retry's success closes (after the
	 * reply's persistence and serving notices); a newer failure awaits it before it counts an attempt of its own, so this
	 * `auto_retry_end` comes before that retry's `auto_retry_start`, and a slow stamps write holds back neither. It
	 * rejects only with a failure of the end the user was not told of (as a close's route does: {@link #endTakenSaga}'s
	 * `routed`), so the answer's own handling goes on past a failure the user was told of; it never throws here, so the
	 * `catch` each caller chains gets that rejection.
	 *
	 * The marks of the turns this end takes are its write alone ({@link markKeptTurns}: a rebuild meanwhile awaits
	 * `marks`, whose failure this end logs, and writes none of its own).
	 */
	publishAnsweredRetry(message?: AssistantMessage): Promise<void> {
		const answered = this.#answeredRetry;
		if (!answered || (message !== undefined && answered.message !== message)) return Promise.resolve();
		if (!answered.published) {
			// Set before the end's first await, as the rebuild a `/shake` runs reaches `markKeptTurns` during it.
			const marks = Promise.withResolvers<void>();
			// A waiter of its own reads the failure; this keeps one with no waiter from going unhandled.
			marks.promise.catch(() => {});
			answered.marks = marks.promise;
			try {
				// An answered retry's end records no row at a place: its annotations name their entries by id.
				const end = this.#endTakenSaga(
					answered.saga,
					{
						end: answered.announced ? { success: true, attempt: answered.attempt } : undefined,
						record: { retryErrors: { status: "recovered", supersedingMessage: answered.message } },
					},
					undefined,
					answered.keptTurns,
					marks,
				);
				answered.published = end.routed;
				end.done
					.finally(() => {
						if (this.#answeredRetry === answered) this.#answeredRetry = undefined;
					})
					.catch(error =>
						logger.error("Writing the end of an answered retry threw", {
							error: error instanceof Error ? error.message : String(error),
						}),
					);
			} catch (error) {
				// Everything from the promise on: a read of the stored branch before the end's first await throws on
				// a session whose records are partial, and a waiter must not wait for a write that never starts. The
				// promise is this publication's alone: it is dropped here, as this end wrote nothing and its turns are
				// still kept, so a later mark takes them and writes them rather than reading this failure again (this
				// end is published no further: `#answeredRetry` is cleared where the end's own work settles).
				if (answered.marks === marks.promise) answered.marks = undefined;
				marks.reject(new KeptTurnMarksUnpreparedError(error));
				throw error;
			}
		}
		return answered.published;
	}

	/**
	 * {@link publishAnsweredRetry}, awaited by a newer failure before it counts an attempt: a write of the answered
	 * retry's end that throws is that retry's, logged here, and does not end the newer failure's retry.
	 */
	async #publishAnsweredRetryBeforeAttempt(): Promise<void> {
		try {
			await this.publishAnsweredRetry();
		} catch (error) {
			logger.error("Publishing the end of an answered retry threw", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/**
	 * Whether a request on `serving` may redeem the credit: the route the refused model's catalog policy permits, read
	 * against the model the request goes out as. The Anthropic transport sends the frozen body and the token to
	 * `serving`'s endpoint (`providers/anthropic.ts`), so this holds the redemption to the same API, provider and the
	 * endpoint the walk queued it for, whatever route a host resolver adopted.
	 *
	 * The body names a model id of its own: `options.requestModelId ?? model.requestModelId ?? model.id`
	 * (`providers/anthropic.ts`), and the option is the wire id of a collapsed effort-tier variant
	 * (`resolveWireModelId` in `stream.ts`: `thinking.effortRouting[effort] ?? requestModelId ?? id`). The catalog id
	 * alone would let an override send an id the policy never permitted, so every id this model could serialize — its
	 * own, its wire override and each effort's routed id — must be a permitted target.
	 */
	#creditRedeemableOn(serving: Model, credit: ActiveFallbackCreditRedemption): boolean {
		if (serving.api !== "anthropic-messages" || serving.provider !== credit.eligible.provider) return false;
		if (serving.baseUrl !== credit.eligible.baseUrl) return false;
		const wireIds = [serving.id, serving.requestModelId, ...Object.values(serving.thinking?.effortRouting ?? {})];
		return wireIds.every(id => id === undefined || credit.eligible.ids.includes(id));
	}

	/**
	 * Records which model produced this turn, re-arms the one-shot Responses
	 * request-body-timeout recovery, marks an active fallback as having served,
	 * marks `continued` the kept turns this turn continued from, and publishes the
	 * end of the retry saga it answered ({@link noteReplyEnd}), annotating
	 * recovered persisted errors in the same write. `order` is where the reply
	 * stands ({@link eventOrderOf}): a reply from before the retry's failure leaves
	 * the retry and the unresolved error to newer replies.
	 */
	async onAssistantSettledSuccessfully(message: AssistantMessage, order?: AgentEventOrder): Promise<void> {
		if (!assistantTurnProducedOutput(message)) {
			return;
		}
		const unresolved = this.#unresolvedFailure;
		// An external reply never answers a kept failure: it is no run's, and no evidence.
		if (unresolved && order?.external !== true && isLaterEventOrder(this.#orderOf(order), unresolved.order)) {
			this.#unresolvedFailure = undefined;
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
					isFallback: this.#fallbackRouted || runFallback !== undefined,
					contextWindow: model.contextWindow,
				},
				sessionId,
			};
		}
		if (model) await this.#announceServingChange(this.#lastServed!.attribution);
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
					this.#lastServed?.attribution.selector ??
					formatRetryFallbackSelector(model, this.#servingThinkingLevel()),
				role: routedFallback.role,
			});
		}
		// The saga this reply answered was taken as its message_end arrived; its end is published here, unless a newer
		// failure of the task published it first.
		if (this.#answeredRetry?.message === message) {
			await this.publishAnsweredRetry(message);
			return;
		}
		if (this.#retryAttempt === 0) await this.#markContinuedTurns();
	}

	/**
	 * Closes the open attempt on a failure no retry and no compaction continuation took, when its decider end `end` (the
	 * failure's end routine) owns it. `order` is where the failed reply stands ({@link eventOrderOf}). The kept turns
	 * the live context still holds are marked where the run's end is published ({@link markKeptTurnsAtRunEnd}).
	 */
	async onErrorSettledWithoutRetry(
		message: AssistantMessage,
		compaction: RecoveryCompactionResult,
		order?: AgentEventOrder,
		end?: number,
	): Promise<void> {
		if (message.stopReason !== "error" || compaction.continuationScheduled) return;
		await this.#closeOwned(this.#actor(end), (settled, context) => {
			const retriedTurn = this.#retriedTurn;
			const usageRefused = retriedTurn !== undefined && this.#isUsagePreflightBlocked(message);
			// The retry's run ended before its request (a setup failure, the usage check's refusal of the call): the
			// task's kept error goes with it, and that reply is part of it, not a newer outcome.
			const unresolved = this.#unresolvedFailure;
			if (
				!this.#keepRetryRunEnd(message, order, settled.owner) &&
				usageRefused &&
				unresolved?.error === retriedTurn
			) {
				unresolved.reason = message.errorMessage;
				unresolved.retryRunEnd = message;
			}
			// The usage check refused the retry before its request, as it does before dispatch: the retry failed locally.
			return {
				end: usageRefused
					? {
							success: false,
							attempt: context.attempt,
							finalError: retryContinuationFailedLocally(message.errorMessage ?? "Unknown error", retriedTurn),
						}
					: {
							success: false,
							attempt: context.attempt,
							finalError: message.errorMessage,
							kind: retryFailureKind(message.errorId),
						},
			};
		});
	}

	/**
	 * Marks `continued` the kept turns the live context still holds when a run's end is published with the agent's own
	 * work over (a stop, or a wait for background work), and no retry saga is open: every way a run stops (a success, a
	 * failure, an abort, the empty-stop cap) passes there, and the next request sends those turns with the reminders
	 * after them. An open saga marks them when it ends. Undefined, at once, when there is nothing to mark.
	 */
	markKeptTurnsAtRunEnd(): Promise<void> | undefined {
		if (this.#retryAttempt !== 0 || this.#keptTurns.length === 0) return undefined;
		// `#continuedStamps` forgets the kept turns before its first await, and a write that did not land leaves
		// them to the next mark ({@link #keepUnmarkedTurns}), as the end of a saga does. A preparation that threw
		// before the write carries its own name there too.
		const marking = [...this.#keptTurns];
		return this.#continuedStamps(undefined, "run")
			.catch(error => {
				throw new KeptTurnMarksUnpreparedError(error);
			})
			.then(stamps => this.#writeRecoveryStamps(stamps))
			.catch(async error => {
				this.#keepUnmarkedTurns(marking);
				await this.#reportDeferredContinuation(error, marking);
				throw error;
			});
	}

	/**
	 * Tells the user that the run's end could not mark `continued` the kept turns the live context holds, and names
	 * each. They stay kept, so a later mark may still save it. A read that failed wrote nothing, so a session reloaded
	 * before then does not show it; a write that failed may still have landed (the store's latched failure does not
	 * say), so the warning says only that it may not.
	 */
	async #reportDeferredContinuation(error: unknown, turns: readonly AssistantMessage[]): Promise<void> {
		const lost = this.#liveTurns(turns).map(
			({ turn }) => `the failed turn (${turn.errorMessage || "no error text"})`,
		);
		if (lost.length === 0) return;
		const unread = error instanceof KeptTurnMarksUnpreparedError;
		const cause = unread ? error.cause : error;
		const detail = cause instanceof Error ? cause.message : String(cause);
		logger.warn("The run's end could not mark the kept turns continued", { error: detail, lost });
		await this.#warnOfRetryEnd(
			unread
				? `The run ended, but the session could not save that the answer continued from ${lost.join(" and ")} (${detail}). It tries again at its next mark, so a session reloaded before then does not show it.`
				: `The run ended, but the session may not have saved that the answer continued from ${lost.join(" and ")} (${detail}). It tries again at its next mark, so a session reloaded before then may not show it.`,
			true,
		);
	}

	/**
	 * Persists an otherwise skipped terminal empty error turn, through the journal's one writer: only while `guard`'s
	 * owner still owns the decision and the branch ends at its place, both read just before the write.
	 */
	persistTerminalEmptyErrorTurn(message: AssistantMessage, guard: JournalGuard): Promise<void> {
		return this.#persistTerminalEmptyErrorTurn(message, guard);
	}

	/**
	 * Handles empty terminal assistant turns and schedules bounded recovery. At the cap, an open attempt closes only when
	 * the stop's end routine `end` owns it. `cancelled`: the end was cancelled while the stop's drop was written, and
	 * nothing was appended or scheduled. `place` is the end's own ({@link JournalPlace}, `FailureRoute.branchEnd`, read
	 * behind the run's own writes as the end began), and every caller passes it: the retry's reminder is written there,
	 * past the dropped turn, or not at all; nothing reads it again after an await.
	 */
	handleEmptyAssistantStop(
		message: AssistantMessage,
		end: number | undefined,
		place: JournalPlace,
	): Promise<"continue" | "terminal" | "cancelled" | undefined> {
		return this.#handleEmptyAssistantStop(message, end, place);
	}

	/**
	 * Classifies suspicious terminal stops and schedules bounded recovery. A stop whose end `end` was cancelled while the
	 * judge answered schedules nothing.
	 */
	handleUnexpectedAssistantStop(message: AssistantMessage, end?: number): Promise<boolean> {
		return this.#handleUnexpectedAssistantStop(message, end);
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
	 * continuation succeeds, or the run ends on a failure, the turn is marked
	 * `continued` if the live context still holds it, so a context rebuilt from
	 * the session keeps it, and the reminder after it, too.
	 * Bounded per prompt; past the cap the error surfaces as before.
	 */
	handleMalformedFunctionCallStop(message: AssistantMessage): boolean {
		if (message.stopReason !== "error") return false;
		const id = this.#classifyRetryMessage(message);
		if (!AIError.is(id, AIError.Flag.MalformedFunctionCall)) {
			this.#malformedFunctionCallRetryCount = 0;
			return false;
		}
		if (this.#host.stopEnded(this.#host.activeRunGeneration()) || this.#host.isDisposed()) return false;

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
			malformedFunctionCallRetryTemplate,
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
	 * succeeds, or the run ends on a failure, the turn is marked `continued` if
	 * the live context still holds it, so a context rebuilt from the session
	 * keeps it, and the reminder after it, too.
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
		if (!this.autoRetryEnabled || this.#host.stopEnded(this.#host.activeRunGeneration()) || this.#host.isDisposed()) {
			return false;
		}
		if (!this.#host.textOutputCommitted() || !isTextOnlyTurn(message)) return false;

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
		if (!this.autoRetryEnabled || this.#host.stopEnded(this.#host.activeRunGeneration()) || this.#host.isDisposed()) {
			return false;
		}
		if (!this.#host.textOutputCommitted()) return false;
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
	 * Whether `message` asks to be retried later: a rate limit (an HTTP 429 that is not a usage limit), or any
	 * failure whose response stated a wait (`statedWaitMs`, from its `retry-after` header or the provider's own
	 * hint). The provider is saying the request is fine and the moment is not, so the turn waits it out past
	 * `retry.maxRetries`, until `retry.retryAfterTotalWaitMs`.
	 *
	 * Not a usage limit (a quota window has its own, far longer wait, under `retry.waitForUsageReset`), not a dead
	 * account (`spent`: a billing cap or an empty prepaid balance, where no wait brings the money back), and not a
	 * local `apiKey` command that produced no key: it writes its own `retry-after-ms=` into its text, and its cap
	 * (`KEY_COMMAND_MAX_RETRIES`, three per turn in docs/models.md) is what bounds it, not a provider's pacing.
	 */
	#asksToBeRetriedLater(
		message: AssistantMessage,
		id: number,
		statedWaitMs: number | undefined,
		spent: boolean,
	): boolean {
		if (spent || AIError.is(id, AIError.Flag.UsageLimit)) return false;
		if (isApiKeyCommandFailureMessage(message.errorMessage)) return false;
		return this.#isRateLimit(message, id) || statedWaitMs !== undefined;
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
		// A reminder that cannot be written is named to the user: a session rebuilt from the file lacks it.
		void this.#recordContinueReminder(turn, previous, reminder).catch(error => this.#reportUnsavedReminder(error));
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
		const entryId = this.#host.persistedAssistantEntryId(turn);
		const last = storedLastMessage(this.#host.sessionManager);
		if (!endsOnTurn(last, entryId, persistenceKey)) return;
		// The reminder's place is the turn it continues, the branch's end now: the writer checks it as it appends. A
		// check that cannot read the end writes nothing, and the user is told, as of the read above.
		const read: { failure?: { error: unknown } } = {};
		this.#journal.appendCustomMessageEntry(
			{
				owns: HELD,
				place: journalPlace(last?.entryId),
				unread: error => {
					read.failure ??= { error };
					return false;
				},
			},
			reminder,
		);
		if (read.failure) throw read.failure.error;
	}

	/**
	 * Removes a persisted failed assistant turn after its persistence slot settles ({@link discardAssistantTurn}).
	 * `place`, when given, is the caller's end's own ({@link JournalPlace}, read as the end began): it is settled, never
	 * read again, and moves past the turn only while the branch still ends there. `reminder`, the hidden message the
	 * caller's retry sends after the dropped turn (the length-stop retry's), is written at that place in the same step,
	 * so it is refused once a newer turn's input is stored during the end's waits or this drop's.
	 */
	async dropPersistedAssistantTurn(
		message: AssistantMessage,
		place?: JournalPlace,
		reminder?: Message,
	): Promise<void> {
		await this.#host.waitForSessionMessagePersistence(message);
		// The turn's entry is found on the whole stored branch: the entries before the newest compaction's cut are
		// read first.
		if (this.#host.sessionManager.isHistoryLoaded?.() === false) await this.#host.sessionManager.loadHistory();
		const reading = place && this.#journal.settle(place);
		if (reading) await reading;
		// The drop is made in the step that reads the branch; without a given place, that read is its place.
		const at = place ?? this.#journal.here();
		this.#discardAssistantTurn(message, at);
		if (reminder) this.#journal.appendMessage({ owns: HELD, place: at }, reminder);
	}

	/**
	 * {@link dropPersistedAssistantTurn}, with the move past the turn persisted at once: a branch marker
	 * (`discardEntryDurably`) moves the leaf on disk, so the turn cannot resurface on reload or after a process kill
	 * when this path appends no successor, and the rows kept after the turn follow the marker. `place`, when given, is
	 * the caller's decision's (the empty-stop reminder's: its end's own), read before this drop began: it is settled,
	 * never read again, and moves past the turn only when the branch still ends there, so a row the caller writes after
	 * the drop is refused once a newer turn's input is stored, during the end's waits or this drop's.
	 */
	async dropPersistedAssistantTurnDurably(message: AssistantMessage, place?: JournalPlace): Promise<void> {
		await this.#host.waitForSessionMessagePersistence(message);
		// The turn's entry is found on the whole stored branch: the entries before the newest compaction's cut are
		// read first.
		if (this.#host.sessionManager.isHistoryLoaded?.() === false) await this.#host.sessionManager.loadHistory();
		const reading = place && this.#journal.settle(place);
		if (reading) await reading;
		// The drop is made in the step that reads the branch; without a given place, that read is its place.
		const guard: JournalGuard = { owns: HELD, place: place ?? this.#journal.here() };
		await this.#journal.discardTurn(guard, () => this.#takeOutAssistantTurn(message), {})?.flushed;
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

	/**
	 * Runs recovery compaction and restores the failed turn when no rewrite occurs: at `options.place`, the end's own
	 * ({@link JournalPlace}), only while the branch still ends there.
	 */
	runRecoveryCompactionWithRollback(
		reason: "overflow" | "incomplete",
		message: AssistantMessage,
		options: RecoveryCompactionOptions,
	): Promise<RecoveryCompactionResult> {
		return this.#runRecoveryCompactionWithRollback(reason, message, options);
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
				const outcome = await this.#host.modelRegistry.authStorage.limits.markReached(
					activeModel.provider,
					this.#host.sessionId(),
					{
						retryAfterMs,
						// Provider-stated timing only when the error text parsed;
						// the 30-minute fallback is a guess.
						providerTimed: parsedRetryAfterMs !== undefined,
						baseUrl: activeModel.baseUrl,
						modelId: activeModel.id,
					},
				);
				return {
					switchedCredential: outcome.switched,
					retryAfterMs,
					retryAtMs: outcome.retryAtMs,
					blockedUntilMs: outcome.blockedUntilMs,
					priorBlockedUntilMs: outcome.priorBlockedUntilMs,
					priorBlockedUntilTimed: outcome.priorBlockedUntilTimed,
					reportResetAtMs: outcome.reportResetAtMs,
				};
			})();
			this.#usageLimitOutcomes.set(message, recorded);
		}
		return (await recorded).switchedCredential;
	}

	/** Prompts after transient overlap with a prior agent run. `onClaimed` fires synchronously
	 *  right after a successful `agent.prompt` claim (before the run is awaited), letting the
	 *  caller mark the exact moment its own run went live. `mayClaim`, checked synchronously
	 *  right before each claim (the first and every busy re-attempt), refuses it: false, and
	 *  nothing was claimed. */
	promptAgentWithIdleRetry(
		messages: AgentMessage[],
		options?: { toolChoice?: ToolChoice },
		onClaimed?: () => void,
		mayClaim?: () => boolean,
	): Promise<boolean> {
		return this.#promptAgentWithIdleRetry(messages, options, onClaimed, mayClaim);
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

	/**
	 * The turn's walk holds every route choice reads (`routeRequest`): the refused models and the held routes, sorted. A
	 * held route is reported by its route string (`formatModelStringWithRouting`), once for all its APIs.
	 */
	routeHolds(): RouteHolds {
		return {
			refusedModels: [...this.#refusedModels].sort(),
			heldRoutes: [...new Set(this.#heldRoutes.values())].sort(),
		};
	}

	/**
	 * Releases the retry promise of the open attempt when end `end` (or the session) owns it, and ends its walk and its
	 * continuation of a rate-limited answer: the attempt stays open for its owner to settle. An end that does not own the
	 * open attempt releases nothing. With no attempt open, the walk and any promise go.
	 */
	releaseRetry(end?: number): void {
		const { answer } = this.#step({ type: "release", actor: this.#actor(end) });
		if (answer.kind !== "ok" && this.#ownership.open) return;
		this.#clearSagaWalk();
		this.#releaseRetryPromise();
	}

	/** The saga's walk is over: its refusal walk, held routes, account rotations and rate-limited continuation. */
	#clearSagaWalk(): void {
		this.#refusalWalkTried.clear();
		this.#heldRoutes.clear();
		this.#refusedModels.clear();
		this.#refusedIdentities.clear();
		this.#walkExcludedProvider = undefined;
		this.#handedBackRoutes.clear();
		this.#refusalWalk = new RefusalWalk();
		this.#accountPolicyRotationsRemaining.clear();
		this.#continuingCommittedText = false;
	}

	#releaseRetryPromise(): void {
		if (!this.#retryResolve) return;
		this.#retryResolve();
		this.#retryResolve = undefined;
		this.#retryPromise = undefined;
	}

	/**
	 * Ends the attempt an abort cut short while its retried request ran, when the aborted run's end `end` owns it.
	 * Nothing else closes it: without this the announced retry never gets its `auto_retry_end`, and the next turn's saga
	 * starts with the aborted one's attempts spent, so a refusal in it gets no same-model retry. The aborted request
	 * already left its own record, so no stopped-turn record is added. The retry's own run stopped before its request is
	 * why that retry could not run ({@link #keepRetryRunEnd}). With no attempt open, the walk ends.
	 */
	async resolveAbortedRetry(aborted: AssistantMessage, order?: AgentEventOrder, end?: number): Promise<void> {
		if (!this.#ownership.open) {
			this.releaseRetry(end);
			return;
		}
		await this.#closeOwned(this.#actor(end), (settled, context) => {
			this.#keepRetryRunEnd(aborted, order, settled.owner);
			return this.#cancelClose(settled, context, aborted, false);
		});
	}

	/**
	 * The end of a saga already taken ({@link #takeRetrySaga}): records its outcome in the session (a stop's aborted
	 * record, the terminal empty error turn), computes the annotations on the attempts it retried and starts writing
	 * them, publishes `auto_retry_end` with those annotations, then awaits that write and resolves `retryPromise`
	 * (`done`, on the idle-only record). `routed` settles once the record writes and the publication are over, and
	 * rejects only with a failure the user was not told of: what a close's awaiter, and the answer's own handling of an
	 * answered retry, wait for. A recovered end stamps `continued` the kept turns its later attempts went out from,
	 * with the annotations it records ({@link #pendingRetryErrorUpdates}); an end that records no attempts stamps them
	 * alone. An end without an answer that records its attempts leaves them to the run's end
	 * ({@link markKeptTurnsAtRunEnd}). `keptTurns` when they were taken with the saga ({@link noteReplyEnd}), else
	 * those kept now. The saga is taken
	 * before the first await, so a reply that settles while the outcome is written finds no open saga, and a saga that
	 * starts meanwhile keeps its own attempt count, errors, refusal walk and retry promise.
	 * Publishing and releasing run in `finally`, so a session write that throws
	 * (a full disk, an unwritable transcript) still ends the saga before its
	 * error propagates. Left pending, `retryPromise` keeps the in-flight prompt
	 * waiting for a retry that never runs: the session reports streaming for
	 * good and queues every later message as a steer that never drains.
	 *
	 * The records go where the decision the close ends put its rows (`place`, from the end that decided it: never the
	 * tail read when the close is taken, which a newer turn's input stored during that end's waits would be). Each is
	 * checked as it is appended ({@link RecoveryJournal}): a close delayed past a newer turn's input writes nothing
	 * there, since appended then, the old failure reads as that turn's outcome. It still reaches its reader through
	 * `auto_retry_end`, the kept failure and the task result. A close with no decision's place writes no record.
	 *
	 * The reads of where the stored branch ends are under the same `try`: the close reads it once as it begins, before
	 * its first await, to find a session that cannot read it (a session read from its newest compaction on whose resume
	 * record no longer holds, a storage failure). That read is no place. When it, a check at an append or a persistence
	 * check before one throws, the close writes no failed turn whose place depends on that end (the user's stop is
	 * written still: Esc is durable), still publishes `auto_retry_end` and releases the saga, tells the user what it did
	 * not save ({@link #reportUnreadBranchEnd}), and `done` rejects with the read's error. So does a read that cannot
	 * find the failed turns the outcome goes on: the warning names each turn and the outcome it is left without, and
	 * `auto_retry_end` goes out without annotations. An append that throws leaves its turn unsaved, and the user is told
	 * ({@link #reportUnsavedTurn}). So nothing here throws synchronously. `marks` is settled with the write of the kept
	 * turns' marks as that write starts, before the publication, so a rebuild awaiting it ({@link markKeptTurns})
	 * waits for the write alone; an end that writes none settles it as its records are over.
	 */
	#endTakenSaga(
		saga: { pendingRetryErrors: PendingRetryError[]; release: () => void },
		close: SagaClose,
		place: JournalPlace | undefined,
		keptTurns?: AssistantMessage[],
		marks?: PromiseWithResolvers<void>,
	): { routed: Promise<void>; done: Promise<void> } {
		// What the route that closed the saga awaits: the publication, short of the failures the user is told of here
		// (an unread branch end or failed turns, an unsaved stop, failed turn or outcome). The route goes on past those
		// to its terminal step.
		const routed = Promise.withResolvers<void>();
		routed.promise.catch(() => {});
		const done = (async () => {
			try {
				// Whether the session can read where its stored branch ends, read before the first await below. A read
				// that throws leaves no end to check a write against, so the failed turn that needs one is not written
				// and not tried: the persistence checks before its append read the session too.
				let readFailure: { error: unknown } | undefined;
				try {
					this.#journal.branchEnd();
				} catch (error) {
					readFailure = { error };
				}
				// Each failed turn this close did not write because it could not read the branch end: the user is told.
				const unwritten: AssistantMessage[] = [];
				// A cancellation's records (the failed attempt and the abort that ends it) are the user's stop, which is
				// durable: they end the turn for `omp --restore` too, so a read of the branch end that fails does not
				// hold them back. The close took its saga: it owns the decision's last rows.
				const stopGuard: JournalGuard | undefined = place && {
					owns: HELD,
					place,
					unread: error => {
						logger.warn("A retry stop could not read the end of the stored branch; it is recorded", {
							error: error instanceof Error ? error.message : String(error),
						});
						return true;
					},
				};
				// The stop's check reads the end in the same synchronous block as the read above, so a stop whose branch
				// already moved past its place writes nothing; each record is checked again as it is appended. A close
				// with no stop reads nothing more here.
				const stopAdmitted =
					close.stopRecord !== undefined &&
					stopGuard !== undefined &&
					(readFailure !== undefined || stopGuard.place.end instanceof Promise || this.#journal.admits(stopGuard));
				let retryErrors: RetryErrorUpdate[] | undefined;
				let stampsWritten: Promise<void> | undefined;
				// The error text of each failed turn the stamps write records the retry's outcome on.
				let stamped: string[] = [];
				// The failed turns the end could not find in the stored session to record the retry's outcome on: the
				// user is told, and each turn is named with the outcome it lacks.
				let outcomeUnread: UnreadOutcome | undefined;
				// A record write that throws still lets the end go out: its error is thrown after the publication.
				let recordFailure: { error: unknown } | undefined;
				// The turns this end takes, read before its first await: both branches below forget them before
				// their own first await ({@link #continuedStamps}), the answered close through
				// {@link #pendingRetryErrorUpdates}. A failure anywhere here keeps exactly these, so a close that
				// took the turns kept now (`keptTurns` undefined) loses no mark where a read or a write failed.
				const marking = [...(keptTurns ?? this.#keptTurns)];
				// The turns kept while the records below are written, which `marking` was read too early to
				// hold: a close that took the turns kept now hands them to `#continuedStamps` with the rest,
				// which forgets them all, so a failure after them must keep these back as well. A close given
				// its turns ({@link noteReplyEnd}) leaves whatever is kept now where it is.
				let lateMarking: AssistantMessage[] = [];
				let stopFailure: { error: unknown } | undefined;
				let saveFailure: { error: unknown; turn: AssistantMessage } | undefined;
				try {
					// A stop that cannot be written is reported (Anthropic-family review of 53c06bfe's P2 fix).
					if (close.stopRecord && stopGuard && stopAdmitted) {
						try {
							await this.#recordStoppedTurn(close.stopRecord, stopGuard);
						} catch (error) {
							stopFailure = { error };
							throw error;
						}
					}
					const terminalTurn = close.record?.terminalTurn;
					if (terminalTurn && place && !readFailure) {
						// A check at the append that cannot read the end refuses the write as the first read does, and
						// counts as that failed read: the turn is named to the user. The guard's owner check is the first
						// step of the append ({@link RecoveryJournal.admits}), after every persistence check.
						const check = { ran: false };
						try {
							await this.#persistTerminalEmptyErrorTurn(terminalTurn, {
								owns: () => {
									check.ran = true;
									return true;
								},
								place,
								unread: error => {
									readFailure ??= { error };
									unwritten.push(terminalTurn);
									return false;
								},
							});
						} catch (error) {
							if (check.ran) {
								// The append itself threw: the turn is not saved, and the user is told.
								saveFailure = { error, turn: terminalTurn };
							} else {
								// A persistence check before the append read the session and threw. Its index of written
								// turns is read with bounds of its own, so the read of the end above answering does not
								// show that this one can: it counts as that read failing, and the turn is named.
								readFailure ??= { error };
								unwritten.push(terminalTurn);
							}
						}
					} else if (
						terminalTurn &&
						readFailure &&
						isEmptyErrorTurn(terminalTurn) &&
						this.#host.persistedAssistantEntryId(terminalTurn) === undefined
					) {
						// Not written by this session, and with no end to check an append against: the persistence checks
						// are not tried, as they read the session too (its index of written turns, rebuilt once an entry
						// lands outside the session's message writes), and a session that refused the end refuses them.
						unwritten.push(terminalTurn);
					}
					lateMarking = keptTurns ? [] : this.#keptTurns.filter(turn => !marking.includes(turn));
					if (close.record?.retryErrors) {
						const updates = await this.#pendingRetryErrorUpdates(
							saga.pendingRetryErrors,
							close.record.retryErrors,
							keptTurns,
						);
						if ("unread" in updates) {
							outcomeUnread = updates.unread;
							// Nothing was written: its turns are the next mark's, as a failed write's are.
							this.#keepUnmarkedTurns([...marking, ...lateMarking]);
						} else {
							retryErrors = updates.retryErrors;
							stamped = updates.stamped;
							// Awaited below, after the publication; a write that failed leaves its turns to a later mark.
							stampsWritten = updates.write();
							stampsWritten.catch(() => this.#keepUnmarkedTurns([...marking, ...lateMarking]));
						}
					} else {
						// An end that records no attempts (a cancelled wait, a refusal or cap it ends on) leaves its kept
						// turns, and the reminders after them, in the live context too: every later request sends them.
						stampsWritten = this.#writeRecoveryStamps(await this.#continuedStamps(keptTurns));
						stampsWritten.catch(() => this.#keepUnmarkedTurns([...marking, ...lateMarking]));
					}
				} catch (error) {
					recordFailure = { error };
					// The write never started: its turns are the next mark's, as a failed write's are.
					if (!stampsWritten) this.#keepUnmarkedTurns([...marking, ...lateMarking]);
				} finally {
					// Before the publication below, and whatever the records did: a rebuild awaiting these marks
					// waits for their write, never for an `auto_retry_end` its own run may hold up. A preparation
					// that threw before the write started has no write to wait for, so the wait carries its error,
					// named as the preparation's: nothing was written and nothing was refused.
					if (stampsWritten) marks?.resolve(stampsWritten);
					else
						marks?.reject(
							new KeptTurnMarksUnpreparedError(
								recordFailure?.error ?? outcomeUnread?.error ?? "no stamps were written",
							),
						);
				}
				let publishFailure: { error: unknown } | undefined;
				try {
					if (close.end) {
						await this.#host.emitSessionEvent({
							type: "auto_retry_end",
							...close.end,
							...(retryErrors ? { retryErrors } : {}),
						});
					}
				} catch (error) {
					publishFailure = { error };
				}
				// One warning names what each failed read left unsaved: the failed turns not written, and the outcome
				// not recorded on each turn the end could not find.
				if (readFailure || outcomeUnread) {
					for (const turn of unwritten) this.#unsavedEndTurns.add(turn);
					await this.#reportUnreadBranchEnd("retry", readFailure, unwritten, outcomeUnread);
				}
				if (saveFailure) {
					this.#unsavedEndTurns.add(saveFailure.turn);
					await this.#reportUnsavedTurn("retry", saveFailure.error, saveFailure.turn);
				}
				if (stopFailure) await this.#reportUnsavedStop(stopFailure.error);
				const failure = publishFailure ?? readFailure ?? outcomeUnread ?? saveFailure ?? recordFailure;
				const unreported = publishFailure ?? (stopFailure ? undefined : recordFailure);
				if (unreported) routed.reject(unreported.error);
				else routed.resolve();
				// A write already started finishes before the release, whatever the publication did. One that fails
				// leaves the retry's outcome off its failed turns on disk: the user is told.
				if (stampsWritten) {
					try {
						await stampsWritten;
					} catch (error) {
						await this.#reportUnsavedOutcome(error, stamped);
					}
				}
				if (failure) throw failure.error;
			} catch (error) {
				// Settled above on every path that gets there; this settles it for a throw before it.
				routed.reject(error);
				throw error;
			} finally {
				saga.release();
			}
		})();
		// The session's idle wait waits for the write ({@link waitForSagaEndWrites}); its failure is its caller's.
		const pending = done.then(
			() => {},
			() => {},
		);
		this.#sagaEndWrites.add(pending);
		void pending.then(() => {
			this.#sagaEndWrites.delete(pending);
			this.#retireEndedEmptyTurnPlaces();
		});
		return { routed: routed.promise, done };
	}

	/**
	 * The failed turns an end of a retry left unwritten because it could not read the stored session, or could not
	 * write them, and named to the user ({@link #reportUnreadBranchEnd}, {@link #reportUnsavedTurn}): the run's
	 * terminal writes leave them too ({@link persistRunTerminalTurn}).
	 */
	readonly #unsavedEndTurns = new WeakSet<AssistantMessage>();

	/**
	 * Written through the journal's one writer under `guard`: the run's end's own place, read behind the run's own
	 * writes as the end began, and its owner. The append is checked against that place just before it is made, so a
	 * turn whose branch moved past the place, or whose writer lost its decision, is not written, and a place whose own
	 * read failed refuses it as a failed read of the end below does. That place is read once the run's own writes are
	 * in: it is not the earlier read named below.
	 *
	 * A run's terminal write of its failed turn (the session's error tail, and the dead end of a payload rejection a
	 * compaction could not relieve): writes `message`, a terminal empty error turn, only when the end of the stored
	 * branch it goes after can be read, as a retry's end writes its failed turn ({@link #endTakenSaga}). A read that
	 * fails (that one, just before the append, or a persistence check's before it) leaves the turn unwritten, and the
	 * user is told; so does an append that throws. Either way the run goes on to its stop. A turn a retry's end left
	 * unwritten and named stays so: the user was told then. The end is not compared with an earlier read: this run's
	 * own writes, still landing in the waits before the append, move it.
	 */
	async persistRunTerminalTurn(message: AssistantMessage, guard: JournalGuard): Promise<void> {
		if (this.#unsavedEndTurns.has(message)) return;
		const read: { checked: boolean; failure?: { error: unknown } } = { checked: false };
		try {
			await this.#persistTerminalEmptyErrorTurn(message, {
				owns: () => {
					read.checked = true;
					return guard.owns();
				},
				place: guard.place,
				unread: error => {
					read.failure ??= { error };
					return false;
				},
			});
		} catch (error) {
			if (read.checked) {
				await this.#reportUnsavedTurn("run", error, message);
				return;
			}
			// A persistence check before the append read the session and threw: it counts as the read failing.
			read.failure = { error };
		}
		if (read.failure) await this.#reportUnreadBranchEnd("run", read.failure, [message]);
	}

	/**
	 * Tells the user, in one warning, that the end of a retry or of the run, or a retry policy's record of the attempt
	 * that failed (`attempt`), could not read its saved conversation:
	 * where the stored branch ends (`end`; each failed turn in `unwritten` is not written for that reason), or the
	 * failed turns it records the retry's outcome on (`outcome`; each turn it could not find, with the outcome that
	 * turn is left without). Each turn is named with its error.
	 */
	async #reportUnreadBranchEnd(
		ended: "attempt" | "retry" | "run",
		end: { error: unknown } | undefined,
		unwritten: readonly AssistantMessage[],
		outcome?: UnreadOutcome,
	): Promise<void> {
		const reads = [end, outcome].flatMap(read =>
			read ? [read.error instanceof Error ? read.error.message : String(read.error)] : [],
		);
		const detail = [...new Set(reads)].join("; ");
		const lost = [
			...unwritten.map(turn => `the failed turn (${turn.errorMessage || "no error text"})`),
			...(outcome?.turns ?? []).map(
				turn => `that the failed turn (${turn.error}) was ${turn.outcomes.join(" and ")}`,
			),
		];
		const unread = !end
			? "find its failed turns in its saved conversation"
			: outcome
				? "read the end of its saved conversation, or find its failed turns there"
				: "read the end of its saved conversation";
		logger.warn("An end could not read the stored branch", { ended, error: detail, lost });
		await this.#warnOfRetryEnd(
			`The ${ended} ended, but the session could not ${unread} (${detail}).` +
				(lost.length > 0 ? ` So it did not save ${lost.join(" or ")}.` : "") +
				(outcome && outcome.turns.length > 0 ? " A reloaded session does not show that outcome." : "") +
				(outcome && outcome.deferred.length > 0
					? ` It tries again at its next mark to save that the answer continued from ${outcome.deferred
							.map(text => `the failed turn (${text})`)
							.join(" and ")}.`
					: ""),
			lost.length > 0,
		);
	}

	/** Tells the user that the end of a retry, or of the run, could not append its failed turn; names the turn. */
	async #reportUnsavedTurn(ended: "retry" | "run", error: unknown, turn: AssistantMessage): Promise<void> {
		const detail = error instanceof Error ? error.message : String(error);
		const lost = `the failed turn (${turn.errorMessage || "no error text"})`;
		logger.warn("An end could not write its failed turn", { ended, error: detail, lost });
		await this.#warnOfRetryEnd(
			`The ${ended} ended, but the session could not write to its saved conversation (${detail}). So it did not save ${lost}.`,
			true,
		);
	}

	/**
	 * Tells the user that the outcome a retry's end records on its failed turns (`retryRecovery`, `continued`) was not
	 * written, and names each turn with its error: a reloaded session lacks it.
	 */
	async #reportUnsavedOutcome(error: unknown, turns: readonly string[]): Promise<void> {
		const detail = error instanceof Error ? error.message : String(error);
		const lost = turns.length > 0 ? turns.map(text => `the failed turn (${text})`).join(" and ") : "its failed turns";
		logger.warn("The outcome of a retry could not be recorded on its failed turns", { error: detail, lost });
		await this.#warnOfRetryEnd(
			`The retry ended, but the session could not save its outcome on ${lost} (${detail}). So a reloaded session does not show it.`,
			true,
		);
	}

	/**
	 * Tells the user that the mark (`continued`) on the kept turns an answer outside a retry continued from was not
	 * saved, and names each turn with its error: a reloaded session leaves them out of the conversation.
	 */
	async #reportUnsavedContinuation(error: unknown, turns: readonly string[]): Promise<void> {
		const detail = error instanceof Error ? error.message : String(error);
		const lost = turns.map(text => `the failed turn (${text})`).join(" and ");
		logger.warn("The continuation of a kept turn could not be recorded on it", { error: detail, lost });
		await this.#warnOfRetryEnd(
			`The answer continued from ${lost}, but the session could not save that (${detail}). So a reloaded session does not show it.`,
			true,
		);
	}

	/** Tells the user that the reminder continuing a kept failed turn was not written, so a reload lacks it. */
	async #reportUnsavedReminder(error: unknown): Promise<void> {
		const detail = error instanceof Error ? error.message : String(error);
		logger.warn("Failed to record a continue reminder in the session", { error: detail });
		await this.#warnOfRetryEnd(
			`The session could not save the reminder to continue the interrupted answer (${detail}). So a reloaded session does not hold it.`,
			true,
		);
	}

	/** Tells the user that the record of the retry they stopped could not be written, so the turn is not over on disk. */
	async #reportUnsavedStop(error: unknown): Promise<void> {
		const detail = error instanceof Error ? error.message : String(error);
		logger.warn("The record of a stopped retry could not be written", { error: detail });
		await this.#warnOfRetryEnd(
			`The retry was stopped, but the session could not save the stop (${detail}). So \`omp --restore\` can still retry the stopped turn.`,
			true,
		);
	}

	/**
	 * How many warnings told the user that a record of a failed turn (the turn, the user's stop, the retry's outcome,
	 * the continuation from it) was not saved: a run that gave one does not exit as a success (`omp -p`).
	 */
	get unsavedRecordWarnings(): number {
		return this.#unsavedRecordWarnings;
	}
	#unsavedRecordWarnings = 0;

	/**
	 * A warning about the end of a retry, for the user; one that cannot go out is logged. `unsaved`: it names a record
	 * that was not saved ({@link unsavedRecordWarnings}).
	 */
	async #warnOfRetryEnd(message: string, unsaved: boolean): Promise<void> {
		if (unsaved) this.#unsavedRecordWarnings++;
		try {
			await this.#host.emitSessionEvent({ type: "notice", level: "warning", source: RETRY_NOTICE_SOURCE, message });
		} catch (noticeError) {
			logger.error("Publishing a warning about a retry's end threw", {
				error: noticeError instanceof Error ? noticeError.message : String(noticeError),
			});
		}
	}

	/**
	 * Takes the current retry saga for an end that awaits (a close that writes the
	 * saga's outcome, a cancelled wait that records the stop, the publishing of
	 * `auto_retry_end`), before its first await: sets the attempt count to 0,
	 * takes the pending errors, ends the walk and detaches the retry
	 * promise. `release` resolves that promise once the end is done. A reply that
	 * settles meanwhile finds no open saga, and a saga that starts meanwhile makes
	 * a promise, a walk and an attempt count of its own, which this end neither
	 * resolves nor clears.
	 */
	#takeRetrySaga(): { pendingRetryErrors: PendingRetryError[]; release: () => void } {
		this.#retryAttempt = 0;
		this.#retriedTurn = undefined;
		this.#attemptFailure = undefined;
		this.#retryLaterWaitedMs = 0;
		this.#attemptPlace = undefined;
		const pendingRetryErrors = this.#pendingRetryErrors;
		this.#clearPendingRetryErrors();
		const promise = this.#retryPromise;
		const resolve = this.#retryResolve;
		this.#retryResolve = undefined;
		this.#clearSagaWalk();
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
	 * The failed turns whose stop record a retry close took ({@link #cancelClose}): taken at the cancellation's step,
	 * before any write, so a run's end that the same stop cut short leaves the failed turn to that close.
	 */
	readonly #stopRecordsTaken = new WeakSet<AssistantMessage>();

	/**
	 * Where each content-less error turn its message_end did not write belongs ({@link noteUnwrittenEmptyTurn}), by the
	 * turn's own id (`turnId`): the end that writes it later holds another copy of the turn (the run's settled copy),
	 * which keeps the id, and two turns can share every other field. A place leaves only with its turn: when the turn is
	 * written ({@link #persistTerminalEmptyErrorTurn}), or once its run is over and nothing can write it any more
	 * ({@link retireRunTurns}, {@link retireAllTurns}). No size bound drops one.
	 */
	readonly #unwrittenEmptyTurnPlaces = new Map<string, UnwrittenEmptyTurnPlace>();
	/** Whether the session said that it holds more places than {@link UNWRITTEN_EMPTY_TURN_PLACES_SANITY_BOUND}. */
	#unwrittenEmptyTurnPlacesReported = false;

	/**
	 * Notes the place of `message`, a content-less error turn of a run that its message_end does not write, as that
	 * write's step on the session's persistence tail runs: the branch ends at the turn's input and the run's earlier
	 * rows, and nothing the tail stores later (a reply from outside the run) is there yet. A later writer of the turn
	 * ({@link #persistTerminalEmptyErrorTurn}) puts it there, before those rows. The first note holds. A turn without
	 * an id (no agent loop started it) gets no place.
	 */
	noteUnwrittenEmptyTurn(message: AssistantMessage): void {
		const turnId = message.turnId;
		if (turnId === undefined || this.#unwrittenEmptyTurnPlaces.has(turnId)) return;
		this.#unwrittenEmptyTurnPlaces.set(turnId, { after: this.#journal.branchEnd(), ended: false });
		const count = this.#unwrittenEmptyTurnPlaces.size;
		if (count > UNWRITTEN_EMPTY_TURN_PLACES_SANITY_BOUND && !this.#unwrittenEmptyTurnPlacesReported) {
			this.#unwrittenEmptyTurnPlacesReported = true;
			logger.warn("The session holds more places of unwritten empty turns than expected; none is dropped", {
				count,
				bound: UNWRITTEN_EMPTY_TURN_PLACES_SANITY_BOUND,
			});
		}
	}

	/**
	 * Durably record a terminal empty error turn (`stopReason: "error"` with no
	 * substantive content) that `#persistSessionMessageIfMissing` skipped, so the
	 * session JSONL keeps a record of why the run stopped instead of ending at the
	 * last tool result. A no-op for non-empty/non-error turns and idempotent via
	 * the already-persisted guard; the turn is dropped from active context by the
	 * caller (or `isProviderRefusalMessage`/`isEmptyErrorTurn` filters) so it is
	 * never replayed on the wire. Used by the retry-lifecycle dead-ends and the
	 * non-retry terminal error tail. Written through the journal under `guard`,
	 * checked after every wait here: a writer that lost its decision, or a branch
	 * that no longer ends at the decision's place, gets nothing appended. The turn
	 * goes in its own place, the one its message_end left it
	 * ({@link noteUnwrittenEmptyTurn}), before any row stored since.
	 */
	async #persistTerminalEmptyErrorTurn(message: AssistantMessage, guard: JournalGuard): Promise<void> {
		await this.#journal.settle(guard.place);
		await this.#host.waitForSessionMessagePersistence(message);
		if (!isEmptyErrorTurn(message)) return;
		if (this.#walkDroppedTurns.has(message) && this.#walkDroppedTurns.get(message) === message.errorMessage) {
			return;
		}
		const turnId = message.turnId;
		if (this.#host.sessionMessageAlreadyPersisted(message)) {
			if (turnId !== undefined) this.#unwrittenEmptyTurnPlaces.delete(turnId);
			return;
		}
		await settleRequestCapture(message);
		if (this.#host.sessionMessageAlreadyPersisted(message)) {
			if (turnId !== undefined) this.#unwrittenEmptyTurnPlaces.delete(turnId);
			return;
		}
		const place = turnId === undefined ? undefined : this.#unwrittenEmptyTurnPlaces.get(turnId);
		if (turnId === undefined || !place) {
			this.#journal.appendTurn(guard, message);
		} else if (this.#journal.appendTurnAt(guard, message, place.after)) {
			this.#unwrittenEmptyTurnPlaces.delete(turnId);
		}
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
		guard: JournalGuard,
	): Promise<void> {
		// The failed turn is written only where the branch still ends at the policy's place. A read of that end that
		// fails leaves the turn unwritten, as at a retry's end ({@link #endTakenSaga}), and the user is told: it names
		// the turn, which no pending error of this saga then records. The turn joins the ends' unsaved turns
		// (`#unsavedEndTurns`), so the run's terminal writes leave it too.
		const read: { failure?: { error: unknown } } = {};
		await this.#persistTerminalEmptyErrorTurn(message, {
			...guard,
			unread: error => {
				read.failure ??= { error };
				return false;
			},
		});
		if (read.failure) {
			this.#unsavedEndTurns.add(message);
			await this.#reportUnreadBranchEnd("attempt", read.failure, [message]);
			return;
		}
		const persistenceKey = sessionMessagePersistenceKey(message);
		if (!persistenceKey) return;
		// A run's failed turn never matches a reply from outside the runs, even with the same key and content: the stamp
		// stored with each says whose it is ({@link isReplyOutsideRuns}), as the journal's write check reads it.
		const isFailedTurnEntry = (entry: SessionEntry): boolean =>
			entry.type === "message" &&
			entry.message.role === "assistant" &&
			sessionMessagePersistenceKey(entry.message) === persistenceKey &&
			isReplyOutsideRuns(entry.message) === isReplyOutsideRuns(message) &&
			(sameMessageContent(entry.message, message) || this.#isSameAssistantMessage(entry.message, message));
		// The failed turn was written by this run, in the branch's newest part unless a compaction appended since put the
		// cut past it.
		const branch = await storedBranchFor(this.#host.sessionManager, newest => newest.some(isFailedTurnEntry));
		// The policy awaited the branch: one that lost its attempt meanwhile records nothing on it.
		if (!guard.owns()) return;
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
			errorMessage: message.errorMessage,
		});
	}

	/**
	 * The annotations a closing saga writes on its pending errors (`retryRecovery`), computed (its reads may await),
	 * and the write of their stamps, which the caller starts. A recovered saga's later attempts went out with the kept
	 * turns (`keptTurns` when they were taken with the saga, else those kept now) in context: their `continued` stamps
	 * go in the same write, so a model context rebuilt from the session keeps them too. A saga that ends without an
	 * answer stamps none here. The live context holds its kept turns on, and what forgets or rebuilds them marks them
	 * first: the run's end ({@link markKeptTurnsAtRunEnd}, after `#routeTerminal`, `#routeStop` and `#settleAgentEnd`;
	 * an abort waits for it in `#drainAgentEndMaintenance`), a newer prompt's reset ({@link resetForNewPrompt}) and a
	 * compaction that rebuilds the live context ({@link markKeptTurns}).
	 * `stamped` holds the error of each turn the write stamps, to name it when the write fails. A read of the stored
	 * session that fails (a session read from its newest compaction on whose resume record no longer holds, a storage
	 * failure) finds no turn to write on: `unread` names each turn and the outcome it is left without, for the user.
	 */
	async #pendingRetryErrorUpdates(
		pendingRetryErrors: readonly PendingRetryError[],
		completion: RetryErrorCompletion,
		keptTurns?: AssistantMessage[],
	): Promise<
		{ retryErrors: RetryErrorUpdate[]; stamped: string[]; write: () => Promise<void> } | { unread: UnreadOutcome }
	> {
		// Taken before the reads, as `#continuedStamps` takes them: an end whose read fails still names them.
		const kept = completion.status === "recovered" ? this.#takeKeptTurns(keptTurns) : [];
		// No turn to record the outcome on: nothing to read.
		if (pendingRetryErrors.length === 0 && kept.length === 0) {
			return { retryErrors: [], stamped: [], write: async () => {} };
		}
		try {
			return await this.#readRetryErrorUpdates(pendingRetryErrors, completion, kept);
		} catch (error) {
			const turns: (UnsavedOutcome & { key: string })[] = [];
			const lacking = (key: string, turnError: string | undefined, outcome: string) => {
				let turn = turns.find(candidate => candidate.key === key);
				if (!turn) {
					turn = { key, error: turnError || "no error text", outcomes: [] };
					turns.push(turn);
				}
				turn.outcomes.push(outcome);
			};
			for (const pending of pendingRetryErrors) {
				lacking(pending.persistenceKey, pending.errorMessage, completion.status);
			}
			// The end leaves its kept turns to the next mark (`#keepUnmarkedTurns`): their `continued` is not lost yet,
			// and the user is told the next mark tries again.
			const deferred = this.#liveTurns(kept).map(({ turn }) => turn.errorMessage || "no error text");
			return {
				unread: { error, turns: turns.map(turn => ({ error: turn.error, outcomes: turn.outcomes })), deferred },
			};
		}
	}

	/** The reads and the computing of {@link #pendingRetryErrorUpdates}, for `keptTurns`, the kept turns it takes. */
	async #readRetryErrorUpdates(
		pendingRetryErrors: readonly PendingRetryError[],
		completion: RetryErrorCompletion,
		keptTurns: AssistantMessage[],
	): Promise<{ retryErrors: RetryErrorUpdate[]; stamped: string[]; write: () => Promise<void> }> {
		const stamps = completion.status === "recovered" ? await this.#continuedStamps(keptTurns) : [];
		// Each pending entry was found when its turn failed. A compaction this saga appended since can leave it before
		// the newest cut: the whole branch is read for it then, as a full open reads it.
		const branch = await storedBranchFor(this.#host.sessionManager, newest =>
			pendingRetryErrors.every(pending => branchAssistantEntry(newest, pending.entryId, pending.persistenceKey)),
		);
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
				stamp.turnError ??= pending.errorMessage;
			} else {
				stamps.push({ ...target, retryRecovery, turnError: pending.errorMessage });
			}
			retryErrors.push({
				entryId: target.entryId,
				persistenceKey: pending.persistenceKey,
				note: retryRecovery.note,
				retryRecovery,
			});
		}
		return {
			retryErrors,
			stamped: stamps.map(stamp => stamp.turnError || "no error text"),
			write: () => this.#writeRecoveryStamps(stamps),
		};
	}

	/** Remembers `message`, a failed turn kept in context, until a successful turn continues from it. */
	#keepTurn(message: AssistantMessage): void {
		if (!this.#keptTurns.includes(message)) this.#keptTurns.push(message);
	}

	/** The kept turns `taken`, else those kept now, which it forgets: as `#continuedStamps` takes them. */
	#takeKeptTurns(taken?: AssistantMessage[]): AssistantMessage[] {
		const turns = taken ?? this.#keptTurns;
		if (!taken) this.#keptTurns = [];
		return turns;
	}

	/** Those of `turns` the live context still holds (by persistence key): the ones a `continued` stamp goes on. */
	#liveTurns(turns: readonly AssistantMessage[]): { turn: AssistantMessage; persistenceKey: string }[] {
		if (turns.length === 0) return [];
		const liveKeys = new Set<string>();
		for (const message of this.#host.agent.state.messages) {
			if (message.role !== "assistant") continue;
			const key = sessionMessagePersistenceKey(message);
			if (key) liveKeys.add(key);
		}
		return turns.flatMap(turn => {
			const persistenceKey = sessionMessagePersistenceKey(turn);
			return persistenceKey !== undefined && liveKeys.has(persistenceKey) ? [{ turn, persistenceKey }] : [];
		});
	}

	/**
	 * The `continued` stamps for the kept turns (`taken`, or those kept now)
	 * that a successful turn continued from, or that the live context holds on
	 * after the saga or run that kept them ended: each one the live context still holds
	 * and the current branch records, matched by the turn's run id
	 * ({@link runIdOf}) and then its persistence key. Another run's turn with
	 * the same key, or a reply from outside the runs with it, holds no kept
	 * turn. Each stamp goes only on the entry whose message records the run
	 * id. A kept turn stored before run ids records none: no
	 * stamp is derived from it. Forgets every kept turn: one the live context
	 * dropped (a compaction, a switch across a compaction boundary, a prune)
	 * stays unmarked, as the context rebuilt from the session leaves it out too.
	 * One the live context holds but the branch it read has no entry for gets no
	 * stamp either, and the context rebuilt from the session leaves it out while
	 * the live one keeps it: the user is told, and each such turn is named
	 * (`ended`: the run's end is the mark).
	 */
	async #continuedStamps(taken?: AssistantMessage[], ended?: "run"): Promise<RecoveryStamp[]> {
		const turns = taken ?? this.#keptTurns;
		if (!taken) this.#keptTurns = [];
		if (turns.length === 0) return [];
		const live = new Set<string>();
		for (const message of this.#host.agent.state.messages) {
			const runId = runIdOf(message);
			if (message.role !== "assistant" || runId === undefined) continue;
			const key = sessionMessagePersistenceKey(message);
			if (key) live.add(`${runId}\0${key}`);
		}
		const held: { turn: AssistantMessage; runId: string; persistenceKey: string }[] = [];
		for (const turn of turns) {
			const runId = runIdOf(turn);
			const persistenceKey = sessionMessagePersistenceKey(turn);
			if (runId === undefined || persistenceKey === undefined || !live.has(`${runId}\0${persistenceKey}`)) continue;
			await this.#host.waitForSessionMessagePersistence(turn);
			held.push({ turn, runId, persistenceKey });
		}
		const targetOf = (branch: readonly SessionEntry[], { turn, runId, persistenceKey }: (typeof held)[number]) =>
			branchAssistantEntry(branch, this.#host.persistedAssistantEntryId(turn), persistenceKey, runId);
		// A held turn's entry, if written, is in the branch's newest part unless a compaction appended since put the cut
		// past it while the live context kept the turn.
		const branch = await storedBranchFor(this.#host.sessionManager, newest =>
			held.every(turn => targetOf(newest, turn)),
		);
		const stamps: RecoveryStamp[] = [];
		const unfound: AssistantMessage[] = [];
		for (const turn of held) {
			const target = targetOf(branch, turn);
			if (!target) unfound.push(turn.turn);
			else if (!stamps.some(stamp => stamp.entryId === target.entryId)) {
				stamps.push({ ...target, continued: true, turnError: turn.turn.errorMessage });
			}
		}
		if (unfound.length > 0) await this.#reportUnfoundContinuation(unfound, ended);
		return stamps;
	}

	/**
	 * Tells the user that a mark found no entry in the stored branch for kept turns the live context holds, so it saved
	 * no `continued` on them, and names each: a reloaded session leaves them out of the conversation.
	 */
	async #reportUnfoundContinuation(turns: readonly AssistantMessage[], ended: "run" | undefined): Promise<void> {
		const lost = turns.map(turn => `the failed turn (${turn.errorMessage || "no error text"})`);
		logger.warn("A mark found no stored entry for kept turns the live context holds", { ended, lost });
		await this.#warnOfRetryEnd(
			`${ended === "run" ? "The run ended, but the session" : "The session"} could not find ${lost.join(" or ")} in its saved conversation. So it did not save that the answer continued from ${turns.length === 1 ? "it" : "them"}, and a reloaded session leaves ${turns.length === 1 ? "it" : "them"} out.`,
			true,
		);
	}

	/**
	 * Marks `continued` the kept turns a successful turn outside a retry continued from (a cut stream's, a malformed
	 * call's continuation). A read or a write of the stored session that fails leaves them unmarked: the user is told,
	 * and each turn the live context still holds is named.
	 */
	async #markContinuedTurns(): Promise<void> {
		const kept = this.#takeKeptTurns();
		try {
			await this.#writeRecoveryStamps(await this.#continuedStamps(kept));
		} catch (error) {
			const lost = this.#liveTurns(kept).map(({ turn }) => turn.errorMessage || "no error text");
			if (lost.length > 0) await this.#reportUnsavedContinuation(error, lost);
			else {
				logger.warn("Marking the kept turns an answer continued from failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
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
		// A store that refuses the write latches the failure and resolves the call (`SessionManager.patchEntries`
		// keeps the entries in memory alone). The latched error does not say which write failed: an indeterminate
		// one stays latched over every refusal after it, so the journal reads the mark from the store's count of
		// failures, which moves for each one, and never from the error being another object than the one before
		// ({@link RecoveryJournal.patch}).
		const refused = await this.#journal.patch(
			stamps.map(({ entryId, retryRecovery, continued }) => ({ entryId, message: { retryRecovery, continued } })),
		);
		if (refused) {
			throw new Error(
				`The marks of the kept turns were not written: ${refused.failure?.message ?? "the write did not land"}`,
				{ cause: refused.failure },
			);
		}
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
		end: number | undefined,
		place: JournalPlace,
	): Promise<"continue" | "terminal" | "cancelled" | undefined> {
		const providerEmptyOutput = this.#isRecoverableProviderEmptyOutput(assistantMessage);
		if (!isEmptyAssistantStop(assistantMessage) && !providerEmptyOutput) {
			this.#emptyStopRetryCount = 0;
			return undefined;
		}

		if (this.#acceptTerminalEmptyStopForPrompt && assistantMessage.stopReason === "stop") {
			this.#acceptTerminalEmptyStopForPrompt = false;
			await this.#discardAcceptedTerminalEmptyStop(assistantMessage, place);
			this.#emptyStopRetryCount = 0;
			return undefined;
		}

		this.#emptyStopRetryCount++;
		if (this.#emptyStopRetryCount > EMPTY_STOP_MAX_RETRIES) {
			const attempts = this.#emptyStopRetryCount - 1;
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
			if (this.#ownership.open) {
				// An attempt is open: only its owner, the stop's end, closes it, and only then is its end published.
				await this.#closeOwned(this.#actor(end), (_settled, context) => ({
					end: { success: false, attempt: context.attempt, finalError },
				}));
			} else {
				const saga = this.#takeRetrySaga();
				try {
					await this.#host.emitSessionEvent({
						type: "auto_retry_end",
						success: false,
						attempt: attempts,
						finalError,
					});
				} finally {
					saga.release();
				}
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
		// The reminder's place is the end's own, read as the end began: the drop moves it past the empty turn, and
		// nothing reads it again after an await.
		await this.dropPersistedAssistantTurnDurably(assistantMessage, place);
		// The drop awaited: a cancelled end appends no reminder and schedules no retry.
		if (end !== undefined && this.#ownership.isCancelled(end)) return "cancelled";
		// The reminder goes to the session too, as the hidden message it is, as the length-stop retry's does
		// (`SessionMaintenance.checkCompaction`): a reopened session sends it where the live requests did.
		const reminder: Message = {
			role: "developer",
			content: [{ type: "text", text: this.#emptyStopRetryReminder() }],
			attribution: "agent",
			timestamp: Date.now(),
		};
		this.#host.agent.appendMessage(reminder);
		// It follows the drop, at the place the drop left: a newer turn's input stored during the end's waits or the
		// drop's, or a cancellation of this end, gets no reminder appended.
		this.#journal.appendMessage(
			{ owns: () => end === undefined || !this.#ownership.isCancelled(end), place },
			reminder,
		);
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

	/**
	 * What the run that serves continuation `request` takes as it claims the agent, read as the request is scheduled
	 * ({@link ContinuationRequest}): the claim it states, then, scheduled within the scope of an end routine (or the
	 * resume of one), the attempt that end holds. A retry's continuation takes the attempt its policy began (`claimed`).
	 * A continuation held for an end (a TTSR interruption's child), and every continuation scheduled within an end's
	 * scope, take the attempt that end, or the handoff it left, holds (`successor-claimed`, with that end's token),
	 * whether or not the run's request reports that it left. Each step keeps its own guards (an open attempt that owner
	 * holds, a run newer than every holder, a live run), so a claim of an end that holds nothing changes nothing. Without
	 * the scope's claim, a run whose request never reports leaves the attempt with the end that scheduled it: the end's
	 * handoff closes it when the continuation's work ends while the run goes on, and the attempt publishes a second end.
	 */
	continuationClaim(request: { readonly claim?: ContinuationClaim }): (run: number) => void {
		const scope = this.currentEnd;
		const stated = request.claim;
		return run => {
			if (stated !== undefined && stated !== "none") {
				if ("retryAttempt" in stated) {
					this.#step({ type: "claimed", attempt: stated.retryAttempt, run });
				} else {
					const held = stated.heldFor();
					if (held !== undefined) this.#step({ type: "successor-claimed", token: held, run });
				}
			}
			if (scope !== undefined) this.#step({ type: "successor-claimed", token: scope, run });
		};
	}

	async #handleUnexpectedAssistantStop(assistantMessage: AssistantMessage, end?: number): Promise<boolean> {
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
			let classification: boolean | undefined;
			try {
				// The operator's request comes from the request builder: the committed conversation, never a history a
				// committed transition left behind; the judge's request goes out under that build's ticket.
				classification = await this.#host.sendFromCommitted("unexpected-stop", request =>
					classifyUnexpectedStop(
						{ message: text, request: this.#latestOperatorRequest(request.messages) },
						{
							settings: this.#host.settings,
							registry: this.#host.modelRegistry,
							sessionId: this.#host.sessionId(),
							model: this.#host.model() ?? undefined,
							metadataResolver: (provider: string) => this.#host.agent.metadataForProvider(provider),
							onUsage: this.#journal.judgmentUsage(),
							telemetry: this.#host.agent.telemetry,
							signal: controller.signal,
							ticket: request.ticket,
						},
					),
				);
			} catch (error) {
				if (!(error instanceof StaleRequestError)) throw error;
				// Refused as stale after the one rebuild: nothing was judged or sent, and the user hears the cause.
				await this.#host.emitSessionEvent({
					type: "notice",
					level: "warning",
					message: `The unexpected-stop judgment was not sent: ${error.message}`,
					source: "unexpected-stop",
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

		// The judge awaited: a cancelled end decides nothing, and appends and schedules nothing.
		if (end !== undefined && this.#ownership.isCancelled(end)) return false;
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

	/** The operator's latest typed request in `messages`, which a text-only stop is judged against. */
	#latestOperatorRequest(messages: readonly AgentMessage[]): string | undefined {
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

	removeAssistantMessageFromActiveContext(
		assistantMessage: AssistantMessage,
		reason = "assistant-context-cleanup",
	): void {
		const messages = this.#host.agent.state.messages;
		// Replies from outside the agent's runs that arrived after a run's turn (an external event's) are no part of it
		// and stay: the turn is the newest message before them ({@link isReplyOutsideRuns}). So do the failed ones the
		// turn carries, on the message before it ({@link withoutTurnAt}).
		let turnIndex = messages.length - 1;
		if (!isReplyOutsideRuns(assistantMessage)) {
			while (turnIndex >= 0 && isReplyOutsideRuns(messages[turnIndex]!)) turnIndex--;
		}
		const lastMessage = messages[turnIndex];
		const lastAssistant: AssistantMessage | undefined = lastMessage?.role === "assistant" ? lastMessage : undefined;
		if (lastAssistant !== undefined && this.#isSameAssistantMessage(lastAssistant, assistantMessage)) {
			this.#host.agent.replaceMessages(withoutTurnAt(messages, turnIndex));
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
		options: RecoveryCompactionOptions,
	): Promise<RecoveryCompactionResult> {
		// The compactions and the turn's entry are read on the whole stored branch: the entries before the newest
		// compaction's cut are read first.
		if (this.#host.sessionManager.isHistoryLoaded?.() === false) await this.#host.sessionManager.loadHistory();
		const compactionEntryBefore = getLatestCompactionEntry(this.#host.sessionManager.getBranch());
		await this.#host.waitForSessionMessagePersistence(assistantMessage);
		// The failed turn's place is its end's own, read as the end began; it is settled here, never read again. The
		// take-out moves it past the turn only while the branch ends there, so a newer turn's input stored during the
		// end's waits or this one leaves no place for the turn to go back to.
		const { place } = options;
		const reading = this.#journal.settle(place);
		if (reading) await reading;
		const droppedEntryId = this.#discardAssistantTurn(assistantMessage, place);
		const assistantEntry =
			droppedEntryId === undefined ? undefined : this.#host.sessionManager.getEntry(droppedEntryId);
		const result = await this.#host.runAutoCompaction(reason, true, {
			autoContinue: options.autoContinue,
			triggerContextTokens: options.triggerContextTokens,
			phase: "mid_turn",
			excludeMediaMethods: options.excludeMediaMethods,
		});
		const compactionEntryAfter = getLatestCompactionEntry(this.#host.sessionManager.getBranch());
		if (result.historyRewritten !== true && compactionEntryAfter === compactionEntryBefore) {
			this.#restoreFailedAssistantTurn(assistantMessage, assistantEntry, place);
		}
		return result;
	}

	#restoreFailedAssistantTurn(
		assistantMessage: AssistantMessage,
		assistantEntry: SessionEntry | undefined,
		place: JournalPlace,
	): void {
		// One admission for the stored and the live restore: after a newer turn's input, neither puts the turn back.
		const guard: JournalGuard = { owns: HELD, place };
		if (!this.#journal.admits(guard)) return;
		if (!isEmptyErrorTurn(assistantMessage)) {
			if (assistantEntry?.type === "message") {
				this.#journal.appendEntryCopies(guard, [{ ...assistantEntry, message: assistantMessage }]);
			} else {
				this.#journal.appendMessage(guard, assistantMessage);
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

	/**
	 * Takes an accepted terminal empty reply, and the custom prompt it answered, out of the live context and the stored
	 * branch. `place` is the end's own ({@link JournalPlace}, read as the end began): the branch moves back past the two
	 * only as {@link RecoveryJournal.moveLeaf} allows there, so a newer turn's input stored during the end's waits or
	 * this one's stays on the branch.
	 */
	async #discardAcceptedTerminalEmptyStop(assistantMessage: AssistantMessage, place: JournalPlace): Promise<void> {
		const reading = this.#journal.settle(place);
		if (reading) await reading;
		const replyIndex = (branch: readonly SessionEntry[]) =>
			branch.findLastIndex(
				entry =>
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					this.#isSameAssistantMessage(entry.message, assistantMessage),
			);
		// The empty reply and the prompt before it were written by this run, as the branch's newest entries unless a
		// compaction appended since put the cut past them.
		const branch = await storedBranchFor(this.#host.sessionManager, newest => replyIndex(newest) > 0);
		const branchIndex = replyIndex(branch);
		const branchEntry = branchIndex >= 0 ? branch[branchIndex] : undefined;
		// A branch entry's parent is the entry before it on the branch.
		const parentEntry =
			branchEntry?.parentId === null || branchEntry?.parentId === undefined ? undefined : branch[branchIndex - 1];
		const prunePrompt = parentEntry?.type === "custom_message";

		this.removeAssistantMessageFromActiveContext(assistantMessage, "accepted-terminal-empty-stop");
		if (prunePrompt && this.#host.agent.state.messages.at(-1)?.role === "custom") {
			this.#host.agent.replaceMessages(this.#host.agent.state.messages.slice(0, -1));
		}

		if (!branchEntry) return;
		const targetParentId = prunePrompt ? parentEntry.parentId : branchEntry.parentId;
		if (this.#journal.moveLeaf({ owns: HELD, place }, targetParentId, true)) {
			this.#journal.appendMark(HELD, "accepted-terminal-empty-stop");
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
		this.#discardAssistantTurn(assistantMessage, this.#journal.here());
	}

	/** {@link discardAssistantTurn}, in the step that read the branch at `place`: the place moves past its rows. */
	#discardAssistantTurn(assistantMessage: AssistantMessage, place: JournalPlace): string | undefined {
		const guard: JournalGuard = { owns: HELD, place };
		return this.#journal.discardTurn(guard, () => this.#takeOutAssistantTurn(assistantMessage), false)?.entryId;
	}

	/**
	 * Takes `assistantMessage` and the results of its tool calls out of the agent's messages, wherever the turn sits,
	 * and names the turn's entry on the stored branch and its parent, where the journal moves the leaf
	 * ({@link RecoveryJournal.discardTurn}), as {@link #dropRefusedTurn} does. Every other row stored after the turn (a
	 * resumed session's `session_start` message saved after a stopped last turn, for one) stays in the live context: it
	 * is returned as `kept`, for the journal to copy onto the branch in its place, so a rebuild sends what the live
	 * requests send. Undefined when the session never stored the turn.
	 */
	#takeOutAssistantTurn(assistantMessage: AssistantMessage): TakenOutTurn | undefined {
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
		return this.#turnTakenOut(this.#host.sessionManager.getBranch(), assistantMessage, isTurnResult);
	}

	/**
	 * `assistantMessage`'s entry on `branch`, the stored branch as read now, with its parent and the rows after it the
	 * branch keeps: each but the messages that leave with the turn (`leaves`); undefined when the turn was never stored.
	 */
	#turnTakenOut(
		branch: readonly SessionEntry[],
		assistantMessage: AssistantMessage,
		leaves: (message: AgentMessage) => boolean,
	): TakenOutTurn | undefined {
		const branchEntry = this.#assistantBranchEntry(branch, assistantMessage);
		if (!branchEntry) return undefined;
		const kept = branch
			.slice(branch.indexOf(branchEntry) + 1)
			.filter(entry => entry.type !== "message" || !leaves(entry.message));
		return { entryId: branchEntry.id, parentId: branchEntry.parentId, kept };
	}

	/**
	 * Whether `left` and `right` are one reply: the same object, or copies of it (a rebuilt context's, a stored entry's)
	 * with the same fields, content and error text. A reply from outside the agent's runs is never a run's, even when
	 * all of those agree: the stamp stored with each says whose it is ({@link isReplyOutsideRuns}), as the journal's
	 * write check reads it.
	 */
	#isSameAssistantMessage(left: AssistantMessage, right: AssistantMessage): boolean {
		return (
			left === right ||
			(left.timestamp === right.timestamp &&
				left.provider === right.provider &&
				left.model === right.model &&
				left.stopReason === right.stopReason &&
				left.errorMessage === right.errorMessage &&
				isReplyOutsideRuns(left) === isReplyOutsideRuns(right) &&
				Bun.hash(JSON.stringify(left.content)) === Bun.hash(JSON.stringify(right.content)))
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
	 * A reply the session's cost cap held (`addModelCallGuard` in the session): no request went out, and its reason is
	 * one of the cap's refusals. The cap refuses every other request of the session too, so a retry, a fallback or a
	 * cooldown of the requested model would only meet the cap again, or cool a healthy model for a request it never
	 * received. Known by a refusal the session's cap made, not by its latest one: the refusal names the spend, and a
	 * later refusal in the same scope (another call, the tree's spend grown) does not make an earlier hold a failure.
	 * A call another guard held keeps its retry and fallback: the cooldown guard (`installModelCooldownGuard`) holds a
	 * request to a cooling route, and moving to the fallback route, which is not cooling, is how the turn goes on.
	 */
	#isCostCapHold(message: AssistantMessage): boolean {
		if (!AIError.isHeldModelCall(message) || message.errorMessage === undefined) return false;
		return this.#host.isCostCapRefusal?.(message.errorMessage) === true;
	}
	/**
	 * Retry an empty, reason-less provider abort: a turn with no content that
	 * carries the generic sentinel (bare `abort()`), whether the provider
	 * finalized it as `stopReason: "aborted"` or leaked it as `stopReason:
	 * "error"` (a stalled/dropped stream reported as an error rather than an
	 * abort — issue #5375). Only fires while the session is neither aborting nor
	 * tearing down. A user/lifecycle abort (the stop that ended this run), a dispose-driven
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
			this.#host.stopEnded(this.#host.activeRunGeneration()) ||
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
	 * cannot fall through to the generic 408 replay path. `options` place `message`
	 * ({@link RetryPolicyOptions.order}) and name its decider; the decision's
	 * checkpoint is {@link resumeResponsesRequestBodyReadTimeout}, after the
	 * one-shot marker and the shake.
	 */
	async handleResponsesRequestBodyReadTimeout(
		message: AssistantMessage,
		options?: RetryPolicyOptions,
	): Promise<RequestBodyReadTimeoutRecovery> {
		if (message.stopReason !== "error" || !AIError.isResponsesRequestBodyReadTimeout(message)) {
			return "not-applicable";
		}
		const generation = this.#host.promptGeneration();
		// The generation of the run that ended with this failure, read before the shake: a run started during the shake
		// takes the live one, and a stop that ended this run ends it still.
		const runGeneration = this.#host.activeRunGeneration();
		const promptSequence = this.#host.promptSequence();
		const replayUnsafe = this.#hasReplayUnsafeOutput(message);
		const retrySettings = cfgRetry.get(this.#host.settings);
		if (
			this.#requestBodyReadTimeoutRecoveryPromptSequence === promptSequence ||
			!retrySettings.enabled ||
			retrySettings.maxRetries <= this.#retryAttempt ||
			this.#host.isDisposed() ||
			this.#host.stopEnded(runGeneration) ||
			this.#host.isCompacting() ||
			replayUnsafe
		) {
			return this.#requestBodyTimeoutTerminal(message, replayUnsafe);
		}

		// A cancelled end decides nothing: no shake, no retry, no prune.
		if (options?.end !== undefined && this.#ownership.isCancelled(options.end)) {
			this.#noteOutcome(options);
			return "cancelled";
		}
		this.#requestBodyReadTimeoutRecoveryPromptSequence = promptSequence;
		const shook = await this.#host.shakeForRequestBodyReadTimeout(generation);
		// As before the shake, a stop that ended this run, or a disposal, takes the terminal outcome. The stop cancelled
		// this end as well, but only a cancellation with no stop behind it (`abortRetry`) leaves the turn where it is:
		// read first, the cancelled check would keep the failed turn in the live context for a stop that lands during
		// the shake, and prune it for the same stop landing a moment earlier.
		if (this.#host.isDisposed() || this.#host.stopEnded(runGeneration)) {
			return this.#requestBodyTimeoutTerminal(message, replayUnsafe);
		}
		if (options?.end !== undefined && this.#ownership.isCancelled(options.end)) {
			this.#noteOutcome(options);
			return "cancelled";
		}
		if (!shook || this.#host.promptGeneration() !== generation) {
			return this.#requestBodyTimeoutTerminal(message, replayUnsafe);
		}
		return this.resumeResponsesRequestBodyReadTimeout(message, replayUnsafe, options);
	}

	/**
	 * The body-read timeout's decision checkpoint, after its one-shot marker and shake ran: the retry policy, else the
	 * terminal outcome (`replayUnsafe` keeps a turn a replay would repeat in context). A decision that went elsewhere
	 * leaves the turn where it is (`decided-elsewhere`), a parked one resumes here (`parked`), and a cancelled end
	 * decides nothing (`cancelled`).
	 */
	async resumeResponsesRequestBodyReadTimeout(
		message: AssistantMessage,
		replayUnsafe: boolean,
		options?: RetryPolicyOptions,
	): Promise<RequestBodyReadTimeoutRecovery> {
		if (options?.park) options.park.replayUnsafe = replayUnsafe;
		if (await this.#handleRetryableError(message, { ...options, allowModelFallback: false })) return "handled-retry";
		switch (options?.park?.outcome) {
			case "deferred":
				return "parked";
			case "cancelled":
				return "cancelled";
			case "superseded":
			case "not-owner":
				return "decided-elsewhere";
		}
		return this.#requestBodyTimeoutTerminal(message, replayUnsafe);
	}

	/** The body-read timeout's terminal outcome: the failed turn leaves the context unless a replay would repeat it. */
	#requestBodyTimeoutTerminal(message: AssistantMessage, replayUnsafe: boolean): RequestBodyReadTimeoutRecovery {
		if (!replayUnsafe) this.removeAssistantMessageFromActiveContext(message, "request-body-timeout-terminal");
		return "handled-terminal";
	}

	/**
	 * Check if an error is retryable (transient errors, usage limits, or
	 * account-scoped policy denials that can rotate credentials).
	 * Context overflow is NOT retryable (handled by compaction instead).
	 */
	isRetryableError(message: AssistantMessage): boolean {
		if (message.stopReason !== "error") return false;
		if (this.#isUsagePreflightBlocked(message)) return false;
		if (this.#isCostCapHold(message)) return false;
		if (AIError.isResponsesRequestBodyReadTimeout(message)) return false;
		const model = this.#host.model();
		const immutableAnthropicThinkingError =
			model?.api === "anthropic-messages" &&
			(message.errorStatus === 400 ||
				message.errorId === 400 ||
				message.errorMessage?.startsWith("400 ") === true) &&
			AIError.isImmutableLatestThinkingText(message.errorMessage ?? "");
		if (immutableAnthropicThinkingError) return false;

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
			if (block.type === "text" && this.#host.textOutputCommitted() && hasNonWhitespace(block.text)) return false;
		}
		if (emittedToolCallIds.size === 0) return false;

		// The errored assistant message is NOT the tail of state: the agent loop
		// appends the synthetic results after it before the turn ends, so locate it
		// by walking backwards exactly as `classifyResolvedInterruptedToolTurn` does.
		const messages = this.#host.agent.state.messages;
		let assistantIndex = -1;
		for (let i = messages.length - 1; i >= 0; i--) {
			const candidate = messages[i];
			if (candidate.role === "assistant" && this.#isSameAssistantMessage(candidate, message)) {
				assistantIndex = i;
				break;
			}
		}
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
			!this.#host.stopEnded(this.#host.activeRunGeneration()) &&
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
		let assistantIndex = -1;
		for (let i = messages.length - 1; i >= 0; i--) {
			const candidate = messages[i];
			if (candidate.role === "assistant" && this.#isSameAssistantMessage(candidate, message)) {
				assistantIndex = i;
				break;
			}
		}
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
		if (
			this.#host.stopEnded(this.#host.activeRunGeneration()) ||
			this.#host.isDisposed() ||
			this.#host.streamingEditAbortTriggered()
		) {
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
	 * Whitespace-only and buffered text are likewise safe since nothing meaningful
	 * reached the user. Committed text, generated images, server tools, and retained
	 * tool calls are NOT safe: each has already rendered or may have side effects,
	 * so replaying the turn can duplicate user-visible output or work.
	 */
	#hasReplayUnsafeOutput(message: AssistantMessage): boolean {
		return message.content.some(
			block =>
				block.type === "toolCall" ||
				block.type === "image" ||
				block.type === "anthropicServerTool" ||
				(block.type === "text" && this.#host.textOutputCommitted() && block.text.trim().length > 0),
		);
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
	 * SSE stream or the chunked transfer died ({@link AIError.Flag.Connection})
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
		// Nothing streamed, so the hold rests on the wording naming a failure no
		// provider loop would have replayed. Two things have to be true.
		//
		// A provider that emits a structured failure event decides its own
		// replay from that event's code, not from the text
		// (`openai-codex-responses` keys on `CODEX_RETRYABLE_EVENT_CODES` and
		// retries up to five times while nothing has streamed), so a message
		// carrying a `(code=…)` marker has already been through such a loop
		// whatever the prose around it says.
		if (PROVIDER_FAILURE_EVENT_CODE_RE.test(message.errorMessage ?? "")) return false;
		// Otherwise the text is all there is, and every loop that reads text
		// gates on `AIError.isProviderRetryableError`: a diagnostic it rejects
		// (an in-band `TransferEncodingError`, `premature close`, `read
		// ECONNRESET`) reached here on its first and only request.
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
			getModelRole: role => this.#roleSelector(role),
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
	 * A route appears once ({@link servingRouteKey}: the route string with its API, `@upstream` included, so the same
	 * model on another API is another candidate). With model fallback off (or
	 * disabled for the session), `requested` and its Standard model alone. While the session serves on a
	 * fallback of `requested`, its requested model, that candidate is a return (`returning`): a walk-only
	 * cooldown holds it.
	 */
	routeCandidates(requested: Model): RouteCandidate[] {
		const requestedSelector = formatRetryFallbackSelector(requested, this.#host.thinkingLevel());
		const first: RouteCandidate = { model: requested, spelling: requestedSelector, requested: true };
		this.#markServingRoute(first);
		const sessionRequested = this.#host.requestedModel();
		const requestedRoute = formatModelStringWithRouting(requested);
		if (
			this.#fallbackRouted &&
			sessionRequested !== undefined &&
			formatModelStringWithRouting(sessionRequested) === requestedRoute
		) {
			first.returning = true;
		}
		// With model fallback off the walk reads no chain and no catalog snapshot: nothing to cache.
		if (!cfgRetryModelFallback.get(this.#host.settings) || this.#host.modelFallbackDisabled?.()) {
			return [first, ...this.#withServingRoutes(this.#walkRouteCandidates(requested, requestedSelector).rest)];
		}
		const available = this.#host.modelRegistry.getAvailable();
		if (this.#routeWalksSnapshot?.deref() !== available) {
			this.#routeWalks.clear();
			this.#routeWalksSnapshot = new WeakRef(available);
		}
		const walkId = `${servingRouteKey(requested)}\u0000${requestedSelector}`;
		const key = this.#routeWalkKey(requested);
		let walk = this.#routeWalks.get(walkId);
		if (!walk || !sameEntries(walk.key, key) || !this.#sameAuth(walk.authChecks)) {
			if (this.#routeWalks.size >= 32) this.#routeWalks.clear();
			walk = { key, ...this.#walkRouteCandidates(requested, requestedSelector) };
			this.#routeWalks.set(walkId, walk);
		}
		// The cache holds the walk's shape, never a serving route: the agent's model resolver can move a candidate to
		// another API under the same selector (`Agent.setModelResolver`) without changing any input of the walk's key.
		return [first, ...this.#withServingRoutes(walk.rest)];
	}

	/**
	 * Copies of `candidates`, each with the route a run of it serves on now ({@link #markServingRoute}): each
	 * caller gets its own records, the walk's stay as they were read, and each candidate is resolved once a call.
	 */
	#withServingRoutes(candidates: readonly RouteCandidate[]): RouteCandidate[] {
		return candidates.map(candidate => {
			const current = { ...candidate };
			this.#markServingRoute(current);
			return current;
		});
	}

	/**
	 * Every input of the chain walk besides the requested route and selector, the
	 * configured-auth checks it made ({@link #sameAuth}) and the registry's catalog
	 * and credentials (its available-model snapshot, which changes with either:
	 * {@link #routeWalksSnapshot}): the requested model, the settings (chains, roles,
	 * provider order), the model usage order the resolver ranks matches by, the
	 * registry's runtime registrations (its composition epoch: a discovery-only
	 * provider changes which wildcard chain applies without changing the snapshot),
	 * the session's recorded role, and its list candidates, by value, since their
	 * arrays are exposed. The route each candidate serves on is not an input: the
	 * walk marks none, and {@link routeCandidates} reads it from the agent's model
	 * resolver on every call.
	 */
	#routeWalkKey(requested: Model): unknown[] {
		const settings = this.#host.settings;
		const registry = this.#host.modelRegistry;
		const candidates = this.#modelCandidates;
		return [
			requested,
			settings.revision,
			settings.getStorage()?.getModelUsageOrder(),
			registry.compositionEpoch,
			this.#host.sessionManager?.getLastModelChangeRole?.({ skipEphemeral: true }),
			candidates?.role,
			candidates?.primary,
			candidates && JSON.stringify(candidates.chain),
			candidates && JSON.stringify(candidates.tail),
		];
	}

	/**
	 * Whether each configured-auth check of a cached walk still answers the same. The
	 * check counts credential aliases (an `XAI_API_KEY` for `xai-oauth`), which the
	 * available-model snapshot does not, so the walk records its checks and replays them.
	 */
	#sameAuth(checks: ReadonlyArray<readonly [Model, boolean]>): boolean {
		const registry = this.#host.modelRegistry;
		return checks.every(([model, configured]) => registry.hasConfiguredAuth(model) === configured);
	}

	/**
	 * The candidates {@link routeCandidates} lists after `requested`, read from the settings and the registry,
	 * and each configured-auth check the walk made, with its answer. Each candidate is its catalog row: the walk
	 * marks no serving route ({@link #markServingRoute}), so a cached walk holds none.
	 */
	#walkRouteCandidates(
		requested: Model,
		requestedSelector: string,
	): { rest: RouteCandidate[]; authChecks: Array<readonly [Model, boolean]> } {
		const candidates: RouteCandidate[] = [];
		const authChecks: Array<readonly [Model, boolean]> = [];
		const walk = { rest: candidates, authChecks };
		const routes = new Set([servingRouteKey(requested)]);
		const add = (candidate: RouteCandidate): boolean => {
			const route = servingRouteKey(candidate.model);
			if (routes.has(route)) return false;
			routes.add(route);
			candidates.push(candidate);
			return true;
		};
		const registry = this.#host.modelRegistry;
		const configured = (model: Model): boolean => {
			const answer = registry.hasConfiguredAuth(model);
			authChecks.push([model, answer]);
			return answer;
		};
		if (
			this.#exclusiveRetryFallbackRole === undefined &&
			requested.provider === "fireworks" &&
			isFireworksFastModelId(requested.id)
		) {
			const standard = registry.find("fireworks", toFireworksBaseModelId(requested.id));
			if (standard) add({ model: standard, spelling: formatModelStringWithRouting(standard) });
		}
		if (!cfgRetryModelFallback.get(this.#host.settings) || this.#host.modelFallbackDisabled?.()) return walk;
		const walked: Array<{ selector: string; model: Model }> = [{ selector: requestedSelector, model: requested }];
		// The session's own role (a list's or a spawn's, recorded with the requested model) leads the requested
		// model's chains: its own chain key, possibly empty, does not hide the candidates the list gave it.
		const sessionRole = this.#sessionListRole();
		for (let index = 0; index < walked.length; index++) {
			const { selector, model: from } = walked[index];
			const roles =
				index === 0 && sessionRole
					? this.retryFallbackChainKeys(selector, from, { pinnedRole: sessionRole })
					: this.retryFallbackChainKeys(selector, from);
			for (const role of roles) {
				for (const entry of this.findRetryFallbackCandidates(role, selector, from)) {
					const model =
						resolveModelOverride([entry.raw], registry, this.#host.settings).model ??
						registry.find(entry.provider, entry.id);
					if (!model || !configured(model)) continue;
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
			if (model && configured(model)) add({ model, spelling: selector });
		}
		return walk;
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

	/**
	 * `model` as a run of it serves: through the agent's model resolver (`Agent.resolveModel`), which may put it on
	 * another route. The router's candidates and the requested model are catalog models; the serving model, the key a
	 * turn is stamped with and a held route are the adopted ones. A host whose agent has no resolver serves `model` as
	 * it is.
	 */
	#adopted(model: Model): Model {
		return this.#host.agent?.resolveModel?.(model) ?? model;
	}

	/**
	 * Records on `candidate` the route a run of it would send to ({@link RouteCandidate.serving}), when a resolver
	 * moves it off its catalog row ({@link #adopted}): a choice reads a route-scoped cooldown against the route the
	 * request would leave from (`ModelRouter.cooldownOf`), not the row that named the candidate.
	 */
	#markServingRoute(candidate: RouteCandidate): void {
		const adopted = this.#adopted(candidate.model);
		if (!isSameServingRoute(adopted, candidate.model)) candidate.serving = adopted;
	}

	/**
	 * Whether a run of `model` would send its requests to `route`: the model the agent adopts for it
	 * ({@link #adopted}) and `route` are one serving route ({@link isSameServingRoute}: the API too). Every question
	 * about where a request goes reads this, not the catalog row: a resolver that moves `model` elsewhere makes its
	 * row's own route another route.
	 */
	#dispatchesOn(model: Model, route: Model): boolean {
		return isSameServingRoute(this.#adopted(model), route);
	}

	/**
	 * Whether `route` is a route `model` is served on: its own, or the one the agent adopts for it
	 * ({@link #dispatchesOn}). Only a reader of a stored catalog candidate asks this, where a request on the row's own
	 * route is the candidate as much as one on the route the resolver gives it.
	 */
	#servesOn(model: Model, route: Model): boolean {
		return isSameServingRoute(model, route) || this.#dispatchesOn(model, route);
	}

	/**
	 * What the router is asked for a run whose requested model is `requested`: its candidates
	 * ({@link routeCandidates}), the session's effort cap, and the turn's own tests of a candidate. A
	 * candidate the turn passes over (`excludes`): a model that made a classifier refusal in the turn
	 * (under any name: `#refusedInTurn`), a model of the provider a long usage limit left
	 * (`#walkExcludedProvider`), and a route the turn's walk held back (`#heldRoutes`: a fallback it left,
	 * the requested model it left until the next walk, a same-provider Anthropic model while the signer of
	 * the replayed thinking is retried, or a model that would forfeit a live refusal credit). With
	 * `retry.usageAwareFallback` on, a candidate whose usage is spent does not
	 * serve (`admits`). The agent's route hook, the side requests and the record site all ask this one
	 * request, so the route the record site counts on is the route the next run takes.
	 */
	routeRequest(
		requested: Model,
		failed?: AssistantMessage,
		// The request walk whose refusal the choice reads: the saga's own for the turn's walk; a side request (a
		// compaction summary's walk, a handoff) passes its own.
		refusal: RefusalWalk = this.#refusalWalk,
	): Omit<RouteRequest<RouteCandidate>, "signal"> {
		const usageAware = cfgRetryUsageAwareFallback.get(this.#host.settings);
		const candidates = this.routeCandidates(requested);
		// A candidate whose window cannot hold the context is passed over while another candidate that can serve
		// (not cooling, not held back by the turn) holds it; when none does, each stays a candidate and the run
		// compacts to fit the route it takes (or stops on the overflow).
		const turnExcludes = (model: Model): boolean =>
			this.#refusedInTurn(model) ||
			this.#walkExcludedProvider === model.provider ||
			this.#heldRoutes.has(servingRouteKey(this.#adopted(model))) ||
			// OpenAI refused this request with `cyber_policy`: its OpenAI and unknown-family routes are skipped.
			refusal.skips(model);
		// Measured on the route the next run would send to, the agent's adopted model ({@link #adopted}), and keyed by
		// it: two candidates of one selector on different APIs can have different windows.
		const fitting = new Map<string, boolean>();
		const fits = (model: Model): boolean => {
			const serving = this.#adopted(model);
			const route = servingRouteKey(serving);
			let fit = fitting.get(route);
			if (fit === undefined) {
				// Measured as the next run sends it: without the failed reply the record site drops (`failed`).
				fit = this.#host.contextFitsModel(serving, failed);
				fitting.set(route, fit);
			}
			return fit;
		};
		let anotherFits: boolean | undefined;
		const kimiApiFormat = resolveKimiApiFormat(this.#host.settings);
		const unfit = (model: Model): boolean => {
			if (fits(model)) return false;
			const router = this.#host.modelRouter();
			anotherFits ??= candidates.some(
				candidate =>
					!turnExcludes(candidate.model) &&
					// The route the failure came from serves no retry the record site walks away from. A turn records its
					// wire API, so its route is read from the key the host stamped on it (`isTurnOnRoute`), against the
					// route the candidate would send to (the agent's adopted model).
					(failed === undefined || !isTurnOnRoute(failed, this.#adopted(candidate.model), kimiApiFormat)) &&
					router.cooldownOf(candidate) === undefined &&
					fits(candidate.model),
			);
			return anotherFits;
		};
		return {
			candidates,
			ceiling: this.#host.thinkingLevelCeiling(),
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
						if (isUsageSpent(health)) {
							const now = Date.now();
							return health.accounts.every(
								account =>
									account.state === "healthy" || (account.resetsAt !== undefined && account.resetsAt <= now),
							);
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
	 * Continues a turn whose model call was refused by the model-cooldown guard. The failed reply remains
	 * in the session file, then leaves the active context with its synthetic tool results. The retry saga's
	 * route hook chooses an available route or waits within `retry.maxDelayMs`. `options` place `message`
	 * ({@link RetryPolicyOptions.order}) and name its decider ({@link RetryPolicyOptions.end}).
	 */
	async continueOnNextRoute(message: AssistantMessage, options?: RetryPolicyOptions): Promise<boolean> {
		if (message.stopReason !== "error") return false;
		const serving = this.#host.model();
		if (!serving) return false;
		if (!isModelCooldownHold(message)) return false;
		const retrySettings = cfgRetry.get(this.#host.settings);
		if (!retrySettings.enabled) return false;
		if (this.#host.stopEnded(this.#host.activeRunGeneration()) || this.#host.isDisposed()) return false;
		// Where this decision's rows go, taken before the route choice awaits.
		const place = this.#decisionPlace(message, options);
		const open = await this.#host
			.modelRouter()
			.choose({ ...this.routeRequest(this.#host.requestedModel() ?? serving), admits: undefined, key: false });
		if (open.kind === "none" || open.kind === "aborted") return false;

		// A reply answered the open retry: its end is published before this failure begins a retry of its own.
		if (this.#answeredRetry) {
			await this.#publishAnsweredRetryBeforeAttempt();
			if (this.#host.stopEnded(this.#host.activeRunGeneration()) || this.#host.isDisposed()) return false;
		}
		const generation = this.#host.promptGeneration();
		// The route choice awaited: the failure is decided here only while it is this decider's, with no newer run's
		// evidence after it and no newer live run that has not sent yet (the decision then parks on that run).
		if (this.#decide(message, options, place) !== "eligible") return false;
		const attemptId = this.#beginAttempt(message, options, place);
		if (attemptId === undefined) return false;
		try {
			const retryAbortController = new AbortController();
			this.#retryAbortController?.abort();
			this.#retryAbortController = retryAbortController;
			this.#retryGeneration = generation;
			this.#step({ type: "announced", attempt: attemptId });
			await this.#host.emitSessionEvent({
				type: "auto_retry_start",
				attempt: this.#retryAttempt,
				maxAttempts: retrySettings.maxRetries,
				delayMs: 0,
				errorMessage: message.errorMessage || "Unknown error",
				errorId: message.errorId,
			});
			if (this.#policyLost(attemptId, options)) return false;
			if (this.#host.stopEnded(generation) || this.#host.promptGeneration() !== generation) {
				return this.#endCancelledRetry(
					message,
					this.#host.stopEnded(generation) && this.#retryCancelStopsTurn,
					attemptId,
					options,
				);
			}
			if (retryAbortController.signal.aborted) {
				if (this.#retryAbortController !== retryAbortController) {
					this.#policyLost(attemptId, options);
					return false;
				}
				return this.#endCancelledRetry(message, this.#retryCancelStopsTurn, attemptId, options);
			}
			this.#lastFailureReason = `Request failed: ${message.errorMessage ?? "provider returned an error without details"}`;
			const guard: JournalGuard = {
				owns: () => this.#ownership.owns({ kind: "policy", attempt: attemptId }),
				place,
			};
			try {
				await this.#persistTerminalEmptyErrorTurn(message, guard);
				if (this.#policyLost(attemptId, options)) return false;
				await this.#dropRefusedTurn(message, guard);
				if (this.#policyLost(attemptId, options)) return false;
				this.#walkDroppedTurns.set(message, message.errorMessage);
			} catch (error) {
				// A write that throws (a full disk, an unwritable transcript) leaves the attempt with this policy, and
				// nothing else would close it: the prompt would wait for its retry for good.
				await this.#closeOwned({ kind: "policy", attempt: attemptId }, (_settled, context) => ({
					end: { success: false, attempt: context.attempt, finalError: message.errorMessage },
				}));
				throw error;
			}
			if (!this.#scheduleRetryContinue(message, generation, retryAbortController, attemptId)) {
				this.#policyLost(attemptId, options);
				return false;
			}
			return true;
		} finally {
			this.#step({ type: "policy-done", attempt: attemptId });
		}
	}

	/**
	 * Follows a route the run's hook installed in place of the one before (`from`): while the session
	 * serves on a route other than its requested model (as it is or as the agent adopts it, the API included:
	 * `#servesOn`), its turns are fallback-routed; the move is noted
	 * for `retry.fallbackNotice` and announced as `retry_fallback_applied`, with the failure the record site
	 * recorded as its reason, else why the router passed over the routes before `to` (`passedOver`). A run
	 * back on the requested model's route ends the fallback. A refusal credit the walk queued for `to` stays only
	 * while the run sends the request surface (system prompt, tools) it was refused with (`surfaceKept`,
	 * read after the event's listeners ran: one may rebuild the prompt).
	 */
	async onRouteInstalled(
		from: Model,
		to: Model,
		requested: Model | undefined,
		surfaceKept: () => boolean,
		passedOver?: string,
	): Promise<void> {
		this.#usageLimitFailedCredentialIds.clear();
		this.#runFallback = undefined;
		try {
			await this.#announceRouteInstalled(from, to, requested, passedOver);
		} finally {
			// `to` is the route the run installed, the model it dispatches from here: a credit its route no longer
			// serves, or that its catalog policy does not permit on it ({@link #creditRedeemableOn}), is forgotten
			// rather than left queued for a request that could not redeem it.
			const credit = this.#activeFallbackCreditRedemption;
			if (
				credit &&
				(!this.#servesOn(credit.target, to) || !this.#creditRedeemableOn(to, credit) || !surfaceKept())
			) {
				this.#activeFallbackCreditRedemption = undefined;
			}
		}
	}

	async #announceRouteInstalled(
		from: Model,
		to: Model,
		requested: Model | undefined,
		passedOver: string | undefined,
	): Promise<void> {
		const fromSelector = formatRetryFallbackSelector(from, this.#host.thinkingLevel());
		const toRoute = formatModelStringWithRouting(to);
		if (!requested || this.#dispatchesOn(requested, to)) {
			// A return is a move only from a fallback this transcript served on (a new session starts fresh).
			const returning = this.#fallbackRouted;
			this.#fallbackRoutedFor = undefined;
			this.#routedFallback = undefined;
			if (returning) this.#noteServingChange(fromSelector, from, "The primary model is available again.");
			return;
		}
		this.#markFallbackRouted();
		const reason = this.#lastFailureReason ?? passedOver;
		this.#lastFailureReason = undefined;
		this.#routedFallback = { role: this.resolveRetryFallbackRole(fromSelector, from) ?? "fallback", served: false };
		this.#noteServingChange(fromSelector, from, reason);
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
	 * route's does ({@link onRouteInstalled}): a route a run of the requested model does not serve on (`#servesOn`) is a
	 * fallback of it, the move announced from the requested model as `retry_fallback_applied`, and the requested model's
	 * route ends any fallback.
	 */
	async onRouteKept(route: Model, requested: Model | undefined, passedOver?: string): Promise<void> {
		this.#runFallback = undefined;
		if (requested && !this.#dispatchesOn(requested, route)) {
			if (!this.#fallbackRouted) await this.#announceRouteInstalled(requested, route, requested, passedOver);
			return;
		}
		this.#fallbackRoutedFor = undefined;
		this.#routedFallback = undefined;
	}

	/**
	 * The requested model changed (a person's, an extension's or prewalk's choice): the session no longer
	 * serves on a fallback of the model before, and a move no turn was served on owes no notice. A run in flight
	 * (`runInFlight`) keeps the route its hook chose: the fallback it serves on stays its own ({@link #runFallback}),
	 * so the turns it still serves are that fallback's, until the next run's route.
	 */
	onRequestedModelChanged(runInFlight: boolean): void {
		if (!runInFlight) {
			this.#runFallback = undefined;
		} else if (this.#fallbackRouted && this.#routedFallback) {
			this.#runFallback = { routed: this.#routedFallback, sessionId: this.#host.sessionManager.getSessionId() };
		}
		this.#fallbackRoutedFor = undefined;
		this.#routedFallback = undefined;
		this.#servingChange = undefined;
		this.#lastFailureReason = undefined;
		this.#requestedChangedAt = Date.now();
	}

	/**
	 * Ends a retry saga whose continued run the route hook stopped before any request (`model_cooldown`): only when end
	 * `end` (the stopped run's end routine) owns the open attempt.
	 */
	async endRetryOnRouteStop(stop: AgentRouteStop, end?: number): Promise<void> {
		await this.#closeOwned(this.#actor(end), (_settled, context) => {
			// No route took the retry: the task's unresolved error goes with the stop that ended its retry.
			if (this.#unresolvedFailure) this.#unresolvedFailure.reason = stop.reason;
			return {
				end: { success: false, attempt: context.attempt, finalError: stop.reason, resetAtMs: stop.retryAtMs },
			};
		});
	}

	/**
	 * Takes the refused reply, and the synthetic result of each tool call in it, out of the agent's
	 * messages and the stored branch, so the next run sends none of it and a resume brings none of it
	 * back. Every other message after it stays in both, in its place: the branch moves to the reply's
	 * parent and takes a copy of each such entry. A policy that lost its attempt during the waits
	 * (`guard`) replaces and discards nothing.
	 */
	async #dropRefusedTurn(message: AssistantMessage, guard: JournalGuard): Promise<void> {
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
		// The turn's entry is found on the whole stored branch: the entries before the newest compaction's cut are
		// read first.
		if (this.#host.sessionManager.isHistoryLoaded?.() === false) await this.#host.sessionManager.loadHistory();
		await this.#journal.settle(guard.place);
		if (!guard.owns()) return;
		// Read after the waits, so a message appended meanwhile stays.
		const messages = this.#host.agent.state.messages;
		const index = messages.findLastIndex(isReply);
		if (index >= 0) {
			this.#host.agent.replaceMessages(
				messages.filter((candidate, at) => at < index || (at > index && !isRefusedCallResult(candidate))),
			);
		}
		// The marker moves the branch past the reply on disk, so a reload neither ends on the reply nor loses the rows
		// after it, which follow the marker as copies. It leaves out the reply's error text, which the stored entry
		// keeps: no part of the reply stays on the branch.
		const dropped = this.#journal.discardTurn(
			guard,
			() => this.#turnTakenOut([...this.#host.sessionManager.getBranchView()], message, isRefusedCallResult),
			{ recordErrorMessage: false },
		);
		await dropped?.flushed;
	}

	/**
	 * Map the failing model selector to the chain key that owns it, by
	 * specificity: an exact model-selector key, then a `provider/*` wildcard,
	 * then a model role whose current assignment matches, then `default`.
	 * Model-oriented keys win over roles so a chain follows the model across
	 * role reassignments. A session given an exclusive role resolves its own
	 * model to that role alone.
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
	 * `#activeRetryFallback.role` is pinned at the first hop and never
	 * re-resolved, so a session that lands on the last entry of one chain has no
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
	 * Live session role for chain lookup, provided its assignment still matches the active model.
	 * Temporary switches record the `fallback` role; skipping them keeps the assigned role (e.g. a
	 * subagent's own, possibly empty, chain) once the session is back on that role's model.
	 */
	#liveRetryRoleHint(currentModel: Model | null | undefined): string | undefined {
		const role = this.#host.sessionManager?.getLastModelChangeRole?.({ skipEphemeral: true });
		if (!role || !currentModel) return undefined;
		const configured = this.#roleSelector(role);
		if (!configured) return undefined;
		const resolved = resolveModelOverride([configured], this.#host.modelRegistry, this.#host.settings);
		return resolved.model && modelsAreEqual(resolved.model, currentModel) ? role : undefined;
	}

	/** Finds fallback candidates that follow the active selector. */
	findRetryFallbackCandidates(
		role: string,
		currentSelector: string,
		currentModel: Model | null | undefined = this.#host.model(),
		options?: { wrapAround?: boolean },
	): RetryFallbackSelector[] {
		return findRetryFallbackCandidates(
			this.#getRetryFallbackResolutionContext(),
			role,
			currentSelector,
			currentModel,
			options,
		);
	}

	/**
	 * Whether a rate limit on `model` has another route now: retries and model
	 * fallback are on, `retry.fallbackOn` admits a failure that is no usage limit,
	 * the rate limit walks the chain at once (`retry.rateLimitWalksChain`, and a
	 * context within `retry.rateLimitFallbackMaxContextTokens`: otherwise the turn
	 * holds the model, see `rateLimitHoldsModel`), and the router would now move a
	 * run of the requested model off `model`'s route (the same model on another API is another route, `#servesOn`) to a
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
		const request = this.routeRequest(this.#host.requestedModel() ?? model);
		const answer = this.#host.modelRouter().chooseNow({
			...request,
			// The route `model` serves on is no other route: the same model on another API is ({@link #servesOn}). A key
			// a walk of this saga found missing is read by name: the key read takes no API.
			excludes: candidate =>
				this.#dispatchesOn(candidate.model, model) ||
				(this.#retryAttempt > 0 && this.#retryWalkKeyless.has(formatModelStringWithRouting(candidate.model))) ||
				request.excludes?.(candidate) === true,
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
			health = await this.#host.modelRegistry.authStorage.health.model(currentModel.provider, {
				modelId: currentModel.id,
				sessionId: this.#host.sessionId(),
				baseUrl: currentModel.baseUrl,
				reserveFraction: cfgRetryUsageReservePct.get(this.#host.settings) / 100,
				signal,
			});
		} catch (error) {
			if (signal.aborted || !modelsAreEqual(this.#host.model(), currentModel)) return false;
			logger.debug("Usage-aware runtime preflight failed open", {
				provider: currentModel.provider,
				model: currentModel.id,
				error: String(error),
			});
			return false;
		}
		if (signal.aborted || !modelsAreEqual(this.#host.model(), currentModel)) return false;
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
				!modelsAreEqual(this.#host.model(), currentModel)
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
		this.#lastFailureReason = describeUsageFallback(health, cfgRetryUsageReservePct.get(this.#host.settings));
		// The route serves again when its first account's usage resets, when the provider says when that is.
		const resets = health.accounts.flatMap(account =>
			account.resetsAt !== undefined && account.resetsAt > Date.now() ? [account.resetsAt] : [],
		);
		this.#host.modelRouter().recordFailure(currentModel, {
			cause: "usage",
			errorMessage: this.#lastFailureReason,
			untilMs: resets.length > 0 ? Math.min(...resets) : undefined,
		});
		return true;
	}

	/**
	 * Whether the next run can be served though `keyless`, the route prompt setup read a key for (the one
	 * serving the session), has no usable credential: the router's answer for the run, its requested model
	 * first, passing over the keyless serving route alone, finds a candidate with a key, or one that is cooling
	 * (the run then waits for it, or ends with the retryable stop). A missing credential is a route's, not a
	 * name's — the same model on another API has its own key — so only the serving route `keyless` names is passed
	 * over, and a sibling row with a key still serves. A requested model that serves again after a fallback served
	 * it counts. Prompt setup reports the missing key only when no candidate can serve.
	 */
	async hasRouteWithoutKeyOf(keyless: Model, signal: AbortSignal): Promise<boolean> {
		const request = this.routeRequest(this.#host.requestedModel() ?? keyless);
		const keylessRoute = servingRouteKey(keyless);
		const answer = await this.#host.modelRouter().choose({
			...request,
			excludes: candidate =>
				servingRouteKey(candidate.serving ?? candidate.model) === keylessRoute ||
				request.excludes?.(candidate) === true,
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
			const candidateHealth = await this.#host.modelRegistry.authStorage.health.model(candidateModel.provider, {
				modelId: candidateModel.id,
				sessionId: this.#host.sessionId(),
				baseUrl: candidateModel.baseUrl,
				reserveFraction: cfgRetryUsageReservePct.get(this.#host.settings) / 100,
				signal,
			});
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
	 * Ask the operator whether to leave the reserve-bound model. With a configured
	 * deadline, keep the current model when nobody answers.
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
	 * - `same`: sami's rule retries the failed model: rather than wait for a cooling one
	 *   (`sameModelRetry`), or because the policy will send to it again (`retriesFailedRoute`) and no
	 *   other route can serve at all, or the only ones that could are cooling past `retry.maxDelayMs`,
	 *   which is longer than this turn may wait for any one of them: nothing is recorded, since the
	 *   guard would refuse that retry on a cooling route, and the policy retries the failed model;
	 * - `end`: no other route can serve and none is cooling (or there is no other candidate at all), and
	 *   no same-model retry follows: the walk found nothing, the cooldown is recorded, and the policy ends
	 *   the turn. So does a walk whose only routes that could serve cool past `retry.maxDelayMs` while nothing
	 *   but the cumulative wait budget (`retry.retryAfterTotalWaitMs`) stops the policy's next send: that
	 *   budget ends the turn and names itself; and such a walk on a route an earlier walk of the saga handed
	 *   back to the policy (`#handedBackRoutes`) while only the budgets stop the next send: the policy spent the
	 *   turn's remaining attempts there, and its attempt budget ends the turn with the provider's text. So
	 *   `model_cooldown` (`await`) ends a turn only where no usable route is left. With no other candidate at
	 *   all, a usage limit (a billing cap included) records a walk-only cooldown (`RouteFailure.walkOnly`): the
	 *   account is the credential store's to hold until its reset, a saved reset or a top-up, and the session's
	 *   next request on that model is sami's same-model recovery from it, which the record does not hold; other
	 *   sessions' walks pass the model over until the record ends;
	 * - `cancelled`: an abort stopped the key reads.
	 * The failed route is the serving model's `provider/id` with its `@upstream` and its API (`#servesOn`: a candidate
	 * as it is or as the agent adopts it): the requested model on another API of the same model, which discovery moved
	 * while the failed run went on, is another route the walk may go to. The failure cools the failed route's name,
	 * which every API of the model shares, so a
	 * switch to the model on another API records no cooldown. A classifier refusal cools the failed route too
	 * (`cause: "refusal"`, the fixed 5 minutes), and keeps the refused model out of the rest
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
			/** Whether the policy will send to the failed route again ({@link TurnRecovery} `policySendsAgain`). */
			retriesFailedRoute: boolean;
			/**
			 * Whether the policy would send to the failed route again on every term but the cumulative wait budget
			 * ({@link TurnRecovery} `sendsAgainBeforeWaitBudget`). Where it would and `retriesFailedRoute` says it
			 * will not, `retry.retryAfterTotalWaitMs` is what ends the turn.
			 */
			sendsAgainBeforeWaitBudget: boolean;
			/**
			 * Whether only the policy's budgets stop its next send to the failed route: no branch prohibits one
			 * ({@link TurnRecovery} `sendNotProhibited`: a refusal, an account-policy denial, a consult the
			 * classifier would not retry, a wait past `retry.maxDelayMs`). Where a walk of this saga has handed the
			 * route back already (`#handedBackRoutes`), the attempt budget is then what ends the turn.
			 */
			sendsAgainBeforeBudgets: boolean;
			failure: RouteFailure;
			/**
			 * What the failure says holds for every row of the model, not for the failed route alone: a usage limit the
			 * account spent, an account-policy denial, and a classifier refusal of this content. Such a failure cools
			 * the model's name, so every row of it waits; a failure of the route alone cools the serving route it came
			 * from (`ModelRouter.recordFailure`), as the advisor's walk records it
			 * (`SessionAdvisors.#recoverAdvisorTurn`, `modelWideFailure`).
			 */
			modelWideFailure: boolean;
			refusalWalk: boolean;
			preserveFailedTurn: boolean;
			/** The policy that walks: one that lost its attempt while the router answered writes nothing. */
			attempt: number;
		},
	): Promise<RouteAfterFailure> {
		const requested = this.#host.requestedModel() ?? serving;
		// The requested model the last walk left is held back only until this walk: the run that walk chose has
		// taken the turn, and this one may go back to it.
		this.#heldRoutes.delete(servingRouteKey(this.#adopted(requested)));
		const request = this.routeRequest(requested, options.preserveFailedTurn ? undefined : failed);
		const candidates = [...request.candidates];
		if (!candidates.some(candidate => !this.#dispatchesOn(candidate.model, serving))) {
			if (options.retriesFailedRoute) return "same";
			const { failure } = options;
			if (!AIError.isCyberPolicyRefusal(failed)) {
				// A usage limit of a model with no other route holds only walks; a failure the rows share holds every
				// row (`modelWide`); an endpoint's own error holds the serving route alone (`recordFailure`).
				this.#host.modelRouter().recordFailure(serving, {
					...failure,
					...(options.modelWideFailure ? { modelWide: true } : {}),
					...(failure.cause === "usage" ? { walkOnly: true } : {}),
				});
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
		// The retry replays the signer's thinking only on the route that signed it: a turn records its wire API, so the
		// route is read from the key the host stamped on it (`isTurnOnRoute`).
		const signerRetryRemains =
			options.sameModelRetry &&
			latestAssistant !== undefined &&
			isTurnOnRoute(latestAssistant, serving, resolveKimiApiFormat(this.#host.settings));
		const controller = new AbortController();
		this.#retryAbortController?.abort();
		this.#retryAbortController = controller;
		const otherwiseExcluded = (candidate: RouteCandidate): boolean =>
			this.#dispatchesOn(candidate.model, serving) || request.excludes?.(candidate) === true;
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
			held = model =>
				(signerRetryRemains || refusalKeepsCredit) &&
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
				excludes: candidate => otherwiseExcluded(candidate) || held(candidate.model),
				// A walk that passes over a spent model ends a person's approval of the reserve, as the check before a
				// model call does when it reads one: the reserve is asked about again.
				admits:
					admits &&
					(async (candidate, candidateSignal) => {
						const admitted = await admits(candidate, candidateSignal);
						if (admitted === false) this.#usageReserveApproval = undefined;
						return admitted;
					}),
				signal: controller.signal,
			});
		} finally {
			if (this.#retryAbortController === controller) this.#retryAbortController = undefined;
		}
		// The walk awaited the router: a policy that lost its attempt meanwhile records none of the walk.
		if (!this.#ownership.owns({ kind: "policy", attempt: options.attempt })) return "lost";
		if (answer.kind === "aborted" || controller.signal.aborted) return "cancelled";
		// A route the router passed over for its key alone (`none` names them) is skipped by
		// `hasRateLimitFallback` for the rest of the saga.
		if (answer.kind === "none") {
			for (const candidate of answer.keyless ?? []) {
				this.#retryWalkKeyless.add(formatModelStringWithRouting(candidate.model));
			}
		}
		// Waiting for a cooling alternate stays the rule — `retry.rateLimitWalksChain`'s contract is that a rate
		// limit reaches the chain after one request (bfe2b387), and rate-limit-failover.test.ts holds the release
		// to it. What the two cases disagreed about is the SIZE of the wait: a route cooling 1.5s under the
		// five-minute default is worth awaiting, while one cooling 120s against an 80s cap is a dead end, where
		// awaiting it announced a continuation that ended `model_cooldown` before it sent and the attempt the
		// policy had granted on the failed route would have been answered. So the failed route outranks a cooling
		// alternate only when that alternate cools past the wait this turn may take.
		const coolingUntilMs = answer.kind === "wait" || answer.kind === "blocked" ? answer.cooling.untilMs : undefined;
		const coolsPastTheCap =
			coolingUntilMs !== undefined && this.#waitCapMs() > 0 && coolingUntilMs - Date.now() > this.#waitCapMs();
		// The failed route outranks such a dead end where the policy has an answer of its own: it sends again
		// (`same`), or nothing but the cumulative wait budget stops it, and then the end must name that budget
		// (`end`, docs/non-compaction-retry-policy.md step 9; gated on `retriesFailedRoute` instead, the ladder
		// awaited the alternate and its cooldown stood in for the budget: OpenAI-family review, P2). It outranks it
		// too where only the budgets stop the next send on a route that a walk of this saga already handed back to
		// the policy (`#handedBackRoutes`): a usable route was left, the policy spent the turn's remaining attempts
		// there, and the attempt budget ends the turn with the provider's text (issue-2750's named-list row, kept
		// by E9's e925966339). Any other reason the policy will not send again (an attempt budget spent with no
		// route handed back, as when the first failure spends it; a wait past the cap; a refusal) leaves the
		// alternate's cooldown as what stops the turn: no usable route is left, so `await` ends it with the
		// retryable `model_cooldown` stop the RPC contract defines for that state (rpc-types.ts), as
		// model-route-rows.test.ts row (b) holds. Not gated at all, such a turn ended on the provider's error.
		const failedRouteOutranksAlternate =
			coolsPastTheCap &&
			(options.sendsAgainBeforeWaitBudget ||
				(options.sendsAgainBeforeBudgets && this.#handedBackRoutes.has(servingRouteKey(serving))));
		const outcome: RouteAfterFailure =
			answer.kind === "model"
				? "switch"
				: options.sameModelRetry
					? "same"
					: answer.kind !== "none" && !failedRouteOutranksAlternate
						? "await"
						: options.retriesFailedRoute
							? "same"
							: "end";
		// sami's same-model retry comes first: a route it retries next takes no cooldown, which the guard would hold
		// it by. Every other walk cools the failed route, also one that found no route to go to, except after a
		// `cyber_policy` refusal: its own walk skips the OpenAI routes (`refusal-walk.ts`), and nothing outlives it.
		// What the failure says decides the record's scope (`ModelRouter.recordFailure`): a model-wide failure
		// (`modelWideFailure`: a usage limit, an account-policy denial, a classifier refusal) cools every row of the
		// name; a failure of the route alone (a provider error, a timed rate limit) cools the serving route it came
		// from, so the record never holds the route the walk just chose, which is another serving route, and the
		// failed route is recorded whatever the walk went to.
		if (outcome === "same") return outcome;
		if (!AIError.isCyberPolicyRefusal(failed)) {
			this.#host
				.modelRouter()
				.recordFailure(
					serving,
					options.modelWideFailure ? { ...options.failure, modelWide: true } : options.failure,
				);
		}
		if (outcome === "end") {
			// The walk ended the retry before any run: the task's kept error goes with why no route could take it.
			const unresolved = this.#unresolvedFailure;
			if (answer.kind === "none" && answer.passedOver && unresolved?.error === failed) {
				unresolved.reason = `No route could take the retry: ${answer.passedOver}.`;
			}
			return outcome;
		}
		this.#lastFailureReason = `Request failed: ${failed.errorMessage ?? "provider returned an error without details"}`;
		// The saga does not go back to a fallback it walked away from, even once that route's cooldown ends: a turn
		// whose fallbacks keep failing ends. The requested model is held until the next walk (above).
		this.#heldRoutes.set(servingRouteKey(serving), formatModelStringWithRouting(serving));
		for (const candidate of candidates) {
			if (held(candidate.model)) {
				this.#heldRoutes.set(
					servingRouteKey(this.#adopted(candidate.model)),
					formatModelStringWithRouting(candidate.model),
				);
			}
		}
		if (answer.kind === "model" && creditHandle && canRedeem(answer.candidate.model)) {
			this.#activeFallbackCreditRedemption = {
				target: answer.candidate.model,
				handle: creditHandle,
				eligible: {
					provider: failed.provider,
					ids: creditTargets,
					baseUrl: answer.candidate.model.baseUrl,
				},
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
		if (this.#isCostCapHold(message)) return false;
		if (this.#hasReplayUnsafeOutput(message)) return false;
		// A content refusal/sensitivity stop is the model's decision, not a route
		// failure — switching to the base model would just re-trigger it.
		if (this.isClassifierRefusal(message)) return false;
		const id = this.#classifyRetryMessage(message);
		if (AIError.isContextOverflow(message, model.contextWindow ?? 0)) return false;
		if (AIError.is(id, AIError.Flag.UsageLimit)) return false;
		if (AIError.is(id, AIError.Flag.AuthFailed)) return false;
		// A thinking loop is a same-model resample signal, not a router fault, so a
		// base-model swap would abandon the loop-guard redirect (issue #8760).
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
	 * errors are not model faults), context overflow (compaction's job),
	 * classifier refusals (chain consult is handled on the retryable path with
	 * `pinFallback`), and turns that already emitted replay-unsafe output.
	 */
	isHardErrorFallbackEligible(message: AssistantMessage): boolean {
		if (message.stopReason !== "error") return false;
		if (this.#isUsagePreflightBlocked(message)) return false;
		if (this.#isCostCapHold(message)) return false;
		const model = this.#host.model();
		if (!model) return false;
		const immutableAnthropicThinkingError =
			model.api === "anthropic-messages" &&
			(message.errorStatus === 400 ||
				message.errorId === 400 ||
				message.errorMessage?.startsWith("400 ") === true) &&
			AIError.isImmutableLatestThinkingText(message.errorMessage ?? "");
		if (immutableAnthropicThinkingError) return false;
		const retrySettings = cfgRetry.get(this.#host.settings);
		if (!retrySettings.enabled || !retrySettings.modelFallback) return false;
		if (this.isClassifierRefusal(message)) return false;
		const id = this.#classifyRetryMessage(message);
		if (AIError.is(id, AIError.Flag.Abort) || AIError.is(id, AIError.Flag.UserInterrupt)) return false;
		if (!retryFallbackAdmits(retrySettings.fallbackOn, AIError.is(id, AIError.Flag.UsageLimit))) return false;
		// Text-ambiguous overflows waive the veto; usage-backed do not — see AIError.isTextAmbiguousContextOverflow (#9235).
		const contextWindow = model.contextWindow ?? 0;
		const textAmbiguousOverflow = AIError.isTextAmbiguousContextOverflow(id, message, contextWindow);
		if (!textAmbiguousOverflow && AIError.isContextOverflow(message, contextWindow)) {
			return false;
		}
		if (this.#hasReplayUnsafeOutput(message)) return false;
		const currentSelector = formatRetryFallbackSelector(model, this.#host.thinkingLevel());
		return this.retryFallbackChainKeys(currentSelector).some(
			role => this.findRetryFallbackCandidates(role, currentSelector).length > 0,
		);
	}

	/** Records that a runtime move left `fromSelector`; ignored unless `retry.fallbackNotice` is on. */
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

	/** `retry.maxDelayMs`: the longest single wait this turn may take, and so the longest cooldown worth awaiting. */
	#waitCapMs(): number {
		return cfgRetry.get(this.#host.settings).maxDelayMs;
	}

	#parseRetryAfterMsFromError(errorMessage: string, headerRetryAfterMs: number | undefined): number | undefined {
		// Single call into the provider-aware parser: it merges every supported
		// form (account resets, retry-after-ms, legacy retry-after /
		// x-ratelimit-reset text, the response's retry headers) by longest-wins,
		// so a shorter reset phrase can never shadow a longer retry signal.
		return extractProviderRetryHint(this.#host.model()?.provider, errorMessage, headerRetryAfterMs);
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
		const policy: { id?: number } = {};
		try {
			return await this.#applyRetryPolicy(message, options, policy);
		} catch (error) {
			// The policy's dead ends settle their own attempt, so a write that throws there has already closed it. A
			// throw anywhere else on the way, such as recording an attempt before its retry is scheduled, leaves the
			// attempt with this policy, and nothing else would close it.
			if (policy.id !== undefined) {
				await this.#closeOwned({ kind: "policy", attempt: policy.id }, (_settled, context) => ({
					end: { success: false, attempt: context.attempt, finalError: message.errorMessage },
				}));
			}
			throw error;
		} finally {
			// Its exit: an attempt the policy still owns (it forgot to settle or schedule) closes here.
			if (policy.id !== undefined) this.#step({ type: "policy-done", attempt: policy.id });
		}
	}

	/**
	 * Counts an attempt of the retry saga. Its first starts the saga: the per-saga counts reset, and the
	 * saga's promise, which waitForRetry() awaits, is made. One promise per saga: a saga whose end is
	 * still running has given up its resolver (#takeRetrySaga), so a saga that starts meanwhile makes a
	 * promise of its own. The attempt retries `failed`, the reply at `order`: a failed reply stays the task's
	 * outcome until a newer reply with output ({@link unresolvedRetryFailure}). Who answers for the attempt is
	 * the ownership's ({@link #beginAttempt}).
	 */
	#beginRetryAttempt(failed: AssistantMessage, order: AgentEventOrder): void {
		if (this.#retryAttempt === 0) {
			this.#genericAbortStreak = 0;
			this.#refusalRetries.clear();
		}
		this.#retryAttempt++;
		if (this.#retryAttempt === 1) this.#usageLimitFailedCredentialIds.clear();
		if (!this.#retryResolve) {
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#retryPromise = promise;
			this.#retryResolve = resolve;
		}
		if (failed.stopReason === "error") this.#unresolvedFailure = { order, error: failed };
	}

	/**
	 * The retry policy {@link #handleRetryableError} applies. A throw outside
	 * its dead ends leaves the attempt for the caller to close; the attempt's
	 * id goes in `policy` as it begins.
	 */
	async #applyRetryPolicy(
		message: AssistantMessage,
		options: RetryPolicyOptions | undefined,
		policy: { id?: number },
	): Promise<boolean> {
		const retrySettings = cfgRetry.get(this.#host.settings);
		if (this.#host.stopEnded(this.#host.activeRunGeneration()) || this.#host.isDisposed()) return false;
		// Where this decision's rows go, taken before anything here awaits: its own and those of its attempt's close.
		const place = this.#decisionPlace(message, options);
		// A reply answered the open retry: its end is published before this failure counts an attempt of its own.
		if (this.#answeredRetry) {
			await this.#publishAnsweredRetryBeforeAttempt();
			if (this.#host.stopEnded(this.#host.activeRunGeneration()) || this.#host.isDisposed()) return false;
		}
		// The Fireworks Fast→base degrade is an intrinsic model-selection safety net,
		// not a retry loop, so it runs even when the user disabled retries: it switches
		// the model once and lets the base turn proceed.
		if (!retrySettings.enabled && !options?.fireworksFastFallback) return false;
		// The failure's end awaited before it came here: the failure is decided here only while it is this decider's,
		// with no newer run's evidence after it and no newer live run that has not sent yet (the decision then parks on
		// that run). Nothing below awaits before the attempt begins.
		if (this.#decide(message, options, place) !== "eligible") return false;
		this.#walkExcludedProvider = undefined;
		const classifierRefusal = this.isClassifierRefusal(message);
		// OpenAI's `cyber_policy` refusal ends the request it answers; the rest of this saga's walk skips the OpenAI
		// and unknown-family routes (`refusal-walk.ts`). The saga ends with the turn, and the walk with it.
		const serving = this.#host.model();
		if (serving) this.#refusalWalk.note(serving, message);

		const generation = this.#host.promptGeneration();
		if (this.#retryAttempt === 0) this.#retryWalkKeyless.clear();
		const attemptId = this.#beginAttempt(message, options, place);
		if (attemptId === undefined) return false;
		policy.id = attemptId;
		const policyActor: RetryActor = { kind: "policy", attempt: attemptId };
		const policyGuard: JournalGuard = { owns: () => this.#ownership.owns(policyActor), place };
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
		const maxRetries = this.#isBoundedThinkingStreamClose(message)
			? Math.min(retrySettings.maxRetries, 1)
			: retrySettings.maxRetries;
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
		const retryBudgetExhausted =
			this.#retryAttempt > maxRetries ||
			keyCommandCapReached ||
			this.#genericAbortStreak > GENERIC_ABORT_MAX_RETRIES;

		const errorMessage = message.errorMessage || "Unknown error";
		const id = this.#classifyRetryMessage(message);
		const requestProvider = (message as IssuedProviderAssistantMessage)[kUsageLimitRequestProvider];
		const oldProviderLimitFor = (model: Model | undefined): boolean =>
			requestProvider !== undefined &&
			model !== undefined &&
			AIError.is(id, AIError.Flag.UsageLimit) &&
			this.#sessionLeftProvider(requestProvider, message, model);
		const preserveFailedTurn =
			options?.preserveFailedTurn === true ||
			options?.continueCommittedText === true ||
			((classifierRefusal || AIError.is(id, AIError.Flag.MalformedFunctionCall) || AIError.retriable(id)) &&
				this.#unexecutedToolCallsReplaySafe(message));
		const rateLimitReason = parseRateLimitReason(errorMessage, message.errorRetryAfterMs);
		// An HTTP 429 that is not a usage limit is a rate limit. Its window clears
		// on this model, while a step down the chain sends the whole context to a
		// model whose prompt cache holds none of it, and the step back sends it
		// again. So the chain consult below waits on this model until its attempts
		// are spent or the stated wait is past retry.maxDelayMs, and never walks
		// for a context larger than retry.rateLimitFallbackMaxContextTokens.
		const rateLimited = this.#isRateLimit(message, id);
		// retry.rateLimitWalksChain opts out of that wait: a rate limit is a cap the
		// next attempt on this model re-hits, so it walks the chain at once and
		// skips the signed-thinking deferral in #tryRetryModelFallback too. A chain
		// entry may sit under a different cap; when it shares this one, its own
		// failure walks the chain on.
		const sourceRateLimited =
			retrySettings.rateLimitWalksChain &&
			(message.errorStatus === 429 || rateLimitReason === "RATE_LIMIT_EXCEEDED");
		const staleOpenAIResponsesReplayError = AIError.is(id, AIError.Flag.StaleResponsesItem);
		const accountPolicyDenial = AIError.is(id, AIError.Flag.AccountPolicy);
		let recordedUsageLimitOutcome = await this.#usageLimitOutcomes.get(message);
		if (this.#policyLost(attemptId, options)) return false;
		let staleUsageLimit = oldProviderLimitFor(this.#host.model());
		if (staleUsageLimit) recordedUsageLimitOutcome = undefined;
		let parsedRetryAfterMs = staleUsageLimit
			? undefined
			: this.#parseRetryAfterMsFromError(errorMessage, message.errorRetryAfterMs);
		let parsedRetryAtMs = parsedRetryAfterMs === undefined ? undefined : Date.now() + parsedRetryAfterMs;
		// A held wire failure takes full jitter, not the narrow band: every
		// session streaming through one gateway loses its stream in the same
		// millisecond when that gateway restarts, and they must not all replay
		// in the same quarter-window.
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
				const resetAbortController = new AbortController();
				this.#retryAbortController?.abort();
				this.#retryAbortController = resetAbortController;
				const startedAtMs = Date.now();
				try {
					for (let attempt = 0; ; attempt++) {
						const result = await this.#host.maybeAutoRedeemReset(parsedRetryAtMs);
						resetAbortController.signal.throwIfAborted();
						if (this.#policyLost(attemptId, options)) return false;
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
						if (this.#policyLost(attemptId, options)) return false;
					}
				} catch (error) {
					if (!resetAbortController.signal.aborted) throw error;
					if (this.#retryAbortController !== resetAbortController) {
						this.#policyLost(attemptId, options);
						return false;
					}
					return this.#endCancelledRetry(message, this.#retryCancelStopsTurn, attemptId, options);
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
			const rotateAbortController = new AbortController();
			this.#retryAbortController?.abort();
			this.#retryAbortController = rotateAbortController;
			try {
				switchedCredential = (
					await this.#host.modelRegistry.authStorage.limits.rotate(currentModel.provider, this.#host.sessionId(), {
						error: errorMessage,
						retryAfterMs: message.errorRetryAfterMs,
						modelId: currentModel.id,
						signal: rotateAbortController.signal,
						waitForSibling: rotationsRemaining > 0,
					})
				).switched;
				// Rotation is advisory: expired blocks or a repeatedly offered sibling
				// must not retry beyond one pool traversal in this saga.
				switchedCredential &&= rotationsRemaining > 0;
				if (this.#policyLost(attemptId, options)) return false;
			} catch (error) {
				if (!rotateAbortController.signal.aborted) throw error;
				if (this.#retryAbortController !== rotateAbortController) {
					this.#policyLost(attemptId, options);
					return false;
				}
				return this.#endCancelledRetry(message, this.#retryCancelStopsTurn, attemptId, options);
			} finally {
				if (this.#retryAbortController === rotateAbortController) this.#retryAbortController = undefined;
			}
			if (switchedCredential) delayMs = 0;
		}
		// A thinking-loop abort is not a provider failure — it is the loop guard
		// asking for a same-model resample, paired with a hidden
		// `thinking-loop-redirect` notice that only makes sense on the model that
		// looped. Walking `fallbackChains` (or parking the selector on a cooldown)
		// would swap a healthy planning turn to another family based on chain
		// contents, not model health (issue #8760). Keep it on the same model; the
		// retry budget still bounds a genuinely stuck stream.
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
		// An account out of money has no reset to wait for: the QUOTA_EXHAUSTED
		// heuristic backoff is a guess at a clock that does not exist, and a
		// `retry.maxDelayMs` set at or above it (the 30-minute default ceiling
		// users raise) would sleep through the whole guess. Surface the provider
		// error instead, so the user tops up and the error frame's Retry
		// re-attempts at once rather than idling in a retry the session cannot
		// finish.
		const billingCap = isBillingCapUsageLimit(message.errorStatus, errorMessage);
		const exceedsDelayCap = (waitMs: number): boolean => {
			if (billingCap && !staleUsageLimit) return true;
			const waitForUsageReset =
				retrySettings.waitForUsageReset === true &&
				recordedUsageLimitOutcome !== undefined &&
				(parsedRetryAfterMs !== undefined || recordedUsageLimitOutcome.reportResetAtMs !== undefined) &&
				effectiveUsageLimitWaitMs !== undefined &&
				waitMs <= effectiveUsageLimitWaitMs;
			return maxDelayMs > 0 && waitMs > maxDelayMs && !waitForUsageReset;
		};

		const creditBalanceRejection = AIError.isCreditBalanceTooLow(message.errorStatus, errorMessage);
		// A classifier refusal is retried on its model before the walk below leaves it, by rule:
		// up to CLASSIFIER_REFUSAL_SAME_MODEL_RETRIES times for each model, inside the retry
		// budget. Whether the same request is then answered varies (see refusal-retries.ts for
		// the measurements and the provider's contrary guidance), so the count stays small.
		// Every category and shape of refusal takes this path. A model the walk has already
		// left after a refusal is not asked again in the saga. There is nothing to wait out, so
		// the retry goes at once.

		// Whether this failure asks to be retried later: the chain consult below must know, or it cools the failing
		// route as the turn's last one and the retry this policy then grants waits that cooldown out (OpenAI-family
		// review of this commit, P1: a 429 with no Retry-After put the only route on a 300-second cooldown).
		const retryLater = this.#asksToBeRetriedLater(
			message,
			id,
			parsedRetryAfterMs,
			billingCap || creditBalanceRejection,
		);
		// The wait this attempt would take, the figure the policy's own cap reads below.
		const plannedDelayMs = Math.max(
			usageLimitWaitMs === undefined && parsedRetryAfterMs && parsedRetryAfterMs > delayMs
				? parsedRetryAfterMs
				: delayMs,
			// The credit wait below never drops under its floor, so a cap below it ends the turn.
			creditBalanceRejection ? AIError.CREDIT_BALANCE_BACKOFF_MS : 0,
		);
		// No branch below prohibits another send to the failed route: a refusal or an account-policy denial that
		// only a switch recovers, a consult entered for a switch on an error the classifier would not retry, and a
		// wait past the per-wait cap, which ends the turn instead of sleeping.
		const sendNotProhibited =
			!classifierRefusal &&
			!accountPolicyDenial &&
			!((options?.fireworksFastFallback || options?.hardErrorFallback) && !this.isRetryableError(message)) &&
			!exceedsDelayCap(plannedDelayMs);
		// The renewal the budget branch grants a retry-later failure. A wait of nothing is not a wait: a zero
		// backoff would renew the attempt budget while adding nothing to the time budget, so neither bound could
		// ever be reached.
		const retryLaterRenewsBudget = retryLater && plannedDelayMs > 0;
		const retryLaterWaitBudgetLeft =
			retrySettings.retryAfterTotalWaitMs <= 0 || this.#retryLaterWaitedMs < retrySettings.retryAfterTotalWaitMs;
		/**
		 * The one answer to "will this policy send to this route again?", and the only thing the router's
		 * same-route decision reads. Three reviews found three ways for the two to disagree — a spent attempt
		 * budget the retry-later lane renews, a wait past the per-wait cap, a spent cumulative wait budget — each
		 * of which cooled, or kept, a route against what the policy then did. Every branch below that prohibits
		 * another send belongs in this one value, so the next one added cannot drift from it.
		 */
		const sendsAgainBeforeWaitBudget = sendNotProhibited && (!retryBudgetExhausted || retryLaterRenewsBudget);
		const policySendsAgain = sendsAgainBeforeWaitBudget && (!retryLater || retryLaterWaitBudgetLeft);
		let sameModelRefusalRetry = false;
		if (classifierRefusal && currentSelector && !retryBudgetExhausted) {
			const refusalKey = this.#refusalWalkKey(currentSelector);
			const refusalRetries = this.#refusalRetries.get(refusalKey) ?? 0;
			if (!this.#refusalWalkTried.has(refusalKey) && refusalRetries < CLASSIFIER_REFUSAL_SAME_MODEL_RETRIES) {
				this.#refusalRetries.set(refusalKey, refusalRetries + 1);
				sameModelRefusalRetry = true;
				delayMs = 0;
			}
		}

		if (!staleOpenAIResponsesReplayError && !switchedCredential && !sameModelRefusalRetry && currentSelector) {
			// The retry budget bounds same-model retries against a failing provider. It does
			// not bound a classifier refusal's walk: once the refused model's own retries above
			// are spent, the next model in the chain is one request away and often answers, and
			// stopping the walk at the budget would end the turn with models left untried.
			//
			// The budget was also what terminated the walk: `retryFallbackChainKeys`
			// consults the current model's own chain as well as the pinned one, so chains
			// that name each other alternate rather than loop in place, and every hop used
			// to spend an attempt. The walk is bounded here instead — a refusal walks to any
			// one model at most once per turn, so A -> B -> A terminates whatever the
			// chains say.
			const refusalWalkKey = this.#refusalWalkKey(currentSelector);
			const refusalWalkRepeats = classifierRefusal && this.#refusalWalkTried.has(refusalWalkKey);
			// Whether the code below makes another attempt on this model that can
			// succeed. Each term is a branch below that, with no switch, ends the turn
			// instead: a spent budget, a refusal or account-policy denial, a
			// hard-error or Fast-degrade consult the classifier would not retry, a
			// wait past the fail-fast cap.
			// The same decision the router is given, with attempts left: what the chain consult defers for. As its
			// own expression it carried a second opinion that three paths (`rateLimitHoldsModel`, the signer hold,
			// `#routeAfterFailure`'s ladder) then read over the predicate (OpenAI-family review, P1).
			const sameModelRetryAvailable = policySendsAgain && !retryBudgetExhausted;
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
					!waitForSiblingCredential &&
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
				// After a long usage limit, every run of the saga passes over that provider's models.
				if (longUsageLimitFallback) this.#walkExcludedProvider = currentModel.provider;
				// A usage-limit wait already knows when this provider can serve
				// the session again (report reset, merged credential block,
				// sibling unblock); cooling down for less sends the return back
				// to a still-exhausted primary. A switched credential means a
				// sibling is free now, and that wait covers only the spent one.
				const usageCooldownMs = recordedUsageLimitOutcome?.switchedCredential ? undefined : usageLimitWaitMs;
				routeAfterFailure = await this.#routeAfterFailure(message, currentModel, {
					sameModelRetry: deferToSameModel && !retryBudgetExhausted,
					retriesFailedRoute: policySendsAgain,
					sendsAgainBeforeWaitBudget,
					sendsAgainBeforeBudgets: sendNotProhibited,
					// A classifier refusal cools the refused route like any failure that walks, for the fixed time.
					failure: classifierRefusal
						? { cause: "refusal", errorMessage }
						: {
								cause: AIError.is(id, AIError.Flag.UsageLimit) ? "usage" : "error",
								retryAfterMs: usageCooldownMs ?? parsedRetryAfterMs,
								errorMessage,
							},
					// What holds for every row of the model, so the walk records it whatever row it chose: the account's
					// usage limit, an account-policy denial, and a classifier refusal of this content.
					modelWideFailure: AIError.is(id, AIError.Flag.UsageLimit) || accountPolicyDenial || classifierRefusal,
					refusalWalk: classifierRefusal,
					preserveFailedTurn,
					attempt: attemptId,
				});
				if (this.#policyLost(attemptId, options)) return false;
				if (routeAfterFailure === "cancelled") {
					return this.#endCancelledRetry(message, this.#retryCancelStopsTurn, attemptId, options);
				}
				switchedModel = routeAfterFailure === "switch" || routeAfterFailure === "await";
				// A walk that answered `same` handed this route back to the policy, whose budgets now end the turn here.
				if (routeAfterFailure === "same") this.#handedBackRoutes.add(servingRouteKey(currentModel));
				else this.#handedBackRoutes.clear();
			}
			if (switchedModel) {
				this.#usageLimitFailedCredentialIds.clear();
				delayMs = 0;
			} else if (usageLimitWaitMs === undefined && parsedRetryAfterMs && parsedRetryAfterMs > delayMs) {
				delayMs = parsedRetryAfterMs;
			}
		}

		// An empty prepaid balance lifts within minutes: wait at least 30 seconds
		// and add jitter after any provider hint has selected the effective
		// minimum. A fallback changes models immediately and skips this wait.
		if (!switchedModel && creditBalanceRejection) {
			delayMs = calculateCreditBalanceBackoffMs(
				Math.max(delayMs, AIError.CREDIT_BALANCE_BACKOFF_MS),
				retrySettings.maxDelayMs,
			);
		}

		// A failure that asks to be retried later outlives the attempt budget: what bounds it is time
		// (`retry.retryAfterTotalWaitMs`, checked below with the final delay in hand), not a count of attempts. The
		// chain consult above still ran, so a route that can serve now is taken first; only when none could is the
		// same model given another budget. Everything else ends here as before.
		if (retryBudgetExhausted && staleUsageLimit) {
			// The spent attempts and their backoff belong to the replaced provider.
			// Give the selected model its first request without inheriting the old
			// provider's fail-fast cap or reset window.
			this.#retryAttempt = 1;
			delayMs = 0;
			// The attempt budget renews on everything the decision holds except the wait budget, because the end
			// that the wait budget causes is the terminal check below, which names it. The router is given the
			// whole decision, so the route is already cooling while this renewal runs.
		} else if (retryBudgetExhausted && sendsAgainBeforeWaitBudget && !switchedModel && !switchedCredential) {
			this.#retryAttempt = 1;
			this.#usageLimitFailedCredentialIds.clear();
		} else if (retryBudgetExhausted) {
			if (!switchedModel && !switchedCredential) {
				const attempt = this.#retryAttempt - 1;
				AIError.editErrorText(
					message,
					text =>
						`Retry budget exhausted after ${attempt} ${attempt === 1 ? "retry" : "retries"}: ${text || "Unknown error"}`,
				);
				await this.#closeOwned(policyActor, () => ({
					end: {
						success: false,
						attempt,
						finalError: errorMessage,
						kind: retryFailureKind(id),
						resetAtMs: providerStatedResetAtMs(parsedRetryAtMs, recordedUsageLimitOutcome),
					},
					record: { terminalTurn: message, retryErrors: { status: "superseded" } },
				}));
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
			((classifierRefusal && !sameModelRefusalRetry) || accountPolicyDenial) &&
			!switchedCredential &&
			!switchedModel
		) {
			// A prior attempt of this sequence announced `auto_retry_start`, but this attempt is not going to retry:
			// the sequence closes with its own `auto_retry_end` so subscribers tracking retry-outstanding state (e.g.
			// suppressing a duplicate error toast) don't stay latched on an announcement that never resolves. A first,
			// never-announced attempt closes quietly.
			const attempt = this.#retryAttempt - 1;
			await this.#closeOwned(policyActor, settled =>
				settled.announced
					? {
							end: { success: false, attempt, finalError: errorMessage, kind: retryFailureKind(id) },
							record: { terminalTurn: message },
						}
					: {},
			);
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
			const attempt = this.#retryAttempt - 1;
			await this.#closeOwned(policyActor, settled =>
				settled.announced
					? {
							end: { success: false, attempt, finalError: errorMessage, kind: retryFailureKind(id) },
							record: { terminalTurn: message },
						}
					: {},
			);
			return false;
		}

		// The fail-fast cap (`exceedsDelayCap`, defined above the chain consult).
		if (exceedsDelayCap(delayMs) && !switchedCredential && !switchedModel) {
			const attempt = this.#retryAttempt;
			await this.#closeOwned(policyActor, () => ({
				end: {
					success: false,
					attempt,
					// A billing cap has no wait to report — the account is out of
					// money — so the message the user acts on is the provider's own.
					finalError: billingCap
						? errorMessage
						: `Provider requested ${Math.ceil(delayMs)}ms wait, exceeds retry.maxDelayMs (${maxDelayMs}ms). Original error: ${errorMessage}`,
					kind: retryFailureKind(id),
					resetAtMs: providerStatedResetAtMs(parsedRetryAtMs, recordedUsageLimitOutcome),
				},
				record: { terminalTurn: message },
			}));
			return false;
		}

		// The cumulative bound on a failure that asks to be retried later, the one thing that ends such a turn:
		// `retry.retryAfterTotalWaitMs`, measured from this saga's first such wait. It counts the time already
		// waited, not the wait about to be taken, so a stated wait longer than the whole bound is still taken once
		// (what bounds a single wait is `retry.maxDelayMs`) and the turn never ends having waited for nothing. The
		// failed turn keeps the provider's own status and text — a reader, and a parent reading a subagent's end,
		// must still see the rate limit — and why the run stopped waiting rides with the saga's end and the kept
		// failure.
		if (retryLater && !switchedCredential && !switchedModel) {
			const totalWaitMs = retrySettings.retryAfterTotalWaitMs;
			const waitedMs = this.#retryLaterWaitedMs;
			// The wait about to be taken joins the total once this attempt goes on, so the count is of waits slept.
			if (totalWaitMs <= 0 || waitedMs < totalWaitMs) this.#retryLaterWaitedMs += Math.max(0, delayMs);
			if (totalWaitMs > 0 && waitedMs >= totalWaitMs) {
				const attempt = this.#retryAttempt;
				const reason = `The provider asked this run to wait, and it has slept ${Math.round(waitedMs / 1000)}s waiting it out, past retry.retryAfterTotalWaitMs (${totalWaitMs}ms). The assignment did not fail.`;
				// The terminal reason, over any note an earlier route refusal left: a parent reading the child's
				// stderr must see why the run stopped waiting, not which credential the fallback lacked
				// (OpenAI-family review of this commit, P2).
				const unresolved = this.#unresolvedFailure;
				if (unresolved?.error === message) unresolved.reason = reason;
				await this.#closeOwned(policyActor, () => ({
					end: {
						success: false,
						attempt,
						finalError: `${reason} Original error: ${errorMessage}`,
						kind: retryFailureKind(id),
						resetAtMs: providerStatedResetAtMs(parsedRetryAtMs, recordedUsageLimitOutcome),
					},
					// As the spent-budget end does: this terminal failure supersedes the attempts recorded before it.
					record: { terminalTurn: message, retryErrors: { status: "superseded" } },
				}));
				return false;
			}
		}

		await this.#recordPendingRetryError(message, id, { switchedCredential, switchedModel, delayMs }, policyGuard);
		if (this.#policyLost(attemptId, options)) return false;
		if (preserveFailedTurn) this.#keepTurn(message);
		// Quota resets elapse while the machine sleeps; capture the deadline before event delivery.
		const usageResetDeadline = AIError.is(id, AIError.Flag.UsageLimit) ? Date.now() + delayMs : undefined;

		// Registered before the retry is announced: an `abortRetry()` from an `auto_retry_start` listener
		// (the user's Esc as the retry notice appears) cancels this retry instead of finding none.
		const retryAbortController = new AbortController();
		this.#retryAbortController?.abort();
		this.#retryAbortController = retryAbortController;
		this.#retryGeneration = generation;
		this.#step({ type: "announced", attempt: attemptId });
		await this.#host.emitSessionEvent({
			type: "auto_retry_start",
			attempt: this.#retryAttempt,
			maxAttempts: maxRetries,
			delayMs,
			errorMessage,
			errorId: message.errorId,
		});
		if (this.#policyLost(attemptId, options)) return false;
		if (this.#host.stopEnded(generation) || this.#host.promptGeneration() !== generation) {
			// A newer prompt alone supersedes the retry: the turn goes on in that prompt.
			return this.#endCancelledRetry(
				message,
				this.#host.stopEnded(generation) && this.#retryCancelStopsTurn,
				attemptId,
				options,
			);
		}
		if (retryAbortController.signal.aborted) {
			if (this.#retryAbortController !== retryAbortController) {
				this.#policyLost(attemptId, options);
				return false;
			}
			return this.#endCancelledRetry(message, this.#retryCancelStopsTurn, attemptId, options);
		}

		// Resolved stream-stall tools and proven-unexecuted malformed/refused
		// calls keep their assistant/result pair. Continuation then sees explicit
		// synthetic results and cannot repeat a side effect.
		if (!preserveFailedTurn) {
			this.removeAssistantMessageFromActiveContext(message, "auto-retry");
			// No later live request holds the turn, and a retry that ends without an answer (cancelled during the
			// wait, or failed locally) records nothing on it: record the drop now, without delaying the wait.
			this.recordDroppedTurn(message).catch(error =>
				logger.debug("Recording a turn auto-retry dropped failed", { error: String(error) }),
			);
		}

		// A thinking/response loop retried into identical context loops again. Inject a
		// hidden redirect so the retried turn sees a directive to break the repeated
		// pattern instead of re-sampling the same stalled reasoning.
		this.#maybeInjectThinkingLoopRedirect(id, policyGuard);
		this.#maybeInjectMalformedFunctionCallRedirect(id, maxRetries, preserveFailedTurn, switchedModel);

		// Quota waits follow the wall clock; ordinary backoff stays monotonic.
		try {
			if (usageResetDeadline !== undefined) {
				await sleepUntil(usageResetDeadline, retryAbortController.signal);
			} else {
				await sleepLong(delayMs, retryAbortController.signal);
			}
		} catch {
			if (this.#retryAbortController !== retryAbortController) {
				this.#policyLost(attemptId, options);
				return false;
			}
			// Aborted during sleep - emit end event so UI can clean up
			return this.#endCancelledRetry(message, this.#retryCancelStopsTurn, attemptId, options);
		}
		if (this.#policyLost(attemptId, options)) return false;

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

		// The continuation owns the attempt once scheduled; a policy that lost it schedules nothing.
		if (!this.#scheduleRetryContinue(message, generation, retryAbortController, attemptId)) {
			this.#policyLost(attemptId, options);
			return false;
		}
		return true;
	}

	/**
	 * Retries via continue() outside the agent_end event callback chain. Once scheduled (`scheduled`) the continuation
	 * owns attempt `attempt` until a run claims the agent for it (`claimed`, a coalesced claim too, with the id it was
	 * registered with), and each of its exits reports with that id (`continuation-done`, exactly one terminal callback):
	 * a continuation that is skipped, fails locally or ends without starting a run closes the attempt it still owns.
	 * Otherwise auto_retry_end never fires, retryPromise stays pending, and the in-flight prompt() (and the TUI retry
	 * indicator) hang forever. Returns false, scheduling nothing, when policy `attempt` no longer owns its attempt.
	 */
	#scheduleRetryContinue(
		message: AssistantMessage,
		generation: number,
		retryAbortController: AbortController,
		attempt: number,
	): boolean {
		if (this.#step({ type: "scheduled", attempt }).answer.kind === "ignored") return false;
		this.#retriedTurn = message;
		const continuation: RetryActor = { kind: "continuation", attempt };
		const ended = (how: string, close: SagaCloser): void => {
			this.#step({ type: "continuation-done", attempt }, close).closed?.catch(error =>
				logger.error(`Closing a retry saga after its continuation ${how} threw`, {
					error: error instanceof Error ? error.message : String(error),
				}),
			);
		};
		try {
			this.#host.scheduleAgentContinue({
				source: "automatic-retry",
				delayMs: 1,
				generation,
				// The retry sends again the input its failed turn answered: replies from outside the runs that arrived
				// after that turn stay in the live context and go out in none of its requests.
				requestHistory: withoutTrailingRepliesOutsideRuns,
				// The run this continuation claims the agent with owns the attempt.
				claim: { retryAttempt: attempt },
				shouldContinue: () => this.#ownership.owns(continuation) && !retryAbortController.signal.aborted,
				onSkip: reason =>
					ended("was skipped", (settled, context) => {
						// Skipped by a stop or a disposal: the attempt was cancelled. Skipped with no stop (the session was
						// rewriting its history, or dropped its post-prompt work): the retry failed locally.
						const cancelled =
							reason === "aborted" ||
							retryAbortController.signal.aborted ||
							this.#host.stopEnded(this.#host.activeRunGeneration()) ||
							this.#host.isDisposed();
						return cancelled
							? this.#cancelClose(
									settled,
									context,
									message,
									retryAbortController.signal.aborted && this.#retryCancelStopsTurn,
								)
							: this.#localFailureClose(context, message, "Scheduled retry was skipped");
					}),
				onError: error => ended("failed", (_settled, context) => this.#localFailureClose(context, message, error)),
				onCompleted: () =>
					ended("ended", (_settled, context) => ({
						...this.#localFailureClose(context, message, CONTINUATION_ENDED_WITHOUT_RUN),
						reason: `${CONTINUATION_ENDED_WITHOUT_RUN}.`,
					})),
			});
		} catch (error) {
			// The scheduler took the attempt at `scheduled` above, so a throw before it registered the request
			// would leave the continuation owning an attempt that reports nothing: the retry promise would stay
			// pending until a cancellation or a disposal. Close it here, as its own exits do (Anthropic-family
			// review of 9bf9797e, minor 1: a gap in the finally discipline, with no throw demonstrated).
			ended("could not be scheduled", (_settled, context) => this.#localFailureClose(context, message, error));
			throw error;
		}
		return true;
	}

	/**
	 * Closes the attempt policy `attempt` owns when its credential wait or backoff sleep was aborted, or a newer prompt
	 * superseded it. A user stop (`stopped`) ends the turn as well ({@link #recordStoppedTurn}); a process exit or a
	 * newer prompt leaves the turn as its failed attempt left it. A cancellation that closed the attempt first wrote its
	 * end already: then nothing more is written.
	 */
	async #endCancelledRetry(
		failed: AssistantMessage,
		stopped: boolean,
		attempt: number,
		options: RetryPolicyOptions | undefined,
	): Promise<false> {
		this.#retryAbortController = undefined;
		this.#retryGeneration = undefined;
		const { settled, closed } = this.#step({ type: "settle", actor: { kind: "policy", attempt } }, (done, context) =>
			this.#cancelClose(done, context, failed, stopped),
		);
		this.#noteOutcome(options, settled ? undefined : "superseded");
		await closed;
		return false;
	}

	/**
	 * The end of a cancelled attempt: the stop record of a stop (`stopped`) that found no run or run end owning it
	 * ({@link #recordStoppedTurn}, after `failed`), and `Retry cancelled` once its sequence announced a start.
	 */
	#cancelClose(
		settled: RetrySettlement,
		context: SettleContext,
		failed: AssistantMessage | undefined,
		stopped: boolean,
	): SagaClose {
		const owner = settled.owner.kind;
		const stopRecord = stopped && owner !== "run" && owner !== "end" ? failed : undefined;
		if (stopRecord) this.#stopRecordsTaken.add(stopRecord);
		return {
			stopRecord,
			end: settled.announced ? { success: false, attempt: context.attempt, finalError: RETRY_CANCELLED } : undefined,
		};
	}

	/**
	 * Ends a turn whose retry the user stopped with an aborted record after its failed
	 * attempt, as an abort during a request ends one. Stopping is the user's choice, so
	 * the turn is over: the attempt's key marker (`credentialUnavailable`) must not leave
	 * it for `omp --restore` to send again. The attempt is persisted first, so the record
	 * follows it in the session file.
	 */
	async #recordStoppedTurn(failed: AssistantMessage, guard: JournalGuard): Promise<void> {
		// Each record is checked as it is appended, after every wait before it: a close delayed past a newer turn's
		// input writes neither the failed attempt nor the abort record, so the old stop cannot become the newer turn's
		// last outcome. The attempt's own write moves the place past it, so the abort record finds the branch where the
		// attempt left it, and an input stored while the attempt's write waited stops the abort record.
		await this.#persistTerminalEmptyErrorTurn(failed, guard);
		this.#journal.appendTurn(guard, createTurnAbortRecord(failed, RETRY_CANCELLED, Date.now()));
	}

	/**
	 * Positional backstop for {@link removeAssistantMessageFromActiveContext}:
	 * when the identity check missed, the failed assistant turn is still the
	 * newest message before any replies from outside the runs, and the
	 * scheduled continue() would reject it. An error/aborted-stopped assistant
	 * turn is never legal continuation input and no recovery path wants it
	 * replayed on the wire, so drop it by position; any healthy turn is left
	 * untouched. Replies from outside the runs after it are no part of it and
	 * stay, as in {@link removeAssistantMessageFromActiveContext}.
	 */
	#stripFailedAssistantTail(): void {
		const messages = this.#host.agent.state.messages;
		let turnIndex = messages.length - 1;
		while (turnIndex >= 0 && isReplyOutsideRuns(messages[turnIndex]!)) turnIndex--;
		const turn = messages[turnIndex];
		if (turn?.role !== "assistant") return;
		if (turn.stopReason !== "error" && turn.stopReason !== "aborted") return;
		logger.debug("agent active context failed assistant tail stripped positionally", {
			stopReason: turn.stopReason,
			timestamp: turn.timestamp,
		});
		this.#host.agent.replaceMessages(withoutTurnAt(messages, turnIndex));
	}

	/**
	 * The end of an attempt whose scheduled continue() failed locally (no provider request was made). Mirrors the other
	 * retry dead-ends: the closing `auto_retry_end` so subscribers stop showing retry progress, and the release of the
	 * retry promise so the in-flight prompt() unwinds (issue #5382).
	 */
	#localFailureClose(context: SettleContext, message: AssistantMessage, error: unknown): SagaClose {
		// A route refusal before the retry's run (the usage check's `fail-closed` reserve policy, every route cooling):
		// the task's kept error goes with it.
		const unresolved = this.#unresolvedFailure;
		if (error instanceof ModelCooldownError && unresolved?.error === message) unresolved.reason = error.stop.reason;
		const localError = error instanceof Error ? error.message : String(error);
		return {
			end: {
				success: false,
				attempt: context.attempt,
				finalError: retryContinuationFailedLocally(localError, message),
			},
			record: { terminalTurn: message },
			// Any other local refusal (an assistant tail `continue` refuses, a skip) is why the kept failure's retry did
			// not run: it goes with that failure unless a cooldown's reason is there already.
			reason: `Retry continuation failed locally: ${localError}`,
		};
	}

	/**
	 * Inject a hidden redirect notice when a thinking/response loop is being retried, so
	 * the retried turn carries an instruction to break the repeated pattern instead of
	 * re-sampling the same stalled context. Injected on every {@link AIError.Flag.ThinkingLoop}
	 * retry (the failed assistant is dropped each attempt, so the notice does not accumulate
	 * unboundedly). No-op unless `id` carries the ThinkingLoop flag and the loop guard is
	 * enabled. The notice is generic on purpose — the detector's detail can quote raw model
	 * text, which must not be interpolated into a higher-priority developer message.
	 */
	#maybeInjectThinkingLoopRedirect(id: number, guard: JournalGuard): void {
		if (!AIError.is(id, AIError.Flag.ThinkingLoop)) return;
		if (cfgModelLoopGuardEnabled.get(this.#host.settings) !== true) return;
		const redirect: CustomMessage = {
			role: "custom",
			customType: THINKING_LOOP_REDIRECT_TYPE,
			content: thinkingLoopRedirectTemplate,
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		};
		this.#host.agent.appendMessage(redirect);
		this.#journal.appendCustomMessage(guard, redirect);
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
	 * Whether a stop of the generations up to `upToGeneration` ends the open retry ({@link abortRetry}). A stop cancels
	 * only work it ended. An open attempt records the generation it retries, so a retry opened by a run admitted while
	 * this stop unwinds — a newer generation — is left alone. Before any attempt is announced there is no such record,
	 * and a failed run awaiting its end would then have every end cancelled by a stop that did not end it: with no
	 * record, ask about the run whose events are being handled instead. A caller that names no generation ends
	 * whatever is open, as a disposal must.
	 */
	stopEndsRetry(upToGeneration: number | undefined): boolean {
		if (upToGeneration === undefined) return true;
		return (this.#retryGeneration ?? this.#host.activeRunGeneration()) <= upToGeneration;
	}

	/**
	 * Cancel an in-progress retry. The cancel stops the turn (the user's Esc, an
	 * abort) unless `cutOff`: a process exit or shutdown cuts the turn off instead,
	 * and `omp --restore` goes on with it as its failed attempt left it. Every live
	 * end routine and resume stops deciding and every parked failure is dropped; an
	 * attempt no live run owns closes now, and one a live run owns closes at that
	 * run's next exit with this intent, unless `final` (a disposal past its drain).
	 * A stop of earlier generations leaves a newer one's retry alone ({@link stopEndsRetry}).
	 */
	abortRetry(options: { cutOff?: boolean; final?: boolean; upToGeneration?: number } = {}): void {
		if (!this.stopEndsRetry(options.upToGeneration)) return;
		this.#retryCancelStopsTurn = options.cutOff !== true;
		this.#retryAbortController?.abort();
		this.#retryGeneration = undefined;
		this.#usageLimitFailedCredentialIds.clear();
		this.#step({ type: "cancel", stopped: options.cutOff !== true, final: options.final === true });
		// With no attempt open, no saga is left either: its walk and its promise go too.
		if (!this.#ownership.open) {
			this.#clearSagaWalk();
			this.#releaseRetryPromise();
		}
	}

	async #promptAgentWithIdleRetry(
		messages: AgentMessage[],
		options?: { toolChoice?: ToolChoice },
		onClaimed?: () => void,
		mayClaim?: () => boolean,
	): Promise<boolean> {
		const deadline = Date.now() + 30_000;
		for (;;) {
			// The claim boundary: nothing is awaited between this check and the claim.
			if (mayClaim && !mayClaim()) return false;
			// A claim whose synchronous prefix throws (busy agent, missing
			// model) returns an already-rejected promise. Probe for that
			// before firing `onClaimed`: a busy-retry parked behind an
			// autonomous run must not report that run's streaming as ours
			// going live. The rejection handler rethrows, so the error
			// still surfaces at the await below.
			let claimFailed = false;
			try {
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
	get hasAbortedToolCallTail(): boolean {
		const active = this.#host.agent.state.messages;
		if (abortedToolCallTail(active)) return true;
		// A trailing assistant message is authoritative for a live session: a
		// settled successful turn leaves nothing to retry.
		if (active[conversationEnd(active) - 1]?.role === "assistant") return false;
		// A restored session omits the failed turn (and its synthetic results)
		// from provider context, so — mirroring retry() — the persisted display
		// transcript decides whether a retryable tool-call tail exists. Its end
		// is all that decides, so no entry before the newest compaction is read.
		return abortedToolCallTail(this.#host.sessionManager.buildTranscriptSinceCompaction());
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
	 *
	 * When the failure is a fully failed/aborted tool batch with complete
	 * arguments (see {@link toolReplayStart}), the retry strips the failed
	 * results (and the aborted boundary) instead of the whole turn, leaving the
	 * tool-calling assistant as the tail — the continuation then re-executes
	 * the same tool calls directly rather than paying a model call to re-issue
	 * them.
	 *
	 * @returns true if retry was initiated, false if no failed turn to retry or agent is busy
	 */
	async retry(): Promise<boolean> {
		// Retry finds the failed turn's entry and its marks on the whole stored branch: the entries before the newest
		// compaction's cut are read first.
		if (this.#host.sessionManager.isHistoryLoaded?.() === false) await this.#host.sessionManager.loadHistory();
		if (this.#host.isStreaming() || this.#host.isCompacting() || this.isRetrying) return false;

		const messages = this.#host.agent.state.messages;
		// What each commit after an await checks: a newer prompt, a run, a change of the context this retry decided on
		// (the array, its length, its last message), or a retry that began meanwhile means the decision is stale, and
		// this retry writes nothing more.
		const generation = this.#host.promptGeneration();
		const length = messages.length;
		const last = messages[length - 1];
		const unchanged = (): boolean =>
			this.#host.promptGeneration() === generation &&
			!this.#host.isStreaming() &&
			this.#host.agent.state.messages === messages &&
			messages.length === length &&
			messages[length - 1] === last &&
			this.#retryPromise === undefined;
		// A restored session carries un-retried failed assistant turns (and paired synthetic tool results) on their
		// preceding messages via `kLeftOutTurns` (with `retry-replaced-turn` entries and `retryRecovery` already applied).
		// Read the same expanded conversation order as `prepareResume` so Retry never re-selects an already-replaced
		// reply or writes a duplicate marker. When the live context already dropped the failed turn (a payload-413 dead
		// end, an automatic retry whose wait was cancelled), the stored transcript decides, without the turns a Retry
		// or an automatic retry already replaced. `toolReplayAnchor` (what `omp --restore` predicts) takes the same
		// decision.
		const decision = retryDecision(messages, () => this.#retryableStoredAssistantTurn());
		if (decision === undefined) return false;
		// Waits first, then one synchronous commit under the snapshot: the branch move or mark, the replacement and the
		// schedule happen together, or nothing is written.
		const marked =
			decision.replayStart !== undefined
				? undefined
				: decision.turnEnd !== undefined
					? decision.selected
					: (decision.selected ?? decision.stored);
		// A tool replay's cut is checked at the place the stored branch ends once the batch's boundary is stored.
		const replay =
			decision.replayStart === undefined
				? undefined
				: { start: decision.replayStart, ...this.#toolReplayPlace(messages) };
		if (replay) {
			await replay.stored;
			const reading = this.#journal.settle(replay.place);
			if (reading) await reading;
		} else if (marked) await this.#recordRetryReplacedTurnReads(marked);
		if (!unchanged()) return false;
		if (replay) {
			// The intact failed batch is the tail (in a restored session too, whose boundary is already gone from
			// active context): replay the tools directly. A newer input stored past the decision's place makes it
			// stale, as a newer prompt does: nothing is written.
			if (!this.#stripForToolReplay(messages, replay.start, replay.place)) return false;
		} else if (decision.turnEnd !== undefined) {
			// Durably record that Retry replaced this failed turn so a later reopen
			// never resurrects it even when a non-turn custom row sits between them.
			if (decision.selected) this.#appendRetryReplacedEntry(decision.selected);
			// Remove the failed/aborted assistant message plus its synthetic tool
			// results (same as auto-retry does before re-attempting), found by the
			// calls they answer wherever they sit, keeping the replies from outside
			// the runs after the turn (also one between it and its results), the
			// turns it carries (on the message before it) and the trailing context
			// deliveries the continuation is sent with.
			const results = syntheticResultsOf(messages, decision.turnEnd);
			this.#host.agent.replaceMessages(
				withoutTurnAt(
					messages.filter(message => !results.has(message)),
					decision.turnEnd - 1,
				),
			);
		} else if (decision.selected) {
			this.#appendRetryReplacedEntry(decision.selected);
			const stripped = this.#removeSelectedLeftOutTurn(messages, decision.selected);
			if (stripped) this.#host.agent.replaceMessages(stripped);
		} else if (decision.stored) {
			// The live context holds nothing of the stored turn: only the mark goes.
			this.#appendRetryReplacedEntry(decision.stored);
		}
		// A fresh attempt with a fresh budget: an attempt still open closes quietly, and only an attempt that
		// announced nothing may close that way. `retry()` returns above while `isRetrying`, so an announced
		// attempt cannot reach this; the close says so rather than resting on that (Anthropic-family review of
		// 9bf9797e, minor 2).
		if (this.#ownership.open) {
			this.#step({ type: "settle", actor: { kind: "session" } }, settled =>
				settled.announced
					? { end: { success: false, attempt: this.#retryAttempt, finalError: RETRY_CANCELLED } }
					: {},
			);
		}
		this.#continuingCommittedText = false;

		// Re-attempt the turn
		// Named generation: this continuation carries on the work `retry()` has already rewritten
		// (`replaceMessages`, `#appendRetryReplacedEntry` above), so a skip decided against whatever
		// run happens to be live leaves the failed turn stripped from context with no re-attempt
		// while `retry()` still returns true.
		this.#host.scheduleAgentContinue({
			source: "manual-retry",
			delayMs: 1,
			generation: this.#host.promptGeneration(),
			// An operator's retry: the attempt still open closed above, and the turn starts a fresh one.
			claim: "none",
			// As the automatic retry does: the replies from outside the runs after the turn it asks again stay in the
			// live context and go out in none of its requests.
			requestHistory: withoutTrailingRepliesOutsideRuns,
		});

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
		await this.#recordRetryReplacedTurnReads(message);
		this.#appendRetryReplacedEntry(message, options);
	}

	/** Waits until `message`'s entry and its marks can be found: its persistence, and the whole stored branch. */
	async #recordRetryReplacedTurnReads(message: AssistantMessage): Promise<void> {
		try {
			await this.#host.waitForSessionMessagePersistence(message);
		} catch (err) {
			logger.debug("Retry replaced-turn persistence wait failed", {
				error: err instanceof Error ? err.message : String(err),
			});
		}
		// The turn's entry and its marks are found on the whole stored branch: the entries before the newest
		// compaction's cut are read first.
		if (this.#host.sessionManager.isHistoryLoaded?.() === false) await this.#host.sessionManager.loadHistory();
	}

	#assistantBranchEntry(branch: readonly SessionEntry[], message: AssistantMessage): SessionEntry | undefined {
		const persistedEntryId = this.#host.persistedAssistantEntryId(message);
		return (
			(persistedEntryId === undefined
				? undefined
				: branch.find(
						candidate =>
							candidate.id === persistedEntryId &&
							candidate.type === "message" &&
							candidate.message.role === "assistant",
					)) ??
			branch.findLast(
				candidate =>
					candidate.type === "message" &&
					candidate.message.role === "assistant" &&
					this.#isSameAssistantMessage(candidate.message as AssistantMessage, message),
			)
		);
	}

	#appendRetryReplacedEntry(message: AssistantMessage, options?: { dropped?: boolean }): void {
		const branch = this.#host.sessionManager.getBranchView();
		const entry = this.#assistantBranchEntry(branch, message);
		if (!entry) return;
		// One mark per drop: a turn an earlier entry already marks gets no second `dropped` entry.
		if (options?.dropped && this.#hasRetryReplacedEntry(branch, entry.id, true)) return;
		this.#journal.appendMark(
			HELD,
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
	 * Only the transcript's end decides, so no entry before the newest compaction is read.
	 */
	#retryableStoredAssistantTurn(): AssistantMessage | undefined {
		const selected = retryableTranscriptTurn(this.#host.sessionManager.buildTranscriptSinceCompaction());
		if (!selected) return undefined;
		const branch = this.#host.sessionManager.getBranchView();
		const entry = this.#assistantBranchEntry(branch, selected);
		if (!entry || this.#hasRetryReplacedEntry(branch, entry.id, false)) return undefined;
		return selected;
	}

	/**
	 * Removes only the specific failed assistant turn `selected` (and the results of its calls right after it,
	 * {@link isResultOfTurn}) from the carrier holding it in `messages`, leaving every earlier carried failure intact.
	 */
	#removeSelectedLeftOutTurn(
		messages: readonly AgentMessage[],
		selected: AssistantMessage,
	): AgentMessage[] | undefined {
		let changed = false;
		const next = messages.map(message => {
			const carried = getLeftOutTurns(message);
			if (!carried?.length) return message;
			const targetIndex = carried.findLastIndex(
				turn => turn.role === "assistant" && this.#isSameAssistantMessage(turn, selected),
			);
			if (targetIndex < 0) return message;
			let end = targetIndex + 1;
			while (end < carried.length && isResultOfTurn(selected, carried[end]!)) end++;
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
	 * Synchronous: the boundary's persistence is awaited before
	 * ({@link #awaitToolReplayBoundary}). The leaf moves only while the stored
	 * branch still ends at `place`, the decision's ({@link #toolReplayPlace}):
	 * a row kept past the anchor would sit between the calls and their re-run
	 * results, so a newer input stored since leaves the decision stale, and
	 * false is returned with nothing written.
	 */
	#stripForToolReplay(messages: readonly AgentMessage[], replayStart: number, place: JournalPlace): boolean {
		const anchor = messages[replayStart - 1] as AssistantMessage;
		const anchorEntry = this.#assistantBranchEntry(this.#host.sessionManager.getBranchView(), anchor);
		if (anchorEntry && !this.#journal.moveLeaf({ owns: HELD, place }, anchorEntry.id, false)) return false;
		this.#host.agent.replaceMessages(messages.slice(0, replayStart));
		return true;
	}

	/**
	 * A tool replay's decision's place ({@link JournalPlace}): where the stored branch ends once the failed batch's
	 * boundary (the aborted turn at the context's end) is stored. Read now when it is stored already, else in the step
	 * its persistence settles (`stored`), so a row stored during Retry's later waits is never read as the decision's.
	 */
	#toolReplayPlace(messages: readonly AgentMessage[]): { place: JournalPlace; stored: Promise<void> } {
		const stored = this.#awaitToolReplayBoundary(messages);
		const tail = messages[conversationEnd(messages) - 1];
		if (tail?.role !== "assistant" || this.#host.sessionMessageAlreadyPersisted(tail)) {
			return { place: this.#journal.here(), stored };
		}
		return { place: journalPlace(stored.then(() => this.#journal.branchEnd())), stored };
	}

	/** Waits for the persistence of the failed batch's boundary, the assistant turn at the context's end. */
	async #awaitToolReplayBoundary(messages: readonly AgentMessage[]): Promise<void> {
		const tail = messages[conversationEnd(messages) - 1];
		if (tail?.role !== "assistant") return;
		try {
			await this.#host.waitForSessionMessagePersistence(tail);
		} catch (err) {
			logger.debug("Tool replay: boundary persistence wait failed", {
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}
}
