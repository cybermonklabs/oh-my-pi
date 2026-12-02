import {
	type Agent,
	AgentBusyError,
	type AgentMessage,
	isSyntheticToolResultMessage,
	type ThinkingLevel,
} from "@oh-my-pi/pi-agent-core";
import type {
	AssistantMessage,
	AssistantRetryRecovery,
	AssistantRetryRecoveryKind,
	CodexCompactionContext,
	Effort,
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
import { shouldDropTruncatedThinkingOnlyAssistant } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { extractProviderRetryHint } from "@oh-my-pi/pi-ai/utils/retry-after";
import { fallbackCreditTargets } from "@oh-my-pi/pi-catalog/compat/fallback-credit";
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { isFireworksFastModelId, toFireworksBaseModelId } from "@oh-my-pi/pi-catalog/fireworks-model-id";
import { productIdentityKeys } from "@oh-my-pi/pi-catalog/identity";
import { modelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import { isUnexpectedSocketCloseMessage, logger, prompt, sleepLong, sleepUntil } from "@oh-my-pi/pi-utils";
import { isApiKeyCommandFailureMessage } from "../config/api-key-resolver";
import { type ModelRegistry, probeModelApiKey } from "../config/model-registry";
import { formatModelStringWithRouting, resolveModelOverride } from "../config/model-resolver";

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
import {
	AUTO_THINKING,
	type ConfiguredThinkingLevel,
	clampThinkingLevelToCeiling,
	modelSupportsEffortCeiling,
	resolveProvisionalAutoLevel,
	resolveThinkingLevelForModel,
} from "@oh-my-pi/pi-tui/thinking";
import type { EditModeSetting } from "../edit/settings";
import type { AgentSessionEvent } from "./agent-session-events";
import type { ResetRecoveryResult } from "./codex-auto-reset";
import { resolveCompactionMethodOrder } from "./compaction-methods";
import { cfgCompactionMethodOrder } from "./context-settings";
import { createTurnAbortRecord } from "./exit-diagnostics";
import type {
	InitialRetryFallbackState,
	UsageFallbackConfirmation,
	UsageFallbackConfirmer,
} from "./agent-session-types";
import { type CyberPolicyClosureApi, isRecordableCyberPolicyRefusal } from "./cyber-policy-closure";
import {
	assistantTurnProducedOutput,
	type CustomMessage,
	isEmptyAssistantStop,
	isEmptyErrorTurn,
	isUserAuthoredMessage,
	operatorTitleText,
} from "./messages";
import { CLASSIFIER_REFUSAL_SAME_MODEL_RETRIES } from "./refusal-retries";
import {
	type ActiveRetryFallbackState,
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
	type RetryFallbackRevertPolicy,
	type RetryFallbackSelector,
	resolveRetryFallbackChainKey,
	retryFallbackAdmits,
	retryFallbackThinkingLevel,
	type ServingModel,
	validateRetryFallbackChains,
} from "./retry-fallback-chains";
import { describeUsageFallback, usageFallbackCooldownEnd } from "./retry-fallback-reason";
import { CONTINUE_REMINDER_MESSAGE_TYPE, getLatestCompactionEntry, isTranscriptEntry } from "./session-context";
import { EPHEMERAL_MODEL_CHANGE_ROLE, type SessionEntry } from "./session-entries";
import type { SessionManager } from "./session-manager";
import { isUserQueuedMessage } from "./queued-messages";
import { sameMessageContent, sessionMessagePersistenceKey } from "./turn-persistence";
import { journalJudgmentUsage } from "../judgment";
import { classifyUnexpectedStop, isUnexpectedStopCandidate } from "./unexpected-stop-classifier";

import {
	cfgFeaturesUnexpectedStopDetection,
	cfgModelLoopGuardEnabled,
	cfgRetry,
	cfgRetryEnabled,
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
/**
 * How long the turn start waits again when the soonest cooldown it read has already ended but a
 * model still reads as held (a subagent's mirror of the cyber_policy hold hears of its end a moment
 * after the timer that ends it): a real timer, so the wait yields to the event loop and the notice
 * that ends the hold can arrive.
 */
const EXPIRED_COOLDOWN_RECHECK_MS = 25;
/** Retry attempts a statusless wire failure keeps on the same model before the fallback chain is consulted. */
const CONNECTION_FAILURE_CHAIN_HOLD_ATTEMPTS = 2;
/** Marker a provider's formatted failure event leaves on the persisted message, e.g. `(code=model_error)`. */
const PROVIDER_FAILURE_EVENT_CODE_RE = /\(code=[^)]+\)/;
const SIBLING_UNBLOCK_BUFFER_MS = 1_000;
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
 * End of the conversation in `messages`, before trailing context-only custom
 * messages: eval runtime snapshots (appended at startup and on display-context
 * rebuilds) and deliveries folded in without a turn — e.g. an `async-result`
 * landing while a user interrupt suppresses auto-resume. They trail a failed
 * turn without ending it. A user-authored custom prompt is conversation.
 */
function conversationEnd(messages: readonly AgentMessage[]): number {
	let end = messages.length;
	while (end > 0 && messages[end - 1].role === "custom" && !isUserAuthoredMessage(messages[end - 1])) end--;
	return end;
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

function syntheticToolResultTailStart(messages: readonly AgentMessage[]): number {
	let index = conversationEnd(messages);
	while (index > 0 && isSyntheticToolResultMessage(messages[index - 1])) {
		index--;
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

/** Whether `messages` ends in a failed/aborted turn whose most recent activity was a tool call. */
function abortedToolCallTail(messages: readonly AgentMessage[]): boolean {
	const turnEnd = retryableAssistantTurnEnd(messages);
	if (turnEnd === undefined) return false;
	// Synthetic tool results only ever trail a turn that emitted tool calls.
	if (isSyntheticToolResultMessage(messages[turnEnd])) return true;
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

/** The busy failure of a prompt that waited at least 30 s for another run to release the agent. */
export class PromptIdleWaitTimeoutError extends Error {
	constructor() {
		super("Timed out waiting for prior agent run to finish before prompting.");
		this.name = "PromptIdleWaitTimeoutError";
	}
}

/**
 * What {@link TurnRecovery.retry} does on `messages` (the active context): undefined when it finds no failed
 * or aborted turn to retry, neither at the end of `messages` nor at the end of the persisted display transcript
 * (`transcript`, read only when `messages` has none: a restored session already dropped the failed turn from
 * its context). Otherwise `turnEnd` is that turn's end in `messages` (undefined when only the transcript holds
 * it), and `replayStart` is the first failed result `retry()` strips to run the batch again
 * ({@link toolReplayStart}), or undefined when it asks the model again instead.
 */
function retryDecision(
	messages: readonly AgentMessage[],
	transcript: () => readonly AgentMessage[],
): { turnEnd: number | undefined; replayStart: number | undefined } | undefined {
	// A live context that ends on a continue reminder (its continuation was cancelled or failed locally) still holds
	// the kept turn before it: the retry continues from both, as it did when the reminder was a developer message,
	// instead of dropping the turn the reminder asks to pick up from.
	const turnEnd = endsOnContinueReminder(messages) ? undefined : retryableAssistantTurnEnd(messages);
	if (turnEnd === undefined && retryableAssistantTurnEnd(transcript()) === undefined) return undefined;
	return { turnEnd, replayStart: toolReplayStart(messages) };
}

/**
 * The reply whose batch {@link TurnRecovery.retry} runs again from `messages` (the active context),
 * or undefined when it runs none (it asks the model again, or finds nothing to retry): the anchor of
 * `retry()`'s own decision ({@link retryDecision}). `omp --restore` reads a batch's first run only when
 * this names the batch's reply on the context restore builds (`task/restore.ts`, `restoreRunsBatchAgain`).
 */
export function toolReplayAnchor(
	messages: readonly AgentMessage[],
	transcript: () => readonly AgentMessage[],
): AssistantMessage | undefined {
	const start = retryDecision(messages, transcript)?.replayStart;
	const anchor = start === undefined ? undefined : messages[start - 1];
	return anchor?.role === "assistant" ? anchor : undefined;
}

/** Result shape shared with automatic maintenance recovery. */
export interface RecoveryCompactionResult {
	continuationScheduled: boolean;
	automaticContinuationBlocked?: boolean;
	historyRewritten?: boolean;
}

type RequestBodyReadTimeoutRecovery = "not-applicable" | "handled-retry" | "handled-terminal";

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
	/** Whether streamed text has already been committed to the active output sink. */
	textOutputCommitted(): boolean;
	thinkingLevel(): ThinkingLevel | undefined;
	configuredThinkingLevel(): ConfiguredThinkingLevel | undefined;
	setThinkingLevel(level: ConfiguredThinkingLevel | undefined): void;
	/** Hard per-session effort ceiling; fallback recovery must never raise thinking above it. */
	thinkingLevelCeiling(): Effort | undefined;
	/** The session never switches to a retry fallback model (a per-call `model` subagent). */
	modelFallbackDisabled?(): boolean;
	/** The session tree's cyber-policy closure: fallback searches pass over the routes it closes. */
	cyberPolicyClosure?(): CyberPolicyClosureApi;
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
	emitSessionEvent(event: AgentSessionEvent): Promise<void>;
	/** Queues a hidden, agent-attributed context message for the session's next prompt (`retry.fallbackNotice`). */
	queueHiddenNextTurnMessage?(message: {
		customType: string;
		content: string;
		details?: Record<string, unknown>;
	}): Promise<void>;
	scheduleAgentContinue(options: {
		source: string;
		delayMs?: number;
		generation?: number;
		shouldContinue?: () => boolean;
		onSkip?: () => void;
		onError?: (error: unknown) => void;
	}): void;
	waitForSessionMessagePersistence(message: AgentMessage): Promise<void>;
	appendSessionMessage(message: AssistantMessage): void;
	persistedAssistantEntryId(message: AssistantMessage): string | undefined;
	sessionMessageAlreadyPersisted(message: AssistantMessage): boolean;
	setModelWithProviderSessionReset(model: Model): Promise<void>;
	/** Edit mode resolved for the active model and settings, captured before a fallback swap. */
	resolveActiveEditMode(): EditModeSetting;
	/**
	 * Rebuilds the model-dependent base system prompt after a swap. Retry fallback passes
	 * `retryFallback`, which rebuilds only for an edit-mode change so the cached prompt survives.
	 */
	syncAfterModelChange(previousEditMode: EditModeSetting, options?: { retryFallback?: boolean }): Promise<void>;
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
			/** Index of the configured compaction method to start from. */
			methodIndex?: number;
			/** Compacts with Auto-Compact off too (the fit for a fallback model, `#compactForFallback`). */
			fallbackFit?: boolean;
		},
	): Promise<RecoveryCompactionResult>;
	shakeForRequestBodyReadTimeout(generation: number): Promise<boolean>;
	withBashBranchTransition<T>(operation: () => T): T;
}

/** Construction-time retry state restored from model selection. */
export interface TurnRecoveryOptions {
	initialRetryFallback?: InitialRetryFallbackState;
	/** Skip construction-time fallback-chain validation; the owner runs {@link TurnRecovery.validateRetryFallbackChains}. */
	deferFallbackChainValidation?: boolean;
	/**
	 * The one chain key the session's own model walks: no model-selector, wildcard, other role or
	 * `default` chain applies to it. A hinted role (the advisor's) still resolves its own chain.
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

/**
 * Whether the last message of `branch`, tool results aside, is the assistant
 * entry `entryId` names or one whose message has `persistenceKey`: a rebuilt
 * context keeps a continue reminder only right after the turn it continues.
 */
function branchEndsOnTurn(
	branch: readonly SessionEntry[],
	entryId: string | undefined,
	persistenceKey: string,
): boolean {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index]!;
		if (!isTranscriptEntry(entry) || (entry.type === "message" && entry.message.role === "toolResult")) continue;
		if (entry.type !== "message" || entry.message.role !== "assistant") return false;
		return entry.id === entryId || sessionMessagePersistenceKey(entry.message) === persistenceKey;
	}
	return false;
}

/** How a retry saga's pending error entries are annotated when it closes. */
type RetryErrorCompletion = { status: "recovered"; supersedingMessage: AssistantMessage } | { status: "superseded" };

/** The `auto_retry_end` a closing retry saga publishes; its `retryErrors` come from the close itself. */
type RetrySagaEnd = Omit<Extract<AgentSessionEvent, { type: "auto_retry_end" }>, "type" | "retryErrors">;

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

/** A fallback candidate and the chain key it was found under. */
interface RetryFallbackEntry {
	role: string;
	selector: RetryFallbackSelector;
}

/**
 * The thinking level a fallback switch requests in place of the session's
 * when the fallback's selector names none. `level` may be `undefined`: a
 * switch onto a model with no thinking leaves no level, and the switch after
 * it takes none either.
 */
interface InheritedThinkingLevel {
	level: ConfiguredThinkingLevel | undefined;
}

/** The options of one fallback walk after a failed request. */
interface RetryModelFallbackOptions {
	excludeProvider?: string;
	preserveFailedTurn?: boolean;
	wrapAround?: boolean;
	/**
	 * This hop is a classifier-refusal walk. It gates only the refusal-credit
	 * hold: while the refusal's fallback credit is live (the refused message
	 * carries a credit handle that has not expired, and the refused model's
	 * catalog policy names at least one redemption target), the walk passes over
	 * a candidate that cannot redeem the credit when all of these hold, where
	 * "the turn" is the refused turn when the retry keeps it
	 * (`preserveFailedTurn`) and else the latest assistant turn before it: the
	 * candidate's API is `anthropic-messages`; the turn's API is
	 * `anthropic-messages`; the turn's provider is the candidate's; the turn's
	 * model is not the candidate; and the turn carries a thinking block with a
	 * non-blank signature or a redacted thinking block. It records each such
	 * candidate in the held entries that `#switchFromSpentFallback` searches last.
	 */
	refusalWalk?: boolean;
	/** The retry policy retries the failed model if this hop does not switch. */
	sameModelRetryAvailable?: boolean;
	/**
	 * This pass compacts for a candidate the context does not fit (`#compactForFallback`) instead of
	 * passing over it: the walk's second pass, after a first one took no candidate.
	 */
	compactUnfit?: boolean;
}

/** What the fallback walk hands over when it reaches a fallback whose usage is spent. */
interface SpentRetryFallback {
	/** The model the spent fallback's selector resolves to. */
	candidate: Model;
	/** The spent fallback's selector in the walk's chain. */
	selector: RetryFallbackSelector;
	/** The walk's chain key the spent fallback was found under. */
	role: string;
	/** The selector of the model the request failed on. */
	currentSelector: string;
	/** The message the searches fit the context without: the failed turn, unless the retry keeps it. */
	excludedMessage: AssistantMessage | undefined;
	/** The reason a switch records: the failed request's error. */
	reason: string;
	/** The candidates the refusal-credit hold passed over, in chain order. */
	heldEntries: readonly RetryFallbackEntry[];
	/** The provider whose models the walk passes over after a long usage limit; else undefined. */
	excludeProvider: string | undefined;
	/** True when the walk wraps around each chain to the entries before the failed model. */
	wrapAround: boolean;
	/** True once the walk is stale; a stale search ends the walk with no switch. */
	usageReadStale: () => boolean;
	/** Runs a read under the walk's abort controller, which `abortRetry()` stops. */
	withUsageReadSignal: <T>(read: (signal: AbortSignal) => Promise<T>) => Promise<T>;
	/**
	 * Hears of each entry the searches pass over for its cooldown, with the end of that cooldown
	 * (undefined when only the cyber_policy hold holds it), so the walk can wait for it.
	 */
	noteCooling: (endsAt: number | undefined) => void;
}

/** Owns terminal-stop recovery, automatic retries, and fallback routing. */
export class TurnRecovery {
	readonly #host: TurnRecoveryHost;
	readonly #unexpectedStopJudgeTimeoutMs: number;
	readonly #exclusiveRetryFallbackRole: string | undefined;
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
	 * The retry saga continues an answer a rate limit cut off after its text
	 * rendered ({@link RetryPolicyOptions.continueCommittedText}), so a rate
	 * limit on any attempt of it stays on this model: a continuation refused
	 * with an HTTP 429 at request time fails as a plain retryable error, and
	 * must not walk `retry.fallbackChains` with the cut-off answer. Any other
	 * refusal of a continuation (an overload, a server error, a usage limit)
	 * walks the chain as it would after a stream stall.
	 * Cleared when the saga ends (`resolveRetry()`, `#takeRetrySaga()`) and wherever `#retryAttempt` goes back to 0.
	 */
	#continuingCommittedText = false;
	#genericAbortStreak = 0;
	/**
	 * Selectors a classifier refusal has already moved off in the current retry saga; see the walk
	 * bound below. Cleared when the saga ends: in `resolveRetry()`, which every end of a saga goes through (an
	 * answer, the exhausted budget, a cancelled wait, an abort), and which an end that awaits calls as it takes the
	 * saga (`#takeRetrySaga()`), so no turn inherits another turn's walk and no ending saga clears a newer one's.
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
	 * Each model the current retry saga's walk left after a failure of any other kind, keyed as its
	 * cooldown is (`noteRetryFallbackCooldown`): by model and route (`formatModelStringWithRouting`),
	 * so another upstream route of the same model stays a candidate. No walk of the saga takes such a
	 * model again, so a turn tries each model of its chains at most once as a fallback, and chains that
	 * name each other (A -> B, B -> A) end the turn once every model failed, whatever the cooldowns are.
	 * The next turn returns to the primary once its cooldown ends. Cleared with `#refusalWalkTried`.
	 */
	readonly #failedModels = new Set<string>();
	/**
	 * The provider of a long usage limit when the walk after it switched with that provider passed
	 * over. It binds only the check before the call that switch leads to
	 * (`#maybeApplyUsageAwareFallback`), which passes over that provider's models too and clears it
	 * as it starts. Each retry policy clears it before its walk, and `resolveRetry()` clears it.
	 */
	#walkExcludedProvider: string | undefined;
	/**
	 * Same-model retries each model has had for a classifier refusal in the current retry saga,
	 * keyed as `#refusalWalkKey` keys `#refusalWalkTried`. Cleared when a saga starts (its first
	 * attempt in `#applyRetryPolicy`), not when one ends: a close that is still writing the
	 * outcome of the last saga when the next one starts would otherwise clear the new saga's
	 * counts in its `resolveRetry()`, and give a refused model more retries than the bound.
	 */
	readonly #refusalRetries = new Map<string, number>();
	/** Per-model account walk allowance, snapshotted once and cleared when the retry saga ends. */
	readonly #accountPolicyRotationsRemaining = new Map<string, number>();
	#requestBodyReadTimeoutRecoveryPromptSequence: number | undefined;
	#retryPromise: Promise<void> | undefined;
	#retryResolve: (() => void) | undefined;
	#activeRetryFallback: ActiveRetryFallbackState | undefined;
	/**
	 * The fallback record an explicit model change last cleared (`clearActiveRetryFallback` with
	 * `keepForRecord`), with the key (`formatModelStringWithRouting`) of the model it was serving then.
	 * An extension that moves the session off that model and records the fallback
	 * (`recordFallback`) gets it back, so its return still goes to the session's own primary.
	 */
	#clearedRetryFallback: { state: ActiveRetryFallbackState; servedKey: string } | undefined;
	#activeFallbackCreditRedemption?: {
		targetSelector: string;
		handle: AnthropicFallbackCreditHandle;
	};
	#usageReserveApproval: { model: string; sessionId: string } | undefined;
	#pendingRetryErrors: PendingRetryError[] = [];
	/**
	 * Failed turns kept in context to be continued from: by a retry
	 * (`preserveFailedTurn`), or by a stream-stall or malformed-call
	 * continuation outside any retry. The next successful settle marks
	 * `continued` those the live context still holds and forgets the rest; a
	 * new prompt forgets them all.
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
	// `#activeRetryFallback.served` gates the one-shot `retry_fallback_succeeded`
	// event for the current arm, `#fallbackRouted` says how the CURRENT model was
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
	 * from {@link #activeRetryFallback} because the Fireworks Fast degrade swaps
	 * models without arming a chain, and anchored like {@link #lastServed}:
	 * switching transcripts in place must not describe a fresh session's model
	 * with how the previous one was routed.
	 */
	#fallbackRoutedFor: string | undefined;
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
			this.#activeRetryFallback = {
				...options.initialRetryFallback,
				lastAppliedFallbackThinkingLevel: host.configuredThinkingLevel(),
			};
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
		if (served && served.sessionId === this.#host.sessionManager.getSessionId()) return served.attribution;
		const model = this.#host.model();
		if (!model) return undefined;
		// Polled per streaming event and per render, so the pre-first-turn window
		// must not format a selector on every call.
		const level = this.#host.thinkingLevel();
		const cached = this.#bootstrapCache;
		if (cached && cached.model === model && cached.level === level && cached.routed === this.#fallbackRouted) {
			return cached.value;
		}
		const value: ServingModel = {
			selector: formatRetryFallbackSelector(model, level),
			modelIdentity: formatModelStringWithRouting(model),
			thinkingLevel: level,
			isFallback: this.#fallbackRouted,
			contextWindow: model.contextWindow,
		};
		this.#bootstrapCache = { model, level, routed: this.#fallbackRouted, value };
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
		// A cloned transcript names what its source named, so a pending move and the named model carry over.
		if (this.#servingChange?.sessionId === previousSessionId) {
			this.#servingChange = { ...this.#servingChange, sessionId };
		}
		if (this.#contextServing?.sessionId === previousSessionId) {
			this.#contextServing = { ...this.#contextServing, sessionId };
		}
	}

	/** Resets per-prompt recovery counters, terminal-stop acceptance, and the kept turns. */
	resetForNewPrompt(): void {
		this.#emptyStopRetryCount = 0;
		this.#unexpectedStopRetryCount = 0;
		this.#malformedFunctionCallRetryCount = 0;
		this.#streamStallContinueCount = 0;
		this.#keyCommandRetryCount = 0;
		this.#acceptTerminalEmptyStopForPrompt = false;
		this.#activeFallbackCreditRedemption = undefined;
		this.#usageLimitFailedCredentialIds.clear();
		this.#keptTurns = [];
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
		if (model) {
			const level = this.#host.thinkingLevel();
			this.#lastServed = {
				attribution: {
					selector: formatRetryFallbackSelector(model, level),
					modelIdentity: formatModelStringWithRouting(model),
					thinkingLevel: level,
					isFallback: this.#fallbackRouted,
					contextWindow: model.contextWindow,
				},
				sessionId: this.#host.sessionManager.getSessionId(),
			};
		}
		if (model) await this.#announceServingChange(this.#lastServed!.attribution);
		// Independent of the retry saga below: a usage-aware fallback is applied
		// before a request without ever incrementing `#retryAttempt`, and it still
		// owns every turn it serves. Gating this on the saga left such a fallback
		// permanently unproven, hiding it from observers for the whole session.
		if (this.#activeRetryFallback && !this.#activeRetryFallback.served && model) {
			this.#activeRetryFallback.served = true;
			await this.#host.emitSessionEvent({
				type: "retry_fallback_succeeded",
				model:
					this.#lastServed?.attribution.selector ?? formatRetryFallbackSelector(model, this.#host.thinkingLevel()),
				role: this.#activeRetryFallback.role,
			});
		}
		if (this.#retryAttempt === 0) {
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
		const saga = this.#takeRetrySaga();
		try {
			await this.#host.emitSessionEvent({
				type: "auto_retry_end",
				success: false,
				attempt,
				finalError: message.errorMessage,
				kind: retryFailureKind(message.errorId),
			});
		} finally {
			saga.release();
		}
	}

	/** Persists an otherwise skipped terminal empty error turn. */
	persistTerminalEmptyErrorTurn(message: AssistantMessage): Promise<void> {
		return this.#persistTerminalEmptyErrorTurn(message);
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
	 * reminder after it, too.
	 * Bounded per prompt; past the cap the error surfaces as before.
	 */
	handleMalformedFunctionCallStop(message: AssistantMessage): boolean {
		if (message.stopReason !== "error") return false;
		const id = this.#classifyRetryMessage(message);
		if (!AIError.is(id, AIError.Flag.MalformedFunctionCall)) {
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
		if (!this.autoRetryEnabled || this.#host.abortInProgress() || this.#host.isDisposed()) return false;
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
	 * turn. Nothing is recorded when the branch no longer ends on the turn (it
	 * was never written, or the session changed), since the reminder would
	 * follow something else.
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
		if (!branchEndsOnTurn(sessionManager.getBranchView(), entryId, persistenceKey)) return;
		sessionManager.appendCustomMessageEntry(
			reminder.customType,
			reminder.content,
			reminder.display,
			undefined,
			reminder.attribution,
			reminder.timestamp,
		);
	}

	/** Removes a persisted failed assistant turn after its persistence slot settles; returns the dropped branch entry id. */
	dropPersistedAssistantTurn(message: AssistantMessage): Promise<string | undefined> {
		return this.#dropPersistedAssistantTurn(message);
	}

	/** Runs recovery compaction and restores the failed turn when no rewrite occurs. */
	runRecoveryCompactionWithRollback(
		reason: "overflow" | "incomplete",
		message: AssistantMessage,
		options: { autoContinue: boolean; triggerContextTokens?: number; excludeMediaMethods?: boolean },
	): Promise<RecoveryCompactionResult> {
		return this.#runRecoveryCompactionWithRollback(reason, message, options);
	}

	/**
	 * Chooses the model a turn starts on, by the one rule for every fallback: the session's primary
	 * once its cooldown has ended; else the model in use while it is not in its cooldown; else the
	 * first model of its chain that is not. When every other model of its chain is in its cooldown
	 * too, the turn waits for the soonest cooldown to end (an abort of `signal` ends the wait) and
	 * starts there. A session whose chain names no other cooling model starts on its own model.
	 * @returns true when the active model changed, so callers can re-run the pre-send context-fit
	 * check against the new (possibly smaller) window before issuing the next request.
	 */
	async maybeRestoreRetryFallbackPrimary(signal?: AbortSignal): Promise<boolean> {
		if (await this.#maybeRestoreRetryFallbackPrimary(signal)) return true;
		return this.#leaveCoolingModel(signal);
	}

	/**
	 * The turn-start step of {@link maybeRestoreRetryFallbackPrimary} after the primary's return. A
	 * turn on a model in its cooldown goes to the first model of its chains, in chain order from the
	 * start, that is not; a turn on a fallback (one a failure moved the session to) goes to the first
	 * free model before it in its chain, as a step back toward its primary. When every model is
	 * cooling it waits for the soonest cooldown to end and chooses again. A session on a free model
	 * that no fallback put it on (the model it was started or set on) stays there.
	 */
	async #leaveCoolingModel(signal: AbortSignal | undefined): Promise<boolean> {
		const retrySettings = cfgRetry.get(this.#host.settings);
		if (!retrySettings.enabled || !retrySettings.modelFallback || this.#host.modelFallbackDisabled?.()) return false;
		if (Object.keys(this.#getRetryFallbackChains()).length === 0) return false;
		const waitSignal = signal ?? new AbortController().signal;
		for (;;) {
			const currentModel = this.#host.model();
			if (!currentModel || waitSignal.aborted) return false;
			const currentSelector = formatRetryFallbackSelector(currentModel, this.#host.thinkingLevel());
			const roles = this.retryFallbackChainKeys(currentSelector, currentModel);
			const ordered = [...this.#retryFallbackEntries(roles, currentSelector, currentModel, { fromStart: true })];
			// A model whose chains name no other model starts its turn as it is, cooling or not.
			if (ordered.length === 0) return false;
			const current = parseRetryFallbackSelector(currentSelector, this.#host.modelRegistry);
			const currentCooling = current !== undefined && this.isRetryFallbackEntrySuppressed(current, currentModel);
			// A free model the session was started or set on is its own: it stays there.
			if (!currentCooling && !this.#activeRetryFallback) return false;
			// A free fallback yields only to a free model before it in its chain.
			const after = currentCooling
				? undefined
				: new Set(
						[...this.#retryFallbackEntries(roles, currentSelector, currentModel)].map(
							entry => `${entry.role}\n${entry.selector.raw}`,
						),
					);
			const entries = after ? ordered.filter(entry => !after.has(`${entry.role}\n${entry.selector.raw}`)) : ordered;
			const fallback =
				entries.length === 0
					? undefined
					: await this.#searchKeyedRetryFallback(
							entries,
							() => waitSignal.aborted || !modelsAreEqual(this.#host.model(), currentModel),
							undefined,
							waitSignal,
							health => health.state === "depleted" || health.state === "reserve",
							undefined,
						);
			if (waitSignal.aborted) return false;
			if (fallback) {
				return this.applyRetryFallbackCandidate(fallback.role, fallback.selector, currentSelector, {
					apiKey: fallback.apiKey,
					signal: waitSignal,
					reason: currentCooling
						? "The model in use is in its cooldown."
						: "A model before the one in use in its chain is out of its cooldown.",
				});
			}
			if (!currentCooling || !current) return false;
			const endsAt = this.#soonestCooldownEnd(ordered, current, currentModel);
			if (endsAt === undefined) return false;
			const delayMs = endsAt - Date.now();
			await sleepLong(delayMs > 0 ? delayMs : EXPIRED_COOLDOWN_RECHECK_MS, waitSignal).catch(() => {});
			if (waitSignal.aborted) return false;
			if (await this.#maybeRestoreRetryFallbackPrimary(waitSignal)) return true;
		}
	}

	/**
	 * The soonest end of a cooldown among the model in use (`current`) and `entries` that are in
	 * theirs: a registry cooldown or the cyber_policy hold. Undefined when no entry is cooling, so no
	 * wait can bring one.
	 */
	#soonestCooldownEnd(
		entries: readonly RetryFallbackEntry[],
		current: RetryFallbackSelector,
		currentModel: Model,
	): number | undefined {
		const closure = this.#host.cyberPolicyClosure?.();
		const endOf = (selector: RetryFallbackSelector, model: Model): number | undefined =>
			this.#fallbackCooldownEnd(selector, model) ?? (closure?.isClosed(model) ? closure.endsAt : undefined);
		let soonest: number | undefined;
		for (const { selector } of entries) {
			const resolved = resolveModelOverride([selector.raw], this.#host.modelRegistry, this.#host.settings);
			const candidate = resolved.model ?? this.#host.modelRegistry.find(selector.provider, selector.id);
			if (!candidate || !this.isRetryFallbackEntrySuppressed(selector, candidate)) continue;
			const end = endOf(selector, candidate);
			if (end !== undefined) soonest = Math.min(soonest ?? end, end);
		}
		if (soonest === undefined) return undefined;
		const own = endOf(current, currentModel);
		return own === undefined ? soonest : Math.min(soonest, own);
	}

	/** Applies model fallback policy from live usage health before a turn starts. */
	maybeApplyUsageAwareFallback(signal: AbortSignal, confirmer?: UsageFallbackConfirmer): Promise<boolean> {
		return this.#maybeApplyUsageAwareFallback(signal, confirmer);
	}

	/** Applies automatic retry, credential rotation, and model fallback policy. */
	handleRetryableError(message: AssistantMessage, options?: RetryPolicyOptions): Promise<boolean> {
		return this.#handleRetryableError(message, options);
	}

	/**
	 * Records a usage-limit failure before replay eligibility decides whether the
	 * failed turn may be discarded. Returns whether credential recovery switched
	 * the active account.
	 */
	async recordUsageLimitOutcome(message: AssistantMessage): Promise<boolean> {
		if (message.stopReason !== "error") return false;
		const id = this.#classifyRetryMessage(message);
		const activeModel = this.#host.model();
		if (!activeModel || !AIError.is(id, AIError.Flag.UsageLimit)) return false;
		// Only the request-time provider proves a delayed error belongs to the old pool.
		const requestProvider = (message as IssuedProviderAssistantMessage)[kUsageLimitRequestProvider];
		if (requestProvider !== undefined && requestProvider !== activeModel.provider) return false;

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
	 *  caller mark the exact moment its own run went live. */
	promptAgentWithIdleRetry(
		messages: AgentMessage[],
		options?: { toolChoice?: ToolChoice },
		onClaimed?: () => void,
	): Promise<void> {
		return this.#promptAgentWithIdleRetry(messages, options, onClaimed);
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

	/** Whether the current retry saga already left `model`: it refused (`#refusedInTurn`) or failed (`#failedModels`). */
	#leftInSaga(model: Model): boolean {
		return this.#failedModels.has(formatModelStringWithRouting(model)) || this.#refusedInTurn(model);
	}

	/** Records `model`, the model a classifier refusal came from, by every key `#refusedInTurn` reads. */
	#recordRefusedModel(model: Model): void {
		this.#refusedModels.add(`${model.provider}/${model.id}`);
		for (const key of productIdentityKeys(model)) this.#refusedIdentities.add(key);
	}

	/**
	 * Resolve the pending retry promise; the saga is over, and so are its
	 * refusal walk and its continuation of a rate-limited answer. An end of a
	 * saga that awaits takes the saga first ({@link #takeRetrySaga}).
	 */
	resolveRetry(): void {
		this.#refusalWalkTried.clear();
		this.#refusedModels.clear();
		this.#refusedIdentities.clear();
		this.#failedModels.clear();
		this.#walkExcludedProvider = undefined;
		this.#accountPolicyRotationsRemaining.clear();
		this.#continuingCommittedText = false;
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
		let retryErrors: RetryErrorUpdate[] | undefined;
		try {
			if (record.terminalTurn) await this.persistTerminalEmptyErrorTurn(record.terminalTurn);
			if (record.retryErrors) {
				retryErrors = await this.#markPendingRetryErrors(saga.pendingRetryErrors, record.retryErrors);
			}
		} finally {
			try {
				await this.#host.emitSessionEvent({
					type: "auto_retry_end",
					...end,
					...(retryErrors ? { retryErrors } : {}),
				});
			} finally {
				saga.release();
			}
		}
	}

	/**
	 * Takes the current retry saga for an end that awaits (a close that writes the
	 * saga's outcome, a cancelled wait that records the stop, the publishing of
	 * `auto_retry_end`), before its first await: sets the attempt count to 0,
	 * takes the pending errors, clears the refusal walk and detaches the retry
	 * promise. `release` resolves that promise once the end is done. A reply that
	 * settles meanwhile finds no open saga, and a saga that starts meanwhile makes
	 * a promise, a walk and an attempt count of its own, which this end neither
	 * resolves nor clears.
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
		const branch = this.#host.sessionManager.getBranchView();
		const stamps: RecoveryStamp[] = [];
		for (const { turn, persistenceKey } of held) {
			const target = branchAssistantEntry(branch, this.#host.persistedAssistantEntryId(turn), persistenceKey);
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
			this.#discardAcceptedTerminalEmptyStop(assistantMessage);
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
			await this.#dropAssistantTurnDurably(assistantMessage);
			return "terminal";
		}
		// The reparented leaf must be durably persisted before the retry continues:
		// the loader rebuilds the active branch from the last physical entry, so an
		// in-memory-only reparent lets the empty stop resurface on reload or after
		// a mid-retry process kill.
		await this.#dropAssistantTurnDurably(assistantMessage);
		this.#host.agent.appendMessage({
			role: "developer",
			content: [{ type: "text", text: this.#emptyStopRetryReminder() }],
			attribution: "agent",
			timestamp: Date.now(),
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

	removeAssistantMessageFromActiveContext(
		assistantMessage: AssistantMessage,
		reason = "assistant-context-cleanup",
	): void {
		const messages = this.#host.agent.state.messages;
		const lastMessage = messages[messages.length - 1];
		const lastAssistant: AssistantMessage | undefined = lastMessage?.role === "assistant" ? lastMessage : undefined;
		if (lastAssistant !== undefined && this.#isSameAssistantMessage(lastAssistant, assistantMessage)) {
			this.#host.agent.replaceMessages(messages.slice(0, -1));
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
	 * Drop a recoverable assistant turn from the persisted session branch once a
	 * recovery path (context promotion or compaction) is committed. Waits for the
	 * in-flight `message_end` persistence slot first so the branch entry exists
	 * before we reparent past it. Active context removal is the caller's
	 * responsibility — recovery paths clear it eagerly so the retry never
	 * replays the failed turn, while no-recovery paths leave the persisted entry
	 * (and the user-visible transcript line) in place.
	 */
	async #dropPersistedAssistantTurn(assistantMessage: AssistantMessage): Promise<string | undefined> {
		await this.#host.waitForSessionMessagePersistence(assistantMessage);
		return this.discardAssistantTurn(assistantMessage);
	}

	/**
	 * Drop the failed turn from active context and the persisted branch, then
	 * durably persist the reparented leaf so the empty stop cannot resurface on
	 * reload or after a mid-retry process kill.
	 */
	async #dropAssistantTurnDurably(assistantMessage: AssistantMessage): Promise<void> {
		const droppedEntryId = await this.#dropPersistedAssistantTurn(assistantMessage);
		if (droppedEntryId) await this.#host.sessionManager.discardEntryDurably(droppedEntryId);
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
		options: { autoContinue: boolean; triggerContextTokens?: number; excludeMediaMethods?: boolean },
	): Promise<RecoveryCompactionResult> {
		const compactionEntryBefore = getLatestCompactionEntry(this.#host.sessionManager.getBranch());
		await this.dropPersistedAssistantTurn(assistantMessage);
		const result = await this.#host.runAutoCompaction(reason, true, {
			autoContinue: options.autoContinue,
			triggerContextTokens: options.triggerContextTokens,
			phase: "mid_turn",
			excludeMediaMethods: options.excludeMediaMethods,
		});
		const compactionEntryAfter = getLatestCompactionEntry(this.#host.sessionManager.getBranch());
		if (result.historyRewritten !== true && compactionEntryAfter === compactionEntryBefore) {
			this.#restoreFailedAssistantTurn(assistantMessage);
		}
		return result;
	}

	#restoreFailedAssistantTurn(assistantMessage: AssistantMessage): void {
		if (!isEmptyErrorTurn(assistantMessage)) this.#host.sessionManager.appendMessage(assistantMessage);
		const lastMessage = this.#host.agent.state.messages.at(-1);
		if (
			lastMessage?.role === "assistant" &&
			this.#isSameAssistantMessage(lastMessage as AssistantMessage, assistantMessage)
		) {
			return;
		}
		this.#host.agent.appendMessage(assistantMessage);
	}

	#discardAcceptedTerminalEmptyStop(assistantMessage: AssistantMessage): void {
		const branch = this.#host.sessionManager.getBranchView();
		const branchIndex = branch.findLastIndex(
			entry =>
				entry.type === "message" &&
				entry.message.role === "assistant" &&
				this.#isSameAssistantMessage(entry.message, assistantMessage),
		);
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
		this.#host.withBashBranchTransition(() => {
			if (targetParentId === null) {
				this.#host.sessionManager.resetLeaf();
			} else {
				this.#host.sessionManager.branch(targetParentId);
			}
		});
		this.#host.sessionManager.appendCustomEntry("accepted-terminal-empty-stop");
	}

	/**
	 * Drop an assistant turn from BOTH the live agent context and the persisted
	 * session branch (reparenting the leaf to the turn's parent), so a discarded
	 * turn does not resurface on reload. Used for empty/reasoning-only stops and
	 * the Gemini header-runaway interrupt, which must not replay a partial,
	 * loop-fueling thinking block.
	 */
	discardAssistantTurn(assistantMessage: AssistantMessage): string | undefined {
		this.removeAssistantMessageFromActiveContext(assistantMessage);
		return this.#branchPastAssistantTurn(assistantMessage);
	}

	/**
	 * Moves the persisted branch's leaf to the parent of `assistantMessage`'s entry, so the entry
	 * and every entry after it on the branch leave the transcript a reload builds. Returns the
	 * entry's id, or undefined when the branch holds no such entry.
	 */
	#branchPastAssistantTurn(assistantMessage: AssistantMessage): string | undefined {
		const branch = this.#host.sessionManager.getBranchView();
		const persistedEntryId = this.#host.persistedAssistantEntryId(assistantMessage);
		const branchEntry =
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
					this.#isSameAssistantMessage(entry.message as AssistantMessage, assistantMessage),
			);
		if (!branchEntry) {
			return undefined;
		}
		this.#host.withBashBranchTransition(() => {
			if (branchEntry.parentId === null) {
				this.#host.sessionManager.resetLeaf();
			} else {
				this.#host.sessionManager.branch(branchEntry.parentId);
			}
		});
		return branchEntry.id;
	}

	#isSameAssistantMessage(left: AssistantMessage, right: AssistantMessage): boolean {
		return (
			left === right ||
			(left.timestamp === right.timestamp &&
				left.provider === right.provider &&
				left.model === right.model &&
				left.stopReason === right.stopReason &&
				left.errorMessage === right.errorMessage &&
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
			getModelRole: role => this.#host.settings.getModelRole(role),
			modelLookup: this.#host.modelRegistry,
		};
	}
	#getRetryFallbackChains(): RetryFallbackChains {
		return getRetryFallbackChains(this.#host.settings);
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

	#getRetryFallbackRevertPolicy(): RetryFallbackRevertPolicy {
		return getRetryFallbackRevertPolicy(this.#host.settings);
	}

	/**
	 * Clears fallback ownership after an explicit model change or a restore. A runtime move no turn
	 * served yet goes with it: the model that serves next was not chosen by that fallback (`/model`,
	 * a prewalk), and a restore notes its own move after clearing. With `keepForRecord` (an explicit
	 * model change) the record is kept aside, in case an extension made the change and records it as
	 * a fallback (`recordFallback`).
	 */
	clearActiveRetryFallback(options?: { keepForRecord?: boolean }): void {
		const served = this.#host.model();
		this.#clearedRetryFallback =
			options?.keepForRecord && this.#activeRetryFallback && served
				? { state: this.#activeRetryFallback, servedKey: formatModelStringWithRouting(served) }
				: undefined;
		this.#activeRetryFallback = undefined;
		this.#fallbackRoutedFor = undefined;
		this.#servingChange = undefined;
	}

	/**
	 * Whether a fallback entry is passed over: in cooldown, by its own string or by the key of
	 * `model`, the model it resolves to, or a route a `cyber_policy` refusal closed for its
	 * cooldown (`cyber-policy-closure.ts`). A cooldown is keyed by the model that
	 * failed, its `provider/id` and route (`noteRetryFallbackCooldown`), so any other spelling that
	 * resolves to it (an alias such as `pi/<role>`, an id without the catalog revision suffix) is in
	 * cooldown while that model is.
	 */
	isRetryFallbackEntrySuppressed(selector: RetryFallbackSelector, model: Model): boolean {
		if (
			this.#host.modelRegistry.isSelectorSuppressed(selector.raw) ||
			this.#host.modelRegistry.isSelectorSuppressed(formatModelStringWithRouting(model))
		) {
			return true;
		}
		const closure = this.#host.cyberPolicyClosure?.();
		return closure?.active === true && closure.isClosed(model);
	}

	/**
	 * Records an OpenAI `cyber_policy` refusal (a failed assistant message or a thrown error). The
	 * refusal judges the request's content, and every copy sent again to OpenAI adds a refusal to the
	 * organization's record, so the call is not retried (the error is not retryable) and the session
	 * tree's closure keeps every OpenAI route, and every route whose family the catalog cannot tell,
	 * from every fallback search for its cooldown (`retry.cyberPolicyCooldownMs`). A model of a known
	 * other family may still take the turn.
	 */
	recordCyberPolicyRefusal(failure: unknown): void {
		// A call the hold itself held names the code too; only OpenAI's own refusal is recorded.
		if (isRecordableCyberPolicyRefusal(failure)) this.#host.cyberPolicyClosure?.().record();
	}

	/**
	 * Switches off a route the cyber-policy closure holds closed onto the first open, keyed fallback
	 * candidate. The primary comes back once the closure's cooldown has ended.
	 */
	async applyCyberPolicyFallback(signal: AbortSignal): Promise<boolean> {
		if (!cfgRetryModelFallback.get(this.#host.settings) || this.#host.modelFallbackDisabled?.()) return false;
		const currentModel = this.#host.model();
		if (!currentModel || !this.#host.cyberPolicyClosure?.().isClosed(currentModel)) return false;
		const currentSelector = formatRetryFallbackSelector(currentModel, this.#host.thinkingLevel());
		const fallback = await this.#findKeyedRetryFallback(currentSelector, currentModel, signal, undefined);
		if (!fallback) return false;
		return this.applyRetryFallbackCandidate(fallback.role, fallback.selector, currentSelector, {
			apiKey: fallback.apiKey,
			signal,
			reason: "OpenAI refused this turn's content (cyber_policy)",
		});
	}

	/** Records the cooldown that should suppress a failing selector. */
	noteRetryFallbackCooldown(currentSelector: string, retryAfterMs: number | undefined, errorMessage: string): void {
		this.#host.modelRegistry.suppressSelector(
			currentSelector,
			this.#fallbackCooldownUntil(retryAfterMs, errorMessage),
		);
	}

	/** When a fallback's cooldown on the model it left ends: after `retryAfterMs`, else the backoff `errorMessage` reads as. */
	#fallbackCooldownUntil(retryAfterMs: number | undefined, errorMessage: string): number {
		let cooldownMs = retryAfterMs;
		if (!cooldownMs || cooldownMs <= 0) {
			const reason = parseRateLimitReason(errorMessage);
			cooldownMs = reason === "UNKNOWN" ? 5 * 60 * 1000 : calculateRateLimitBackoffMs(reason);
		}
		return Date.now() + cooldownMs;
	}

	/**
	 * Whether `message` starts a cyber_policy walk: it failed on OpenAI's `cyber_policy` refusal, or on
	 * a call the hold held (whose text names the code too), and the session tree's closure holds the
	 * model in use. Only this walk takes a refused reply that holds output (`isHardErrorFallbackEligible`)
	 * and drops it, with the synthetic result of each of its tool calls, before it switches
	 * (`#dropRefusedTurn`); every other failure keeps the replay veto.
	 */
	#isCyberPolicyWalk(message: AssistantMessage): boolean {
		return (
			message.stopReason === "error" &&
			AIError.isCyberPolicyRefusal(message) &&
			this.#host.cyberPolicyClosure?.().isClosed(this.#host.model()) === true
		);
	}

	/**
	 * When the registry's cooldown of `candidate` ends (`noteRetryFallbackCooldown`), by the entry's own
	 * string or by the model it resolves to; undefined when only the cyber_policy hold holds it.
	 */
	#fallbackCooldownEnd(selector: RetryFallbackSelector, candidate: Model): number | undefined {
		const registry = this.#host.modelRegistry;
		const ends = [
			registry.selectorSuppressedUntil(selector.raw),
			registry.selectorSuppressedUntil(formatModelStringWithRouting(candidate)),
		].filter((end): end is number => end !== undefined);
		return ends.length === 0 ? undefined : Math.max(...ends);
	}

	/**
	 * When this session's cooldown on `model` ends (epoch ms): the registry's cooldown by the model's
	 * key (`noteRetryFallbackCooldown`), or the cyber_policy hold's when the closure closes `model`,
	 * whichever ends later; undefined while neither holds it. `ctx.models.cooldownUntil` reads it.
	 */
	cooldownUntil(model: Model): number | undefined {
		const registryEnd = this.#host.modelRegistry.selectorSuppressedUntil(formatModelStringWithRouting(model));
		const closure = this.#host.cyberPolicyClosure?.();
		const holdEnd = closure?.isClosed(model) ? closure.endsAt : undefined;
		if (registryEnd === undefined) return holdEnd;
		return holdEnd === undefined ? registryEnd : Math.max(registryEnd, holdEnd);
	}

	/**
	 * Records a fallback an extension made: it moved the session off `from` (`pi.setModel`) because
	 * `from` failed. As after every fallback, `from` takes its cooldown: until `untilMs`, else the
	 * backoff `reason` (the error text) reads as, and never shorter than a cooldown it already has.
	 * When the session is on another model or route now, the return goes to the session's own
	 * primary: the one a fallback that held the session before the extension's switch returns to,
	 * else `from`. The session's stored default stays that primary, so a resume starts there, not on
	 * the fallback. With `from` the model in use, only the cooldown is recorded: the turn-start step
	 * then leaves it, and that switch records the return. `ctx.models.recordFallback` calls it.
	 */
	recordFallback(from: Model, options?: { untilMs?: number; reason?: string }): void {
		const fromKey = formatModelStringWithRouting(from);
		const registry = this.#host.modelRegistry;
		const untilMs = options?.untilMs ?? this.#fallbackCooldownUntil(undefined, options?.reason ?? "");
		registry.suppressSelector(fromKey, Math.max(untilMs, registry.selectorSuppressedUntil(fromKey) ?? 0));
		const cleared = this.#clearedRetryFallback;
		this.#clearedRetryFallback = undefined;
		const current = this.#host.model();
		if (!current || formatModelStringWithRouting(current) === fromKey) return;
		if (!this.#activeRetryFallback) {
			if (cleared?.servedKey === fromKey) {
				this.#activeRetryFallback = cleared.state;
			} else {
				const originalSelector = formatRetryFallbackSelector(from, this.#host.thinkingLevel());
				const thinkingLevel = this.#host.configuredThinkingLevel();
				this.#activeRetryFallback = {
					role: this.resolveRetryFallbackRole(originalSelector, from) ?? "extension",
					originalSelector,
					originalThinkingLevel: thinkingLevel,
					lastAppliedFallbackThinkingLevel: thinkingLevel,
				};
			}
			this.#markFallbackRouted();
		}
		// The extension's switch stored its target as the session's default model; a fallback never is one.
		const primary = parseRetryFallbackSelector(this.#activeRetryFallback.originalSelector, registry);
		if (primary) {
			this.#host.sessionManager.appendModelChange(`${primary.provider}/${primary.id}`, "default");
			this.#host.sessionManager.appendModelChange(
				formatModelStringWithRouting(current),
				EPHEMERAL_MODEL_CHANGE_ROLE,
				true,
			);
		}
	}

	/**
	 * Waits for the soonest cooldown of the candidates a walk passed over to end: `endsAt`, a registry
	 * cooldown's end, or the end of the cyber_policy hold, whichever comes first. No time bound applies:
	 * the turn goes on once a model of its chain can take it. The saga takes each model at most once
	 * (`#leftInSaga`), so it waits at most once for each. The wait is the retry's own: `auto_retry_start`
	 * with the delay (0 for the hold alone, whose end the session tree's closure keeps), then a wait that
	 * `abortRetry()` ends. "cancelled": an abort or a newer prompt ended it, and the retry saga is closed.
	 */
	async #waitForFallbackCooldown(
		endsAt: number | undefined,
		failedMessage: AssistantMessage,
	): Promise<"waited" | "cancelled"> {
		const closure = this.#host.cyberPolicyClosure?.();
		const generation = this.#host.promptGeneration();
		const waitController = new AbortController();
		this.#retryAbortController?.abort();
		this.#retryAbortController = waitController;
		const delayMs = endsAt === undefined ? undefined : Math.max(0, endsAt - Date.now());
		await this.#host.emitSessionEvent({
			type: "auto_retry_start",
			attempt: this.#retryAttempt,
			maxAttempts: cfgRetry.get(this.#host.settings).maxRetries,
			delayMs: delayMs ?? 0,
			errorMessage: failedMessage.errorMessage || "Unknown error",
			errorId: failedMessage.errorId,
		});
		// Settled once the first wait ends, which stops the other.
		const settled = new AbortController();
		const signal = AbortSignal.any([waitController.signal, settled.signal]);
		const waits: Promise<void>[] = [];
		if (delayMs !== undefined) waits.push(sleepLong(delayMs, signal).catch(() => {}));
		if (closure?.active) {
			const holdEnded = Promise.withResolvers<void>();
			const stop = closure.onChange(() => {
				if (!closure.active) holdEnded.resolve();
			});
			signal.addEventListener(
				"abort",
				() => {
					stop();
					holdEnded.resolve();
				},
				{ once: true },
			);
			waits.push(holdEnded.promise);
		}
		if (waits.length > 0 && !signal.aborted) await Promise.race(waits);
		settled.abort();
		if (waitController.signal.aborted) {
			if (this.#retryAbortController === waitController) {
				await this.#endCancelledRetry(failedMessage, this.#retryCancelStopsTurn);
			}
			return "cancelled";
		}
		if (this.#retryAbortController === waitController) this.#retryAbortController = undefined;
		if (this.#host.abortInProgress() || this.#host.promptGeneration() !== generation) {
			await this.#endCancelledRetry(failedMessage, this.#host.abortInProgress() && this.#retryCancelStopsTurn);
			return "cancelled";
		}
		return "waited";
	}

	/**
	 * Takes the reply a cyber_policy refusal ended out of the turn, with the synthetic `executed: false`
	 * result of each tool call in it, from the active context and from the stored branch, so the walk's
	 * retry sends none of it and a resume brings none of it back. Every other message after it (one an
	 * extension sent during the wait for a cooldown, say) stays in both, in its place: the branch
	 * moves to the reply's parent and takes a copy of each such entry. Returns the step that puts the
	 * reply back, for a walk that then switches to nothing; a message written between the drop and
	 * that step stays too, after it.
	 */
	async #dropRefusedTurn(message: AssistantMessage): Promise<() => void> {
		const findReply = (messages: readonly AgentMessage[]): number =>
			messages.findLastIndex(
				candidate => candidate.role === "assistant" && this.#isSameAssistantMessage(candidate, message),
			);
		const pending = this.#host.agent.state.messages;
		const pendingIndex = findReply(pending);
		// Each message leaves the branch once it is written, so none is written to the kept branch after.
		for (const dropped of pendingIndex < 0 ? [message] : pending.slice(pendingIndex)) {
			await this.#host.waitForSessionMessagePersistence(dropped);
		}
		// Read after the waits, so a message appended meanwhile is in the copy the rest of the step keeps.
		const messages = [...this.#host.agent.state.messages];
		const index = findReply(messages);
		const refusedCallIds = new Set<string>();
		for (const block of message.content) if (block.type === "toolCall") refusedCallIds.add(block.id);
		const isRefusedCallResult = (candidate: AgentMessage): boolean =>
			isSyntheticToolResultMessage(candidate) && refusedCallIds.has(candidate.toolCallId);
		const leafBefore = this.#host.sessionManager.getLeafId();
		const branchBefore = [...this.#host.sessionManager.getBranchView()];
		const kept =
			index < 0
				? messages
				: messages.filter((candidate, at) => at < index || (at > index && !isRefusedCallResult(candidate)));
		if (index >= 0) this.#host.agent.replaceMessages(kept);
		const droppedEntryId = this.#branchPastAssistantTurn(message);
		if (droppedEntryId !== undefined) {
			const keptEntries = branchBefore
				.slice(branchBefore.findIndex(entry => entry.id === droppedEntryId) + 1)
				.filter(entry => entry.type !== "message" || !isRefusedCallResult(entry.message));
			if (keptEntries.length > 0) this.#host.sessionManager.appendEntryCopies(keptEntries);
		}
		const leafAfterDrop = this.#host.sessionManager.getLeafId();
		// A model switch may rebuild the live messages as new objects, so a message is known by what it
		// is (role, time, custom type), not by the object.
		const messageKey = (candidate: AgentMessage): string =>
			`${candidate.role}\n${"timestamp" in candidate ? candidate.timestamp : ""}\n${"customType" in candidate ? candidate.customType : ""}`;
		const keptKeys = new Set(kept.map(messageKey));
		return () => {
			// What was written since the drop (a message an extension sent while the switch was tried),
			// and not what the try itself wrote (a compaction's summary), goes after the restored reply.
			const branchNow = this.#host.sessionManager.getBranchView();
			const dropAt = leafAfterDrop === null ? -1 : branchNow.findIndex(entry => entry.id === leafAfterDrop);
			const writtenSince = branchNow
				.slice(dropAt + 1)
				.filter(entry => entry.type === "message" || entry.type === "custom_message");
			const appendedSince = this.#host.agent.state.messages.filter(
				candidate =>
					!keptKeys.has(messageKey(candidate)) &&
					candidate.role !== "compactionSummary" &&
					candidate.role !== "branchSummary",
			);
			this.#host.withBashBranchTransition(() => {
				if (leafBefore === null) this.#host.sessionManager.resetLeaf();
				else this.#host.sessionManager.branch(leafBefore);
			});
			if (writtenSince.length > 0) this.#host.sessionManager.appendEntryCopies(writtenSince);
			this.#host.agent.replaceMessages([...messages, ...appendedSince]);
		};
	}

	/**
	 * Makes the context fit `candidate`, a fallback whose window cannot hold it, for example after
	 * OpenAI's remote compaction, which `candidate` cannot read. The session's own
	 * compaction methods run in their configured order with `candidate` active, so each method and
	 * summary model is chosen for the model that reads the result, the history behind the remote
	 * compaction is compacted rather than its placeholder, and the cyber_policy hold holds every call
	 * the compaction makes to an OpenAI route. They run with Auto-Compact off too. A method whose result
	 * still does not fit hands on to the next one. The model the walk is on is active again on return.
	 * True when the context fits `candidate`.
	 */
	async #compactForFallback(candidate: Model): Promise<boolean> {
		const sourceModel = this.#host.model();
		const methods = resolveCompactionMethodOrder(cfgCompactionMethodOrder.get(this.#host.settings));
		await this.#host.setModelWithProviderSessionReset(candidate);
		try {
			let methodIndex = 0;
			while (methodIndex < methods.length) {
				const compactionBefore = getLatestCompactionEntry(this.#host.sessionManager.getBranch());
				// No continuation of its own: the walk's retry goes on with the turn.
				const result = await this.#host.runAutoCompaction("overflow", false, {
					suppressContinuation: true,
					phase: "mid_turn",
					methodIndex,
					fallbackFit: true,
				});
				if (this.#host.contextFitsModel(candidate)) return true;
				const compaction = getLatestCompactionEntry(this.#host.sessionManager.getBranch());
				const committed = compaction !== compactionBefore;
				// Nothing from `methodIndex` on changed the history, so a later call finds the same.
				if (!committed && result.historyRewritten !== true) return false;
				const used = committed && compaction?.method ? methods.indexOf(compaction.method) : -1;
				methodIndex = Math.max(methodIndex, used) + 1;
			}
			return false;
		} finally {
			if (sourceModel) await this.#host.setModelWithProviderSessionReset(sourceModel);
		}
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
	 * alternate models instead of looping in place, and a saga takes no model it
	 * already left (`#leftInSaga`), so the walk ends either way.
	 */
	retryFallbackChainKeys(
		currentSelector: string,
		currentModel: Model | null | undefined = this.#host.model(),
		options?: { pinnedRole?: string; roleHint?: string },
	): string[] {
		const pinned = options?.pinnedRole ?? this.#activeRetryFallback?.role;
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
		const configured = this.#host.settings.getModelRole(role);
		if (!configured) return undefined;
		const resolved = resolveModelOverride([configured], this.#host.modelRegistry, this.#host.settings);
		return resolved.model && modelsAreEqual(resolved.model, currentModel) ? role : undefined;
	}

	/** Finds fallback candidates that follow the active selector. */
	findRetryFallbackCandidates(
		role: string,
		currentSelector: string,
		currentModel: Model | null | undefined = this.#host.model(),
		options?: { wrapAround?: boolean; fromStart?: boolean },
	): RetryFallbackSelector[] {
		return findRetryFallbackCandidates(
			this.#getRetryFallbackResolutionContext(),
			role,
			currentSelector,
			currentModel,
			options,
		);
	}

	async #maybeApplyUsageAwareFallback(signal: AbortSignal, confirmer?: UsageFallbackConfirmer): Promise<boolean> {
		// The walk's exclusion binds this one check, so it is read and cleared first.
		const excludeProvider = this.#walkExcludedProvider;
		this.#walkExcludedProvider = undefined;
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
			const condition = health.state === "reserve" ? "reserve reached" : "usage depleted";
			throw new Error(
				`${USAGE_PREFLIGHT_BLOCKED_PREFIX} ${condition} for ${currentSelector}; reserve policy is fail-closed.`,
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

		const fallback = await this.#findKeyedRetryFallback(currentSelector, currentModel, signal, excludeProvider);
		if (!fallback) return false;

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
					to: fallback.selector.raw,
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
		// As every failed model does, the model left takes its cooldown, here until its usage resets,
		// and the next turn after that returns there.
		return this.applyRetryFallbackCandidate(fallback.role, fallback.selector, currentSelector, {
			apiKey: fallback.apiKey,
			signal,
			reason: describeUsageFallback(health, cfgRetryUsageReservePct.get(this.#host.settings)),
			sourceCooldownUntil: usageFallbackCooldownEnd(health),
		});
	}

	/**
	 * Switches off a model whose provider has no usable credential onto the first
	 * keyed fallback candidate. As after every fallback, the model left takes its
	 * cooldown, and the primary is restored once that cooldown has ended and its
	 * credential is back.
	 */
	async applyMissingCredentialFallback(signal: AbortSignal): Promise<boolean> {
		if (!cfgRetryModelFallback.get(this.#host.settings) || this.#host.modelFallbackDisabled?.()) return false;
		const currentModel = this.#host.model();
		if (!currentModel) return false;
		const currentSelector = formatRetryFallbackSelector(currentModel, this.#host.thinkingLevel());
		const fallback = await this.#findKeyedRetryFallback(currentSelector, currentModel, signal, undefined);
		if (!fallback) return false;
		const reason = `no credential for ${currentModel.provider}`;
		return this.applyRetryFallbackCandidate(fallback.role, fallback.selector, currentSelector, {
			apiKey: fallback.apiKey,
			signal,
			reason,
			sourceCooldownUntil: this.#fallbackCooldownUntil(undefined, reason),
		});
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

	/** First keyed, eligible fallback candidate; undefined when none or when the walk went stale. */
	#findKeyedRetryFallback(
		currentSelector: string,
		currentModel: Model,
		signal: AbortSignal,
		excludeProvider: string | undefined,
	): Promise<(RetryFallbackEntry & { apiKey: string }) | undefined> {
		return this.#searchKeyedRetryFallback(
			this.#retryFallbackEntries(
				this.retryFallbackChainKeys(currentSelector, currentModel),
				currentSelector,
				currentModel,
			),
			() => signal.aborted || !modelsAreEqual(this.#host.model(), currentModel),
			undefined,
			signal,
			// The check before a model call and the switch off a model with no
			// credential pass over a depleted or reserve fallback.
			health => health.state === "depleted" || health.state === "reserve",
			excludeProvider,
		);
	}

	/** The candidates after `currentSelector` in each chain of `roles`, in order. */
	*#retryFallbackEntries(
		roles: string[],
		currentSelector: string,
		currentModel: Model,
		options?: { wrapAround?: boolean; fromStart?: boolean },
	): Generator<RetryFallbackEntry> {
		for (const role of roles) {
			for (const selector of this.findRetryFallbackCandidates(role, currentSelector, currentModel, options)) {
				yield { role, selector };
			}
		}
	}

	/**
	 * The check before a model call and the fallback walk share this search. It
	 * answers the first entry that resolves to a model with configured auth, is
	 * not in cooldown by its own string or by that model
	 * (`isRetryFallbackEntrySuppressed`, so another spelling of a model in
	 * cooldown, such as an alias `pi/<role>`, is passed over), resolves to no
	 * model the saga already left (`#leftInSaga`) and to no model of
	 * `excludeProvider`, fits the effort ceiling and the context without
	 * `excludedMessage`, reads no usage `passOverUsage` passes over, and gives a
	 * key, with that key and the model the entry resolves to. A key read that
	 * throws passes over the entry.
	 * Undefined when no entry passes, or once `stale()` is true.
	 */
	async #searchKeyedRetryFallback(
		entries: Iterable<RetryFallbackEntry>,
		stale: () => boolean,
		excludedMessage: AssistantMessage | undefined,
		signal: AbortSignal,
		passOverUsage: (health: ModelUsageHealth) => boolean,
		excludeProvider: string | undefined,
		onCooling?: (endsAt: number | undefined) => void,
	): Promise<(RetryFallbackEntry & { apiKey: string; model: Model }) | undefined> {
		const ceiling = this.#host.thinkingLevelCeiling();
		for (const { role, selector: candidate } of entries) {
			const resolved = resolveModelOverride([candidate.raw], this.#host.modelRegistry, this.#host.settings);
			const candidateModel = resolved.model ?? this.#host.modelRegistry.find(candidate.provider, candidate.id);
			if (!candidateModel || !this.#host.modelRegistry.hasConfiguredAuth(candidateModel)) continue;
			if (this.#leftInSaga(candidateModel)) continue;
			if (this.isRetryFallbackEntrySuppressed(candidate, candidateModel)) {
				onCooling?.(this.#fallbackCooldownEnd(candidate, candidateModel));
				continue;
			}
			if (excludeProvider === candidateModel.provider) continue;
			if (ceiling !== undefined && !modelSupportsEffortCeiling(candidateModel, ceiling)) continue;
			// Skip a candidate whose window cannot hold the live context so we
			// never switch onto an oversized request (issue #8065).
			if (!this.#host.contextFitsModel(candidateModel, excludedMessage)) continue;
			const candidateHealth = await this.#readCandidateUsage(candidateModel, stale, signal);
			if (candidateHealth === "stale") return undefined;
			if (candidateHealth && passOverUsage(candidateHealth)) continue;
			if (stale()) return undefined;
			let apiKey: string | undefined;
			try {
				apiKey = await this.#host.modelRegistry.getApiKey(candidateModel, this.#host.sessionId(), { signal });
			} catch {
				if (stale()) return undefined;
				continue;
			}
			if (stale()) return undefined;
			if (!apiKey) continue;
			return { role, selector: candidate, apiKey, model: candidateModel };
		}
		return undefined;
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
	 * Whether applying `candidate` at `selector`'s thinking level would leave the
	 * request unchanged: the same routed model identity (provider, id AND the
	 * `@upstream` route `formatModelStringWithRouting` preserves) and the same
	 * effective thinking level after the ceiling clamp in
	 * {@link applyRetryFallbackCandidate} and the per-model clamp in
	 * `setThinkingLevel`. A different route or a different effective level is a
	 * real change of request and stays eligible. A selector that names no level
	 * keeps the session's level.
	 */
	#isNoOpRetryFallback(candidate: Model, selector: RetryFallbackSelector): boolean {
		const active = this.#host.model();
		if (!active || formatModelStringWithRouting(candidate) !== formatModelStringWithRouting(active)) return false;
		const configured = this.#host.configuredThinkingLevel();
		const requested = selector.thinkingLevel ?? configured;
		return this.#configuredLevelAfterSwitch(candidate, requested) === configured;
	}

	/**
	 * The configured level a switch onto `model` that requests `requested`
	 * leaves, as `applyRetryFallbackCandidate` and `setThinkingLevel` set it:
	 * `auto` stays `auto`; another level is clamped to the effort ceiling and
	 * then to what `model` supports (none when `model` has no thinking).
	 */
	#configuredLevelAfterSwitch(
		model: Model,
		requested: ConfiguredThinkingLevel | undefined,
	): ConfiguredThinkingLevel | undefined {
		if (requested === AUTO_THINKING) return AUTO_THINKING;
		return resolveThinkingLevelForModel(
			model,
			clampThinkingLevelToCeiling(model, requested, this.#host.thinkingLevelCeiling()),
		);
	}

	async applyRetryFallbackCandidate(
		role: string,
		selector: RetryFallbackSelector,
		currentSelector: string,
		options?: {
			apiKey?: string;
			signal?: AbortSignal;
			reason?: string;
			/** The level to request when `selector` names none, in place of the session's. */
			inheritedThinkingLevel?: InheritedThinkingLevel;
			/**
			 * When the cooldown of the model the switch leaves (`currentSelector`) ends (epoch ms): set once
			 * the switch has committed and before `retry_fallback_applied`, so a listener of that event reads it.
			 */
			sourceCooldownUntil?: number;
		},
	): Promise<boolean> {
		const resolved = resolveModelOverride([selector.raw], this.#host.modelRegistry, this.#host.settings);
		const candidate = resolved.model ?? this.#host.modelRegistry.find(selector.provider, selector.id);
		if (!candidate) {
			throw new Error(`Retry fallback model not found: ${selector.raw}`);
		}
		const apiKey =
			options?.apiKey ??
			(await this.#host.modelRegistry.getApiKey(candidate, this.#host.sessionId(), { signal: options?.signal }));
		if (!apiKey) {
			throw new Error(`No API key for retry fallback ${selector.raw}`);
		}
		if (options?.signal?.aborted) return false;

		// Capture the configured selector (auto-aware) so a fallback chain preserves
		// `auto` instead of collapsing it to the level it resolved to this turn.
		const currentThinkingLevel = this.#host.configuredThinkingLevel();
		const requestedThinkingLevel =
			selector.thinkingLevel ??
			(options?.inheritedThinkingLevel ? options.inheritedThinkingLevel.level : currentThinkingLevel);
		// A fallback selector's explicit level (or the carried level after the
		// replacement model's floor clamp) must never exceed the session's
		// per-spawn effort ceiling.
		const nextThinkingLevel = retryFallbackThinkingLevel(
			candidate,
			requestedThinkingLevel,
			this.#host.thinkingLevelCeiling(),
		);
		const candidateSelector = formatModelStringWithRouting(candidate);
		const previousModel = this.#host.model();
		// Capture the edit mode under the outgoing model so the base system prompt
		// can be re-synced once the swap commits — `edit.modelVariants` and other
		// model-dependent prompt policy would otherwise stay pinned to the
		// chain-head model after an auto-fallback (issue #11983).
		const previousEditMode = this.#host.resolveActiveEditMode();
		// Mark routing BEFORE the swap: `setModelWithProviderSessionReset` moves the
		// model and fans `model_changed` out to subscribers synchronously, and a
		// listener reading attribution in that window must already see the incoming
		// candidate as fallback-routed. Attribution itself is safe regardless — it
		// names the last model that served, which this swap has not changed.
		const routedBeforeSwap = this.#fallbackRoutedFor;
		const servedBeforeSwap = this.#activeRetryFallback?.served;
		this.#markFallbackRouted();
		if (this.#activeRetryFallback) this.#activeRetryFallback.served = false;
		await this.#host.setModelWithProviderSessionReset(candidate);
		if (options?.signal?.aborted) {
			this.#fallbackRoutedFor = routedBeforeSwap;
			if (this.#activeRetryFallback) this.#activeRetryFallback.served = servedBeforeSwap;
			if (previousModel && this.#host.model() === candidate) {
				await this.#host.setModelWithProviderSessionReset(previousModel);
			}
			return false;
		}
		if (this.#host.model() !== candidate) {
			this.#fallbackRoutedFor = routedBeforeSwap;
			if (this.#activeRetryFallback) this.#activeRetryFallback.served = servedBeforeSwap;
			return false;
		}
		this.#usageLimitFailedCredentialIds.clear();
		this.#host.sessionManager.appendModelChange(candidateSelector, EPHEMERAL_MODEL_CHANGE_ROLE, true);
		this.#host.settings.getStorage()?.recordModelUsage(candidateSelector);
		this.#host.setThinkingLevel(nextThinkingLevel);
		if (!this.#activeRetryFallback) {
			this.#activeRetryFallback = {
				role,
				originalSelector: currentSelector,
				originalThinkingLevel: currentThinkingLevel,
				lastAppliedFallbackThinkingLevel: nextThinkingLevel,
			};
		} else {
			this.#activeRetryFallback.lastAppliedFallbackThinkingLevel = nextThinkingLevel;
		}
		this.#noteServingChange(currentSelector, previousModel, options?.reason);
		if (options?.sourceCooldownUntil !== undefined) {
			this.#host.modelRegistry.suppressSelector(currentSelector, options.sourceCooldownUntil);
		}
		await this.#host.syncAfterModelChange(previousEditMode, { retryFallback: true });
		await this.#host.emitSessionEvent({
			type: "retry_fallback_applied",
			from: currentSelector,
			to: selector.raw,
			role,
			reason: options?.reason,
		});
		return true;
	}

	async #tryRetryModelFallback(
		currentSelector: string,
		failedMessage: AssistantMessage,
		options?: RetryModelFallbackOptions,
	): Promise<boolean | "cancelled"> {
		const ceiling = this.#host.thinkingLevelCeiling();
		const latestAssistant = options?.preserveFailedTurn
			? failedMessage
			: this.#host.agent.state.messages.findLast(
					(message): message is AssistantMessage => message.role === "assistant" && message !== failedMessage,
				);
		// Permitted redemption targets are catalog policy on the refused model.
		const creditHandle = failedMessage.fallbackCreditHandle;
		const failedModel = creditHandle
			? this.#host.modelRegistry.find(failedMessage.provider, failedMessage.model)
			: undefined;
		const creditTargets = failedModel ? fallbackCreditTargets(failedModel) : [];
		// Deferring a sibling Anthropic candidate below is only worth it while
		// another attempt on the model that signed the replayed thinking follows:
		// the active model is that model, and the retry policy will retry it. Any
		// other failure — on a model that did not sign the thinking, or one the
		// policy does not retry (a refusal, a policy denial, a non-retryable error,
		// a wait past the delay cap, a spent budget) — has no source model to go
		// back to, so deferring left the whole chain untried and ended the turn.
		// Under retry.rateLimitWalksChain a rate limit on the signer counts as no
		// attempt too: the retry re-hits the same cap, while a chain entry may sit
		// under a different one.
		const sourceModel = this.#host.model();
		const signerRetryRemains =
			options?.sameModelRetryAvailable === true &&
			latestAssistant !== undefined &&
			!!sourceModel &&
			sourceModel.provider === latestAssistant.provider &&
			sourceModel.id === latestAssistant.model;
		// Read once, so one walk applies one rule to every candidate.
		const usageAwareFallback = cfgRetryUsageAwareFallback.get(this.#host.settings);
		const generation = this.#host.promptGeneration();
		// The usage reads of this walk, and the searches after a spent fallback
		// (their key reads too), share one controller, made at the first one. It
		// is the retry controller while one runs, so abortRetry() stops it. A
		// stale read or search ends the walk with no switch.
		let usageReadController: AbortController | undefined;
		const usageReadStale = (): boolean =>
			usageReadController?.signal.aborted === true ||
			this.#host.abortInProgress() ||
			this.#host.promptGeneration() !== generation ||
			!modelsAreEqual(this.#host.model(), sourceModel);
		const withUsageReadSignal = async <T>(read: (signal: AbortSignal) => Promise<T>): Promise<T> => {
			usageReadController ??= new AbortController();
			this.#retryAbortController?.abort();
			this.#retryAbortController = usageReadController;
			try {
				return await read(usageReadController.signal);
			} finally {
				if (this.#retryAbortController === usageReadController) this.#retryAbortController = undefined;
			}
		};
		// Every context fit of this walk, the searches after a spent fallback
		// included, uses `excludedMessage`, and every switch it makes records
		// the failed request's error.
		const excludedMessage = options?.preserveFailedTurn ? undefined : failedMessage;
		const reason = `Request failed: ${failedMessage.errorMessage ?? "provider returned an error without details"}`;
		// After OpenAI's cyber_policy refusal (`#isCyberPolicyWalk`) the walk takes a refused reply that
		// holds output, and drops it from the turn before it switches.
		const cyberPolicyWalk = this.#isCyberPolicyWalk(failedMessage);
		// What this pass passed over that a later pass can take (see the end of the walk): a candidate
		// whose window cannot hold the context, the soonest end of a candidate's cooldown, and whether
		// the cyber_policy hold alone holds a candidate.
		let unfitSeen = false;
		let cooldownEndsAt: number | undefined;
		let heldByClosure = false;
		// The candidates the credit hold below passes over while a refusal's
		// fallback credit is live, in chain order.
		const heldEntries: RetryFallbackEntry[] = [];
		for (const role of this.retryFallbackChainKeys(currentSelector)) {
			for (const selector of this.findRetryFallbackCandidates(role, currentSelector, undefined, options)) {
				const resolved = resolveModelOverride([selector.raw], this.#host.modelRegistry, this.#host.settings);
				const candidate = resolved.model ?? this.#host.modelRegistry.find(selector.provider, selector.id);
				if (!candidate) continue;
				// No walk sends a request to a model the saga already left (`#leftInSaga`): one
				// that refused in the turn, under any name (an alias, another spelling, another
				// route, or the same model on another provider), or one that failed in the turn
				// by its `provider/id`, whether this walk follows that failure or a later one.
				// Without this a pair of chains naming each other alternates: each hop is a model
				// the walk has already left, and each switch gives the budget back.
				if (this.#leftInSaga(candidate)) continue;
				if (this.isRetryFallbackEntrySuppressed(selector, candidate)) {
					const endsAt = this.#fallbackCooldownEnd(selector, candidate);
					if (endsAt === undefined) heldByClosure = true;
					else cooldownEndsAt = Math.min(cooldownEndsAt ?? endsAt, endsAt);
					continue;
				}
				// A candidate that would leave the request exactly as it is — same
				// routed model, same effective thinking level — is not a switch, and
				// must never be applied as one: `findRetryFallbackCandidates` excludes
				// the current model by selector STRING, while what gets applied is what
				// `resolveModelOverride` resolves that string to, clamped. When those
				// disagree, the swap "succeeds" onto the failing request, the caller
				// sets `switchedModel`, and the retry budget is reset to 1 on every
				// failure — an unbounded retry loop against a model that cannot work.
				if (this.#isNoOpRetryFallback(candidate, selector)) continue;
				if (options?.excludeProvider === candidate.provider) continue;
				// Redeeming Anthropic fallback credit replays the refused request's frozen
				// body; the server validates thinking blocks across the boundary itself
				// using the credit token.
				const canRedeemFallbackCredit =
					creditHandle !== undefined &&
					candidate.api === "anthropic-messages" &&
					candidate.provider === failedMessage.provider &&
					creditTargets.includes(candidate.id) &&
					Date.now() < creditHandle.expiresAt;
				// Anthropic signatures and redacted blocks are model-bound, while the
				// latest assistant response must remain byte-identical. While another
				// attempt on the model that signed them is still allowed, prefer it to a
				// same-provider model switch, which satisfies neither constraint; a later
				// cross-provider candidate's message transform can demote the foreign
				// thinking safely. A refusal, an account-policy denial, a non-retryable
				// error, a wait past `retry.maxDelayMs` or a spent budget makes no such
				// attempt, and, when `retry.rateLimitWalksChain` is on, a rate limit on
				// the signer makes only a futile one, so the chain moves to the
				// candidate.
				// A classifier refusal is one of those: the walk runs only once the refused
				// model's own retries are spent, and Anthropic's documented retry for a
				// refusal resends the history unchanged on another Claude model, which drops
				// the thinking blocks it cannot read (preserved thinking, "Switching models
				// mid-conversation").
				// While the refusal's fallback credit can still be redeemed, only its
				// targets pass, so an earlier non-target entry cannot forfeit the credit.
				// An Anthropic-compatible proxy that will not verify a sibling model's
				// signature is covered by the transport, not by skipping the hop: the
				// `Invalid signature in thinking block` 400 escalates to a retry that
				// replays no thinking and succeeds, and the session stops replaying it
				// afterwards.
				const creditLive =
					creditHandle !== undefined && creditTargets.length > 0 && Date.now() < creditHandle.expiresAt;
				const refusalKeepsCredit = options?.refusalWalk === true && creditLive;
				if (
					(signerRetryRemains || refusalKeepsCredit) &&
					!canRedeemFallbackCredit &&
					candidate.api === "anthropic-messages" &&
					latestAssistant?.api === "anthropic-messages" &&
					latestAssistant.provider === candidate.provider &&
					latestAssistant.model !== candidate.id &&
					latestAssistant.content.some(
						block =>
							(block.type === "thinking" && Boolean(block.thinkingSignature?.trim())) ||
							block.type === "redactedThinking",
					)
				) {
					if (refusalKeepsCredit) heldEntries.push({ role, selector });
					continue;
				}
				// A candidate whose effort floor exceeds the per-spawn ceiling would be
				// clamped UP past the cap by its model floor — skip it entirely.
				if (ceiling !== undefined && !modelSupportsEffortCeiling(candidate, ceiling)) continue;
				// Pass over a candidate whose window cannot hold the retry context. The
				// failed assistant is excluded only when retry removes it; preserved
				// unexecuted-tool turns remain part of the request (issue #8065). A later
				// pass compacts for it (`compactUnfit`, below).
				const fitsCandidate = this.#host.contextFitsModel(candidate, excludedMessage);
				if (!fitsCandidate && !options?.compactUnfit) {
					unfitSeen = true;
					continue;
				}
				// A session restricted to an OAuth account pool throws for a provider
				// none of its pooled accounts can serve; that candidate is unavailable,
				// exactly like one without a credential.
				const apiKey = await probeModelApiKey(this.#host.modelRegistry, candidate, this.#host.sessionId());
				if (!apiKey) continue;
				// With retry.usageAwareFallback on, the walk sends no request to a
				// candidate whose usage is spent; the key read above does not stop it,
				// since key selection gives back a blocked account as a last resort.
				// An account-policy, model-policy (plan) or 401 block is not spent
				// usage: it lasts minutes rather than a quota window, and the refusal
				// steps must still reach the provider's other accounts and models.
				if (usageAwareFallback) {
					const candidateUsage = await withUsageReadSignal(signal =>
						this.#readCandidateUsage(candidate, usageReadStale, signal),
					);
					if (candidateUsage === "stale") return false;
					if (candidateUsage && isUsageSpent(candidateUsage)) {
						const restoreRefusedTurn = cyberPolicyWalk ? await this.#dropRefusedTurn(failedMessage) : undefined;
						const switched = await this.#switchFromSpentFallback({
							candidate,
							selector,
							role,
							currentSelector,
							excludedMessage,
							reason,
							heldEntries,
							excludeProvider: options?.excludeProvider,
							wrapAround: options?.wrapAround === true,
							usageReadStale,
							withUsageReadSignal,
							// A cooling model the spent model's own chain names counts for the wait at the end.
							noteCooling: endsAt => {
								if (endsAt === undefined) heldByClosure = true;
								else cooldownEndsAt = Math.min(cooldownEndsAt ?? endsAt, endsAt);
							},
						});
						if (switched) return true;
						restoreRefusedTurn?.();
						if (usageReadStale()) return false;
						// Nothing found from the spent model: the walk goes on past it, so a later
						// candidate still counts for the passes after it (a compaction for one that
						// does not fit, the wait for one in cooldown).
						continue;
					}
				}
				// The refused reply leaves the turn before the switch, so what the switch and its
				// listeners write (`retry_fallback_applied`) lands on the branch the retry keeps.
				const restoreRefusedTurn = cyberPolicyWalk ? await this.#dropRefusedTurn(failedMessage) : undefined;
				if (!fitsCandidate && !(await this.#compactForFallback(candidate))) {
					restoreRefusedTurn?.();
					if (usageReadStale()) return false;
					continue;
				}
				const previousEditMode = this.#host.resolveActiveEditMode();
				const previousSystemPrompt = [...this.#host.agent.state.systemPrompt];
				const previousTools = [...this.#host.agent.state.tools];
				let applied = false;
				try {
					applied = await this.applyRetryFallbackCandidate(role, selector, currentSelector, {
						...options,
						reason,
					});
				} finally {
					if (!applied) restoreRefusedTurn?.();
				}
				// Redemption replays the refused request's frozen `system` and `tools`. If the
				// swap rebuilt either, the fallback model would be prompted with, and call tools
				// through, a surface the agent no longer runs: send a fresh request instead.
				const { systemPrompt, tools } = this.#host.agent.state;
				const requestSurfaceUnchanged =
					this.#host.resolveActiveEditMode() === previousEditMode &&
					Bun.deepEquals(systemPrompt, previousSystemPrompt) &&
					tools.length === previousTools.length &&
					tools.every((tool, index) => tool === previousTools[index]);
				if (
					applied &&
					options?.refusalWalk === true &&
					creditHandle !== undefined &&
					canRedeemFallbackCredit &&
					requestSurfaceUnchanged
				) {
					this.#activeFallbackCreditRedemption = {
						targetSelector: `${candidate.provider}/${candidate.id}`,
						handle: creditHandle,
					};
				}
				return applied;
			}
		}

		// No candidate was taken. When a same-model retry follows, it goes on with the turn. Otherwise
		// the turn does not end on a chain that has a model it can still take: the next pass compacts
		// for the first candidate the context does not fit, and when every candidate left is in
		// cooldown the walk waits for the soonest cooldown to end, however long, and walks again. A
		// model the saga already left is no candidate (`#leftInSaga`), so once every model of the
		// chains failed in the turn, the turn ends.
		if (options?.sameModelRetryAvailable === true) return false;
		if (unfitSeen)
			return this.#tryRetryModelFallback(currentSelector, failedMessage, { ...options, compactUnfit: true });
		if (cooldownEndsAt === undefined && !heldByClosure) return false;
		const waited = await this.#waitForFallbackCooldown(cooldownEndsAt, failedMessage);
		if (waited === "cancelled") return "cancelled";
		return this.#tryRetryModelFallback(currentSelector, failedMessage, options);
	}

	/**
	 * The fallback walk's answer at `candidate`, a fallback whose usage is
	 * spent: it sends that model no request and switches instead to a fallback
	 * found from it, as the check before a model call searches after a switch
	 * onto it. That check reads the spent model as depleted, which ends a
	 * reserve approval, and searches from the model's selector at the thinking
	 * level the switch would set, in the chain the switch would pin and then the
	 * model's own chain. It passes over a key read that throws and holds nothing
	 * back for a refusal credit. The context it fits is the retry's. Unlike that
	 * check, it passes over only a fallback whose usage is spent
	 * (`isUsageSpent`): one at the reserve or with unknown usage is taken, and
	 * the check before its model call then applies `retry.usageReservePolicy`
	 * to it, as after any switch. It passes over every model the saga already
	 * left (`#leftInSaga`), as every fallback search does. And unlike
	 * that check, which picks nothing for a depleted model under
	 * `retry.usageReservePolicy: "fail-closed"` (it throws), the walk switches to
	 * what the search finds under every reserve policy.
	 * It also keeps two rules of the walk after a long usage limit, which that
	 * check does not have: it passes over every model of the walk's excluded
	 * provider (`excludeProvider`), and it wraps around each chain it reads to
	 * the entries before the spent model (`wrapAround`), as the walk's own
	 * search does.
	 *
	 * When that search finds nothing, a live refusal credit counts as absent:
	 * the candidates its hold passed over are searched the same way, in chain
	 * order. When neither finds one, the walk goes on past the spent model to the
	 * next candidate of its own chains.
	 */
	async #switchFromSpentFallback({
		candidate,
		selector,
		role,
		currentSelector,
		excludedMessage,
		reason,
		heldEntries,
		excludeProvider,
		wrapAround,
		usageReadStale,
		withUsageReadSignal,
		noteCooling,
	}: SpentRetryFallback): Promise<boolean> {
		this.#usageReserveApproval = undefined;
		const ceiling = this.#host.thinkingLevelCeiling();
		const requestedThinkingLevel = selector.thinkingLevel ?? this.#host.configuredThinkingLevel();
		// The configured level the switch onto the spent model would leave: a
		// switch to a route found from it takes this level when its selector
		// names none.
		const spentThinkingLevel = this.#configuredLevelAfterSwitch(candidate, requestedThinkingLevel);
		const spentSelector = formatRetryFallbackSelector(
			candidate,
			spentThinkingLevel === AUTO_THINKING
				? clampThinkingLevelToCeiling(candidate, resolveProvisionalAutoLevel(candidate), ceiling)
				: spentThinkingLevel,
		);
		const spentRoles = this.retryFallbackChainKeys(spentSelector, candidate, {
			pinnedRole: this.#activeRetryFallback?.role ?? role,
		});
		// First, a route found from the spent model. Both searches pass over
		// only a spent fallback (`isUsageSpent`), so a later one at the reserve
		// reaches the check before its model call, as at a switch onto it.
		if (usageReadStale()) return false;
		const route = await withUsageReadSignal(signal =>
			this.#searchKeyedRetryFallback(
				this.#retryFallbackEntries(spentRoles, spentSelector, candidate, { wrapAround }),
				usageReadStale,
				excludedMessage,
				signal,
				isUsageSpent,
				excludeProvider,
				noteCooling,
			),
		);
		if (route) {
			// The switch records the walk's role when no fallback is active yet,
			// as a switch onto the spent model would.
			return this.#applyPickAfterSpentFallback(
				route,
				this.#activeRetryFallback ? route.role : role,
				currentSelector,
				reason,
				{ level: spentThinkingLevel },
			);
		}

		// Then the candidates the credit hold passed over. A held candidate keeps
		// the session's level and its own walk role. The credit holds candidates
		// only in a refusal walk, whose searches pass over the model in use (it
		// refused), so this pick is never the model in use. The walk passes over
		// a candidate of its excluded provider before the hold, so no held entry
		// is of that provider.
		if (usageReadStale()) return false;
		const held = await withUsageReadSignal(signal =>
			this.#searchKeyedRetryFallback(
				heldEntries,
				usageReadStale,
				excludedMessage,
				signal,
				isUsageSpent,
				undefined,
				noteCooling,
			),
		);
		if (held) return this.#applyPickAfterSpentFallback(held, held.role, currentSelector, reason);
		return false;
	}

	/**
	 * How both searches after a spent fallback end: with the switch to `pick`,
	 * recorded under `role`, or with no switch, and a false answer, when `pick`
	 * is the model in use at the level its selector names, or at the session's
	 * level when it names none, as the walk's own search reads it. The switch
	 * takes `inheritedThinkingLevel` in place of the session's level when
	 * `pick`'s selector names none.
	 */
	async #applyPickAfterSpentFallback(
		pick: { selector: RetryFallbackSelector; apiKey: string; model: Model },
		role: string,
		currentSelector: string,
		reason: string,
		inheritedThinkingLevel?: InheritedThinkingLevel,
	): Promise<boolean> {
		if (this.#isNoOpRetryFallback(pick.model, pick.selector)) {
			// The check reads the session's level, not `inheritedThinkingLevel`,
			// as the walk's own search does, so the walk answers false, and the
			// retry policy treats the failure as with no fallback left: the same
			// model's retry budget and backoff apply, and a spent budget ends the
			// turn. The searches pass over every model the saga left
			// (`#leftInSaga`), the model in use among them, so this is only a guard.
			return false;
		}
		// Like the check before a model call, this switch sets no credit redemption.
		return this.applyRetryFallbackCandidate(role, pick.selector, currentSelector, {
			apiKey: pick.apiKey,
			inheritedThinkingLevel,
			reason,
		});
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
	 * classifier refusals (chain consult is handled on the retryable path as a
	 * refusal walk), and turns that already emitted replay-unsafe output — except
	 * a cyber_policy walk's (`#isCyberPolicyWalk`): OpenAI's refusal ends the reply
	 * before any tool call in it runs and leaves nothing to keep, so the walk drops
	 * the reply, with the synthetic result of each of its tool calls, and goes on.
	 */
	isHardErrorFallbackEligible(message: AssistantMessage): boolean {
		if (message.stopReason !== "error") return false;
		if (this.#isUsagePreflightBlocked(message)) return false;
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
		if (this.#hasReplayUnsafeOutput(message) && !this.#isCyberPolicyWalk(message)) return false;
		const currentSelector = formatRetryFallbackSelector(model, this.#host.thinkingLevel());
		return this.retryFallbackChainKeys(currentSelector).some(
			role => this.findRetryFallbackCandidates(role, currentSelector).length > 0,
		);
	}

	/**
	 * Switch the active model from a Fireworks Fast (`-fast`) variant to its base
	 * (Standard) id — the auto fallback that makes Fast a safe default. As after
	 * every fallback, the Fast variant takes its cooldown, and the next turn after
	 * it ends returns there. A Standard route the saga already left is passed over;
	 * one in its cooldown is waited for, since Fast has just failed too and every
	 * model of the pair is cooling. Returns false when the current model is not a
	 * fast variant, the base id is missing, or it has no key; "cancelled" when an
	 * abort or a newer prompt ended the wait, which closed the saga.
	 */
	async #tryFireworksFastFallback(
		currentSelector: string,
		failedMessage: AssistantMessage,
	): Promise<boolean | "cancelled"> {
		const model = this.#activeFireworksFastModel();
		if (!model) return false;
		const baseModel = this.#host.modelRegistry.find("fireworks", toFireworksBaseModelId(model.id));
		if (!baseModel) return false;
		const baseSelector = formatModelStringWithRouting(baseModel);
		if (this.#leftInSaga(baseModel)) return false;
		const errorMessage = failedMessage.errorMessage || "Unknown error";
		// The Fast variant takes its cooldown before any wait, so the soonest end the wait reads is Standard's.
		if (!this.#host.modelRegistry.isSelectorSuppressed(currentSelector)) {
			this.noteRetryFallbackCooldown(currentSelector, undefined, errorMessage);
		}
		this.#failedModels.add(formatModelStringWithRouting(model));
		const baseCooldownEnd = this.#host.modelRegistry.selectorSuppressedUntil(baseSelector);
		if (baseCooldownEnd !== undefined) {
			const waited = await this.#waitForFallbackCooldown(baseCooldownEnd, failedMessage);
			if (waited === "cancelled") return "cancelled";
			if (this.#host.modelRegistry.isSelectorSuppressed(baseSelector)) return false;
		}
		const apiKey = await this.#host.modelRegistry.getApiKey(baseModel, this.#host.sessionId());
		if (!apiKey) return false;
		const previousEditMode = this.#host.resolveActiveEditMode();
		// A capability degrade is fallback routing too, even though it arms no
		// chain: the base model must not be reported as the configured primary.
		this.#markFallbackRouted();
		await this.#host.setModelWithProviderSessionReset(baseModel);
		this.#host.sessionManager.appendModelChange(baseSelector, EPHEMERAL_MODEL_CHANGE_ROLE, true);
		this.#host.settings.getStorage()?.recordModelUsage(baseSelector);
		const thinkingLevel = this.#host.configuredThinkingLevel();
		this.#activeRetryFallback ??= {
			role: "fireworks-fast",
			originalSelector: currentSelector,
			originalThinkingLevel: thinkingLevel,
			lastAppliedFallbackThinkingLevel: thinkingLevel,
		};
		await this.#host.syncAfterModelChange(previousEditMode, { retryFallback: true });
		this.#noteServingChange(
			currentSelector,
			model,
			"Request rejected by the Fast tier. Retrying on the Standard tier.",
		);
		await this.#host.emitSessionEvent({
			type: "retry_fallback_applied",
			from: currentSelector,
			to: baseSelector,
			role: "fireworks-fast",
			reason: "Request rejected by the Fast tier. Retrying on the Standard tier.",
		});
		return true;
	}

	/**
	 * While the primary still cools, a session whose startup passed over several models of an explicit
	 * list (`returnChain`, in list order, the primary first) goes to the earliest of the others before
	 * the model in use whose cooldown has ended. The record stays, so a later turn returns to the
	 * primary once its cooldown ends. True when the model changed.
	 */
	async #stepBackAlongReturnChain(
		currentSelector: string,
		currentModel: Model,
		signal: AbortSignal | undefined,
	): Promise<boolean> {
		const record = this.#activeRetryFallback;
		const returnChain = record?.returnChain;
		if (!record || !returnChain || returnChain.length < 2) return false;
		const registry = this.#host.modelRegistry;
		const currentKey = formatModelStringWithRouting(currentModel);
		for (const raw of returnChain.slice(1)) {
			const selector = parseRetryFallbackSelector(raw, registry);
			if (!selector) continue;
			const resolved = resolveModelOverride([selector.raw], registry, this.#host.settings);
			const model = resolved.model ?? registry.find(selector.provider, selector.id);
			if (!model) continue;
			// Only models before the one in use: the session never steps away from its primary.
			if (formatModelStringWithRouting(model) === currentKey) return false;
			if (this.isRetryFallbackEntrySuppressed(selector, model)) continue;
			const apiKey = await probeModelApiKey(registry, model, this.#host.sessionId(), { signal });
			if (
				signal?.aborted ||
				this.#activeRetryFallback !== record ||
				!modelsAreEqual(this.#host.model(), currentModel)
			) {
				return false;
			}
			if (!apiKey) continue;
			return this.applyRetryFallbackCandidate(record.role, selector, currentSelector, {
				apiKey,
				signal,
				reason: "A model before the one in use is out of its cooldown.",
			});
		}
		return false;
	}

	async #maybeRestoreRetryFallbackPrimary(signal?: AbortSignal): Promise<boolean> {
		if (!this.#activeRetryFallback) return false;
		if (this.#getRetryFallbackRevertPolicy() !== "cooldown-expiry") return false;

		const {
			originalSelector: originalSelectorRaw,
			originalThinkingLevel,
			resolveOriginalThinkingLevel,
			lastAppliedFallbackThinkingLevel,
		} = this.#activeRetryFallback;
		const originalSelector = parseRetryFallbackSelector(originalSelectorRaw, this.#host.modelRegistry);
		if (!originalSelector) {
			// Defensive: the stored selector is a model's `formatRetryFallbackSelector`
			// string or, for a fallback picked at startup, the configured role
			// string. If it does not parse, nothing is restored and the session keeps
			// running on the fallback — so drop the chain record but NOT
			// `#fallbackRouted`, whose clearing would report the fallback's remaining
			// turns as the primary.
			this.#activeRetryFallback = undefined;
			return false;
		}

		const currentModel = this.#host.model();
		if (!currentModel) return false;
		const currentSelector = formatRetryFallbackSelector(currentModel, this.#host.thinkingLevel());
		if (currentSelector === originalSelector.raw) {
			if (!this.isRetryFallbackEntrySuppressed(originalSelector, currentModel)) {
				this.clearActiveRetryFallback();
			}
			return false;
		}

		const resolvedPrimary = resolveModelOverride(
			[originalSelector.raw],
			this.#host.modelRegistry,
			this.#host.settings,
		);
		const primaryModel =
			resolvedPrimary.model ?? this.#host.modelRegistry.find(originalSelector.provider, originalSelector.id);
		// A primary recorded at startup is the configured spelling (an alias such as
		// `pi/<role>`, an id without the revision suffix), so its resolved model's key is read.
		if (primaryModel && this.isRetryFallbackEntrySuppressed(originalSelector, primaryModel)) {
			return this.#stepBackAlongReturnChain(currentSelector, currentModel, signal);
		}
		if (!primaryModel) return false;
		// A primary the session never ran on (startup chose its fallback) may have
		// no effort at or below the session's ceiling; fallback selection skips
		// such models, so restoration does too.
		const ceiling = this.#host.thinkingLevelCeiling();
		if (ceiling !== undefined && !modelSupportsEffortCeiling(primaryModel, ceiling)) return false;
		// Restoring is optional, so a primary the session's account pool cannot
		// serve is simply not restorable; its rejection must not fail the prompt.
		const record = this.#activeRetryFallback;
		const apiKey = await probeModelApiKey(this.#host.modelRegistry, primaryModel, this.#host.sessionId(), { signal });
		if (!apiKey) return false;
		// The key read awaits: a model chosen meanwhile (`/model`, which clears the record), an abort of the
		// turn, or a move by another step leaves the session where it is now.
		if (
			signal?.aborted ||
			this.#activeRetryFallback !== record ||
			!modelsAreEqual(this.#host.model(), currentModel)
		) {
			return false;
		}

		const currentThinkingLevel = this.#host.configuredThinkingLevel();
		// A primary unknown at startup gets its level picked now, on the model,
		// as session creation picks one for the model it starts on. The ceiling
		// check above keeps a task effort mapping from finding nothing.
		const primaryThinkingLevel = resolveOriginalThinkingLevel
			? resolveOriginalThinkingLevel(primaryModel)
			: originalThinkingLevel;
		const thinkingToApply =
			currentThinkingLevel === lastAppliedFallbackThinkingLevel ? primaryThinkingLevel : currentThinkingLevel;
		const primarySelector = formatModelStringWithRouting(primaryModel);
		const previousEditMode = this.#host.resolveActiveEditMode();
		// Clear before the swap: `setModelWithProviderSessionReset` and
		// `setThinkingLevel` both notify subscribers, and an observer reading
		// attribution in that window would see the restored primary still tagged
		// as fallback-served.
		this.clearActiveRetryFallback();
		await this.#host.setModelWithProviderSessionReset(primaryModel);
		this.#usageLimitFailedCredentialIds.clear();
		this.#host.sessionManager.appendModelChange(primarySelector, EPHEMERAL_MODEL_CHANGE_ROLE);
		this.#host.settings.getStorage()?.recordModelUsage(primarySelector);
		this.#host.setThinkingLevel(thinkingToApply);
		// The plain comparison: a hop kept the primary's prompt, so this is a no-op, unless a rebuild
		// while on the fallback rendered the fallback's policy, which the primary must not keep.
		await this.#host.syncAfterModelChange(previousEditMode);
		this.#noteServingChange(currentSelector, currentModel, "The primary model is available again.");
		return true;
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
	 * the new one. The notice is queued for the next prompt and rides the next request the session makes
	 * anyway: the aside provider moves it into the run still going at its next step boundary, and a queued
	 * steer or follow-up takes it on delivery. It never lands between a tool call and its result and never
	 * starts a turn by itself. A move that ended on the model the context already names, a switch no
	 * fallback caused (`/model`), and a move made in another transcript add nothing.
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
		this.#walkExcludedProvider = undefined;
		const retrySettings = cfgRetry.get(this.#host.settings);
		if (this.#host.abortInProgress() || this.#host.isDisposed()) return false;
		// The Fireworks Fast→base degrade is an intrinsic model-selection safety net,
		// not a retry loop, so it runs even when the user disabled retries: it switches
		// the model once and lets the base turn proceed.
		if (!retrySettings.enabled && !options?.fireworksFastFallback) return false;
		const classifierRefusal = this.isClassifierRefusal(message);

		const generation = this.#host.promptGeneration();
		if (this.#retryAttempt === 0) {
			this.#genericAbortStreak = 0;
			this.#refusalRetries.clear();
		}
		this.#retryAttempt++;
		if (this.#retryAttempt === 1) this.#usageLimitFailedCredentialIds.clear();
		this.#genericAbortStreak =
			message.errorMessage !== undefined && Object.hasOwn(GENERIC_ABORT_MESSAGES, message.errorMessage)
				? this.#genericAbortStreak + 1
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
			requestProvider !== model.provider;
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
			} catch (error) {
				if (!rotateAbortController.signal.aborted) throw error;
				if (this.#retryAbortController !== rotateAbortController) return false;
				return this.#endCancelledRetry(message, this.#retryCancelStopsTurn);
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
			const sameModelRetryAvailable =
				!retryBudgetExhausted &&
				!classifierRefusal &&
				!accountPolicyDenial &&
				!((options?.fireworksFastFallback || options?.hardErrorFallback) && !this.isRetryableError(message)) &&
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
			if (
				allowModelFallback &&
				retrySettings.modelFallback &&
				retryFallbackAdmits(retrySettings.fallbackOn, AIError.is(id, AIError.Flag.UsageLimit)) &&
				!staleUsageLimit &&
				!thinkingLoop &&
				!sameModelSteerReplay &&
				!waitForSiblingCredential &&
				!refusalWalkRepeats &&
				!rateLimitHoldsModel() &&
				!connectionHold
			) {
				if (classifierRefusal) {
					this.#refusalWalkTried.add(refusalWalkKey);
					// The walk passes over an entry by the model it resolves to, so the
					// model in use is recorded, not only its selector.
					if (currentModel) this.#recordRefusedModel(currentModel);
					// As every failed model does, the refused one takes its cooldown, and the
					// next turn after it returns there.
					this.noteRetryFallbackCooldown(currentSelector, undefined, errorMessage);
				} else {
					// A usage-limit wait already knows when this provider can serve
					// the session again (report reset, merged credential block,
					// sibling unblock); cooling down for less sends the revert back
					// to a still-exhausted primary. A switched credential means a
					// sibling is free now, and that wait covers only the spent one.
					const usageCooldownMs = recordedUsageLimitOutcome?.switchedCredential ? undefined : usageLimitWaitMs;
					this.noteRetryFallbackCooldown(currentSelector, usageCooldownMs ?? parsedRetryAfterMs, errorMessage);
					if (currentModel) this.#failedModels.add(formatModelStringWithRouting(currentModel));
				}
				const excludeProvider = longUsageLimitFallback ? currentModel.provider : undefined;
				const walk = await this.#tryRetryModelFallback(currentSelector, message, {
					excludeProvider,
					refusalWalk: classifierRefusal,
					preserveFailedTurn,
					wrapAround: longUsageLimitFallback,
					sameModelRetryAvailable: deferToSameModel,
				});
				// An abort or a newer prompt ended the walk's wait for a cooldown, which closed the saga.
				if (walk === "cancelled") return false;
				switchedModel = walk;
				// After a long usage limit, the check before the call this switch
				// leads to keeps the walk's exclusion.
				if (switchedModel && excludeProvider !== undefined) this.#walkExcludedProvider = excludeProvider;
			}
			// Auto fallback from a Fireworks Fast variant to its base model. Independent
			// of the role-fallback setting: it's intrinsic to the Fast contract (speed
			// best-effort, degrade to Standard on failure) and triggers on hard router
			// errors the generic retry classifier would otherwise reject.
			if (!switchedModel && allowModelFallback && options?.fireworksFastFallback) {
				const degraded = await this.#tryFireworksFastFallback(currentSelector, message);
				// An abort or a newer prompt ended the wait for Standard's cooldown, which closed the saga.
				if (degraded === "cancelled") return false;
				switchedModel = degraded;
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

		if (retryBudgetExhausted && staleUsageLimit) {
			// The spent attempts and their backoff belong to the replaced provider.
			// Give the selected model its first request without inheriting the old
			// provider's fail-fast cap or reset window.
			this.#retryAttempt = 1;
			delayMs = 0;
		} else if (retryBudgetExhausted) {
			if (!switchedModel && !switchedCredential) {
				const attempt = this.#retryAttempt - 1;
				AIError.editErrorText(
					message,
					text =>
						`Retry budget exhausted after ${attempt} ${attempt === 1 ? "retry" : "retries"}: ${text || "Unknown error"}`,
				);
				await this.#closeRetrySaga(
					{
						success: false,
						attempt,
						finalError: errorMessage,
						kind: retryFailureKind(id),
						resetAtMs: providerStatedResetAtMs(parsedRetryAtMs, recordedUsageLimitOutcome),
					},
					{ terminalTurn: message, retryErrors: { status: "superseded" } },
				);
				return false;
			}
			// A fallback model gets a fresh retry budget. Credential rotation
			// instead keeps the cumulative attempt count while bypassing the
			// same-route budget: every distinct account must be tried first.
			if (switchedModel) {
				this.#retryAttempt = 1;
				this.#genericAbortStreak = 0;
			}
		}
		if (
			((classifierRefusal && !sameModelRefusalRetry) || accountPolicyDenial) &&
			!switchedCredential &&
			!switchedModel
		) {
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
						finalError: errorMessage,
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
						finalError: errorMessage,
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
		if (exceedsDelayCap(delayMs) && !switchedCredential && !switchedModel) {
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
						: `Provider requested ${Math.ceil(delayMs)}ms wait, exceeds retry.maxDelayMs (${maxDelayMs}ms). Original error: ${errorMessage}`,
					kind: retryFailureKind(id),
					resetAtMs: providerStatedResetAtMs(parsedRetryAtMs, recordedUsageLimitOutcome),
				},
				{ terminalTurn: message },
			);
			return false;
		}

		await this.#recordPendingRetryError(message, id, { switchedCredential, switchedModel, delayMs });
		if (preserveFailedTurn) this.#keepTurn(message);
		// Quota resets elapse while the machine sleeps; capture the deadline before event delivery.
		const usageResetDeadline = AIError.is(id, AIError.Flag.UsageLimit) ? Date.now() + delayMs : undefined;

		// Registered before the retry is announced: an `abortRetry()` from an `auto_retry_start` listener
		// (the user's Esc as the retry notice appears) cancels this retry instead of finding none.
		const retryAbortController = new AbortController();
		this.#retryAbortController?.abort();
		this.#retryAbortController = retryAbortController;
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
		if (!preserveFailedTurn) {
			this.removeAssistantMessageFromActiveContext(message, "auto-retry");
		}

		// A thinking/response loop retried into identical context loops again. Inject a
		// hidden redirect so the retried turn sees a directive to break the repeated
		// pattern instead of re-sampling the same stalled reasoning.
		this.#maybeInjectThinkingLoopRedirect(id);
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
				return false;
			}
			// Aborted during sleep - emit end event so UI can clean up
			return this.#endCancelledRetry(message, this.#retryCancelStopsTurn);
		}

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

		// Retry via continue() outside the agent_end event callback chain. A
		// continuation that still fails locally must close the retry saga —
		// otherwise auto_retry_end never fires, retryPromise stays pending, and
		// the in-flight prompt() (and the TUI retry indicator) hang forever.
		this.#host.scheduleAgentContinue({
			source: "automatic-retry",
			delayMs: 1,
			generation,
			shouldContinue: () => this.#retryAttempt > 0 && !retryAbortController.signal.aborted,
			onSkip: () => {
				if (!retryAbortController.signal.aborted || this.#retryAbortController !== retryAbortController) return;
				void this.#endCancelledRetry(message, this.#retryCancelStopsTurn).catch(error =>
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

		return true;
	}

	/**
	 * Closes a retry saga whose credential wait or backoff sleep was aborted. A user
	 * stop (`stopped`) ends the turn as well ({@link #recordStoppedTurn}); a process
	 * exit or a newer prompt leaves the turn as its failed attempt left it.
	 */
	async #endCancelledRetry(failed: AssistantMessage, stopped: boolean): Promise<false> {
		const attempt = this.#retryAttempt;
		this.#retryAbortController = undefined;
		const saga = this.#takeRetrySaga();
		try {
			if (stopped) await this.#recordStoppedTurn(failed);
		} finally {
			try {
				await this.#host.emitSessionEvent({
					type: "auto_retry_end",
					success: false,
					attempt,
					finalError: RETRY_CANCELLED,
				});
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
		await this.persistTerminalEmptyErrorTurn(failed);
		this.#host.appendSessionMessage(createTurnAbortRecord(failed, RETRY_CANCELLED, Date.now()));
	}

	/**
	 * Positional backstop for {@link removeAssistantMessageFromActiveContext}:
	 * when the identity check missed, the failed assistant turn is still the
	 * active tail and the scheduled continue() would reject it. An
	 * error/aborted-stopped assistant tail is never legal continuation input
	 * and no recovery path wants it replayed on the wire, so drop it by
	 * position; any healthy tail is left untouched.
	 */
	#stripFailedAssistantTail(): void {
		const messages = this.#host.agent.state.messages;
		const tail = messages[messages.length - 1];
		if (tail?.role !== "assistant") return;
		if (tail.stopReason !== "error" && tail.stopReason !== "aborted") return;
		logger.debug("agent active context failed assistant tail stripped positionally", {
			stopReason: tail.stopReason,
			timestamp: tail.timestamp,
		});
		this.#host.agent.replaceMessages(messages.slice(0, -1));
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
				finalError: `Retry continuation failed locally: ${localError}. Original error: ${message.errorMessage ?? "Unknown error"}`,
			},
			{ terminalTurn: message },
		);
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
	#maybeInjectThinkingLoopRedirect(id: number): void {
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
		this.#host.sessionManager.appendCustomMessage(redirect);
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
		// Note: _retryAttempt is reset in the catch block of _autoRetry
		this.resolveRetry();
	}

	async #promptAgentWithIdleRetry(
		messages: AgentMessage[],
		options?: { toolChoice?: ToolChoice },
		onClaimed?: () => void,
	): Promise<void> {
		const deadline = Date.now() + 30_000;
		for (;;) {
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
				return;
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
		if (this.#host.isStreaming() || this.#host.isCompacting() || this.isRetrying) return false;

		const messages = this.#host.agent.state.messages;
		// A restored session already dropped the failed assistant turn (and its paired synthetic tool results) from
		// provider context, and a kept turn stays before its continue reminder, so the persisted display transcript is
		// the source of truth for a retryable failed tail; the decision reads it only then, from the newest compaction
		// on, since only its end decides. `toolReplayAnchor` (what `omp --restore` predicts) takes the same decision.
		const decision = retryDecision(messages, () => this.#host.sessionManager.buildTranscriptSinceCompaction());
		if (decision === undefined) return false;
		if (decision.replayStart !== undefined) {
			// The intact failed batch is the tail (in a restored session too, whose boundary is already gone from
			// active context): replay the tools directly.
			await this.#stripForToolReplay(messages, decision.replayStart);
		} else if (decision.turnEnd !== undefined) {
			// Remove the failed/aborted assistant message plus its synthetic tool
			// results (same as auto-retry does before re-attempting), keeping the
			// trailing context deliveries the continuation is sent with.
			this.#host.agent.replaceMessages([
				...messages.slice(0, decision.turnEnd - 1),
				...messages.slice(conversationEnd(messages)),
			]);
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
		const prompt = unansweredPrompt(messages, tail);
		if (prompt && tail < end) {
			this.#host.agent.replaceMessages([...messages.slice(0, tail), ...messages.slice(end)]);
		}
		return prompt;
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
		const persistedEntryId = this.#host.persistedAssistantEntryId(anchor);
		const anchorEntry =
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
					this.#isSameAssistantMessage(entry.message as AssistantMessage, anchor),
			);
		if (anchorEntry) {
			this.#host.withBashBranchTransition(() => {
				this.#host.sessionManager.branch(anchorEntry.id);
			});
		}
		this.#host.agent.replaceMessages(messages.slice(0, replayStart));
	}
}
