/**
 * Context compaction for long sessions.
 *
 * Pure functions for compaction logic. The session manager handles I/O,
 * and after compaction the session is reloaded.
 */

import {
	type AnthropicCompactionFiles,
	type Api,
	type ApiKey,
	type AssistantMessage,
	type CodexCompactionContext,
	type Context,
	type DispatchHold,
	Effort,
	type FetchImpl,
	type Message,
	type MessageAttribution,
	type Model,
	type OneshotRetryOptions,
	type ProviderPayload,
	type ProviderSessionState,
	type SimpleStreamOptions,
	standardEffort,
	type Tool,
	type Usage,
	withAuth,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createOpenAICodexCompactionRequestContext } from "@oh-my-pi/pi-ai/providers/openai-codex-compaction";
import { getOpenAIResponsesLivePrefix } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { OpenAICodexCompactionBody } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import type { InputItem as CodexInputItem } from "@oh-my-pi/pi-ai/providers/openai-codex/request-transformer";
import type { OpenAIResponsesOptions } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { getOpenAIResponsesProviderSessionState } from "@oh-my-pi/pi-ai/providers/openai-responses-state";
import { joinTextContent } from "@oh-my-pi/pi-ai/utils/text-content";
<<<<<<< HEAD
import { defuseToolMarkup } from "@oh-my-pi/pi-ai/utils/tool-markup-defuse";
import { calculateOpenAIUsageAccounting } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { isSurvivingAssistant } from "@oh-my-pi/pi-ai/providers/transform-messages";
||||||| 571236a1085b
import { calculateOpenAIUsageAccounting } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { isSurvivingAssistant } from "@oh-my-pi/pi-ai/providers/transform-messages";
=======
import { calculateOpenAIUsageAccounting, filterAppendOnlyMessages } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { withOpenAIVendorBaseUrl } from "@oh-my-pi/pi-ai/providers/openai-vendor-model";
import { isAnthropicMessagesModel, isSurvivingAssistant } from "@oh-my-pi/pi-ai/providers/transform-messages";
>>>>>>> 899836acd5f0
import { normalizeSystemPrompts, stripOpenAIResponsesOutputOnlyStatusesForReplay } from "@oh-my-pi/pi-ai/utils";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import type { StandardEffort } from "@oh-my-pi/pi-catalog/effort";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import { preferredDialect } from "@oh-my-pi/pi-catalog/identity";
import { clampThinkingLevelForModel } from "@oh-my-pi/pi-catalog/model-thinking";
import { isRecord, logger, prompt, withLoopPhase } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { countContextOverrun } from "../output-budget";
import { isExcludedFromContext } from "../message-context";
import { type AgentTelemetry, instrumentedCompleteSimple } from "../telemetry";
import { ThinkingLevel } from "../thinking";
import { Tokenizer } from "../tokenizer";
import type { AgentMessage } from "../types";
import {
	buildAnthropicCompactionInstructions,
	findAnthropicCompactionCut,
	getPreservedAnthropicCompactionData,
	requestAnthropicNativeCompaction,
	shouldUseAnthropicNativeCompaction,
	withAnthropicCompactionPreserveData,
} from "./anthropic";
import {
	buildCompactionV2Request,
	buildCompactionV2RequestFromBody,
	type CompactionV2Request,
	compactionUsesResponsesLite,
	compactionV2Api,
	getCompactionV2Endpoint,
	getCompactionV2PreserveData,
	type ResponsesCompactionUsage,
	remoteCompactionPolicyModel,
	requestCompactionV2Streaming,
	shouldUseCompactionV2Streaming,
	storeCompactionV2PreserveData,
	V2_RETAINED_MESSAGE_TOKEN_BUDGET,
	withCompactionV2TrimmedInput,
} from "./compaction-v2-streaming";
import type { CompactionEntry, SessionEntry } from "./entries";
import { NativeCompactionError } from "./errors";
import {
	type ConvertToLlm,
	createCompactionSummaryMessage,
	defaultConvertToLlm,
	getMessageFromEntry,
} from "./messages";
import {
	assertRemoteCompactionInputFits,
	buildOpenAiNativeHistory,
	degradeUnresolvedBlobHistoryItems,
	getPreservedOpenAiRemoteCompactionData,
	isOpenAiRemoteCompactionApi,
	requestOpenAiRemoteCompaction,
	requestRemoteCompaction,
	shouldUseOpenAiRemoteCompaction,
	trimRemoteCompactionInputToContextWindow,
	withOpenAiRemoteCompactionPreserveData,
} from "./openai";
import autoHandoffThresholdFocusPrompt from "./prompts/auto-handoff-threshold-focus.md" with { type: "text" };
import compactionShortSummaryPrompt from "./prompts/compaction-short-summary.md" with { type: "text" };
import compactionSummaryPrompt from "./prompts/compaction-summary.md" with { type: "text" };
import compactionTurnPrefixPrompt from "./prompts/compaction-turn-prefix.md" with { type: "text" };
import handoffDocumentPrompt from "./prompts/handoff-document.md" with { type: "text" };
import snapcompactArchiveContextPrompt from "./prompts/snapcompact-archive-context.md" with { type: "text" };

import {
	addSummaryFileOps,
	collectToolResultsByCallId,
	escapeSummaryBoundaryTags,
	extractFileOpsFromMessage,
	incompleteOutputError,
	SUMMARIZATION_SYSTEM_PROMPT,
	serializeConversationForSummary,
} from "./utils";

// ============================================================================
// File Operation Tracking
// ============================================================================

/** Details stored in CompactionEntry.details for file tracking */
export interface CompactionDetails {
	readFiles: string[];
	modifiedFiles: string[];
}

/**
 * Extract file operations from the first `end` messages and the previous compaction entry.
 */
function extractFileOperations(
	messages: AgentMessage[],
	end: number,
	entries: SessionEntry[],
	prevCompactionIndex: number,
): snapcompact.FileOperations {
	const fileOps = snapcompact.createFileOps();

	// Collect from previous compaction's details (if pi-generated)
	if (prevCompactionIndex >= 0) {
		const prevCompaction = entries[prevCompactionIndex] as CompactionEntry;
		if (!prevCompaction.fromExtension && prevCompaction.details) {
			addSummaryFileOps(fileOps, prevCompaction.details as CompactionDetails);
		}
	}

	const toolResults = collectToolResultsByCallId(messages);
	for (let i = 0; i < end; i++) extractFileOpsFromMessage(messages[i], fileOps, toolResults);

	return fileOps;
}

/** Result from compact() - SessionManager adds uuid/parentUuid when saving */
export interface CompactionResult<T = unknown> {
	summary: string;
	/** Short PR-style summary for display purposes. */
	shortSummary?: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	/** Hook-specific data (e.g., ArtifactIndex, version markers for structured compaction) */
	details?: T;
	/** Hook-provided data to persist alongside compaction entry. */
	preserveData?: Record<string, unknown>;
	/**
	 * Last entry the provider-native replay history covers. Set when a remote
	 * compaction could only fit the history before the kept tail; later entries
	 * replay normally after the native history.
	 */
	providerReplayThroughEntryId?: string;
}

// ============================================================================
// Types
// ============================================================================

export interface CompactionSettings {
	enabled: boolean;
	strategy?: "context-full" | "handoff" | "shake" | "spotlight" | "smolscan" | "snapcompact" | "off";
	thresholdPercent?: number;
	thresholdTokens?: number;
	/**
	 * Stands in for the context window when the percentage or reserve-based
	 * threshold is computed (when `> 0` and smaller than the window); a positive
	 * `thresholdTokens` still wins and is checked against the real window (at
	 * or past it, the window less its reserve applies). Set by per-model
	 * compaction limits; request and overflow budgets keep the real window.
	 */
	baseWindowTokens?: number;
	midTurnEnabled?: boolean;
	/**
	 * Tokens reserved below the context window for the next prompt + response.
	 *
	 * Leave unset to use {@link DEFAULT_RESERVE_TOKENS}; the unset state is the
	 * provenance signal that lets small-window recovery replace the default with
	 * a proportional reserve (see {@link resolveBudgetReserveTokens}). An
	 * explicit value — even one equal to the default — is always honored.
	 */
	reserveTokens?: number;
	/**
	 * Opt-in output budget for regular history summaries, clamped to the
	 * summarizer's own output limit, which is the default. The input leaves the
	 * whole budget free. Turn-prefix and provider-native summaries keep their
	 * own limits.
	 */
	summaryMaxTokens?: number;
	keepRecentTokens: number;
	autoContinue?: boolean;
	remoteEnabled?: boolean;
	remoteEndpoint?: string;
	remoteStreamingV2Enabled?: boolean;
	v2RetainedMessageBudget?: number;
}

/** Reserve applied when {@link CompactionSettings.reserveTokens} is unset. */
export const DEFAULT_RESERVE_TOKENS = 16384;

/**
 * Ceiling on the default compaction trigger (`thresholdPercent`/`thresholdTokens`
 * unset). Every request re-reads the whole context from the prompt cache, so the
 * cost of a long cycle grows with absolute size, not with the window's share:
 * 1M-class windows (past ~812K, where 85% would land above this) compact here.
 * A configured percentage, fixed trigger, or model base is not capped.
 */
export const DEFAULT_THRESHOLD_CEILING_TOKENS = 690_000;

/**
 * Hysteresis band under the compaction trigger. Maintenance counts as having
 * resolved threshold pressure only when residual context lands at or below
 * `COMPACTION_RECOVERY_BAND × threshold`. Re-checking against the raw threshold
 * lets a pass keep reclaiming a trickle of the previous turn's output and land
 * just under the line every turn, sustaining the auto-continue dead loop
 * reported in #2275; the same band stops the context-full / snapcompact tail
 * from re-firing on a history whose single most-recent kept turn already
 * exceeds the threshold. {@link prepareCompaction} sizes the kept tail to land
 * inside it.
 */
export const COMPACTION_RECOVERY_BAND = 0.8;

/** Output cap for split-turn and native summaries; a regular summary's fallback cap and planned output room. */
export const MAX_SUMMARY_TOKENS = DEFAULT_RESERVE_TOKENS;

/**
 * Output of one regular history summary: `limit`, the most a call may ask for, and `room`, what its input leaves free
 * for it and what is left of the limit after a context overflow. The limit is the summarizer's own output limit, or
 * `min(floor(0.8 × reserveTokens), MAX_SUMMARY_TOKENS)` where the catalog has none and for a custom remote endpoint,
 * which runs its own model; that cap is the room as well. A positive configured `summaryMaxTokens`, bounded by the
 * summarizer's limit, is both.
 */
function regularSummaryOutput(
	model: Model,
	reserveTokens: number,
	options: SummaryOptions | undefined,
): { limit: number; room: number } {
	const modelLimit = model.maxTokens && model.maxTokens > 0 ? model.maxTokens : undefined;
	const configured = options?.summaryMaxTokens;
	if (configured !== undefined && Number.isFinite(configured) && configured > 0) {
		const limit = Math.min(Math.floor(configured), modelLimit ?? Number.POSITIVE_INFINITY);
		return { limit, room: limit };
	}
	const fallback = Math.min(Math.floor(0.8 * reserveTokens), MAX_SUMMARY_TOKENS);
	const limit = options?.remoteEndpoint ? fallback : (modelLimit ?? fallback);
	return { limit, room: Math.min(limit, fallback) };
}

// reserveTokens is deliberately absent: an unset reserve is what marks it as
// defaulted, which resolveBudgetReserveTokens needs to distinguish "user never
// chose a reserve" from "user explicitly configured the default value".
export const DEFAULT_COMPACTION_SETTINGS: CompactionSettings = {
	enabled: true,
	strategy: "context-full",
	thresholdPercent: -1,
	thresholdTokens: -1,
	midTurnEnabled: true,
	keepRecentTokens: 20000,
	autoContinue: true,
	remoteEnabled: true,
	remoteStreamingV2Enabled: true,
	v2RetainedMessageBudget: V2_RETAINED_MESSAGE_TOKEN_BUDGET,
};

/**
 * Whether a compaction candidate preserves provider-native transport under the
 * effective settings: an OpenAI Responses compact route (V1 or streamed V2) or
 * the Anthropic compaction beta.
 */
export function shouldUseProviderNativeCompaction(
	model: Model,
	settings: Pick<CompactionSettings, "remoteEnabled" | "remoteStreamingV2Enabled">,
): boolean {
	if (settings.remoteEnabled === false) return false;
	return (
		shouldUseOpenAiRemoteCompaction(model) ||
		(settings.remoteStreamingV2Enabled !== false && shouldUseCompactionV2Streaming(model)) ||
		shouldUseAnthropicNativeCompaction(model)
	);
}

// ============================================================================
// Token calculation
// ============================================================================

/**
 * Calculate total context tokens from usage.
 * Prefers an explicit provider-reported context occupancy when available.
 * Otherwise uses totalTokens and falls back to computing from billable
 * components. Provider-side orchestration tokens are billable but never replay
 * into the conversation prefix, so they are excluded from context sizing.
 */
export function calculateContextTokens(
	usage: Pick<
		Usage,
		"input" | "output" | "cacheRead" | "cacheWrite" | "totalTokens" | "contextTokens" | "orchestration"
	>,
): number {
	if (usage.contextTokens !== undefined) {
		return Math.max(0, usage.contextTokens);
	}
	const orchestration = usage.orchestration;
	const orchestrationTotal = orchestration
		? (orchestration.input ?? 0) + (orchestration.output ?? 0) + (orchestration.cacheRead ?? 0)
		: 0;
	const raw = usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
	return Math.max(0, raw - orchestrationTotal);
}

/** Whether the provider prompt buckets leave out this turn's own output. */
export function promptTokensOmitOutput(usage: Usage): boolean {
	return usage.contextTokens === undefined && usage.input + usage.cacheRead + usage.cacheWrite > 0;
}

export function calculatePromptTokens(usage: Usage): number {
	return promptTokensOmitOutput(usage)
		? usage.input + usage.cacheRead + usage.cacheWrite
		: calculateContextTokens(usage);
}

export function hasContextTokenUsage(usage: Usage): boolean {
	// An explicit occupancy is all `calculateContextTokens` reads, so billed buckets beside a zero cannot anchor.
	if (usage.contextTokens !== undefined) return usage.contextTokens > 0;
	return usage.input + usage.cacheRead + usage.cacheWrite > 0 || calculateContextTokens(usage) > usage.output;
}

/**
 * Get usage from an assistant message if available.
 * Skips aborted and error messages as they don't have valid usage data.
 */
function getAssistantUsage(msg: AgentMessage): Usage | undefined {
	if (msg.role === "assistant" && "usage" in msg) {
		const assistantMsg = msg as AssistantMessage;
		if (assistantMsg.stopReason !== "aborted" && assistantMsg.stopReason !== "error" && assistantMsg.usage) {
			return assistantMsg.usage;
		}
	}
	return undefined;
}

/**
 * Find the last non-aborted assistant message usage from session entries.
 */
export function getLastAssistantUsage(entries: SessionEntry[]): Usage | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type === "message") {
			const usage = getAssistantUsage(entry.message);
			if (usage) return usage;
		}
	}
	return undefined;
}

/**
 * Effective reserve: at least 15% of context window or the configured floor
 * (defaulting to {@link DEFAULT_RESERVE_TOKENS} when unset), whichever is larger.
 */
export function effectiveReserveTokens(contextWindow: number, settings: CompactionSettings): number {
	return Math.max(Math.floor(contextWindow * 0.15), settings.reserveTokens ?? DEFAULT_RESERVE_TOKENS);
}

/**
 * Reserve used when deciding whether a prompt still fits inside the model window.
 *
 * The default absolute reserve predates small bundled windows and can leave no
 * practical budget there; recover a DEFAULTED reserve that is impossible for
 * the window with the 15% proportional reserve (clamped to >= 1 so the derived
 * threshold stays strictly below the window even for tiny test windows).
 * Explicit valid reserves — including one that happens to equal the default —
 * still win, because they intentionally shrink the usable prompt budget;
 * provenance is carried by `settings.reserveTokens` being unset, never by
 * comparing values against the default.
 */
export function resolveBudgetReserveTokens(contextWindow: number, settings: CompactionSettings): number {
	const reserveTokens = effectiveReserveTokens(contextWindow, settings);
	const proportionalReserveTokens = Math.max(1, Math.floor(contextWindow * 0.15));
	const reserveWasDefaulted = settings.reserveTokens === undefined;
	const defaultReserveIsEffectivelyImpossible =
		reserveWasDefaulted && reserveTokens >= contextWindow - proportionalReserveTokens;
	const reserveExceedsWindow = reserveTokens >= contextWindow;

	return defaultReserveIsEffectivelyImpossible || reserveExceedsWindow ? proportionalReserveTokens : reserveTokens;
}

/**
 * Check if compaction should trigger based on context usage.
 */
export function shouldCompact(contextTokens: number, contextWindow: number, settings: CompactionSettings): boolean {
	if (!settings.enabled || settings.strategy === "off" || contextWindow <= 0) return false;
	const thresholdTokens = resolveThresholdTokens(contextWindow, settings);
	return contextTokens > thresholdTokens;
}

/**
 * Context tokens to feed the compaction decision, floored by a local estimate of
 * the stored conversation.
 *
 * The provider-reported usage is normally ground truth, but a
 * `before_provider_request` payload transform — a compression extension (e.g.
 * Headroom), an obfuscator, or inline snapcompact — can shrink the request below
 * the real stored conversation. The provider then reports deflated prompt
 * tokens, so anchoring compaction purely on that usage lets the real history
 * grow unbounded until it overflows and native compaction can no longer run.
 * Flooring by the agent's own estimate of the stored conversation keeps the
 * compaction trigger honest regardless of on-wire compression. (Display/cost
 * accounting still uses the exact provider usage; only the compaction decision
 * takes the floor.)
 */
export function compactionContextTokens(providerContextTokens: number, storedConversationEstimate: number): number {
	return Math.max(Math.max(0, providerContextTokens), Math.max(0, storedConversationEstimate));
}

/**
 * The prompt budget below `contextWindow`: the window less
 * {@link resolveBudgetReserveTokens}, capped at `contextWindow - 1` so it never
 * reaches the whole window even when the reserve resolves to 0. Independent of
 * any configured trigger; the default {@link resolveThresholdTokens} and
 * length-stop recovery's "did the window run out" check both use it.
 */
export function promptBudgetTokens(contextWindow: number, settings: CompactionSettings): number {
	return Math.max(0, Math.min(contextWindow - 1, contextWindow - resolveBudgetReserveTokens(contextWindow, settings)));
}

export function resolveThresholdTokens(contextWindow: number, settings: CompactionSettings): number {
	// Fixed token limit takes priority over percentage, and is checked against
	// the real window: `baseWindowTokens` only rescales the policies below.
	const thresholdTokens = settings.thresholdTokens;
	if (typeof thresholdTokens === "number" && Number.isFinite(thresholdTokens) && thresholdTokens > 0) {
		// A trigger at or past the window can never fire before the request
		// overflows (a provider may cap the window below the configured point);
		// fall back to the window's prompt budget, as the reserve policy does.
		// A trigger below the window is exact, as the `f` model entries promise,
		// even one inside the reserve: the user chose that headroom. The step at
		// the window is inherent; a monotone fallback would sit at window - 1.
		if (thresholdTokens >= contextWindow) return promptBudgetTokens(contextWindow, settings);
		return Math.min(contextWindow - 1, Math.max(1, thresholdTokens));
	}
	const baseWindowTokens = settings.baseWindowTokens;
	const scaledFromBase =
		typeof baseWindowTokens === "number" && Number.isFinite(baseWindowTokens) && baseWindowTokens > 0;
	if (scaledFromBase) contextWindow = Math.min(contextWindow, baseWindowTokens);

	// Percentage-based threshold. The default absolute reserve can exceed bundled
	// small-context windows, or nearly consume a 16k-class window; in those
	// known-impossible default configurations, fall back to the proportional
	// reserve so threshold/recovery-band checks stay usable. Explicit valid
	// configured reserves still define the usable prompt budget.
	const thresholdPercent = settings.thresholdPercent;
	if (typeof thresholdPercent !== "number" || !Number.isFinite(thresholdPercent) || thresholdPercent <= 0) {
		const budget = promptBudgetTokens(contextWindow, settings);
		// A model entry's base is a window the user chose to scale from; only the bare default stops at the ceiling.
		return scaledFromBase ? budget : Math.min(budget, DEFAULT_THRESHOLD_CEILING_TOKENS);
	}
	const clampedThresholdPercent = Math.min(99, Math.max(1, thresholdPercent));
	return Math.floor(contextWindow * (clampedThresholdPercent / 100));
}

// ============================================================================
// Cut point detection
// ============================================================================

/**
 * Find valid cut points: indices of context-visible user, assistant, custom, or execution messages.
 * Never cut at tool results (they must follow their tool call).
 * When we cut at an assistant message with tool calls, its tool results follow it
 * and will be kept.
 * BashExecutionMessage and PythonExecutionMessage are treated like user messages (user-initiated context).
 */
function findValidCutPoints(entries: SessionEntry[], startIndex: number, endIndex: number): number[] {
	const cutPoints: number[] = [];
	for (let i = startIndex; i < endIndex; i++) {
		const entry = entries[i];
		switch (entry.type) {
			case "message": {
				if (isExcludedFromContext(entry.message)) break;
				const role = entry.message.role as string;
				switch (role) {
					case "bashExecution":
					case "pythonExecution":
					case "hookMessage":
					case "branchSummary":
					case "compactionSummary":
					case "user":
					case "assistant":
						cutPoints.push(i);
						break;
					case "toolResult":
						break;
				}
				break;
			}
			case "thinking_level_change":
			case "model_change":
			case "compaction":
			case "branch_summary":
			case "custom":
			case "custom_message":
			case "label":
		}
		// branch_summary and custom_message are user-role messages, valid cut points; a row kept out of
		// context is not one, so keeping it must not move the cut past the reply before it.
		if (entry.type === "branch_summary" || (entry.type === "custom_message" && !entry.excludeFromContext)) {
			cutPoints.push(i);
		}
	}
	return cutPoints;
}

/**
 * True for entries that begin a conversational turn (a user request, a shell or
 * Python execution card, a branch summary, or a custom user-role message).
 * Compaction cut alignment, turn discovery, and the collapsed display
 * transcript's orphan-head trim all share this boundary definition.
 */
export function isTurnStartEntry(entry: SessionEntry): boolean {
	if (entry.type === "branch_summary" || (entry.type === "custom_message" && !entry.excludeFromContext)) {
		return true;
	}
	if (entry.type === "message") {
		if (isExcludedFromContext(entry.message)) return false;
		const role = entry.message.role as string;
		return role === "user" || role === "bashExecution" || role === "pythonExecution";
	}
	return false;
}

/**
 * Find the user message (or shell/Python execution) that starts the turn containing the given entry index.
 * Returns -1 if no turn start found before the index.
 * Execution messages are treated like user messages for turn boundaries.
 */
export function findTurnStartIndex(entries: SessionEntry[], entryIndex: number, startIndex: number): number {
	for (let i = entryIndex; i >= startIndex; i--) {
		if (isTurnStartEntry(entries[i])) {
			return i;
		}
	}
	return -1;
}

export interface CutPointResult {
	/** Index of first entry to keep */
	firstKeptEntryIndex: number;
	/** Index of user message that starts the turn being split, or -1 if not splitting */
	turnStartIndex: number;
	/** Whether this cut splits a turn (cut point is not a user message) */
	isSplitTurn: boolean;
}

/**
 * Find the oldest complete recent-history suffix that fits `keepRecentTokens`.
 *
 * Walk backwards by valid cut points, measuring whole assistant/tool groups.
 * Keep the newest group even when it alone exceeds the budget; never retain
 * an additional older group that would push an otherwise fitting suffix over.
 *
 * Can cut at user OR assistant messages (never tool results). When cutting at an
 * assistant message with tool calls, its tool results come after and will be kept.
 *
 * Returns CutPointResult with:
 * - firstKeptEntryIndex: the entry index to start keeping from
 * - turnStartIndex: if cutting mid-turn, the user message that started that turn
 * - isSplitTurn: whether we're cutting in the middle of a turn
 *
 * Only considers entries between `startIndex` and `endIndex` (exclusive).
 */
export function findCutPoint(
	entries: SessionEntry[],
	tokenizer: Tokenizer,
	startIndex: number,
	endIndex: number,
	keepRecentTokens: number,
): CutPointResult {
	const cutPoints = findValidCutPoints(entries, startIndex, endIndex);

	if (cutPoints.length === 0) {
		return { firstKeptEntryIndex: startIndex, turnStartIndex: -1, isSplitTurn: false };
	}

	// Evaluate the budget only at valid boundaries, after counting all results
	// belonging to an assistant. Checking individual messages can either retain
	// the oversized older assistant or miss its boundary and retain all history.
	let accumulatedTokens = 0;
	// The latest surviving assistant turn replays byte-for-byte, signatures of
	// abandoned tool calls included, so it is counted as the latest.
	let latestTurnIndex = -1;
	for (let i = entries.length - 1; i >= 0 && latestTurnIndex < 0; i--) {
		const message = getMessageFromEntry(entries[i]);
		if (message?.role === "assistant" && isSurvivingAssistant(message)) latestTurnIndex = i;
	}
	let cutPointIndex = cutPoints.length - 1;
	let cutIndex = cutPoints[cutPointIndex];

	for (let i = endIndex - 1; i >= startIndex; i--) {
		const entry = entries[i];
		const message = getMessageFromEntry(entry);
		if (message) {
			accumulatedTokens +=
				i === latestTurnIndex ? tokenizer.countLatestTurn(message) : tokenizer.countMessage(message);
		}
		if (i !== cutPoints[cutPointIndex]) continue;
		if (accumulatedTokens > keepRecentTokens) break;
		cutIndex = i;
		cutPointIndex--;
	}

	const isTurnStart = isTurnStartEntry(entries[cutIndex]);
	const turnStartIndex = isTurnStart ? -1 : findTurnStartIndex(entries, cutIndex, startIndex);

	// Scan backwards from cutIndex to include any non-message entries (settings changes, etc.)
	while (cutIndex > startIndex) {
		const prevEntry = entries[cutIndex - 1];
		// Stop at session header, compaction, or reset boundaries
		if (prevEntry.type === "compaction" || prevEntry.type === "reset_boundary") {
			break;
		}
		if (getMessageFromEntry(prevEntry)) {
			// Stop if we hit any entry that contributes a message
			break;
		}
		// Include this non-message entry (settings change, label, etc.)
		cutIndex--;
	}

	return {
		firstKeptEntryIndex: cutIndex,
		turnStartIndex,
		isSplitTurn: !isTurnStart && turnStartIndex !== -1,
	};
}

// ============================================================================
// Summarization
// ============================================================================

const SUMMARIZATION_PROMPT = prompt.render(compactionSummaryPrompt);

const SHORT_SUMMARY_PROMPT = prompt.render(compactionShortSummaryPrompt);

const HANDOFF_DOCUMENT_PROMPT = prompt.render(handoffDocumentPrompt);

export const AUTO_HANDOFF_THRESHOLD_FOCUS = prompt.render(autoHandoffThresholdFocusPrompt);

function formatAdditionalContext(context: string[] | undefined): string {
	if (!context || context.length === 0) return "";
	const lines = context.map(line => `- ${line}`).join("\n");
	return `<additional-context>\n${lines}\n</additional-context>\n\n`;
}

/**
 * Resolves the reasoning effort to send on a compaction LLM call.
 *
 * - Explicit `Off` → `undefined` (omit reasoning entirely; the user said no thinking).
 * - `undefined` / `Inherit` → historical `Effort.High` default → clamped per model
 *   (preserves current behavior for users who never touched the dial).
 * - Explicit effort → respect user choice → clamped per model.
 *
 * The clamp routes through `clampThinkingLevelForModel`, which returns
 * `undefined` for reasoning models without a thinking config — the build-time
 * encoding of `compat.supportsReasoningEffort: false` (e.g.
 * `xai-oauth/grok-build`). That `undefined` then flows through to the
 * openai-responses mapper, which omits the wire param — no
 * `requireSupportedEffort` throw.
 */
function resolveCompactionEffort(model: Model, level: ThinkingLevel | undefined): Effort | undefined {
	if (level === ThinkingLevel.Off) return undefined;
	const requested = level === undefined || level === ThinkingLevel.Inherit ? Effort.High : level;
	return clampThinkingLevelForModel(model, requested);
}

/** Effort for a native compaction request, which re-issues the live turn: the live turns' own where known. */
function nativeCompactionEffort(model: Model, options: SummaryOptions): Effort | undefined {
	return options.liveEffort ? options.liveEffort.effort : resolveCompactionEffort(model, options.thinkingLevel);
}

/**
 * Build the error thrown when an LLM summarization call ends with
 * `stopReason === "error"`. Carries the provider's HTTP `errorStatus`
 * onto a top-level `.status` field so callers (notably
 * `AgentSession.#isCompactionAuthFailure`) can branch on 401/403 without
 * regex-scraping `error.message`. The `auth_unavailable` synthetic
 * (pi-native gateway) does not populate `errorStatus`, hence the legacy
 * message-based check is still required upstream — see issue #986.
 */
function createSummarizationError(prefix: string, response: AssistantMessage): Error {
	// The provider's text, not `errorDisplayText`: callers classify this error (auth,
	// overflow, retry) from its message, and the display text holds local paths.
	const text = `${prefix}: ${response.errorMessage || "Unknown error"}`;
<<<<<<< HEAD
	const error =
		response.errorStatus === undefined ? new Error(text) : new AIError.ProviderHttpError(text, response.errorStatus);
	return response.errorId === undefined ? error : AIError.attach(error, response.errorId);
||||||| 571236a1085b
	return response.errorStatus === undefined
		? new Error(text)
		: new AIError.ProviderHttpError(text, response.errorStatus);
=======
	if (AIError.is(AIError.classifyMessage(response), AIError.Flag.EmptyResponse)) {
		return new AIError.ProviderResponseError(text, { kind: "empty-output" });
	}
	return response.errorStatus === undefined
		? new Error(text)
		: new AIError.ProviderHttpError(text, response.errorStatus, { headers: AIError.errorRetryHeaders(response) });
>>>>>>> 899836acd5f0
}

function shouldRetryHandoffWithAutoToolChoice(response: AssistantMessage): boolean {
	if (response.errorStatus !== 400) return false;
	const message = response.errorMessage ?? "";
	return /\btool_choice\b/i.test(message) && /\bauto\b/i.test(message) && /\bsupported\b/i.test(message);
}

/**
 * Generate a summary of the conversation using the LLM.
 */
export interface SummaryOptions {
	promptOverride?: string;
	extraContext?: string[];
	/** Additional summary context fetched only when a compaction request consumes it. */
	loadExtraContext?: () => Promise<string[] | undefined>;
	remoteEndpoint?: string;
	/** Configured regular-summary output budget; see {@link CompactionSettings.summaryMaxTokens}. */
	summaryMaxTokens?: number;
	/** Stable system-prompt segments from the live turn, preserved for provider cache reuse. */
	remoteSystemPrompt?: string[];
	initiatorOverride?: MessageAttribution;
	metadata?: Record<string, unknown>;
	convertToLlm?: ConvertToLlm;
	/** Native serialization needs image bytes in detached copies, never in retained session messages. */
	materializeRequestImages?: <T extends object>(values: T[]) => Promise<T[]>;
	/**
	 * The provider context a live turn sends for `summarized` + `retained`, cut to
	 * `summarized`, as read by the summarizer `model`. Native compaction sends it:
	 * Anthropic so retained signed thinking keeps its prefix, OpenAI so the request
	 * shares the live turn's cached prefix, request-time reminders included.
	 * Without it the request uses `remoteSystemPrompt`, `tools` and `convertToLlm`.
	 */
	buildProviderContext?: (
		summarized: AgentMessage[],
		retained: AgentMessage[],
		signal: AbortSignal | undefined,
		model: Model,
	) => Promise<Context>;
	/**
	 * Whether a message is a turn the user wrote. Remote Compaction V2 keeps these
	 * next to the compaction item. Defaults to `role === "user"`; hosts whose
	 * user-initiated turns also arrive as custom messages (e.g. skill invocations)
	 * widen it.
	 */
	isUserAuthored?: (message: AgentMessage) => boolean;
	/**
	 * Optional telemetry handle. When provided, every LLM call emitted during
	 * compaction is wrapped in an OTEL chat span tagged with
	 * `omp.gen_ai.oneshot.kind` (`compaction_summary`, `compaction_short_summary`,
	 * or `compaction_turn_prefix`). `undefined` keeps the call paths zero-cost.
	 */
	telemetry?: AgentTelemetry;
	/**
	 * Active session thinking level. Threaded from `agent-session.ts` so
	 * compaction honors the user's `/model` thinking selection instead of
	 * silently overriding it with `Effort.High` (the historical default).
	 * `undefined` / `ThinkingLevel.Inherit` falls back to that historical
	 * default; `ThinkingLevel.Off` omits reasoning entirely. See
	 * `resolveCompactionEffort` for the conversion contract.
	 */
	thinkingLevel?: ThinkingLevel;
	/**
	 * The live turns run with native reasoning forced off (a scratchpad tool replaces it). Native
	 * compaction re-issues the live turn, so it sends the same reasoning parameters and keeps the
	 * cached prefix.
	 */
	forceReasoningOff?: boolean;
	/** The live turns leave other models' reasoning out; native compaction replaying them does too. */
	omitDemotedReasoning?: boolean;
	/**
	 * The effort the live turns send on the summarizing model (`effort` undefined: none), set when
	 * native compaction runs on the session's own model. It re-issues the live turn, so it sends this
	 * instead of the compaction effort: a different effort misses the cached prefix on models without
	 * in-conversation effort updates.
	 */
	liveEffort?: { effort: Effort | undefined };
	/** Session routing key for remote compaction transports with sticky provider sessions. */
	sessionId?: string;
	/** Prompt-cache key for conventional summary requests, gated against the summarizing model. */
	promptCacheKey?: string;
	/**
	 * Prompt-cache key for remote compaction requests, gated against the request
	 * they send (`remoteCompaction.api`/`model` override, see
	 * `remoteCompactionPolicyModel`). Defaults to {@link promptCacheKey} only when
	 * omitted; an explicit `undefined` means the remote target gets no explicit
	 * prompt-cache key (falling back to `sessionId`, never `promptCacheKey`).
	 */
	remotePromptCacheKey?: string;
	/**
	 * Codex cache route the live turns of a fork use (`StreamOptions.cacheAffinitySessionId`).
	 * Without it a compaction routes away from the cached prefix and replaces the session's socket.
	 */
	cacheAffinitySessionId?: string;
	/** Mutable provider state used to keep Codex compaction on the live session identity. */
	providerSessionState?: Map<string, ProviderSessionState>;
	/** Whether Codex remote compaction should prefer the provider WebSocket transport. */
	preferWebsockets?: boolean;
	/**
	 * The `text.verbosity` the session's normal turns send. V2 remote compaction
	 * re-issues the normal turn's body, and the backend keys its prompt cache on
	 * that field too: omitting it there drops every cached token.
	 */
	textVerbosity?: OpenAIResponsesOptions["textVerbosity"];
	/** Daybreak Blue request on Codex remote compaction; see `StreamOptions.codexAccessPrograms`. */
	codexAccessPrograms?: boolean;
	/** Classification shared by every provider request in this logical compaction. */
	codexCompaction?: CodexCompactionContext;
	/** Isolate provider WebSocket transport from the live session (used for background speculation). */
	isolateCompactionTransport?: boolean;
	/** Provider-visible tools for remote compaction transports that replay native tool history. */
	tools?: Tool[];
	/** Optional fetch implementation threaded into remote compaction calls. */
	fetch?: FetchImpl;
	/** Inspect or replace a generic remote-compaction payload before it is sent. */
	onPayload?: SimpleStreamOptions["onPayload"];
	/**
	 * Optional completion transport override for host-level request wrappers
	 * (e.g. the coding-agent provider-concurrency limiter). When provided,
	 * every local summarization oneshot (`generateSummary`,
	 * `generateTurnPrefixSummary`, `generateShortSummary`) routes through it
	 * instead of the default `completeSimple`, so cap policies enforced on
	 * the live agent turn also bracket compaction HTTP requests.
	 */
	completeImpl?: <TApi extends Api>(
		model: Model<TApi>,
		ctx: Context,
		options: SimpleStreamOptions,
	) => Promise<AssistantMessage>;
	/**
	 * Receives each OpenAI remote compaction request (V1 `/responses/compact`,
	 * V2 streaming) whose response reported usage. Those transports bypass
	 * {@link completeImpl}, so this is the only record of their spend: a
	 * content-less assistant message carrying the priced usage and duration.
	 */
	onRemoteUsage?: (message: AssistantMessage) => void;
	/**
	 * Awaited immediately before every request this compaction puts on the
	 * wire: each summarization oneshot and the stream layer's own re-dispatches,
	 * the provider-native request, and each attempt of a remote compaction
	 * (Responses V1 and V2, and `remoteEndpoint`). Only the oneshots reach
	 * {@link completeImpl}; the remote requests fetch on their own, so a host
	 * that gates its requests (omp's `/pause`) must hold them here rather than
	 * in a completion wrapper. See `StreamOptions.beforeDispatch`.
	 */
	beforeDispatch?: DispatchHold;
	/**
	 * Transient-failure retry for the summarization oneshots (`generateSummary`,
	 * `generateShortSummary`, `generateTurnPrefixSummary`).
	 *
	 * Defaults to the one-shot helper's short blip budget. Pass `false` when
	 * the caller owns retries for the whole compaction attempt.
	 */
	oneshotRetry?: OneshotRetryOptions | false;
	/**
	 * Whether the provider may send a summarization request again after a rate
	 * limit (HTTP 429) refused it; see `StreamOptions.retryRateLimits`. A caller
	 * that answers a refusal by compacting on another model sets `false`, so the
	 * refusal reaches its candidate walk after one request.
	 */
	retryRateLimits?: boolean;
}

/**
 * The record {@link SummaryOptions.onRemoteUsage} receives for one OpenAI
 * remote compaction request, priced at `model`'s catalog rates (a
 * `remoteCompaction.model` override is recorded by id; it has no rates here).
 */
function remoteCompactionUsageMessage(
	model: Model,
	usage: ResponsesCompactionUsage,
	startedAt: number,
): AssistantMessage {
	const target = remoteCompactionPolicyModel(model);
	const tokens = calculateOpenAIUsageAccounting({
		promptTokens: usage.inputTokens,
		outputTokens: usage.outputTokens,
		cachedTokens: usage.cachedInputTokens ?? 0,
		reasoningTokens: usage.reasoningOutputTokens ?? 0,
		cacheWriteOpenRouter: usage.cacheWriteTokens,
		cacheWriteDeepSeek: undefined,
		hasDeepSeekCacheHitAndMiss: false,
	});
	const billed: Usage = { ...tokens, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	billed.cost = calculateCost(model, billed);
	const now = Date.now();
	return {
		role: "assistant",
		content: [],
		api: target.api,
		provider: model.provider,
		model: target.id,
		usage: billed,
		stopReason: "stop",
		timestamp: now,
		duration: now - startedAt,
	};
}

/**
 * Resolve the oneshot retry policy for a summarization call. Enabled by default
 * so a lone transient blip cannot abort compaction; `false` opts out for callers
 * that already retry the whole attempt (see `SummaryOptions.oneshotRetry`).
 * `retryRateLimits` reaches it too, so a caller that can compact on another
 * model does not wait out a rate limit here either.
 */
function summaryOneshotRetry(options: SummaryOptions | undefined): OneshotRetryOptions | undefined {
	const configured = options?.oneshotRetry;
	if (configured === false) return undefined;
	return options?.retryRateLimits === undefined
		? (configured ?? {})
		: { ...configured, retryRateLimits: options.retryRateLimits };
}

function localCodexCompaction(options: SummaryOptions | undefined) {
	return createOpenAICodexCompactionRequestContext({
		context: options?.codexCompaction,
		implementation: "responses",
	});
}

function formatPreviousSnapcompactArchive(archiveText: string): string {
	return prompt.render(snapcompactArchiveContextPrompt, { archiveText });
}

function mergePreviousSummaryWithSnapcompactArchive(
	previousSummary: string | undefined,
	archiveText: string | undefined,
): string | undefined {
	if (!archiveText) return previousSummary;
	const archiveSummary = formatPreviousSnapcompactArchive(archiveText);
	return previousSummary ? `${previousSummary}\n\n${archiveSummary}` : archiveSummary;
}

function createSnapcompactArchiveMigrationMessage(archiveText: string): Message {
	return {
		role: "user",
		content: [{ type: "text", text: formatPreviousSnapcompactArchive(archiveText) }],
		timestamp: Date.now(),
	};
}

/**
 * Fallback window for a model whose catalog entry carries no usable context
 * window; matches the smallest window any compaction-capable model ships with.
 */
const DEFAULT_SUMMARY_INPUT_WINDOW = 200_000;

/**
 * Smallest conversation window worth retrying after a provider overflow.
 * Scaled down (never below 1k) for small-context summarizers.
 */
const MIN_SUMMARY_INPUT_TOKENS = 16_384;

/** Smallest window worth planning for `model`; below this, overflow recovery gives up. */
function minSummaryInputTokens(model: Model): number {
	const window = model.contextWindow && model.contextWindow > 0 ? model.contextWindow : DEFAULT_SUMMARY_INPUT_WINDOW;
	return Math.min(MIN_SUMMARY_INPUT_TOKENS, Math.max(1_024, Math.floor(window / 8)));
}

/** The summarizer's window, discounted for prompt scaffolding and tokenizer differences. */
function summaryUsableTokens(model: Model): number {
	const window = model.contextWindow && model.contextWindow > 0 ? model.contextWindow : DEFAULT_SUMMARY_INPUT_WINDOW;
	// 0.8, not "window minus reserves": provider tokenizers disagree with the
	// local cl100k estimate by a few percent, and being wrong here is a hard
	// 400 on the one call that is supposed to rescue an oversized session.
	return Math.floor(window * 0.8);
}

/** Input for one call, carried summary included, beside `outputRoom` tokens of output. */
function summaryInputBudgetTokens(model: Model, outputRoom: number): number {
	return Math.max(minSummaryInputTokens(model), summaryUsableTokens(model) - outputRoom);
}

/**
 * Clamp one serialized window to the budget. Only reachable when a SINGLE
 * message serializes above the budget (an oversized paste): the alternative is
 * a provider rejection that no retry can clear, which strands the session with
 * a full window forever.
 */
function clampConversationToBudget(text: string, budgetTokens: number, tokens: number): string {
	if (tokens <= budgetTokens) return text;
	const keep = Math.max(1024, Math.floor((text.length * budgetTokens * 0.95) / tokens));
	if (keep >= text.length) return text;
	return `${text.slice(0, keep)}\n\n[... ${text.length - keep} more characters truncated]`;
}

export async function generateSummary(
	currentMessages: AgentMessage[],
	model: Model,
	reserveTokens: number,
	apiKey: ApiKey,
	signal?: AbortSignal,
	customInstructions?: string,
	previousSummary?: string,
	options?: SummaryOptions,
): Promise<string> {
	const { limit, room: outputRoom } = regularSummaryOutput(model, reserveTokens, options);
	let outputLimit = limit;
	const contextWindow =
		model.contextWindow && model.contextWindow > 0 ? model.contextWindow : DEFAULT_SUMMARY_INPUT_WINDOW;
	// The call a retry replaces; a retry must ask for less.
	let rejected: { error: unknown; promptTokens: number; maxTokens: number; ceiling: number } | undefined;

	// Serialize conversation to text so model doesn't try to continue it
	// Convert to LLM messages first (handles custom app messages when caller provides a transformer).
	const llmMessages = (options?.convertToLlm ?? defaultConvertToLlm)(currentMessages);
	const dialect = preferredDialect(model.id);
	const dropThinking = resolveCatalogPolicy(model).classifierCotExtraction === true;
	const tokenizer = new Tokenizer(model);
	let carriedSummary = previousSummary;
	let start = 0;
	const catalogBudget = summaryInputBudgetTokens(model, outputRoom);
	let inputBudget = catalogBudget;
	let windowFloor = minSummaryInputTokens(model);
	let messageTokens: number[] | undefined;
	function nextWindow(budgetTokens: number) {
		// Most histories fit without a per-message sizing pass.
		if (start === 0 && inputBudget === catalogBudget) {
			const text = serializeConversationForSummary(llmMessages, dialect, dropThinking);
			const budget = tokenizer.checkTokenBudget(text, budgetTokens);
			if (budget.fits || llmMessages.length <= 1) return { text, budget, end: llmMessages.length };
		}
		messageTokens ??= [];
		let tokens = 0;
		let end = start;
		while (end < llmMessages.length) {
			const count = (messageTokens[end] ??= tokenizer.countTokens(
				serializeConversationForSummary([llmMessages[end]], dialect, dropThinking),
				"strict",
			));
			if (end > start && tokens + count > budgetTokens) break;
			tokens += count;
			end++;
		}
		// Separators can make the packed conversation larger than the sum of
		// its parts. Split at a message boundary rather than discard its tail.
		for (;;) {
			const text = serializeConversationForSummary(llmMessages.slice(start, end), dialect, dropThinking);
			const budget = tokenizer.checkTokenBudget(text, budgetTokens);
			if (budget.fits || end <= start + 1) return { text, budget, end };
			end--;
		}
	}
	/** Re-plans a rejected or too-large window smaller; false when it cannot shrink. */
	function shrinkInput(
		planned: { text: string; budget: { tokens: number; exact: boolean }; end: number },
		budgetTokens: number,
		carriedTokens: number,
		canDropMessage: boolean,
	): boolean {
		// Halve what was actually SENT, not the budget it was planned against:
		// the rejection proves the plan was fiction, so converging on the real
		// cap must not spend a call per level of an imaginary ladder. The cheap
		// fit path never counted this window, so pay for the exact size here —
		// one tokenization is nothing against the provider round trip already lost.
		const windowTokens = planned.budget.exact ? planned.budget.tokens : tokenizer.countTokens(planned.text, "strict");
		const sent = Math.min(budgetTokens, windowTokens);
		if (sent > minSummaryInputTokens(model)) {
			inputBudget = carriedTokens + Math.max(minSummaryInputTokens(model), Math.floor(sent / 2));
		} else if (canDropMessage && planned.end > start + 1) {
			// Below the input floor, the retry drops at least the last whole message.
			windowFloor = sent - 1;
			inputBudget = carriedTokens + windowFloor;
		} else {
			return false;
		}
		return true;
	}
	for (;;) {
		// Cancellation ends the fold: no window starts on an aborted signal.
		if (signal?.aborted) throw new AIError.AbortError("Summarization aborted", { cause: signal.reason });
		// The previous call's actual output is input to this one. Pack only
		// this window, not the remaining windows against a hypothetical cap.
		const head = carriedSummary
			? `<previous-summary>\nSummary of the earlier work in this conversation:\n\n${escapeSummaryBoundaryTags(carriedSummary)}\n</previous-summary>\n\n`
			: "";
		const carriedTokens = head ? tokenizer.countTokens(head, "strict") : 0;
		const budgetTokens = Math.max(windowFloor, inputBudget - carriedTokens);
		const planned = nextWindow(budgetTokens);
		const { text, budget, end } = planned;
		const inputTokens = carriedTokens + Math.min(budget.tokens, budgetTokens);
		const promptText = summaryPromptText(
			head + (budget.fits ? text : clampConversationToBudget(text, budgetTokens, budget.tokens)),
			customInstructions,
			options,
		);
		const promptTokens = tokenizer.countTokens(`${SUMMARIZATION_SYSTEM_PROMPT}\n${promptText}`, "strict");
		const retryCeiling = rejected ? rejected.ceiling - 1 : Number.POSITIVE_INFINITY;
		// All output, thinking a provider adds on top included, stays inside the window; a remote endpoint has its own.
		const ceiling = options?.remoteEndpoint
			? retryCeiling
			: Math.min(model.maxTokens || Number.POSITIVE_INFINITY, contextWindow - promptTokens, retryCeiling);
		const most = Math.min(outputLimit, rejected?.maxTokens ?? Number.POSITIVE_INFINITY, retryCeiling);
		const maxTokens = Math.min(most, ceiling, Math.max(1_024, summaryUsableTokens(model) - inputTokens));
		// A remote endpoint adds no thinking, so its output is its maxTokens alone.
		const notSmaller =
			rejected !== undefined &&
			(promptTokens + maxTokens >= rejected.promptTokens + rejected.maxTokens ||
				(!options?.remoteEndpoint && promptTokens + ceiling >= rejected.promptTokens + rejected.ceiling));
		// A retry no smaller than its rejected call, or too little room for a summary: shrink without a call.
		if (notSmaller || maxTokens < Math.min(1_024, most)) {
			if (shrinkInput(planned, budgetTokens, carriedTokens, true)) continue;
			if (rejected && notSmaller) throw rejected.error;
		}
		if (ceiling < 1) {
			throw AIError.attach(
				new Error(
					`Summarization prompt is too long: ${promptTokens} tokens leave no output room in the ${contextWindow}-token context window`,
				),
				AIError.create(AIError.Flag.ContextOverflow),
			);
		}
		try {
			const callModel =
				ceiling < (model.maxTokens || Number.POSITIVE_INFINITY) ? { ...model, maxTokens: ceiling } : model;
			carriedSummary = await summarizeConversationWindow(promptText, callModel, maxTokens, apiKey, signal, options);
		} catch (error) {
			// The catalog window can overstate what the provider actually accepts:
			// `claude-sonnet-4-5` advertises 1M but is beta-gated to 200k on OAuth
			// credentials (see `anthropic.ts` — the 1M beta is never advertised).
			// Halve and re-plan rather than failing the whole compaction on a
			// window size only the provider can tell us is wrong.
			const outputCanShrink = maxTokens > outputRoom;
			if (
				!AIError.is(AIError.classify(error), AIError.Flag.ContextOverflow) ||
				!(shrinkInput(planned, budgetTokens, carriedTokens, !outputCanShrink) || outputCanShrink)
			) {
				throw error;
			}
			outputLimit = outputRoom;
			rejected = { error, promptTokens, maxTokens, ceiling };
			continue;
		}
<<<<<<< HEAD
		if (!carriedSummary.trim()) throw new Error("Summarization failed: empty summary");
||||||| 571236a1085b
=======
		rejected = undefined;
>>>>>>> 899836acd5f0
		start = end;
		if (start >= llmMessages.length) return carriedSummary ?? "";
	}
}

/** Summarizes `promptText` through the configured remote compaction endpoint. */
async function requestRemoteSummary(
	endpoint: string,
	promptText: string,
	model: Model,
	maxTokens: number,
	apiKey: ApiKey,
	signal: AbortSignal | undefined,
	options: SummaryOptions,
): Promise<string> {
	const remote = await withAuth(
		apiKey,
		key =>
			requestRemoteCompaction(
				endpoint,
				{ systemPrompt: SUMMARIZATION_SYSTEM_PROMPT, prompt: promptText, maxTokens },
				signal,
				{
					fetch: options.fetch,
					model,
					apiKey: key,
					beforeDispatch: options.beforeDispatch,
					onPayload: options.onPayload,
				},
			),
		{ signal, missingKeyMessage: "Remote compaction credentials unavailable" },
	);
	if (!remote.summary.trim()) {
		throw new AIError.ProviderResponseError("Remote compaction returned no summary text", { kind: "empty-output" });
	}
	return remote.summary;
}

/** One local summarization completion of `promptText` at the session's compaction effort; `oneshotKind` labels its telemetry. */
function completeSummaryPrompt(
	promptText: string,
	model: Model,
	maxTokens: number,
	apiKey: ApiKey,
	signal: AbortSignal | undefined,
	options: SummaryOptions | undefined,
	oneshotKind: string,
): Promise<AssistantMessage> {
	return instrumentedCompleteSimple(
		model,
		{
			systemPrompt: [SUMMARIZATION_SYSTEM_PROMPT],
			messages: [{ role: "user", content: [{ type: "text", text: promptText }], timestamp: Date.now() }],
		},
		{
			maxTokens,
			signal,
			apiKey,
			reasoning: resolveCompactionEffort(model, options?.thinkingLevel),
			initiatorOverride: options?.initiatorOverride,
			metadata: options?.metadata,
			fetch: options?.fetch,
			sessionId: options?.sessionId,
			promptCacheKey: options?.promptCacheKey,
			cacheAffinitySessionId: options?.cacheAffinitySessionId,
			providerSessionState: options?.providerSessionState,
			cursorRole: "fork",
			...(options?.isolateCompactionTransport ? { preferWebsockets: false } : {}),
			codexCompaction: localCodexCompaction(options),
			retryRateLimits: options?.retryRateLimits,
			beforeDispatch: options?.beforeDispatch,
		},
		{
			telemetry: options?.telemetry,
			oneshotKind,
			completeImpl: options?.completeImpl,
			retry: summaryOneshotRetry(options),
			requireText: true,
		},
	);
}

/** The user prompt of one summarization call over a single conversation window. */
function summaryPromptText(
	conversationText: string,
	customInstructions: string | undefined,
	options: SummaryOptions | undefined,
): string {
	let basePrompt = options?.promptOverride || SUMMARIZATION_PROMPT;
	if (customInstructions) {
		basePrompt = `${basePrompt}\n\nAdditional focus: ${customInstructions}`;
	}

	let promptText = `<conversation>\n${conversationText}\n</conversation>\n\n`;
	promptText += formatAdditionalContext(options?.extraContext);
	promptText += basePrompt;
	return promptText;
}

/** One summarization call over a single conversation window. */
async function summarizeConversationWindow(
	promptText: string,
	model: Model,
	maxTokens: number,
	apiKey: ApiKey,
	signal: AbortSignal | undefined,
	options: SummaryOptions | undefined,
): Promise<string> {
	if (options?.remoteEndpoint) {
		return requestRemoteSummary(options.remoteEndpoint, promptText, model, maxTokens, apiKey, signal, options);
	}

	const response = await completeSummaryPrompt(
		promptText,
		model,
		maxTokens,
		apiKey,
		signal,
		options,
		"compaction_summary",
	);

	// Providers report cancellation as a resolved message with partial output.
	// It is no summary, and the next window would start on the same aborted signal.
	if (response.stopReason === "aborted") {
		throw new AIError.AbortError("Summarization aborted", { cause: signal?.reason });
	}
	if (response.stopReason === "error") {
		throw createSummarizationError("Summarization failed", response);
	}
	if (response.stopReason === "length") {
		throw new Error(incompleteOutputError("Summarization failed"));
	}

	return joinTextContent(response.content);
}

// ============================================================================
// Handoff generation
// ============================================================================

export interface HandoffOptions {
	/** Live agent system prompt — passed verbatim so providers hit the cached prefix. */
	systemPrompt: string[];
	/** Live agent tool list — same purpose. No tool runs: see {@link generateHandoffFromContext}. */
	tools?: Tool[];
	customInstructions?: string;
	convertToLlm?: ConvertToLlm;
	initiatorOverride?: MessageAttribution;
	metadata?: Record<string, unknown>;
	/**
	 * Optional telemetry handle. When provided, the handoff LLM call is
	 * wrapped in an OTEL chat span tagged with `omp.gen_ai.oneshot.kind = "handoff"`.
	 */
	telemetry?: AgentTelemetry;
	/**
	 * Active session thinking level. Threaded from `agent-session.ts` so
	 * handoff generation honors the user's `/model` thinking selection
	 * instead of silently overriding it with `Effort.High`. With no live turn
	 * to mirror, the request sends it as `resolveCompactionEffort` converts it.
	 */
	thinkingLevel?: ThinkingLevel;
}

export function renderHandoffPrompt(customInstructions?: string): string {
	if (!customInstructions) return HANDOFF_DOCUMENT_PROMPT;
	return prompt.render(handoffDocumentPrompt, {
		additionalFocus: customInstructions,
	});
}

export interface HandoffFromContextOptions {
	/**
	 * Stream options mirrored from the live agent turn: `apiKey`, `signal`, the
	 * `sessionId`/`promptCacheKey` cache-routing pair, `serviceTier`, the
	 * thinking settings (`reasoning`, `disableReasoning`, `thinkingBudgets`), and
	 * the session's payload/response hooks. Sending the same routing + payload
	 * shape the main loop uses is what lets the handoff oneshot READ the provider
	 * prompt cache the live turn populated instead of cold-missing the whole
<<<<<<< HEAD
	 * prefix. `maxTokens` and `toolChoice` are set internally; `reasoning` too,
	 * unless {@link conversationShaped}.
||||||| 571236a1085b
	 * prefix. `maxTokens`, `reasoning` and `toolChoice` are set internally and
	 * override anything provided here.
=======
	 * prefix: providers key the cached conversation on the thinking settings too.
	 * `maxTokens`, `toolChoice` and `toolFreeTurn` are set internally and override
	 * anything provided here.
>>>>>>> 899836acd5f0
	 */
	streamOptions: SimpleStreamOptions;
	/** Optional completion transport override for host-level request wrappers. */
	completeImpl?: <TApi extends Api>(
		model: Model<TApi>,
		ctx: Context,
		options: SimpleStreamOptions,
	) => Promise<AssistantMessage>;
	/** See {@link HandoffOptions.telemetry}. */
	telemetry?: AgentTelemetry;
<<<<<<< HEAD
	/** See {@link HandoffOptions.thinkingLevel}. Unused when {@link conversationShaped}. */
	thinkingLevel?: ThinkingLevel;
	/**
	 * `streamOptions` carry the live conversation's reasoning for this model (the host shaped the
	 * request as one more turn over it): keep them, so the request matches the cached prefix,
	 * instead of resolving the effort from {@link thinkingLevel}.
	 */
	conversationShaped?: boolean;
	/**
	 * The request runs on the conversation's own provider session, so it is sent once. After a failed
	 * attempt that session may already hold the handoff turn: a resend would no longer match it and replay
	 * cold, and the auto-`tool_choice` retry could call tools inside the live conversation.
	 */
	liveSession?: boolean;
||||||| 571236a1085b
	/** See {@link HandoffOptions.thinkingLevel}. */
	thinkingLevel?: ThinkingLevel;
=======
>>>>>>> 899836acd5f0
}

/**
 * Run the handoff oneshot against a fully-built provider {@link Context}.
 *
 * The caller assembles `context` exactly like a live agent turn — same system
 * prompt, normalized tools, transformed + obfuscated message history, with the
 * trailing handoff-prompt message already appended — and supplies
 * `streamOptions` that mirror the live turn's cache routing. That keeps the
 * cache-preserving context construction in the host (which owns the transform
 * pipeline) while this function centralizes the handoff request contract:
 * cache-first tool choice, one retry for auto-only `tool_choice` providers, one
 * retry with `tool_choice: none` for a reply that ends on a tool call (only
 * on an Anthropic Messages model, and not after the auto-only retry; if that
 * retry gets the auto-only 400, the earlier reply's text is kept), oneshot
 * telemetry, text-only extraction (which drops the reply's tool calls), and
 * provider-error mapping.
 */
export async function generateHandoffFromContext(
	context: Context,
	model: Model,
	options: HandoffFromContextOptions,
): Promise<string> {
	const overrun = countContextOverrun(context, model, new Tokenizer(model));
	if (overrun !== undefined) {
		throw new Error(
			`Handoff input does not fit ${model.provider}/${model.id}: at least ${overrun} prompt tokens ` +
				`leave no room for output in its ${model.contextWindow}-token window`,
		);
	}
<<<<<<< HEAD
	const requestOptions: SimpleStreamOptions = {
||||||| 571236a1085b
	const requestOptions = {
=======
	// Anthropic Messages keys its messages cache on `tool_choice`, and a live turn sends none, so a `none` there
	// would write the whole conversation to the cache again: the request goes out as `none` with `toolFreeTurn`, and
	// the adapter sends no `tool_choice` (the live tools stay only for the cache) unless the request as sent, after
	// the payload hook, declares a tool the provider runs itself, which only `none` keeps from running. Elsewhere
	// `none` keeps the model from calling them.
	const toolFreeTurn = isAnthropicMessagesModel(model);
	const requestOptions = {
>>>>>>> 899836acd5f0
		...options.streamOptions,
		// Bound the document like a summary: without an explicit cap a local
		// server falls back to its own (possibly unlimited) output limit, so a
		// runaway stream never ends and maintenance never reaches its next method.
		// Hitting the cap ends with `stopReason: "length"`, rejected below.
		maxTokens: MAX_SUMMARY_TOKENS,
<<<<<<< HEAD
		...(!options.conversationShaped && { reasoning: resolveCompactionEffort(model, options.thinkingLevel) }),
		toolChoice: "none",
||||||| 571236a1085b
		reasoning: resolveCompactionEffort(model, options.thinkingLevel),
		toolChoice: "none" as const,
=======
		toolChoice: "none" as const,
		toolFreeTurn,
>>>>>>> 899836acd5f0
	};
	let response = await instrumentedCompleteSimple(model, context, requestOptions, {
		telemetry: options.telemetry,
		oneshotKind: "handoff",
		completeImpl: options.completeImpl,
		retry: options.liveSession ? undefined : {},
	});
<<<<<<< HEAD
	if (response.stopReason === "error" && !options.liveSession && shouldRetryHandoffWithAutoToolChoice(response)) {
||||||| 571236a1085b
	if (response.stopReason === "error" && shouldRetryHandoffWithAutoToolChoice(response)) {
=======
	// An endpoint that accepts only `auto` refuses `none` with a 400: ask again with `auto` and take that reply's
	// text, dropping any tool call it makes, since a further `none` request would be refused the same way.
	const refusedNone = response.stopReason === "error" && shouldRetryHandoffWithAutoToolChoice(response);
	if (refusedNone) {
>>>>>>> 899836acd5f0
		response = await instrumentedCompleteSimple(
			model,
			context,
			{ ...requestOptions, toolChoice: "auto" },
			{ telemetry: options.telemetry, oneshotKind: "handoff", completeImpl: options.completeImpl, retry: {} },
		);
	}
	// On an Anthropic Messages model, when no auto-only retry ran: a reply that ends on a tool call holds no
	// finished document, whether it stopped for the call or ended its turn there. Ask once more with hard `none`
	// and the same tools, rather than rewriting the cached prefix or leaving historical calls undeclared.
	// If an auto-only endpoint refuses this hard `none`, keep the text of the earlier accepted reply.
	if (
		toolFreeTurn &&
		!refusedNone &&
		(response.stopReason === "toolUse" || response.stopReason === "stop") &&
		response.content.at(-1)?.type === "toolCall"
	) {
		const toolCallReply = response;
		const retryResponse = await instrumentedCompleteSimple(
			model,
			context,
			{ ...requestOptions, toolFreeTurn: false },
			{ telemetry: options.telemetry, oneshotKind: "handoff", completeImpl: options.completeImpl, retry: {} },
		);
		response =
			retryResponse.stopReason === "error" && shouldRetryHandoffWithAutoToolChoice(retryResponse)
				? toolCallReply
				: retryResponse;
	}

	if (response.stopReason === "error") {
		throw createSummarizationError("Handoff generation failed", response);
	}
	if (response.stopReason === "length") {
		throw new Error(incompleteOutputError("Handoff generation failed"));
	}

	return joinTextContent(response.content);
}

export async function generateHandoff(
	messages: AgentMessage[],
	model: Model,
	apiKey: ApiKey,
	options: HandoffOptions,
	signal?: AbortSignal,
): Promise<string> {
	const llmMessages = (options.convertToLlm ?? defaultConvertToLlm)(messages);
	const requestMessages: Message[] = [
		...llmMessages,
		{
			role: "user",
			content: [{ type: "text", text: renderHandoffPrompt(options.customInstructions) }],
			attribution: "agent",
			timestamp: Date.now(),
		},
	];

	return generateHandoffFromContext(
		{ systemPrompt: options.systemPrompt, messages: requestMessages, tools: options.tools },
		model,
		{
			streamOptions: {
				apiKey,
				signal,
				initiatorOverride: options.initiatorOverride,
				metadata: options.metadata,
				reasoning: resolveCompactionEffort(model, options.thinkingLevel),
			},
			telemetry: options.telemetry,
		},
	);
}

/** Result of the short-summary request before it is mapped to the optional field. */
type ShortSummaryOutcome = { kind: "text"; text: string } | { kind: "failed"; error: string } | { kind: "aborted" };

/**
 * Generate the optional display summary. Cancellation propagates as an
 * `AbortError`; every other failure or an empty answer yields `undefined`, so
 * a completed full summary is never discarded for this display-only field.
 */
async function generateShortSummary(
	recentMessages: AgentMessage[],
	historySummary: string | undefined,
	model: Model,
	reserveTokens: number,
	apiKey: ApiKey,
	signal?: AbortSignal,
	options?: SummaryOptions,
): Promise<string | undefined> {
	// Cancellation ends before any request: no short summary starts on an aborted signal.
	if (signal?.aborted) throw new AIError.AbortError("Short summary aborted", { cause: signal?.reason });
	const maxTokens = Math.min(512, Math.floor(0.2 * reserveTokens));
	const llmMessages = (options?.convertToLlm ?? defaultConvertToLlm)(recentMessages);
	const conversationText = serializeConversationForSummary(
		llmMessages,
		preferredDialect(model.id),
		resolveCatalogPolicy(model).classifierCotExtraction === true,
	);

	let promptText = `<conversation>\n${conversationText}\n</conversation>\n\n`;
	if (historySummary) {
		promptText += `<previous-summary>\n${escapeSummaryBoundaryTags(historySummary)}\n</previous-summary>\n\n`;
	}
	promptText += formatAdditionalContext(options?.extraContext);
	promptText += SHORT_SUMMARY_PROMPT;

	let outcome: ShortSummaryOutcome;
	try {
		if (options?.remoteEndpoint) {
			const text = await requestRemoteSummary(
				options.remoteEndpoint,
				promptText,
				model,
				maxTokens,
				apiKey,
				signal,
				options,
			);
			outcome = { kind: "text", text };
		} else {
			const response = await instrumentedCompleteSimple(
				model,
				{
					systemPrompt: [SUMMARIZATION_SYSTEM_PROMPT],
					messages: [{ role: "user", content: [{ type: "text", text: promptText }], timestamp: Date.now() }],
				},
				{
					maxTokens,
					signal,
					apiKey,
					// Display-only summary under a 512-token cap: reasoning would consume the
					// whole budget. The full summary keeps the session's effort.
					disableReasoning: true,
					initiatorOverride: options?.initiatorOverride,
					metadata: options?.metadata,
					fetch: options?.fetch,
					sessionId: options?.sessionId,
					promptCacheKey: options?.promptCacheKey,
					cacheAffinitySessionId: options?.cacheAffinitySessionId,
					providerSessionState: options?.providerSessionState,
					cursorRole: "fork",
					...(options?.isolateCompactionTransport ? { preferWebsockets: false } : {}),
					codexCompaction: localCodexCompaction(options),
					// This optional request never reaches the caller's candidate walk.
					beforeDispatch: options?.beforeDispatch,
				},
				{
					telemetry: options?.telemetry,
					oneshotKind: "compaction_short_summary",
					completeImpl: options?.completeImpl,
					// Unlike the summary above, a failure here is swallowed and never
					// reaches the candidate walk, so this request keeps provider retries.
					retry: options?.oneshotRetry === false ? undefined : (options?.oneshotRetry ?? {}),
				},
			);
			switch (response.stopReason) {
				case "aborted":
					outcome = { kind: "aborted" };
					break;
				case "error":
					outcome = { kind: "failed", error: response.errorMessage || "Unknown error" };
					break;
				case "length":
					outcome = { kind: "failed", error: incompleteOutputError("Short summary failed") };
					break;
				case "stop":
				case "toolUse":
					outcome = {
						kind: "text",
						text: response.content
							.filter((c): c is { type: "text"; text: string } => c.type === "text")
							.map(c => c.text)
							.join("\n"),
					};
					break;
			}
		}
	} catch (err) {
		outcome = signal?.aborted
			? { kind: "aborted" }
			: { kind: "failed", error: err instanceof Error ? err.message : String(err) };
	}

	if (signal?.aborted) outcome = { kind: "aborted" };
	switch (outcome.kind) {
		case "aborted":
			throw new AIError.AbortError("Short summary aborted", { cause: signal?.reason });
		case "failed":
			logger.warn("Compaction short summary skipped", {
				error: outcome.error,
				model: model.id,
				provider: model.provider,
			});
			return undefined;
		case "text":
			if (outcome.text.trim() === "") {
				logger.warn("Compaction short summary skipped", {
					error: "empty answer",
					model: model.id,
					provider: model.provider,
				});
				return undefined;
			}
			return outcome.text;
	}
}

// ============================================================================
// Compaction Preparation (for hooks)
// ============================================================================

export interface CompactionPreparation {
	/** UUID of first entry to keep */
	firstKeptEntryId: string;
	/** Messages that will be summarized and discarded */
	messagesToSummarize: AgentMessage[];
	/** Messages that will be turned into turn prefix summary (if splitting) */
	turnPrefixMessages: AgentMessage[];
	/** Messages kept in full after compaction (recent history) */
	recentMessages: AgentMessage[];
	/** Entry IDs parallel to recentMessages, for an Anthropic-safe keep-tail boundary. */
	recentEntryIds?: string[];
	/** Last entry before the kept tail; a remote compaction that cannot fit the tail covers history through it. */
	lastSummarizedEntryId?: string;
	/** Whether this is a split turn (cut point in middle of turn) */
	isSplitTurn: boolean;
	tokensBefore: number;
	/** Summary from previous compaction, for iterative update */
	previousSummary?: string;
	/** ISO timestamp of the previous compaction entry, for iterative update */
	previousSummaryTimestamp?: string;
	/** Preserved opaque compaction payload from the previous compaction, if any. */
	previousPreserveData?: Record<string, unknown>;
	/** File operations extracted from messagesToSummarize */
	fileOps: snapcompact.FileOperations;
	/** Compaction settions from settings.jsonl	*/
	settings: CompactionSettings;
}

/**
 * Whether the active model's normal encoder can consume stored native history.
 * Creating future compactions is a separate policy: disabling it does not disable
 * Responses-family replay. Local summaries have no provider restriction.
 */
export function canReplayRemoteCompaction(
	preserveData: Record<string, unknown> | undefined,
	activeModel: Model,
): boolean {
	const remote = getCompactionV2PreserveData(preserveData) ?? getPreservedOpenAiRemoteCompactionData(preserveData);
	return !remote || (remote.provider === activeModel.provider && isOpenAiRemoteCompactionApi(activeModel.api));
}

/**
 * Whether `reader` can replay the provider-native compaction `compactor` would
 * write. Only the OpenAI Responses lanes (the model's own API or its
 * `remoteCompaction.api` override) store a provider-bound payload; the
 * Anthropic lane and local methods leave a summary any model reads.
 */
export function canReplayRemoteCompactionFrom(compactor: Model, reader: Model): boolean {
	return (
		!isOpenAiRemoteCompactionApi(compactor.remoteCompaction?.api ?? compactor.api) ||
		(compactor.provider === reader.provider && isOpenAiRemoteCompactionApi(reader.api))
	);
}

/**
 * Whether compaction preparation may reuse a native boundary instead of
 * re-expanding its original messages. This is deliberately stricter than normal
 * replay: the active model must both read the payload and remain eligible for
 * native compaction under the current settings. Otherwise local summarization
 * needs the originals, not an opaque placeholder.
 *
 * Main-session preparation is judged against the active model, not any role
 * candidate, so a provider switch cannot strand the original history (#6343).
 */
export function remotePreserveReusable(
	preserveData: Record<string, unknown> | undefined,
	activeModel: Model,
	settings: CompactionSettings,
): boolean {
	const remote = getCompactionV2PreserveData(preserveData) ?? getPreservedOpenAiRemoteCompactionData(preserveData);
	if (!remote) return true;
	return (
		remote.provider === activeModel.provider &&
		isOpenAiRemoteCompactionApi(activeModel.api) &&
		shouldUseProviderNativeCompaction(activeModel, settings)
	);
}

/**
 * Index of the newest compaction boundary reusable under preparation policy,
 * or `-1` when none can be reused (see {@link remotePreserveReusable}).
 *
 * A provider-native remote compaction (V2 or V1) stores an opaque replay payload
 * and only a placeholder summary, so for any OTHER provider that entry
 * summarizes nothing and the history behind it is still live context. Callers
 * must therefore treat it as absent: `prepareCompaction` re-expands past it and
 * summarizes those messages locally, and the maintenance ops that use the
 * compaction boundary to skip "already summarized away" entries must not skip
 * entries that no summary covers.
 */
export function findReadableCompactionIndex(
	pathEntries: SessionEntry[],
	settings: CompactionSettings,
	activeModel?: Model,
): number {
	for (let i = pathEntries.length - 1; i >= 0; i--) {
		if (pathEntries[i].type !== "compaction") continue;
		const entry = pathEntries[i] as CompactionEntry;
		if (activeModel && !remotePreserveReusable(entry.preserveData, activeModel, settings)) continue;
		return i;
	}
	return -1;
}

/**
 * Index on `path` of the first entry the context keeps from `compaction`, which
 * sits at `compactionIndex`: its `firstKeptEntryId`, or the entry after
 * `providerReplayThroughEntryId` when `firstKeptEntryId` is empty; the
 * compaction itself when neither lies before it. Entries before this index
 * reach the context only through the compaction's summary. The search runs
 * back from the compaction: what it keeps lies just before it, while the
 * history it summarized can be long.
 */
export function compactionKeptStart(
	path: readonly SessionEntry[],
	compaction: CompactionEntry,
	compactionIndex: number,
): number {
	const { firstKeptEntryId, providerReplayThroughEntryId } = compaction;
	const keptId = firstKeptEntryId === "" ? providerReplayThroughEntryId : firstKeptEntryId;
	if (!keptId) return compactionIndex;
	for (let index = compactionIndex - 1; index >= 0; index--) {
		if (path[index].id === keptId) return keptId === firstKeptEntryId ? index : index + 1;
	}
	return compactionIndex;
}

/**
 * Pass the caller's warm `tokenizer` (the Agent's for the active model) so the
 * full-branch estimate walk hits its memo; the cold default is for one-shot
 * callers that have no live agent. A cold walk over a long branch blocks the
 * event loop for hundreds of milliseconds, so it runs as the
 * `compaction.prepare` loop phase.
 */
export function prepareCompaction(
	pathEntries: SessionEntry[],
	settings: CompactionSettings,
	activeModel?: Model,
	tokenizer: Tokenizer = new Tokenizer(activeModel),
): CompactionPreparation | undefined {
	return withLoopPhase("compaction.prepare", () =>
		prepareCompactionUnlabeled(pathEntries, settings, activeModel, tokenizer),
	);
}

function prepareCompactionUnlabeled(
	pathEntries: SessionEntry[],
	settings: CompactionSettings,
	activeModel: Model | undefined,
	tokenizer: Tokenizer,
): CompactionPreparation | undefined {
	const lastEntry = pathEntries[pathEntries.length - 1];
	// A speculative native record may leave uncovered messages before the record.
	// A trailing boundary this preparation re-expands covers nothing yet.
	if (
		lastEntry?.type === "compaction" &&
		!lastEntry.providerReplayThroughEntryId &&
		(!activeModel || remotePreserveReusable(lastEntry.preserveData, activeModel, settings))
	) {
		return undefined;
	}

	let prevCompactionIndex = findReadableCompactionIndex(pathEntries, settings, activeModel);

	// A newer reset clears the previous summary. An older reset bounds the
	// remote snapshot-to-commit interval. It does not bound a local or Anthropic
	// compaction's retained tail: the context sends that tail from where the
	// compaction kept it, before the reset too (`buildSessionContext`).
	let resetBoundaryIndex = -1;
	for (let i = pathEntries.length - 1; i >= 0; i--) {
		if (pathEntries[i].type === "reset_boundary") {
			resetBoundaryIndex = i;
			break;
		}
	}
	if (resetBoundaryIndex > prevCompactionIndex) {
		prevCompactionIndex = -1;
	}
	const previousCompaction =
		prevCompactionIndex >= 0 ? (pathEntries[prevCompactionIndex] as CompactionEntry) : undefined;
	let boundaryStart = Math.max(prevCompactionIndex, resetBoundaryIndex) + 1;
	if (
		previousCompaction &&
		(getCompactionV2PreserveData(previousCompaction.preserveData) ||
			getPreservedOpenAiRemoteCompactionData(previousCompaction.preserveData))
	) {
		if (previousCompaction.providerReplayThroughEntryId) {
			const replayThroughIndex = pathEntries.findIndex(
				entry => entry.id === previousCompaction.providerReplayThroughEntryId,
			);
			if (replayThroughIndex >= 0 && replayThroughIndex < prevCompactionIndex) {
				// Native replay covers the snapshot, not messages appended while the
				// request was running. Include that interval in the next preparation.
				boundaryStart = Math.max(replayThroughIndex, resetBoundaryIndex) + 1;
			}
		}
	} else if (previousCompaction) {
		// The next preparation covers exactly the retained tail, even when it starts before an older reset.
		const keptStart = compactionKeptStart(pathEntries, previousCompaction, prevCompactionIndex);
		if (keptStart < prevCompactionIndex) boundaryStart = keptStart;
	}

	// Keep original IDs beside the converted messages so estimation, cutting,
	// and all three output regions share one sequence without journal metadata.
	const compactionEntries: SessionEntry[] = [];
	const compactionMessages: AgentMessage[] = [];
	for (let i = boundaryStart; i < pathEntries.length; i++) {
		const entry = pathEntries[i];
		const message = getMessageFromEntry(entry);
		if (!message) continue;
		compactionEntries.push(entry);
		compactionMessages.push(message);
	}

	const postCompactionStart = Math.max(prevCompactionIndex, resetBoundaryIndex) + 1;
	const lastUsage = getLastAssistantUsage(
		postCompactionStart > 0 ? pathEntries.slice(postCompactionStart) : pathEntries,
	);
	const tokensBefore = lastUsage ? calculateContextTokens(lastUsage) : 0;
	let keepRecentTokens = settings.keepRecentTokens;
	if (activeModel?.contextWindow && activeModel.contextWindow > 0) {
		// The compacted context (kept tail + summary/prompt overhead) must land in
		// the recovery band under the configured trigger, or it fires again at once.
		// The trigger is the user's choice, so the kept tail gives way, not the trigger:
		// it gets what the band leaves after the reserve floor (an upper bound on the
		// summary), or half the band when the floor alone fills it.
		const contextWindow = activeModel.contextWindow;
		const recoveryBand = Math.floor(resolveThresholdTokens(contextWindow, settings) * COMPACTION_RECOVERY_BAND);
		const reserveFloor = Math.min(
			resolveBudgetReserveTokens(contextWindow, settings),
			settings.reserveTokens ?? DEFAULT_RESERVE_TOKENS,
		);
		const tailBudget = recoveryBand > reserveFloor ? recoveryBand - reserveFloor : Math.floor(recoveryBand / 2);
		keepRecentTokens = Math.min(keepRecentTokens, Math.max(1, tailBudget));
	}
	if (lastUsage) {
		const estimatedTokens = tokenizer.countMessages(compactionMessages);
		const promptTokens = calculatePromptTokens(lastUsage);
		const ratio = estimatedTokens > 0 ? promptTokens / estimatedTokens : 0;
		if (Number.isFinite(ratio) && ratio > 1) {
			keepRecentTokens = Math.max(1, Math.floor(keepRecentTokens / ratio));
		}
	}

	const cutPoint = findCutPoint(compactionEntries, tokenizer, 0, compactionEntries.length, keepRecentTokens);

	// Get ID of first kept entry
	const firstKeptEntry = compactionEntries[cutPoint.firstKeptEntryIndex];
	if (!firstKeptEntry?.id) {
		return undefined; // Session needs migration
	}
	const firstKeptEntryId = firstKeptEntry.id;

	const historyEnd = cutPoint.isSplitTurn ? cutPoint.turnStartIndex : cutPoint.firstKeptEntryIndex;

	const messagesToSummarize = compactionMessages.slice(0, historyEnd);
	const turnPrefixMessages = cutPoint.isSplitTurn
		? compactionMessages.slice(cutPoint.turnStartIndex, cutPoint.firstKeptEntryIndex)
		: [];
	const recentMessages = compactionMessages.slice(cutPoint.firstKeptEntryIndex);
	// Nothing to summarize means compaction would be a no-op.
	if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) {
		return undefined;
	}

	const recentEntryIds: string[] = [];
	for (let i = cutPoint.firstKeptEntryIndex; i < compactionEntries.length; i++) {
		recentEntryIds.push(compactionEntries[i].id);
	}

	// Everything before the first kept entry: the messages to summarize, then a split turn's prefix.
	const fileOps = extractFileOperations(
		compactionMessages,
		cutPoint.firstKeptEntryIndex,
		pathEntries,
		prevCompactionIndex,
	);

	return {
		firstKeptEntryId,
		messagesToSummarize,
		turnPrefixMessages,
		recentMessages,
		recentEntryIds,
		lastSummarizedEntryId: compactionEntries[cutPoint.firstKeptEntryIndex - 1]?.id,
		isSplitTurn: cutPoint.isSplitTurn,
		tokensBefore,
		previousSummary: previousCompaction?.summary,
		previousSummaryTimestamp: previousCompaction?.timestamp,
		previousPreserveData: previousCompaction?.preserveData,
		fileOps,
		settings,
	};
}

// ============================================================================
// Main compaction function
// ============================================================================

const TURN_PREFIX_SUMMARIZATION_PROMPT = prompt.render(compactionTurnPrefixPrompt);
function isCodexResponsesModel(model: Model): model is Model<"openai-codex-responses"> {
	return model.api === "openai-codex-responses";
}

function isCodexInputItem(item: Record<string, unknown>): item is CodexInputItem & Record<string, unknown> {
	return (
		(item.id === undefined || item.id === null || typeof item.id === "string") &&
		(item.type === undefined || item.type === null || typeof item.type === "string") &&
		(item.role === undefined || typeof item.role === "string") &&
		(item.call_id === undefined || item.call_id === null || typeof item.call_id === "string") &&
		(item.name === undefined || typeof item.name === "string")
	);
}

function openAiCompatSupportsImageDetailOriginal(model: Model): boolean {
	const compat = model.compat;
	return !!compat && "supportsImageDetailOriginal" in compat && compat.supportsImageDetailOriginal === true;
}

/**
 * The body a normal turn on the V2 compaction adapter sends for `context`, so
 * the compaction request shares that turn's cached prefix. A Codex adapter
 * override on a non-Codex model keeps the model's history and tools, but its
 * system prompt travels as Codex's single base-instructions item.
 */
async function buildCompactionV2TurnBody(
	model: Model<"openai-responses" | "azure-openai-responses" | "openai-codex-responses">,
	context: Context,
	options: Pick<OpenAIResponsesOptions, "sessionId" | "promptCacheKey" | "textVerbosity" | "forceReasoningOff"> & {
		reasoning?: StandardEffort;
	},
	/** The live session's provider state, so the body replays its `configuration_update` effort items. */
	providerSessionState?: Map<string, ProviderSessionState>,
): Promise<OpenAICodexCompactionBody> {
	const api = compactionV2Api(model);
	// Serializers load only when building a native compaction request, not at session policy setup.
	// The wire model id is resolved when the body is wrapped for transport.
	if (api === "azure-openai-responses") {
		const azure = await import("@oh-my-pi/pi-ai/providers/azure-openai-responses");
		const params = azure.buildAzureResponsesParams(
			model as Model<"azure-openai-responses">,
			context,
			options,
			model.id,
		);
		return { ...params, model: model.id };
	}
	const codexInstructions = api === "openai-codex-responses";
	const responses = await import("@oh-my-pi/pi-ai/providers/openai-responses");
	const { params } = responses.buildParams(
		model as Model<"openai-responses">,
		codexInstructions ? { ...context, systemPrompt: undefined } : context,
		{ ...options, forkEffortControls: true },
		getOpenAIResponsesProviderSessionState(model as Model<"openai-responses">, providerSessionState),
	);
	return {
		...params,
		model: model.id,
		...(codexInstructions ? { instructions: normalizeSystemPrompts(context.systemPrompt).join("\n\n") } : {}),
	};
}

/**
 * A turn body's input as native history items. Codex and Azure messages and
 * calls keep their status, as their normal turns send it to the same endpoint;
 * other Responses gateways may reject it (#7742).
 */
function compactionV2NativeInput(input: unknown, keepItemStatus: boolean): Array<Record<string, unknown>> {
	const items: Array<Record<string, unknown>> = [];
	for (const item of Array.isArray(input) ? input : []) {
		if (!isRecord(item)) throw new Error("V2 compaction input contains a non-object item");
		items.push(item);
	}
	return degradeUnresolvedBlobHistoryItems(stripOpenAIResponsesOutputOnlyStatusesForReplay(items, { keepItemStatus }));
}

/**
 * Apply the remote-gated `prompt_cache_key` onto a body that inherited a frozen
 * live wire root. Uses the serializer-resolved key (`remotePromptCacheKey ?? sessionId`,
 * normalized and breakpoint-model-gated) so normal sessions keep their `sessionId`
 * fallback while an explicit `remotePromptCacheKey: undefined` never leaks a live
 * turn's shared family key. Keeps the field omitted when the live root itself sent
 * no key (e.g. `cacheRetention: "none"`) and no explicit remote key was supplied.
 */
function applyInheritedCompactionPromptCacheKey(
	body: OpenAICodexCompactionBody,
	liveRoot: Readonly<Record<string, unknown>>,
	serializedKey: unknown,
	remotePromptCacheKey: string | undefined,
): void {
	const resolvedKey = typeof serializedKey === "string" ? serializedKey : undefined;
	const effectiveKey =
		liveRoot.prompt_cache_key === undefined && remotePromptCacheKey === undefined ? undefined : resolvedKey;
	if (effectiveKey !== undefined) {
		body.prompt_cache_key = effectiveKey;
	} else {
		delete body.prompt_cache_key;
	}
}

/** One native protocol's failure, and whether its transport already retried transient errors. */
interface NativeCompactionFailure {
	error: unknown;
	transportRetried: boolean;
}

/**
 * Keep any non-auth native protocol failure ahead of authentication failures.
 * Downstream may retry compaction with another provider only when every native
 * protocol failed authentication, so a later auth error must not hide an
 * earlier transport or protocol failure.
 */
function selectNativeCompactionFailure(
	previous: NativeCompactionFailure | undefined,
	next: NativeCompactionFailure,
): NativeCompactionFailure {
	if (previous === undefined) return next;
	return AIError.is(AIError.classify(previous.error), AIError.Flag.AuthFailed) ? next : previous;
}

/**
 * User-facing placeholder summary for a provider-native remote compaction.
 *
 * `inputTokens` is the compaction request's provider-reported input usage
 * (persisted as `openaiRemoteCompaction.usedTokens`), NOT the size of the
 * retained replacement history — so the wording describes processed input, not
 * retained context, to avoid implying the number is the post-compaction size.
 */
function formatRemoteCompactionSummary(inputTokens: number): string {
	return (
		"Remote compaction preserved provider-native history for this session." +
		(inputTokens > 0 ? ` Compaction processed ${inputTokens} input tokens.` : "")
	);
}

/**
 * Generate summaries for compaction using prepared data.
 * Returns CompactionResult - SessionManager adds id/parentId when saving.
 *
 * @param preparation - Pre-calculated preparation from prepareCompaction()
 * @param customInstructions - Optional custom focus for the summary
 */
export async function compact(
	preparation: CompactionPreparation,
	requestedModel: Model,
	apiKey: ApiKey,
	customInstructions?: string,
	signal?: AbortSignal,
	options?: SummaryOptions,
): Promise<CompactionResult> {
	const model = withOpenAIVendorBaseUrl(requestedModel);
	const {
		firstKeptEntryId,
		messagesToSummarize,
		turnPrefixMessages,
		recentMessages,
		recentEntryIds,
		lastSummarizedEntryId,
		isSplitTurn,
		tokensBefore,
		previousSummary,
		previousPreserveData,
		fileOps,
		settings,
	} = preparation;

	const reserveTokens = settings.reserveTokens ?? DEFAULT_RESERVE_TOKENS;
	const convert = options?.convertToLlm ?? defaultConvertToLlm;

	// Spread `options` rather than copying fields by hand so newly added transport/cursor
	// options (e.g. `isolateCompactionTransport`, `thinkingLevel`, `oneshotRetry`) can never
	// be silently dropped between callers and inner compaction transports.
	const summaryOptions: SummaryOptions = {
		...options,
		loadExtraContext: undefined,
		remoteEndpoint: settings.remoteEnabled === false ? undefined : settings.remoteEndpoint,
		summaryMaxTokens: options?.summaryMaxTokens ?? settings.summaryMaxTokens,
<<<<<<< HEAD
||||||| 571236a1085b
		remoteSystemPrompt: options?.remoteSystemPrompt,
		initiatorOverride: options?.initiatorOverride,
		metadata: options?.metadata,
		convertToLlm: options?.convertToLlm,
		buildProviderContext: options?.buildProviderContext,
		isUserAuthored: options?.isUserAuthored,
		telemetry: options?.telemetry,
		// Honor /model thinking selection on every fan-out summarizer.
		// Without this propagation, generateSummary / generateTurnPrefixSummary
		// see options?.thinkingLevel === undefined and resolveCompactionEffort
		// silently falls back to Effort.High — the same defect e07b47ee4 fixed
		// at the call sites, leaked back in here. See resolveCompactionEffort.
		thinkingLevel: options?.thinkingLevel,
		sessionId: options?.sessionId,
		promptCacheKey: options?.promptCacheKey,
=======
		remoteSystemPrompt: options?.remoteSystemPrompt,
		initiatorOverride: options?.initiatorOverride,
		metadata: options?.metadata,
		convertToLlm: messages => filterAppendOnlyMessages(convert(messages), model),
		materializeRequestImages: options?.materializeRequestImages,
		buildProviderContext: options?.buildProviderContext,
		isUserAuthored: options?.isUserAuthored,
		telemetry: options?.telemetry,
		// Honor /model thinking selection on every fan-out summarizer.
		// Without this propagation, generateSummary / generateTurnPrefixSummary
		// see options?.thinkingLevel === undefined and resolveCompactionEffort
		// silently falls back to Effort.High — the same defect e07b47ee4 fixed
		// at the call sites, leaked back in here. See resolveCompactionEffort.
		thinkingLevel: options?.thinkingLevel,
		sessionId: options?.sessionId,
		promptCacheKey: options?.promptCacheKey,
>>>>>>> 899836acd5f0
		remotePromptCacheKey:
			options && Object.hasOwn(options, "remotePromptCacheKey")
				? options.remotePromptCacheKey
				: options?.promptCacheKey,
<<<<<<< HEAD
||||||| 571236a1085b
		providerSessionState: options?.providerSessionState,
		preferWebsockets: options?.preferWebsockets,
		textVerbosity: options?.textVerbosity,
		codexAccessPrograms: options?.codexAccessPrograms,
		codexCompaction: options?.codexCompaction,
		tools: options?.tools,
		fetch: options?.fetch,
		onPayload: options?.onPayload,
		completeImpl: options?.completeImpl,
		onRemoteUsage: options?.onRemoteUsage,
		// The caller's opt-out must reach every summarization oneshot, otherwise
		// an outer retry loop multiplies with the inner one (see SummaryOptions).
		oneshotRetry: options?.oneshotRetry,
=======
		providerSessionState: options?.providerSessionState,
		preferWebsockets: options?.preferWebsockets,
		textVerbosity: options?.textVerbosity,
		codexAccessPrograms: options?.codexAccessPrograms,
		codexCompaction: options?.codexCompaction,
		tools: options?.tools,
		fetch: options?.fetch,
		onPayload: options?.onPayload,
		completeImpl: options?.completeImpl,
		onRemoteUsage: options?.onRemoteUsage,
		beforeDispatch: options?.beforeDispatch,
		// The caller's opt-out must reach every summarization oneshot, otherwise
		// an outer retry loop multiplies with the inner one (see SummaryOptions).
		oneshotRetry: options?.oneshotRetry,
		retryRateLimits: options?.retryRateLimits,
>>>>>>> 899836acd5f0
	};
	let extraContextLoaded = false;
	const ensureExtraContext = async (): Promise<void> => {
		if (extraContextLoaded || !options?.loadExtraContext) return;
		const context = await options.loadExtraContext();
		signal?.throwIfAborted();
		if (context?.length) summaryOptions.extraContext = [...(summaryOptions.extraContext ?? []), ...context];
		extraContextLoaded = true;
	};

	// An archive keeps the reasoning policy of the model it was rendered for;
	// Claude refuses inputs that reproduce reasoning (issue #6093), so a
	// summarizer whose classifier refuses quoted reasoning (the
	// `classifier-cot-extraction` catalog axis) reads the archive's no-reasoning view (scrubbed
	// while its tool-output spans are still marked), and a summary with no
	// archive behind it is scrubbed of `¶think:` sections.
	const withoutThinking = !snapcompact.readerIncludesThinking(model);
	const storedSnapcompactArchive = snapcompact.getPreservedArchive(previousPreserveData);
	const snapcompactView =
		storedSnapcompactArchive && withoutThinking
			? snapcompact.viewWithoutThinking(previousSummary ?? "", storedSnapcompactArchive)
			: undefined;
	const previousSnapcompactArchive = snapcompactView?.archive ?? storedSnapcompactArchive;
	const previousSummaryForReader =
		withoutThinking && previousSummary !== undefined
			? (snapcompactView?.summary ?? snapcompact.textWithoutThinking(previousSummary))
			: previousSummary;
	const previousSnapcompactArchiveText = previousSnapcompactArchive
		? snapcompact.archiveSourceText(previousSnapcompactArchive)
		: undefined;
	const previousSummaryForCompaction = mergePreviousSummaryWithSnapcompactArchive(
		previousSummaryForReader,
		previousSnapcompactArchiveText,
	);
	const snapcompactArchiveMigrationMessage = previousSnapcompactArchiveText
		? createSnapcompactArchiveMigrationMessage(previousSnapcompactArchiveText)
		: undefined;
	const previousNativeHistory =
		getCompactionV2PreserveData(previousPreserveData) ?? getPreservedOpenAiRemoteCompactionData(previousPreserveData);
	// A local summary has no native payload to carry it into the first remote
	// request. Encode it as history; do not resend opaque native placeholders.
	const previousSummaryMigrationMessage =
		settings.remoteEnabled !== false && previousSummaryForReader && !previousNativeHistory
			? createCompactionSummaryMessage(previousSummaryForReader, tokensBefore, new Date().toISOString())
			: undefined;

	let preserveData = withAnthropicCompactionPreserveData(
		withOpenAiRemoteCompactionPreserveData(previousPreserveData, undefined),
		undefined,
	);
	const remotePrefixMessages: AgentMessage[] = [
		...(previousSummaryMigrationMessage ? [previousSummaryMigrationMessage] : []),
		...(snapcompactArchiveMigrationMessage ? [snapcompactArchiveMigrationMessage] : []),
		...messagesToSummarize,
		...turnPrefixMessages,
	];
	const remoteMessages: AgentMessage[] = [...remotePrefixMessages, ...recentMessages];
	/**
	 * The previous summary as the live context renders it, `providerPayload`
	 * replaying it natively. Like the live context, it keeps its commit time
	 * (the host swaps in its own copy by that timestamp) and predates its
	 * rewrite marker before all replayed messages, so retained thinking stays
	 * bound to the original prefix. A prior snapcompact archive is already
	 * merged into the summary text.
	 */
	const createPreviousSummaryMessage = (providerPayload: ProviderPayload | undefined) => {
		if (previousSummaryForCompaction === undefined) return undefined;
		const firstReplayed = messagesToSummarize[0] ?? turnPrefixMessages[0] ?? recentMessages[0];
		return createCompactionSummaryMessage(
			previousSummaryForCompaction,
			tokensBefore,
			preparation.previousSummaryTimestamp ?? new Date().toISOString(),
			{
				historyRewriteAt: firstReplayed !== undefined ? firstReplayed.timestamp - 1 : undefined,
				providerPayload,
			},
		);
	};
	/**
	 * The history a live turn sends, request-time transforms included (the
	 * date/cwd reminder rides on its first user turn), so the remote request
	 * shares the main loop's cached prefix. The previous summary leads as the
	 * live context renders it, its replacement history in its payload.
	 * Undefined when the host cannot build it: the request then converts
	 * `remoteMessages` itself.
	 */
	const buildLiveRemoteContext = async (
		includeTail: boolean,
		replacementHistory: Array<Record<string, unknown>> | undefined,
	): Promise<Context | undefined> => {
		if (!summaryOptions.buildProviderContext) return undefined;
		const previousSummaryMessage = createPreviousSummaryMessage(
			replacementHistory
				? { type: "openaiResponsesHistory", provider: model.provider, items: replacementHistory }
				: undefined,
		);
		const summarized = [
			...(previousSummaryMessage ? [previousSummaryMessage] : []),
			...messagesToSummarize,
			...turnPrefixMessages,
		];
		return includeTail
			? await summaryOptions.buildProviderContext([...summarized, ...recentMessages], [], signal, model)
			: await summaryOptions.buildProviderContext(summarized, recentMessages, signal, model);
	};
	let usedRemoteCompaction = false;
	let remoteReplayThroughEntryId: string | undefined;
	let nativeCompactionFailure: NativeCompactionFailure | undefined;
	/**
	 * Remote compaction replaces the whole history, so its request carries the
	 * kept tail too. A turn can leave that history over the window (a large
	 * response or tool output after the last check), which no request can
	 * send. Then compact the history before the tail instead; the tail replays
	 * normally after the native history, as a speculative snapshot's later
	 * turns do. While that fallback exists, the whole-history attempt must not
	 * rewrite the tail's trailing tool outputs: the prefix keeps them intact.
	 */
	const canCompactBeforeTail = lastSummarizedEntryId !== undefined && recentMessages.length > 0;
	const reportRemoteUsage = (usage: ResponsesCompactionUsage | undefined, startedAt: number): void => {
		if (usage && summaryOptions.onRemoteUsage) {
			summaryOptions.onRemoteUsage(remoteCompactionUsageMessage(model, usage, startedAt));
		}
	};
	const sendRemoteCompaction = async (
		sendWhole: () => Promise<void>,
		sendPrefix: () => Promise<boolean>,
	): Promise<void> => {
		try {
			await sendWhole();
		} catch (err) {
			if (
				signal?.aborted ||
				!canCompactBeforeTail ||
				// OpenAI's `cyber_policy` refusal ends the request it answers, whatever else its text reads as.
				AIError.isCyberPolicyRefusal(err) ||
				!AIError.is(AIError.classify(err), AIError.Flag.ContextOverflow)
			) {
				throw err;
			}
			logger.info("Remote compaction history overflows the context window; compacting before the kept tail", {
				model: model.id,
				provider: model.provider,
				keptMessages: recentMessages.length,
				error: err instanceof Error ? err.message : String(err),
			});
			if (!(await sendPrefix())) throw err;
			remoteReplayThroughEntryId = lastSummarizedEntryId;
		}
	};
	if (
		settings.remoteEnabled !== false &&
		settings.remoteStreamingV2Enabled !== false &&
		shouldUseCompactionV2Streaming(model)
	) {
		const previousRemoteCompaction = getCompactionV2PreserveData(previousPreserveData);
		const previousReplacementHistory =
			previousRemoteCompaction?.provider === model.provider
				? previousRemoteCompaction.replacementHistory
				: undefined;
		const convertToLlm = summaryOptions.convertToLlm ?? defaultConvertToLlm;
		// Replacement history keeps what the user wrote. Summaries, archive
		// migrations, and custom/hook messages can serialize as user-role items
		// too, so pick the user's own messages before serialization erases that,
		// then serialize each one exactly as the request does.
		const isUserAuthored = summaryOptions.isUserAuthored ?? ((message: AgentMessage) => message.role === "user");
		const remoteSystemPrompt = summaryOptions.remoteSystemPrompt ?? [SUMMARIZATION_SYSTEM_PROMPT];
<<<<<<< HEAD
		const buildV2Request = async (
			includeTail: boolean,
		): Promise<{ request: CompactionV2Request; hasHistory: boolean }> => {
			const baseRequestOptions = {
				sessionId: summaryOptions.sessionId,
				promptCacheKey: summaryOptions.remotePromptCacheKey,
				cacheAffinitySessionId: summaryOptions.cacheAffinitySessionId,
				retainedMessageBudget: settings.v2RetainedMessageBudget,
			};
||||||| 571236a1085b
		const buildV2Input = async (includeTail: boolean): Promise<RemoteCompactionV2Input> => {
=======
		const materializeRequestImages = summaryOptions.materializeRequestImages;
		const buildV2Input = async (includeTail: boolean): Promise<RemoteCompactionV2Input> => {
			const sourceMessages = includeTail ? remoteMessages : remotePrefixMessages;
			const firstOriginalIndex =
				remotePrefixMessages.length - messagesToSummarize.length - turnPrefixMessages.length;
			const authoredIndices: number[] = [];
			for (let index = firstOriginalIndex; index < sourceMessages.length; index++) {
				if (isUserAuthored(sourceMessages[index])) authoredIndices.push(index);
			}
>>>>>>> 899836acd5f0
			const live = await buildLiveRemoteContext(includeTail, previousReplacementHistory);
			let outboundMessages = sourceMessages;
			if (!live && materializeRequestImages) {
				outboundMessages = await materializeRequestImages(sourceMessages);
				signal?.throwIfAborted();
			}
			const isCodex = isCodexResponsesModel(model);
			// The live history carries the replacement history in its summary.
			const historyBase = live ? undefined : previousReplacementHistory;
			// Responses serializers replay it natively from a summary payload, as
			// the live summary does; the payload replaces the summary text.
			const historySummary =
				historyBase && !isCodex
					? createCompactionSummaryMessage(
							previousSummaryForCompaction ?? "",
							tokensBefore,
							preparation.previousSummaryTimestamp ?? new Date().toISOString(),
							{
								providerPayload: {
									type: "openaiResponsesHistory",
									provider: model.provider,
									items: historyBase,
								},
							},
						)
					: undefined;
<<<<<<< HEAD
||||||| 571236a1085b
			const messages =
				live?.messages ??
				convertToLlm([
					...(historySummary ? [historySummary] : []),
					...(includeTail ? remoteMessages : remotePrefixMessages),
				]);
			const systemPrompt = live?.systemPrompt ?? remoteSystemPrompt;
=======
			const messages =
				live?.messages ?? convertToLlm([...(historySummary ? [historySummary] : []), ...outboundMessages]);
			const systemPrompt = live?.systemPrompt ?? remoteSystemPrompt;
>>>>>>> 899836acd5f0
			const requestTools = live ? live.tools : summaryOptions.tools;
			// Defused as a normal turn sends it, so the request shares that turn's cached prefix.
			const { systemPrompt, messages } = defuseToolMarkup(model, {
				systemPrompt: live?.systemPrompt ?? remoteSystemPrompt,
				messages:
					live?.messages ??
					convertToLlm([
						...(historySummary ? [historySummary] : []),
						...(includeTail ? remoteMessages : remotePrefixMessages),
					]),
				tools: requestTools,
			});
			const hasHistory = messages.length > 0 || (historyBase?.length ?? 0) > 0;
			let authored = authoredIndices.map(index => outboundMessages[index]);
			if (live && materializeRequestImages && authored.length > 0) {
				authored = await materializeRequestImages(authored);
				signal?.throwIfAborted();
			}
			const userMessages = convertToLlm(authored);
			const retainedUserItems: unknown[] = [...(previousReplacementHistory ?? [])];
			if (isCodex) {
				// Load the serializer only when building a Codex compaction request, not session policy setup.
				const { buildTransformedCodexRequestBody, getOpenAICodexLivePrefix } =
					await import("@oh-my-pi/pi-ai/providers/openai-codex-responses");
				const previousCodexInput: CodexInputItem[] = [];
				for (const item of historyBase ?? []) {
					if (!isCodexInputItem(item)) {
						throw new Error("Stored Codex V2 compaction history contains an invalid input item");
					}
					previousCodexInput.push(item);
				}
				const liveCodex = !model.remoteCompaction?.model
					? getOpenAICodexLivePrefix(model, summaryOptions.sessionId, summaryOptions.providerSessionState)
					: undefined;
				const responsesLite = liveCodex?.responsesLite ?? compactionUsesResponsesLite(model);
				const codexBody = await buildTransformedCodexRequestBody(
					model,
					{
						systemPrompt,
						messages,
						tools: requestTools,
						inactiveTools: live?.inactiveTools,
						supersededTools: live?.supersededTools,
					},
					{
						reasoning: nativeCompactionEffort(model, summaryOptions),
						forceReasoningOff:
							summaryOptions.thinkingLevel === ThinkingLevel.Off || summaryOptions.forceReasoningOff,
						responsesLite,
						sessionId: summaryOptions.sessionId,
						promptCacheKey: summaryOptions.remotePromptCacheKey,
						providerSessionState: summaryOptions.providerSessionState,
						forkEffortControls: true,
						textVerbosity: summaryOptions.textVerbosity,
						codexCompaction: createOpenAICodexCompactionRequestContext({
							context: summaryOptions.codexCompaction,
							implementation: "responses_compaction_v2",
						}),
					},
					undefined,
					previousCodexInput,
				);
				const nativeInput = compactionV2NativeInput(codexBody.input, true);
				const turnBody: OpenAICodexCompactionBody = liveCodex
					? { ...liveCodex.root, model: codexBody.model, input: nativeInput }
					: { ...codexBody, input: nativeInput };
				if (liveCodex) {
					applyInheritedCompactionPromptCacheKey(
						turnBody,
						liveCodex.root,
						codexBody.prompt_cache_key,
						summaryOptions.remotePromptCacheKey,
					);
				}
				for (const message of userMessages) {
					const userBody = await buildTransformedCodexRequestBody(
						model,
						{ messages: [message] },
						{ responsesLite },
					);
					retainedUserItems.push(...(userBody.input ?? []));
				}
				return {
					request: buildCompactionV2RequestFromBody(model, turnBody, {
						...baseRequestOptions,
						retainedUserItems,
						responsesLite,
					}),
					hasHistory,
				};
			}
			const turnOptions = {
				reasoning: standardEffort(nativeCompactionEffort(model, summaryOptions)),
				forceReasoningOff: summaryOptions.forceReasoningOff,
				sessionId: summaryOptions.sessionId,
				promptCacheKey: summaryOptions.remotePromptCacheKey,
				textVerbosity: summaryOptions.textVerbosity,
			};
			const turnBody = await buildCompactionV2TurnBody(
				model,
				{
					systemPrompt,
					messages,
					tools: requestTools,
					inactiveTools: live?.inactiveTools,
					supersededTools: live?.supersededTools,
				},
				turnOptions,
				summaryOptions.providerSessionState,
			);
			const endpoint =
				model.api === "openai-responses" &&
				compactionV2Api(model) === "openai-responses" &&
				model.provider !== "openai-codex" &&
				!model.remoteCompaction?.model
					? getCompactionV2Endpoint(model)
					: undefined;
			const liveResponsesRoot = endpoint
				? getOpenAIResponsesLivePrefix(
						model as Model<"openai-responses">,
						endpoint,
						summaryOptions.sessionId,
						summaryOptions.providerSessionState,
					)
				: undefined;
			const nativeInput = compactionV2NativeInput(
				turnBody.input,
				compactionV2Api(model) === "azure-openai-responses",
			);
			let resolvedBody: OpenAICodexCompactionBody;
			if (liveResponsesRoot) {
				// Inherit the live turn's frozen wire root directly (superseding cold-start
				// `nativeCompactionEffort` / `ThinkingLevel.Off` stripping) while preserving
				// per-dispatch `stream_options` and `max_output_tokens` from the serializer.
				resolvedBody = {
					...liveResponsesRoot,
					...(turnBody.stream_options !== undefined ? { stream_options: turnBody.stream_options } : {}),
					...(turnBody.max_output_tokens !== undefined ? { max_output_tokens: turnBody.max_output_tokens } : {}),
					model: turnBody.model,
					input: nativeInput,
				};
				applyInheritedCompactionPromptCacheKey(
					resolvedBody,
					liveResponsesRoot,
					turnBody.prompt_cache_key,
					summaryOptions.remotePromptCacheKey,
				);
			} else {
				if (summaryOptions.thinkingLevel === ThinkingLevel.Off) {
					// Off sends no reasoning: a normal turn retries an effort the host
					// rejects, compaction cannot.
					delete turnBody.reasoning;
					delete turnBody.include;
				}
				resolvedBody = { ...turnBody, input: nativeInput };
			}
			for (const message of userMessages) {
				const userBody = await buildCompactionV2TurnBody(model, { messages: [message] }, turnOptions);
				retainedUserItems.push(...(Array.isArray(userBody.input) ? userBody.input : []));
			}
			return {
				request: liveResponsesRoot
					? buildCompactionV2RequestFromBody(model, resolvedBody, { ...baseRequestOptions, retainedUserItems })
					: buildCompactionV2Request(model, resolvedBody, { ...baseRequestOptions, retainedUserItems }),
				hasHistory,
			};
		};
		const sendV2 = async (initialRequest: CompactionV2Request, rewriteOutputs: boolean): Promise<void> => {
			const trimmed = trimRemoteCompactionInputToContextWindow(
				initialRequest.prefix.input as unknown[],
				new Tokenizer(model),
				model.contextWindow,
				typeof initialRequest.prefix.root.instructions === "string"
					? initialRequest.prefix.root.instructions
					: undefined,
				Array.isArray(initialRequest.prefix.root.tools) ? initialRequest.prefix.root.tools : undefined,
				{ rewriteOutputs },
			);
			if (trimmed.rewrittenOutputs > 0) {
				logger.info("Rewrote trailing tool outputs before OpenAI V2 remote compaction", {
					model: model.id,
					provider: model.provider,
					rewrittenOutputs: trimmed.rewrittenOutputs,
					estimatedTokensBefore: trimmed.estimatedTokensBefore,
					estimatedTokensAfter: trimmed.estimatedTokensAfter,
					contextWindow: model.contextWindow,
				});
			}
			assertRemoteCompactionInputFits(trimmed, model);
			const request =
				trimmed.input !== initialRequest.prefix.input
					? withCompactionV2TrimmedInput(initialRequest, trimmed.input)
					: initialRequest;
			const startedAt = Date.now();
			const remote = await withAuth(
				apiKey,
				key =>
					requestCompactionV2Streaming(model, key, request, signal, {
						fetch: summaryOptions.fetch,
						providerSessionState: summaryOptions.providerSessionState,
						preferWebsockets: summaryOptions.preferWebsockets,
						codexAccessPrograms: summaryOptions.codexAccessPrograms,
						codexCompaction: summaryOptions.codexCompaction,
<<<<<<< HEAD
						isolateCompactionTransport: summaryOptions.isolateCompactionTransport,
||||||| 571236a1085b
=======
						beforeDispatch: summaryOptions.beforeDispatch,
>>>>>>> 899836acd5f0
					}),
				{ signal },
			);
			reportRemoteUsage(remote.usage, startedAt);
			preserveData = { ...preserveData, ...storeCompactionV2PreserveData(remote, model) };
		};
		// The input build awaits the host's live context: a failure there falls back too.
		try {
			const whole = await buildV2Request(true);
			if (whole.hasHistory) {
				await sendRemoteCompaction(
					() => sendV2(whole.request, !canCompactBeforeTail),
					async () => {
						const prefix = await buildV2Request(false);
						if (!prefix.hasHistory) return false;
						await sendV2(prefix.request, true);
						return true;
					},
				);
				usedRemoteCompaction = true;
			}
		} catch (err) {
			// A user/session abort is a cancellation, not a remote failure —
			// swallowing it here would downgrade Esc into "fall back to local
			// summarization" and keep compaction running on an aborted signal.
			if (signal?.aborted) throw err;
			// OpenAI's `cyber_policy` refusal ends the request it answers: the same history goes over no other
			// protocol, to no configured summary endpoint and to no local summary. The caller's own walk reads
			// the refusal as this failure's cause.
			if (AIError.isCyberPolicyRefusal(err)) throw new NativeCompactionError(err, true);
			// The V2 stream retries transient failures itself (`V2_COMPACTION_MAX_RETRIES`).
			nativeCompactionFailure = selectNativeCompactionFailure(nativeCompactionFailure, {
				error: err,
				transportRetried: true,
			});
			// Claim the V1 fallback only when the V1 block below will run.
			logger.warn(
				shouldUseOpenAiRemoteCompaction(model)
					? "OpenAI V2 remote compaction failed, falling back to V1 remote compaction"
					: "OpenAI V2 remote compaction failed",
				{
					error: err instanceof Error ? err.message : String(err),
					model: model.id,
					provider: model.provider,
				},
			);
		}
	}

	if (!usedRemoteCompaction && settings.remoteEnabled !== false && shouldUseOpenAiRemoteCompaction(model)) {
		const previousRemoteCompaction = getPreservedOpenAiRemoteCompactionData(previousPreserveData);
		const previousV2Compaction = getCompactionV2PreserveData(previousPreserveData);
		const previousReplacementHistory =
			previousRemoteCompaction?.provider === model.provider
				? previousRemoteCompaction.replacementHistory
				: previousV2Compaction?.provider === model.provider
					? previousV2Compaction.replacementHistory
					: undefined;
		const convertToLlm = summaryOptions.convertToLlm ?? defaultConvertToLlm;
		const supportsOriginalDetail = openAiCompatSupportsImageDetailOriginal(model);
		const sendV1 = async (
			remoteHistory: Array<Record<string, unknown>>,
			instructions: string,
			rewriteOutputs: boolean,
		): Promise<void> => {
			const startedAt = Date.now();
			const { usage, ...remote } = await withAuth(
				apiKey,
				key =>
					requestOpenAiRemoteCompaction(model, key, remoteHistory, instructions, signal, {
						fetch: summaryOptions.fetch,
						sessionId: summaryOptions.sessionId,
						promptCacheKey: summaryOptions.remotePromptCacheKey,
						cacheAffinitySessionId: summaryOptions.cacheAffinitySessionId,
						providerSessionState: summaryOptions.providerSessionState,
						codexCompaction: summaryOptions.codexCompaction,
						rewriteOutputs,
						beforeDispatch: summaryOptions.beforeDispatch,
					}),
				{ signal },
			);
			reportRemoteUsage(usage, startedAt);
			preserveData = withOpenAiRemoteCompactionPreserveData(preserveData, remote);
		};
		const buildV1Input = async (
			includeTail: boolean,
		): Promise<{ history: Array<Record<string, unknown>>; instructions: string }> => {
			const live = await buildLiveRemoteContext(includeTail, previousReplacementHistory);
			// Defused as a normal turn sends it, so the model reads the history it was shown.
			const { systemPrompt, messages } = defuseToolMarkup(model, {
				systemPrompt: live?.systemPrompt ?? summaryOptions.remoteSystemPrompt,
				messages: live?.messages ?? convertToLlm(includeTail ? remoteMessages : remotePrefixMessages),
				tools: live ? live.tools : summaryOptions.tools,
			});
			// The live history carries the replacement history in its summary.
			const history = buildOpenAiNativeHistory(
				messages,
				model,
				live ? undefined : previousReplacementHistory,
				supportsOriginalDetail,
			);
			return { history, instructions: systemPrompt?.join("\n\n") ?? SUMMARIZATION_SYSTEM_PROMPT };
		};
		// The input build awaits the host's live context: a failure there falls back too.
		try {
			const whole = await buildV1Input(true);
			if (whole.history.length > 0) {
				await sendRemoteCompaction(
					() => sendV1(whole.history, whole.instructions, !canCompactBeforeTail),
					async () => {
						const prefix = await buildV1Input(false);
						if (prefix.history.length === 0) return false;
						await sendV1(prefix.history, prefix.instructions, true);
						return true;
					},
				);
				usedRemoteCompaction = true;
			}
		} catch (err) {
			// A user/session abort is a cancellation, not a remote failure —
			// swallowing it here would downgrade Esc into "fall back to local
			// summarization" and keep compaction running on an aborted signal.
			if (signal?.aborted) throw err;
			// As for V2: a refusal ends the request, before any other send.
			if (AIError.isCyberPolicyRefusal(err)) throw new NativeCompactionError(err);
			// V1 `/responses/compact` is a single fetch with no retry of its own.
			nativeCompactionFailure = selectNativeCompactionFailure(nativeCompactionFailure, {
				error: err,
				transportRetried: false,
			});
			logger.warn("OpenAI remote compaction failed", {
				error: err instanceof Error ? err.message : String(err),
				model: model.id,
				provider: model.provider,
			});
		}
	}

	// On-demand compaction summarizes only the prefix; the tail is never sent
	// to this request and is replayed after the returned signed block.
	let nativeSummary: string | undefined;
	let nativeSignature: string | undefined;
	let nativeFirstKeptEntryId = firstKeptEntryId;
	let nativeUsedTokens: number | undefined;
	let nativeRetainedFiles: AnthropicCompactionFiles[] | undefined;
	let nativeToolChanges: Record<string, unknown>[] | undefined;
	if (!usedRemoteCompaction && settings.remoteEnabled !== false && shouldUseAnthropicNativeCompaction(model)) {
		const previousNative = getPreservedAnthropicCompactionData(previousPreserveData);
		// Natively when this provider wrote the previous summary, as text otherwise.
		const previousSummaryMessage = createPreviousSummaryMessage(
			previousNative?.provider === model.provider
				? {
						type: "anthropicCompaction",
						provider: previousNative.provider,
						content: previousNative.content,
						...(previousNative.signature ? { signature: previousNative.signature } : {}),
						...(previousNative.encryptedContent ? { encryptedContent: previousNative.encryptedContent } : {}),
						...(previousNative.filesText ? { filesText: previousNative.filesText } : {}),
						...(previousNative.retainedFiles ? { retainedFiles: previousNative.retainedFiles } : {}),
						...(previousNative.toolChanges ? { toolChanges: previousNative.toolChanges } : {}),
						...(previousNative.exactTail ? { exactTail: true as const } : {}),
					}
				: undefined,
		);
		const allMessages = [...messagesToSummarize, ...turnPrefixMessages, ...recentMessages];
		const originalCut = messagesToSummarize.length + turnPrefixMessages.length;
		const nativeCut = findAnthropicCompactionCut(allMessages, originalCut);
		// Hand-built preparations lacking entry IDs cannot move their persisted
		// boundary into the tail. Summarizing all is still safe.
		const safeCut =
			nativeCut > originalCut && nativeCut < allMessages.length && !recentEntryIds?.[nativeCut - originalCut]
				? allMessages.length
				: nativeCut;
		nativeFirstKeptEntryId =
			safeCut === allMessages.length
				? ""
				: safeCut === originalCut
					? firstKeptEntryId
					: (recentEntryIds?.[safeCut - originalCut] ?? "");
		if (safeCut > originalCut) {
			const toolResults = collectToolResultsByCallId(allMessages);
			for (let i = originalCut; i < safeCut; i++) extractFileOpsFromMessage(allMessages[i], fileOps, toolResults);
		}
		const summarizedMessages = [
			...(previousSummaryMessage ? [previousSummaryMessage] : []),
			...allMessages.slice(0, safeCut),
		];
		// Earlier file metadata replays before the first message created after
		// its summary. Metadata due inside the new retained tail stays out of the
		// request, and the new summary keeps replaying it. So does metadata due
		// right at the cut when the first kept message is a user-side turn: live
		// requests sent it merged into that turn, and ending the request with it
		// would merge the summarized range into the kept turn instead, which
		// invalidates the kept thinking.
		const firstRetained = allMessages[safeCut];
		const filesDueBefore =
			firstRetained === undefined
				? undefined
				: firstRetained.role === "assistant"
					? firstRetained.timestamp
					: (allMessages.slice(0, safeCut).findLast(message => message.role !== "toolResult")?.timestamp ??
						Number.NEGATIVE_INFINITY);
		const previousPayload = previousSummaryMessage?.providerPayload;
		if (
			filesDueBefore !== undefined &&
			previousSummaryMessage !== undefined &&
			previousPayload?.type === "anthropicCompaction" &&
			previousPayload.exactTail
		) {
			const carried = [
				...(previousPayload.retainedFiles ?? []),
				...(previousPayload.filesText
					? [{ text: previousPayload.filesText, after: previousSummaryMessage.timestamp }]
					: []),
			].filter(files => files.after >= filesDueBefore);
			if (carried.length > 0) nativeRetainedFiles = carried;
		}
		await ensureExtraContext();
		try {
			// The live turn's own system prompt, wire tools and transformed
			// history when the host can build them: kept thinking remains valid
			// only when the summarized prefix matches what was sent byte for byte.
			const context = summaryOptions.buildProviderContext
				? await summaryOptions.buildProviderContext(summarizedMessages, allMessages.slice(safeCut), signal, model)
				: {
						systemPrompt: summaryOptions.remoteSystemPrompt ?? [],
						messages: (summaryOptions.convertToLlm ?? defaultConvertToLlm)(summarizedMessages),
						tools: summaryOptions.tools,
					};
			const remote = await requestAnthropicNativeCompaction(
				model,
				apiKey,
				{
					context,
					filesDueBefore,
					instructions: buildAnthropicCompactionInstructions(
						summaryOptions.promptOverride ?? SUMMARIZATION_PROMPT,
						customInstructions,
						formatAdditionalContext(summaryOptions.extraContext).trim() || undefined,
					),
					maxTokens: Math.min(Math.floor(0.8 * reserveTokens), MAX_SUMMARY_TOKENS),
<<<<<<< HEAD
					reasoning: nativeCompactionEffort(model, summaryOptions),
||||||| 571236a1085b
					reasoning: resolveCompactionEffort(model, summaryOptions.thinkingLevel),
=======
					reasoning: resolveCompactionEffort(model, summaryOptions.thinkingLevel),
					disableReasoning: summaryOptions.thinkingLevel === ThinkingLevel.Off,
>>>>>>> 899836acd5f0
				},
				signal,
				{
					initiatorOverride: summaryOptions.initiatorOverride,
					metadata: summaryOptions.metadata,
					fetch: summaryOptions.fetch,
					sessionId: summaryOptions.sessionId,
					promptCacheKey: summaryOptions.promptCacheKey,
					providerSessionState: summaryOptions.providerSessionState,
<<<<<<< HEAD
					forceReasoningOff: summaryOptions.forceReasoningOff,
					omitDemotedReasoning: summaryOptions.omitDemotedReasoning,
||||||| 571236a1085b
=======
					retryRateLimits: summaryOptions.retryRateLimits,
>>>>>>> 899836acd5f0
					completeImpl: summaryOptions.completeImpl,
					beforeDispatch: summaryOptions.beforeDispatch,
					telemetry: summaryOptions.telemetry,
					retry: summaryOneshotRetry(summaryOptions),
				},
			);
			nativeSummary = remote.content;
			nativeSignature = remote.signature;
			nativeToolChanges = remote.toolChanges;
			nativeUsedTokens = calculatePromptTokens(remote.usage);
			usedRemoteCompaction = true;
		} catch (err) {
			// A user/session abort is a cancellation, not a remote failure —
			// swallowing it here would downgrade Esc into "fall back to local
			// summarization" and keep compaction running on an aborted signal.
			if (signal?.aborted) throw err;
			// The Anthropic Messages provider loop retries pre-response transport
			// failures itself; other hosts declaring the protocol are not assumed to.
			nativeCompactionFailure = selectNativeCompactionFailure(nativeCompactionFailure, {
				error: err,
				transportRetried: model.api === "anthropic-messages",
			});
			logger.warn("Anthropic server-side compaction failed", {
				error: err instanceof Error ? err.message : String(err),
				model: model.id,
				provider: model.provider,
			});
		}
	}

	if (!usedRemoteCompaction && nativeCompactionFailure !== undefined && !summaryOptions.remoteEndpoint) {
		throw new NativeCompactionError(nativeCompactionFailure.error, nativeCompactionFailure.transportRetried);
	}
	if (!usedRemoteCompaction && nativeSummary === undefined) await ensureExtraContext();

	// Generate summaries (can be parallel if both needed) and merge into one
	let summary: string;

	if (nativeSummary !== undefined) {
		// The API wrote a real summary; it is the entry text. The replayed
		// block below stays verbatim so it matches the opaque state.
		summary = nativeSummary;
	} else if (usedRemoteCompaction) {
		// Remote compaction (V2 or V1) already compacted remotely; the durable
		// history lives in the provider replay payload (preserveData). Skip local
		// summarization so a successful remote compaction never pays for a second,
		// redundant LLM round. If a LATER compaction cannot reuse this payload,
		// prepareCompaction re-expands the original messages and summarizes them
		// locally then (see remotePreserveReusable).
		const inputTokens = getCompactionV2PreserveData(preserveData)?.usedTokens ?? 0;
		summary = formatRemoteCompactionSummary(inputTokens);
	} else if (isSplitTurn && turnPrefixMessages.length > 0) {
		// Generate both summaries in parallel. The first failure aborts the other
		// request with that failure as the reason, and compaction throws it only
		// after both requests have stopped, so no summary request outlives the
		// compaction that started it. The caller's signal, with its own reason,
		// still reaches both requests.
		const splitAbort = new AbortController();
		const summarySignal = signal ? AbortSignal.any([signal, splitAbort.signal]) : splitAbort.signal;
		const requests = [
			messagesToSummarize.length > 0 || previousSummaryForCompaction
				? generateSummary(
						messagesToSummarize,
						model,
						reserveTokens,
						apiKey,
						summarySignal,
						customInstructions,
						previousSummaryForCompaction,
						summaryOptions,
					)
				: Promise.resolve("No prior history."),
			generateTurnPrefixSummary(turnPrefixMessages, model, reserveTokens, apiKey, summarySignal, summaryOptions),
		] as const;
		const [historyResult, turnPrefixResult] = await Promise.all(requests).catch(async (error: unknown) => {
			splitAbort.abort(error);
			await Promise.allSettled(requests);
			throw error;
		});
		// Merge into single summary
		summary = `${historyResult}\n\n---\n\n**Turn Context (split turn):**\n\n${turnPrefixResult}`;
	} else if (messagesToSummarize.length > 0) {
		// Generate history summary from messages to summarize
		summary = await generateSummary(
			messagesToSummarize,
			model,
			reserveTokens,
			apiKey,
			signal,
			customInstructions,
			previousSummaryForCompaction,
			summaryOptions,
		);
	} else if (previousSummaryForCompaction) {
		// No new messages to summarize, preserve previous summary
		summary = previousSummaryForCompaction;
	} else {
		// No messages and no previous summary
		summary = "No prior history.";
	}

	const shortSummary = usedRemoteCompaction
		? "Remote compaction"
		: await generateShortSummary(recentMessages, summary, model, reserveTokens, apiKey, signal, summaryOptions);

	// Compute file lists and append to summary
	const { readFiles, modifiedFiles } = snapcompact.computeFileLists(fileOps);
	summary = snapcompact.upsertFileOperations(summary, readFiles, modifiedFiles, fileOps.read);
	if (nativeSummary !== undefined) {
		// The replayed block (summary and any `tool_changes`) stays
		// byte-identical to the API's output so it matches its signature. The
		// harness file lists above travel separately: the converter replaces the
		// summary message with the block and skips its text, so they would
		// otherwise be invisible to this provider. Every other provider keeps
		// reading the entry text.
		const filesText = snapcompact.upsertFileOperations("", readFiles, modifiedFiles, fileOps.read) || undefined;
		preserveData = withAnthropicCompactionPreserveData(preserveData, {
			provider: model.provider,
			content: nativeSummary,
			...(nativeSignature ? { signature: nativeSignature } : {}),
			...(nativeToolChanges ? { toolChanges: nativeToolChanges } : {}),
			...(filesText ? { filesText } : {}),
			...(nativeRetainedFiles ? { retainedFiles: nativeRetainedFiles } : {}),
			exactTail: true,
			model: model.id,
			usedTokens: nativeUsedTokens,
		});
	}

	if (!firstKeptEntryId) {
		throw new Error("First kept entry has no ID - session may need migration");
	}

	// This LLM-summary path migrated any prior snapcompact frames into the summary
	// text above; strip the now-stale frame archive from preserveData so it cannot
	// re-attach to the rebuilt context. Only the legacy-frame case needs stripping —
	// when there was no previous archive, preserveData carries no frames to drop.
	const finalPreserveData = previousSnapcompactArchive
		? snapcompact.stripPreservedArchive(preserveData)
		: preserveData;

	return {
		summary,
		...(shortSummary !== undefined ? { shortSummary } : {}),
		firstKeptEntryId: nativeSummary !== undefined ? nativeFirstKeptEntryId : firstKeptEntryId,
		tokensBefore,
		details: { readFiles, modifiedFiles } as CompactionDetails,
		preserveData: finalPreserveData,
		...(remoteReplayThroughEntryId ? { providerReplayThroughEntryId: remoteReplayThroughEntryId } : {}),
	};
}

/**
 * Generate a summary for a turn prefix (when splitting a turn).
 */
async function generateTurnPrefixSummary(
	messages: AgentMessage[],
	model: Model,
	reserveTokens: number,
	apiKey: ApiKey,
	signal?: AbortSignal,
	options?: SummaryOptions,
): Promise<string> {
	// Cancellation ends before any request: no turn prefix starts on an aborted signal.
	if (signal?.aborted) throw new AIError.AbortError("Turn prefix summarization aborted", { cause: signal?.reason });
	const maxTokens = Math.min(Math.floor(0.5 * reserveTokens), MAX_SUMMARY_TOKENS); // Smaller budget for turn prefix

	const llmMessages = (options?.convertToLlm ?? defaultConvertToLlm)(messages);
	const conversationText = serializeConversationForSummary(
		llmMessages,
		preferredDialect(model.id),
		resolveCatalogPolicy(model).classifierCotExtraction === true,
	);
	const promptText = `<conversation>\n${conversationText}\n</conversation>\n\n${formatAdditionalContext(options?.extraContext)}${TURN_PREFIX_SUMMARIZATION_PROMPT}`;
	const response = await completeSummaryPrompt(
		promptText,
		model,
		maxTokens,
		apiKey,
		signal,
		options,
		"compaction_turn_prefix",
	);

	if (response.stopReason === "aborted") {
		throw new AIError.AbortError("Turn prefix summarization aborted", { cause: signal?.reason });
	}
	if (response.stopReason === "error") {
		throw createSummarizationError("Turn prefix summarization failed", response);
	}
	if (response.stopReason === "length") {
		throw new Error(incompleteOutputError("Turn prefix summarization failed"));
	}

	const summary = joinTextContent(response.content);
	if (!summary.trim()) throw new Error("Turn prefix summarization failed: empty summary");
	return summary;
}
