import { scheduler } from "node:timers/promises";
import {
	Agent,
	agentPauseGate,
	type AgentMessage,
	type AgentRouteChoice,
	type AgentRouteRequest,
	type AgentTool,
	type AgentToolContext,
	type CompactionSummaryMessage,
	resolveTelemetry,
	type StreamFn,
	TERMINAL_TOOL_RESULT_ABORT_REASON,
	ThinkingLevel,
	type ToolCallContext,
	telemetrySessionId,
} from "@oh-my-pi/pi-agent-core";
import {
	canReplayRemoteCompaction,
	type CompactionResult,
	compact,
	compactionContextTokens,
	createCompactionSummaryMessage,
	estimateTranscriptTokens,
	getAnthropicCompactionPayload,
	isOpenAiRemoteCompactionApi,
	NativeCompactionError,
	prepareCompaction,
	type SessionMessageEntry,
	shouldCompact,
	shouldUseProviderNativeCompaction,
} from "@oh-my-pi/pi-agent-core/compaction";
import type {
	AssistantMessage,
	CodexCompactionContext,
	Judge,
	Context,
	Message,
	Model,
	ProviderSessionState,
	ServiceTier,
	SimpleStreamOptions,
} from "@oh-my-pi/pi-ai";
import { completeSimple, isUsageLimitOutcome, resolveModelServiceTier, streamSimple } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { extractProviderRetryHint } from "@oh-my-pi/pi-ai/utils/retry-after";
import { supportsRateLimitRetryControl } from "@oh-my-pi/pi-ai/utils/rate-limit-retry";
import { extractHttpStatusFromError, logger, prompt } from "@oh-my-pi/pi-utils";
import type { AdvisorConfig } from "../advisor/advisor-config-types";
import type { ExtensionAgentIdentity } from "../extensibility/extensions/types";
import {
	ADVISOR_SYNC_BACKLOG_MODES,
	type AdvisorReviewMode,
	type AdvisorRuntimeStatus,
	type AdvisorSyncBacklog,
	discoverAdvisorConfigs,
	getOrCreateAdvisorProviderSessionId,
	slugifyAdvisorName,
} from "../advisor/config";
import {
	ADVISOR_DEFAULT_TOOL_NAMES,
	AdviseTool,
	type AdvisorMessageDetails,
	type AdvisorNote,
	type AdvisorSeverity,
	compareAdvisorNotes,
	formatAdvisorBatchContent,
	isAdvisorInterruptImmuneTurnActive,
	meetsAdvisorSeverity,
	resolveAdvisorDeliveryChannel,
} from "../advisor/advise-tool";
import {
	type AdvisorAgent,
	type AdvisorHeldUpdates,
	AdvisorOutputQuarantinedError,
	AdvisorRuntime,
	type AdvisorTurnRecovery,
	buildAdvisorQuarantineSourceText,
	isClassifierRefusal,
	quarantineAdvisorUnsafeOutput,
} from "../advisor/runtime";
import {
	ADVISOR_DEFAULT_BUDGET_PER_UPDATE,
	ADVISOR_MAX_BUDGET_PER_UPDATE,
	AdvisorEmissionGuard,
} from "../advisor/emission-guard";
import { AdvisorLoopGuard } from "../advisor/loop-guard";
import { advisorTranscriptFilename } from "../advisor/transcript-names";
import type * as Recorder from "../advisor/transcript-recorder";
import { evictStaleToolResults } from "../advisor/tool-result-eviction";
import { cfgOffline } from "../config/auxiliary-model-policy";
import type { ModelRegistry } from "../config/model-registry";
import {
	formatModelString,
	formatModelStringWithRouting,
	resolveAdvisorRoleSelection,
	resolveModelOverride,
} from "../config/model-resolver";
import { MODEL_ROLES } from "../config/model-roles";
import { serviceTierForAllFamilies, serviceTierSettingToTier } from "../config/service-tier";
import type { Settings } from "../config/settings";
import type { CursorMcpResourceAdapter } from "../cursor";
import { estimateContextToolSchemaTokens } from "./context-usage";
import type { PlanModeState } from "../plan-mode/state";
import advisorBoundaryGuidance from "../prompts/advisor/boundary-guidance.md" with { type: "text" };
import advisorSystemPrompt from "../prompts/advisor/system.md" with { type: "text" };
import type { SecretObfuscator } from "../secrets/obfuscator";
import type { ImageDescriptions } from "../utils/image-vision-fallback";
import {
	AUTO_THINKING,
	concreteThinkingLevel,
	resolveThinkingLevelForModel,
	shouldDisableReasoning,
	toReasoningEffort,
	automaticThinkingLevel,
} from "../thinking/levels";
import type { AgentSessionEvent } from "./agent-session-events";
import type { ClientBridge } from "./client-bridge";
import { resolveCompactionMethodOrder, resolveMethodSettings } from "./compaction";
import {
	type CustomMessage,
	type CustomMessagePayload,
	isUserAuthoredMessage,
	isUserTurnInitiator,
	replaceLiveMessages,
} from "./messages";
import { journalCompletion } from "./model-usage-journal";
import { isAdvisorCard, isTerminalTextAssistantAnswer } from "./queued-messages";
import {
	calculateRetryBackoffDelayMs,
	formatRetryFallbackSelector,
	type RetryFallbackSelector,
	retryFallbackAdmits,
} from "./retry-fallback-chains";
import {
	keylessServing,
	type ModelRouter,
	type RouteCandidate,
	type RouteFailure,
	type RouteRequest,
} from "./model-router";
import { RefusalWalk } from "@oh-my-pi/pi-ai/refusal-walk";
import { getOpenAiRemoteCompactionPayload } from "./session-context";
import { formatSessionDumpText } from "./session-dump-format";
import type { CompactionEntry, SessionEntry } from "./session-entries";
import { formatSessionHistoryMarkdown } from "./session-history-format";
import type { SessionManager } from "./session-manager";
import { buildSessionMetadata } from "./session-metadata";
import type { YieldQueue } from "./yield-queue";

import {
	cfgAdvisorContinueSeverity,
	cfgAdvisorEvictStaleResults,
	cfgAdvisorImmuneTurns,
	cfgAdvisorMaxNotesPerUpdate,
	cfgAdvisorReviewInterval,
	cfgAdvisorReviewMode,
	cfgAdvisorSyncBacklog,
} from "../advisor/settings";
import { cfgCompaction, cfgContextPromotionEnabled } from "./context-settings";
import { textToolCallsAllowed } from "./text-tool-call-consent";
import { resolveModelCompactionSettings } from "./model-compaction-threshold";
import { cfgProvidersOpenaiCodexDaybreak, cfgRetry, cfgTextVerbosity, cfgTierAdvisor } from "./settings";

const ADVISOR_CODEX_SSE_MAX_ATTEMPTS = 1;

/**
 * Buffer added to a sibling credential's unblock deadline before the advisor
 * retries, so the next `getApiKey` re-rank sees the block already expired.
 * Mirrors turn-recovery's `SIBLING_UNBLOCK_BUFFER_MS`.
 */
const ADVISOR_SIBLING_UNBLOCK_BUFFER_MS = 1_000;
/** Long quota windows can exceed the platform's single-timer limit. */
const MAX_ADVISOR_QUOTA_TIMER_MS = 2_147_483_647;

export interface AdvisorUsageLimitWaitArgs {
	retryAtMs?: number;
	blockedUntilMs?: number;
	retryAfterMs?: number;
	reportResetAtMs?: number;
	requestedBlockedUntilMs?: number;
	priorBlockedUntilMs?: number;
	priorBlockedUntilTimed?: boolean;
	retry: { enabled: boolean; baseDelayMs: number; maxDelayMs: number; maxRetries: number };
	attempt: number;
	nowMs: number;
}

/**
 * Decide whether an advisor should wait out a usage-limit block and retry the
 * turn instead of latching {@link AdvisorRuntime}'s quota pause.
 *
 * Mirrors the primary turn-recovery wait: a transient credential block (a short
 * provider retry-after / `blockedUntilMs`, or a sibling that frees soon via
 * `retryAtMs`) is waited out; a wait past `retry.maxDelayMs`, an exhausted retry
 * budget, or an error with no authoritative timing at all falls through to the
 * quota pause (e.g. a genuine multi-hour quota window). Uses the block window,
 * not the classification, so a per-minute burst limit misclassified as
 * `QUOTA_EXHAUSTED` still recovers.
 *
 * @returns the wait in ms (≥0) when the advisor should sleep and retry, or
 *   `undefined` when it should decline (latch).
 */
export function planAdvisorUsageLimitWait(args: AdvisorUsageLimitWaitArgs): number | undefined {
	const {
		retryAtMs,
		blockedUntilMs,
		retryAfterMs,
		reportResetAtMs,
		requestedBlockedUntilMs,
		priorBlockedUntilMs,
		priorBlockedUntilTimed,
		retry,
		attempt,
		nowMs,
	} = args;
	if (!retry.enabled) return undefined;
	// A direct compare keeps maxRetries=0 meaning "no retries" (latch immediately),
	// matching the primary retry path's exhausted-budget semantics.
	if (attempt >= retry.maxRetries) return undefined;
	// Retry as soon as either the just-blocked credential frees or a temporarily
	// blocked sibling does. The sibling's post-deadline buffer makes selection
	// see an expired block, but does not extend the provider wait budget.
	let credentialUnblockAtMs: number | undefined;
	if (retryAfterMs !== undefined) {
		// Provider-stated retry hint, merged with any longer persisted/shared block.
		credentialUnblockAtMs = blockedUntilMs ?? nowMs + retryAfterMs;
	} else if (reportResetAtMs !== undefined) {
		// A complete usage report is authoritative for a hintless failure and
		// replaces this call's heuristic block in either direction. Preserve a
		// prior provider-timed block, which remains independently authoritative.
		credentialUnblockAtMs = reportResetAtMs;
		if (
			priorBlockedUntilTimed === true &&
			priorBlockedUntilMs !== undefined &&
			priorBlockedUntilMs > credentialUnblockAtMs
		) {
			credentialUnblockAtMs = priorBlockedUntilMs;
		}
		if (
			blockedUntilMs !== undefined &&
			requestedBlockedUntilMs !== undefined &&
			blockedUntilMs > requestedBlockedUntilMs &&
			blockedUntilMs > credentialUnblockAtMs
		) {
			// A merged deadline beyond this call's initial block belongs to a
			// persisted/shared block (or a longer report) that credential
			// selection still enforces; never wake before it.
			credentialUnblockAtMs = blockedUntilMs;
		}
	}
	// Hintless with no complete report → blockedUntilMs is only the default
	// heuristic (e.g. a permanent 402 balance/spend cap). Never wait on it: a
	// sibling unblock (retryAtMs) may still authorize a wait, otherwise decline
	// instead of retrying the dead credential until the budget drains.
	const credentialWaitMs =
		credentialUnblockAtMs === undefined ? undefined : Math.max(0, credentialUnblockAtMs - nowMs);
	const siblingWaitMs = retryAtMs === undefined ? undefined : Math.max(0, retryAtMs - nowMs);
	if (credentialWaitMs === undefined && siblingWaitMs === undefined) return undefined;
	const retryBackoffMs = calculateRetryBackoffDelayMs(retry.baseDelayMs, attempt + 1);
	const earliestUnblockMs = Math.min(credentialWaitMs ?? Infinity, siblingWaitMs ?? Infinity);
	if (retry.maxDelayMs > 0 && Math.max(earliestUnblockMs, retryBackoffMs) > retry.maxDelayMs) return undefined;
	const providerWaitMs = Math.min(
		credentialWaitMs ?? Infinity,
		siblingWaitMs === undefined ? Infinity : siblingWaitMs + ADVISOR_SIBLING_UNBLOCK_BUFFER_MS,
	);
	return Math.max(providerWaitMs, retryBackoffMs);
}
/**
 * Header prepended to the merged terminal-boundary delivery, sourced from
 * `prompts/advisor/boundary-guidance.md`. The reviewed work has already
 * finished, so notes may be stale or wrong — the primary is told to treat the
 * batch critically and may silently ignore what does not apply. This is the
 * guard against #4840's spurious post-completion tool calls, enforced by
 * prompt rather than channel.
 *
 * Shown on the first merged delivery of a session, then at most once every
 * {@link ADVISOR_BOUNDARY_GUIDANCE_TURNS} primary turns: strong guidance, not
 * per-delivery noise.
 */
const ADVISOR_BOUNDARY_GUIDANCE = advisorBoundaryGuidance.trim();
const ADVISOR_BOUNDARY_GUIDANCE_TURNS = 50;

/**
 * Last genuine user-turn initiator in the transcript. Agent-attributed
 * injections (steers, asides, internal notices) never count, so an advisor
 * continuation stays attributed to the advisor until fresh user input arrives.
 * Besides plain `user` messages, user-attributed custom turn initiators count
 * too — a directly invoked `/skill:` prompt or a writable collab peer's prompt
 * starts a genuine user turn without the `user` role. Compared by object
 * identity: transcript snapshots share message instances across callbacks,
 * while a new prompt or a rewind+resubmit always introduces a new object —
 * even within the same millisecond.
 */
function lastPrimaryUserMessage(messages: readonly AgentMessage[]): AgentMessage | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role === "user" && message.attribution !== "agent") return message;
		if (message.role === "custom" && isUserTurnInitiator(message)) return message;
	}
	return undefined;
}
/** Advisor statistics for the advisor status command. */
export interface AdvisorStats {
	configured: boolean;
	active: boolean;
	model?: Model;
	contextWindow: number;
	contextTokens: number;
	tokens: {
		input: number;
		output: number;
		reasoning: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	cost: number;
	messages: {
		user: number;
		assistant: number;
		total: number;
	};
	/** Per-advisor breakdown for every configured advisor. */
	advisors: PerAdvisorStat[];
}

/** One advisor's status, token usage, cost, and message counts. */
export interface PerAdvisorStat {
	name: string;
	status: AdvisorRuntimeStatus;
	model?: Model;
	/** Explicit WATCHDOG.yml selector that could not be resolved. */
	unavailableModel?: string;
	contextWindow: number;
	contextTokens: number;
	tokens: AdvisorStats["tokens"];
	cost: number;
	messages: AdvisorStats["messages"];
	sessionId?: string;
}

interface ActiveAdvisor {
	name: string;
	slug: string;
	agent: Agent;
	runtime: AdvisorRuntime;
	adviseTool: AdviseTool;
	recorder: Recorder.AdvisorTranscriptRecorder;
	recorderClosed: Promise<void>;
	agentUnsubscribe?: () => void;
	/** Drops this advisor's tool state when its conversation restarts. */
	resetToolState: (() => void) | undefined;
	/** Frees what this advisor's tools hold outside the JS heap when the advisor is torn down. */
	releaseToolState: (() => void) | undefined;
	model: Model;
	thinkingLevel: ThinkingLevel;
	/**
	 * The user selected `auto` for this advisor's effort. The classifier only
	 * runs for the primary turn, so the advisor tracks the level `auto` resolved
	 * to there, retuned at each review boundary.
	 */
	autoThinking: boolean;
	providerSessionId: string | undefined;
	/** Cadence overrides resolved at each boundary; `undefined` (only the
	 *  roster-less default advisor) follows `advisor.reviewMode` /
	 *  `advisor.reviewInterval` live, so editing them needs no rebuild. */
	reviewMode: AdvisorReviewMode | undefined;
	reviewInterval: number | undefined;
	/** Per-advisor catch-up policy override; `undefined` inherits the global
	 *  `advisor.syncBacklog` setting dynamically at each boundary. */
	syncBacklog: AdvisorSyncBacklog | undefined;
	/** Eligible updates since the last reset; a review is scheduled at each multiple of the interval. */
	eligibleUpdates: number;
	/** An advisor continuation cancelled this advisor's review of the work it
	 *  revises: the continuation's terminal boundary owes the review instead. */
	reviewOwed: boolean;
	/** Primary-turn count when the latest review was scheduled; the update that
	 *  runs from it covers work up to this turn. Notes stamped with it so merged
	 *  deliveries can show how many turns old each review was. */
	pendingCoveredTurn: number;
	/**
	 * The model and effort the advisor's configuration asks for. The route serving a batch is
	 * {@link model} (the advisor agent's model), which only the advisor's route hook writes
	 * (`#chooseAdvisorRoute`, the session's router).
	 */
	requested: { model: Model; thinkingLevel: ThinkingLevel; autoThinking: boolean };
	/**
	 * Routes that made a classifier refusal on the content the advisor holds: its route hook passes
	 * over them until a compaction, a handoff or a new conversation replaces that content.
	 */
	refusedRoutes: Set<string>;
	/**
	 * Routes the advisor's record site walked away from in the batch being retried: its route hook passes
	 * over them until the batch ends (served or failed), so a batch whose routes keep failing ends.
	 */
	heldRoutes: Set<string>;
	/**
	 * The current batch's request walk (`refusal-walk.ts`): after OpenAI refuses the batch with `cyber_policy`, its
	 * route hook skips the batch's remaining OpenAI and unknown-family routes. Replaced when the batch is served or
	 * dropped (`#resetRecoveryBudgets`).
	 */
	refusalWalk: RefusalWalk;
	/** Why the hook passed over the routes before the one it chose: the route change's reason. */
	routePassReason: string | undefined;
	/** The effort the route a hook switched away from ran at: the route change names it (`from`). */
	routeFromLevel: ThinkingLevel | undefined;
	/**
	 * The tokens of the batch the advisor's next run sends, as its context maintenance counted it before the run
	 * ({@link #maintainAdvisorContext}): the run's route hook judges with it whether the history fits a route.
	 */
	batchTokens: number | undefined;
	/**
	 * Whether the chain entry that named the route serving now is `:auto`: off its requested route, the advisor
	 * then follows the primary's effort at each turn boundary, like an `auto` advisor on its requested route.
	 */
	routeAutoThinking: boolean;
	/** Set while a route other than the requested one serves; `served` gates `retry_fallback_succeeded`. */
	routedFallback: { role: string; served: boolean } | undefined;
	/**
	 * The route whose latest request asked the provider to hand a 429 back after one request
	 * (`retryRateLimits: false`), because another route could take it; undefined when it kept the
	 * provider's retries. Recovery reads it to judge a 429 by its class ({@link SessionAdvisors}'s
	 * `#recoverAdvisorTurn`).
	 */
	rateLimitFastFailed?: string;
	/**
	 * A route whose requests keep the provider's 429 retries for the rest of the batch (cleared with the
	 * recovery budgets). Set by recovery when a fast-failed 429 is of a class `retry.fallbackOn` does not walk.
	 */
	keepRateLimitRetriesFor?: string;
	/**
	 * Consecutive provider-block waits (usage limit or timed rate limit), bounded
	 * by retry.maxRetries. Reset on turn success, abandonment, and conversation
	 * reset — never on exhaustion of a non-latching rate limit, so the runtime's
	 * 3-strike drop can fire.
	 */
	providerWaitRetries: number;
	/**
	 * Credential switches spent on the current failing batch, bounded by one
	 * traversal of `provider`'s account pool. A switch only predicts a free
	 * sibling; when retries keep landing on the same capped account, the spent
	 * budget hands recovery to model fallback, a bounded wait, or the quota
	 * latch (issue #17472). A fallback to another provider starts that provider's
	 * own budget. Reset with {@link providerWaitRetries}.
	 */
	credentialSwitches: { provider: string; count: number } | undefined;
	signature: string;
}
/** First index whose provider usage may anchor the advisor's context estimate. */
function advisorAnchorSearchStart(messages: readonly AgentMessage[]): number {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== "compactionSummary") continue;
		// Advisor summaries created before this runtime-only boundary existed have
		// no trustworthy way to distinguish retained from newly appended messages.
		// Conservatively ignore every current assistant until the next compaction.
		return (message as AdvisorCompactionSummaryMessage).advisorUsageAnchorStartIndex ?? messages.length;
	}
	return 0;
}
interface AdvisorCompactionSummaryMessage extends CompactionSummaryMessage {
	firstKeptEntryId?: string;
	advisorUsageAnchorStartIndex?: number;
	/**
	 * Provider-native replay state from `compact()` (e.g. the Anthropic
	 * compaction block), mirroring entry `preserveData` on the primary
	 * session. The message payload replays it on later requests; the next
	 * maintenance run persists it back into the reconstructed entry so the
	 * following preparation keeps the opaque state and cache continuity.
	 */
	preserveData?: CompactionEntry["preserveData"];
}

interface AdvisorRuntimeDescriptor {
	config: AdvisorConfig;
	name: string;
	slug: string;
	model: Model;
	thinkingLevel: ThinkingLevel;
	reviewMode: AdvisorReviewMode | undefined;
	reviewInterval: number | undefined;
	syncBacklog: AdvisorSyncBacklog | undefined;
	autoThinking: boolean;
	signature: string;
}

/** What a rebuilt advisor inherits from the runtime it replaces (keyed by slug). */
interface AdvisorCarry {
	held: AdvisorHeldUpdates | undefined;
	eligibleUpdates: number;
	reviewOwed: boolean;
}

/** Options for the headless advisor drain ({@link SessionAdvisors.waitForAdvisorCatchup}). */
export interface AdvisorCatchupOptions {
	/** Keep waiting while a failed review retries or switches to its fallback model. */
	waitThroughRecovery?: boolean;
	/** Wait on `strict` advisors without the deadline (top-level headless runs only). */
	strictWithoutDeadline?: boolean;
}

/** One advisor's tools, bound to a tool session no other advisor shares. */
export interface AdvisorToolSlate {
	tools: AgentTool[];
	/**
	 * Build a `grep` honoring a Cursor `pi_grep` frame's own context width and
	 * match cap. The advisor's tools are fixed instances carrying session
	 * defaults, so without this an advisor running against Cursor silently
	 * drops both fields — the same gap the primary bridge closes.
	 */
	createGrepTool?: (options: { context?: number; totalMatchLimit?: number }) => AgentTool | undefined;
	/**
	 * Build the `replace`-mode `edit` a Cursor `pi_edit` frame needs. The
	 * advisor's own instance follows the configured `edit.mode`, whose schema the frame's `old_string`/`new_string` args do not
	 * match, so without this every native advisor edit fails validation.
	 */
	createEditTool?: () => AgentTool | undefined;
	/** Start a new conversation: drop what these tools accumulated (snapshots, repeat-read counts, …). */
	resetState?: () => void;
	/**
	 * The advisor these tools served is torn down (a roster rebuild, a toggle
	 * off, dispose): free what they hold outside the JS heap (edit snapshots)
	 * now rather than at a collection, and keep nothing a call still in flight
	 * records afterwards.
	 */
	release?: () => void;
}

/**
 * Builds advisor tool slates. Each advisor is its own conversation, and tools
 * keep per-conversation state on their tool session (repeat-read counts,
 * hashline snapshots, conflict history), so every advisor gets a fresh slate
 * on a fresh session rather than instances shared across the roster.
 */
export interface AdvisorToolFactory {
	/** Every tool name a slate can hold. */
	names(): readonly string[];
	/**
	 * Build the granted `names` against a new tool session. `agent` names who calls them for extension hooks and
	 * approvals (default: the advisor).
	 */
	create(names: ReadonlySet<string>, agent?: ExtensionAgentIdentity): AdvisorToolSlate;
}

/** Inputs that configure the advisor roster owned by a session. */
export interface SessionAdvisorsOptions {
	enabled: boolean;
	tools?: AdvisorToolFactory;
	/**
	 * The execute-time context for advisor loop and bridge tools.
	 *
	 * `ExtensionToolWrapper` reads the approval mode, per-tool policies and
	 * `autoApprove` only from here; with none it fails closed to `always-ask`
	 * with empty policies (no user grant), so a native frame that needs a
	 * prompt cannot run unattended.
	 */
	getToolContext?: (toolCall?: ToolCallContext) => AgentToolContext | undefined;
	/**
	 * The live MCP connections Cursor's resource frames answer from.
	 *
	 * Advisors share the session's connections and may hold tools from those
	 * same servers, so without this their frames report that every server
	 * advertises nothing.
	 */
	mcpResources?: CursorMcpResourceAdapter;
	watchdogPrompt?: string;
	sharedInstructions?: string;
	sharedMaxNotesPerUpdate?: number;
	contextPrompt?: string;
	/** Active memory backend's developer instructions, wrapped for advisors. */
	memoryPrompt?: string;
	configs?: AdvisorConfig[];
	/** WATCHDOG.yml problems found during discovery; surfaced once as a warning. */
	configWarnings?: string[];
	/** User configuration directory used for WATCHDOG.yml reloads. */
	configDir?: string;
	streamFn?: StreamFn;
	/** Builds each advisor's provider request transform; called once per advisor agent. */
	createTransformProviderContext?: () => (
		context: Context,
		model: Model,
		signal?: AbortSignal,
	) => Context | Promise<Context>;
}

/** Options accepted when an advisor injects a primary-session message. */
export interface AdvisorMessageDeliveryOptions {
	triggerTurn?: boolean;
	deliverAs?: "steer" | "followUp" | "nextTurn";
	queueChipText?: string;
	acceptTerminalEmptyStop?: boolean;
}

/** Session capabilities borrowed by the advisor controller. */
export interface SessionAdvisorsHost {
	agent: Agent;
	sessionManager: SessionManager;
	settings: Settings;
	modelRegistry: ModelRegistry;
	yieldQueue: YieldQueue;
	obfuscator(): SecretObfuscator | undefined;
	/** Input-image descriptions; an advisor model that cannot see images reads them in its transcript. */
	imageDescriptions: ImageDescriptions | undefined;
	providerSessionState: Map<string, ProviderSessionState>;
	/** `options` reporting latches flipped in {@link providerSessionState} to the session (`AgentSession.observeProviderLatches`). */
	observeProviderLatches(options: SimpleStreamOptions): SimpleStreamOptions;
	/** Per-model WebSocket preference from the live transport settings (Codex and standard Responses). */
	preferWebsockets(model: Model): boolean | undefined;
	onPayload: SimpleStreamOptions["onPayload"] | undefined;
	onResponse: SimpleStreamOptions["onResponse"] | undefined;
	onSseEvent: SimpleStreamOptions["onSseEvent"] | undefined;
	isDisposed(): boolean;
	abortInProgress(): boolean;
	planModeState(): PlanModeState | undefined;
	clientBridge(): ClientBridge | undefined;
	getJudge?(purpose: string, settingsOverride?: Settings): Judge | undefined;
	emitSessionEvent(event: AgentSessionEvent): Promise<void>;
	emitNotice(level: "info" | "warning" | "error", message: string, source?: string): void;
	sendCustomMessage(message: CustomMessagePayload, options?: AdvisorMessageDeliveryOptions): Promise<boolean>;
	extractQueuedAdvisorCards(): CustomMessage[];
	dropPendingAdvisorCards(): void;
	preserveAdvisorCard(card: CustomMessage): void;
	/** Queued input that may start a turn, excluding steers held for the next run. */
	hasDrainableQueuedMessages(): boolean;
	hasPendingNextTurnMessages(): boolean;
	convertToLlmForSideRequest(messages: AgentMessage[], reader: Model): Message[];
	effectiveServiceTier(model: Model): ServiceTier | undefined;
	resolveContextPromotionTarget(
		currentModel: Model,
		contextWindow: number,
		signal: AbortSignal,
	): Promise<Model | undefined>;
	resolveCompactionModelCandidates(preferredModel: Model | null | undefined, availableModels: Model[]): Model[];
	resolveRetryFallbackRole(
		currentSelector: string,
		currentModel?: Model | null,
		roleHint?: string,
	): string | undefined;
	retryFallbackChainKeys(
		currentSelector: string,
		currentModel?: Model | null,
		options?: { pinnedRole?: string; roleHint?: string },
	): string[];
	findRetryFallbackCandidates(
		role: string,
		currentSelector: string,
		currentModel?: Model | null,
	): RetryFallbackSelector[];
	/** The session's model router: the advisor's route hook asks it, and its error handler records failures in it. */
	modelRouter(): ModelRouter;
	createCodexCompactionContext(options: {
		trigger: CodexCompactionContext["trigger"];
		reason: CodexCompactionContext["reason"];
		phase: CodexCompactionContext["phase"];
	}): CodexCompactionContext;
	sessionId(): string;
	/** Put an advisor's provider session under the primary session's account pools. */
	restrictOAuthAccounts(providerSessionId: string): void;
	/** Whether the owning session is the top-level main session or a spawned subagent (`"main"` when omitted). */
	agentKind?(): "main" | "sub";
}

/**
 * One advisor's status-line slice: runtime status, whether it has finished
 * reviewing the current yield, its queued or in-flight review backlog, and
 * whether the live runtime is parked at the pause boundary. `model` names the
 * live runtime's model by provider and id only, so transport fields such as
 * credential headers never reach RPC clients or mirrored peers; absent while
 * no runtime is attached.
 */
export interface AdvisorStatusOverviewEntry {
	name: string;
	status: AdvisorRuntimeStatus;
	model?: Pick<Model, "provider" | "id">;
	yielded: boolean;
	backlog: number;
	isPaused: boolean;
}

/** Owns advisor runtimes, delivery policy, context maintenance, and status reporting. */
export class SessionAdvisors {
	readonly #host: SessionAdvisorsHost;
	#advisorEnabled: boolean;
	#advisorTools: AdvisorToolFactory | undefined;
	#advisorGetToolContext: SessionAdvisorsOptions["getToolContext"];
	#advisorMcpResources: SessionAdvisorsOptions["mcpResources"];
	#advisorWatchdogPrompt: string | undefined;
	#advisorSharedInstructions: string | undefined;
	#advisorSharedMaxNotesPerUpdate: number | undefined;
	#advisorContextPrompt: string | undefined;
	#advisorMemoryPrompt: string | undefined;
	#advisorStreamFn: StreamFn | undefined;
	#createTransformProviderContext:
		| (() => (context: Context, model: Model, signal?: AbortSignal) => Context | Promise<Context>)
		| undefined;
	#advisors: ActiveAdvisor[] = [];
	#advisorConfigs: AdvisorConfig[] | undefined;
	#advisorConfigWarnings: string[];
	readonly #advisorConfigDir: string | undefined;
	#advisorStatuses = new Map<string, { name: string; status: AdvisorRuntimeStatus; unavailableModel?: string }>();
	#advisorProviderSessionIds = new Map<string, string>();
	#advisorCosts = new Map<string, number>();
	/**
	 * Slugs whose recorded spend ran on a subscription model. Kept in
	 * lockstep with {@link #advisorCosts} so {@link isUsingSubscription} can
	 * attribute historical advisor spend without rescanning the model catalog
	 * once the advisor runtime is gone (#10131).
	 */
	#advisorSubscriptionSlugs = new Set<string>();
	#advisorRecorderClosed: Promise<void> = Promise.resolve();
	/** Holds recorder writes behind the active resume-cost byte snapshot. */
	#advisorCostSnapshotBarrier: Promise<void> | undefined;
	#advisorAutoResumeSuppressed = false;
	#preserveAdvisorAdvice = false;
	#preserveTerminalYieldAdvice = false;
	/** Routes late advice against a finished run through the boundary-flush continuation policy during unwind. */
	#terminalUnwindActive = false;
	#advisorPrimaryTurnsCompleted = 0;
	#advisorPrimaryWillContinue = false;
	/**
	 * Set when an advisor delivery itself starts a continuation of a finished
	 * run (a steer while idle or unwinding past a terminal boundary), stamped with
	 * the last genuine user message at that moment. Every boundary of that
	 * continuation, through its terminal one, captures without scheduling a
	 * review or advancing cadence: otherwise each advisor-triggered turn
	 * re-schedules reviewers and the session cascades advisor→primary→advisor.
	 * Continuations started by anything else (todo reminders, async wakes, live
	 * delegations) are reviewed normally. Fresh user input voids the mark.
	 */
	#advisorContinuation: { userMessage: AgentMessage | undefined } | undefined;
	/**
	 * True while a terminal-boundary {@link onPrimaryTurnEnd} callback runs
	 * (deferred flush + catch-up wait). The agent loop still reports
	 * `isStreaming` during this window; #routeAdvice uses the flag to preserve
	 * non-blocker notes as cards instead of steering a fresh turn against
	 * completed work.
	 */
	#advisorTerminalBoundaryOpen = false;
	/** Named advisors the primary is parked on at a turn boundary; undefined when it is not parked. */
	#catchupAdvisors: readonly string[] | undefined;
	/**
	 * Notes routed while {@link #advisorTerminalBoundaryOpen} is set. Everything
	 * raised during a terminal-boundary window — deferred flush plus reviews
	 * finishing during the catch-up wait — collects here and delivers as ONE
	 * merged message when the window closes (#flushAdvisorBoundaryNotes), so N
	 * simultaneous notes never force N separate cards or continuation turns.
	 */
	#advisorBoundaryNotes: AdvisorNote[] = [];
	/** Primary-turn count when the staleness header last shipped; `undefined`
	 *  until the first merged delivery. Gates {@link ADVISOR_BOUNDARY_GUIDANCE}
	 *  to at most once per {@link ADVISOR_BOUNDARY_GUIDANCE_TURNS} turns. */
	#advisorBoundaryGuidanceLastTurn: number | undefined;
	#advisorInterruptImmuneTurnStart: number | undefined;
	#pendingAdvisorCardEvents = new Set<Promise<void>>();
	#advisorYieldQueueUnsubscribe: (() => void) | undefined;

	constructor(host: SessionAdvisorsHost, options: SessionAdvisorsOptions) {
		this.#host = host;
		this.#advisorEnabled = options.enabled;
		this.#advisorTools = options.tools;
		this.#advisorGetToolContext = options.getToolContext;
		this.#advisorMcpResources = options.mcpResources;
		this.#advisorWatchdogPrompt = options.watchdogPrompt;
		this.#advisorSharedInstructions = options.sharedInstructions;
		this.#advisorSharedMaxNotesPerUpdate = options.sharedMaxNotesPerUpdate;
		this.#advisorContextPrompt = options.contextPrompt;
		this.#advisorMemoryPrompt = options.memoryPrompt;
		this.#advisorConfigs = options.configs;
		this.#advisorConfigWarnings = options.configWarnings ?? [];
		this.#advisorConfigDir = options.configDir;
		this.#advisorStreamFn = options.streamFn;
		this.#createTransformProviderContext = options.createTransformProviderContext;
		if (this.#advisorEnabled) this.#buildAdvisorRuntime();
	}

	/** Queues eligible primary updates for each live advisor. */
	async onPrimaryTurnEnd(
		messages: AgentMessage[],
		willContinue: boolean | undefined,
		signal?: AbortSignal,
	): Promise<void> {
		const terminalBoundary = willContinue !== true;
		if (terminalBoundary) this.#terminalUnwindActive = true;
		// Delivery state follows primary boundaries even when review cadence skips a callback.
		this.#advisorPrimaryWillContinue = willContinue === true;
		this.#advisorPrimaryTurnsCompleted++;
		// Marks the terminal-boundary window (flush + catch-up wait) for
		// #routeAdvice: the loop still reports isStreaming here, but the turn IS
		// final, so non-blocker notes must preserve instead of steering a fresh
		// turn against completed work.
		this.#advisorTerminalBoundaryOpen = !this.#advisorPrimaryWillContinue;
		try {
			this.#retuneAutoThinkingAdvisors();
			if (this.#advisors.some(advisor => advisor.runtime.quotaExhausted)) {
				// Notice logins from another process even when the primary uses a
				// key override and its usual credential selection skips the store.
				void this.#host.modelRegistry.authStorage.credentials
					.poll()
					.catch(err => logger.debug("advisor external credential poll failed", { err: String(err) }));
			}
			if (!this.#advisorPrimaryWillContinue) {
				// Flush notes deferred during tool-loop steps at every terminal boundary.
				// Delivery never pauses: advice already produced against work the
				// reviewers saw still reaches the primary during an advisor continuation.
				for (const advisor of this.#advisors) advisor.adviseTool.flushDeferredNotes();
			}
			// A boundary of a continuation the advisor itself started is captured but
			// never schedules a review: the next genuinely started boundary reviews it.
			// The exception is the terminal boundary owed by an advisor whose review
			// the continuation cancelled: scheduled whatever the cadence, and as a
			// stand-in for the cancelled review it does not advance cadence.
			const continuation = this.#advisorContinuation;
			const advisorContinuation =
				continuation !== undefined && lastPrimaryUserMessage(messages) === continuation.userMessage;
			if (!advisorContinuation || !this.#advisorPrimaryWillContinue) this.#advisorContinuation = undefined;
			// The roster-less default advisor follows the cadence settings live.
			const defaultReviewMode = cfgAdvisorReviewMode.get(this.#host.settings);
			const configuredInterval = cfgAdvisorReviewInterval.get(this.#host.settings);
			const defaultReviewInterval =
				Number.isFinite(configuredInterval) && configuredInterval >= 1 ? Math.trunc(configuredInterval) : 1;
			let scheduledAdvisors: ActiveAdvisor[] | undefined;
			for (const advisor of this.#advisors) {
				if (advisor.runtime.disposed) continue;
				// Every advisor captures this boundary's delta now, while it matches
				// what the primary saw: the per-turn prune that runs right after this
				// callback may elide its tool results before a later review renders
				// them. Cadence only decides whether the capture is sent or held; an
				// advisor continuation holds it without advancing cadence.
				const reviewMode = advisor.reviewMode ?? defaultReviewMode;
				const eligible = !advisorContinuation && !(reviewMode === "agent-end" && willContinue === true);
				if (eligible) advisor.eligibleUpdates++;
				const owed = advisorContinuation && terminalBoundary && advisor.reviewOwed;
				if (terminalBoundary) advisor.reviewOwed = false;
				const scheduled =
					owed || (eligible && advisor.eligibleUpdates % (advisor.reviewInterval ?? defaultReviewInterval) === 0);
				if (scheduled) {
					scheduledAdvisors ??= [];
					scheduledAdvisors.push(advisor);
					advisor.pendingCoveredTurn = this.#advisorPrimaryTurnsCompleted;
				}
				try {
					advisor.runtime.onTurnEnd(messages, { willContinue, dispatch: scheduled });
				} catch (error) {
					logger.warn("advisor onTurnEnd threw; delta dropped", { advisor: advisor.name, err: String(error) });
				}
			}
			if (!scheduledAdvisors) return;
			// Catch-up policy resolves per advisor at each boundary: a roster
			// entry's `syncBacklog` override wins; omitted entries follow the
			// global `advisor.syncBacklog` setting live (a settings change needs
			// no rebuild). Only advisors whose review was scheduled this boundary
			// are waited on, each under its own policy — a `strict` final reviewer
			// blocks the boundary (no wall-clock cap; abort, failure, quota,
			// transition, and disposal still release it) while an asynchronous
			// turn reviewer never parks the primary.
			const globalSyncBacklog = cfgAdvisorSyncBacklog.get(this.#host.settings);
			const waits: Promise<boolean>[] = [];
			const waitedOn: string[] = [];
			for (const scheduled of scheduledAdvisors) {
				const syncBacklog = scheduled.syncBacklog ?? globalSyncBacklog;
				if (syncBacklog === "off") continue;
				const strict = syncBacklog === "strict";
				const threshold = strict ? 1 : Number.parseInt(syncBacklog, 10);
				if (!scheduled.runtime.parksCatchup(threshold, signal)) continue;
				// The roster-less default advisor has no name of its own to show.
				if (scheduled.slug) waitedOn.push(scheduled.name);
				waits.push(scheduled.runtime.waitForCatchup(strict ? undefined : 30_000, threshold, signal));
			}
			if (waits.length === 0) return;
			// The primary is parked on its reviewers: surfaces name that wait instead of the last work.
			this.#catchupAdvisors = waitedOn;
			await this.#host.emitSessionEvent({ type: "advisor_catchup_start", advisors: waitedOn });
			await Promise.all(waits);
		} finally {
			this.#advisorTerminalBoundaryOpen = false;
			if (this.#catchupAdvisors) {
				this.#catchupAdvisors = undefined;
				await this.#host
					.emitSessionEvent({ type: "advisor_catchup_end" })
					.catch(err => logger.debug("advisor catch-up end notification failed", { err: String(err) }));
			}
			// Window closed: deliver everything buffered during flush + catch-up
			// wait as one merged message (one steer at most, else one card).
			this.#flushAdvisorBoundaryNotes();
			// The merge window covers only this callback. With advisor.syncBacklog
			// off the review drain can still emit after it returns; those late notes
			// deliver individually through #routeAdvice, and `#terminalUnwindActive`
			// (held until the next primary turn starts), not the merge window, is what
			// keeps them from steering finished work — only a note at or above
			// `advisor.continueSeverity` may still request a continuation.
			if (!terminalBoundary) this.#terminalUnwindActive = false;
		}
	}

	/** Rebuilds live advisors when role assignments alter their resolved runtime inputs. */
	reconcileModelRoles(): void {
		if (!this.#advisorEnabled || this.#host.isDisposed()) return;
		if (this.#advisors.length > 0 && !this.#advisorRuntimeMatchesCurrentConfig()) this.#rebuildAdvisorRuntime();
		else this.#buildAdvisorRuntime(true);
	}

	/**
	 * True when the enabled advisor roster still has an entry left at `no_model`.
	 *
	 * At construction the advisor role is resolved against whatever the model
	 * catalog holds at that instant. Discovery-backed providers (e.g. GitHub
	 * Copilot) may not have populated the registry yet, so a valid configured
	 * model can transiently fail to resolve and record `no_model`. See #9010.
	 */
	hasInactiveNoModelAdvisor(): boolean {
		if (!this.#advisorEnabled) return false;
		for (const entry of this.#advisorStatuses.values()) {
			if (entry.status === "no_model") return true;
		}
		return false;
	}

	/**
	 * Reactivate an enabled advisor stuck at `no_model` after the initial
	 * background model discovery settles, so a valid configured model that was
	 * merely late to the catalog starts without a manual `/advisor` toggle. The
	 * rebuild is quiet (no warnings) because a warning was already emitted at
	 * construction. Returns true when the rebuild brought an advisor online so the
	 * caller can refresh the status line. See #9010.
	 */
	retryAfterModelDiscovery(): boolean {
		if (this.#host.isDisposed() || !this.hasInactiveNoModelAdvisor()) return false;
		const before = this.#advisors.length;
		if (before > 0 && !this.#advisorRuntimeMatchesCurrentConfig()) this.#rebuildAdvisorRuntime(false);
		else this.#buildAdvisorRuntime(true, false);
		return this.#advisors.length > before;
	}

	/** Starts configured advisor runtimes when they are eligible. */
	buildRuntime(seedToCurrent = false): boolean {
		return this.#buildAdvisorRuntime(seedToCurrent);
	}

	/** Stops every advisor runtime and starts recorder shutdown. */
	stopRuntime(): void {
		this.#stopAdvisorRuntime();
	}

	/**
	 * Pause advisor work while old-session recorder feeds remain attached, then
	 * detach only after any active prompt has settled.
	 */
	async drainAndDetachRecorders(): Promise<void> {
		await Promise.all(this.#advisors.map(advisor => advisor.runtime.pauseForSessionTransition()));
		await this.detachAndCloseRecorders();
	}

	/** Detaches and drains recorder feeds before transcript artifacts are removed. */
	async detachAndCloseRecorders(): Promise<void> {
		const closes: Promise<void>[] = [];
		for (const advisor of this.#advisors) {
			advisor.agentUnsubscribe?.();
			advisor.agentUnsubscribe = undefined;
			advisor.recorderClosed = advisor.recorder.close();
			closes.push(advisor.recorderClosed);
		}
		await Promise.all(closes);
	}

	/** Reattach recorder feeds and resume work after a rolled-back or preserving transition. */
	reattachRecorderFeeds(): void {
		for (const advisor of this.#advisors) {
			if (!advisor.agentUnsubscribe) this.#attachAdvisorRecorderFeed(advisor);
			advisor.runtime.resumeAfterSessionTransition();
		}
	}

	/** Re-primes advisor transcript views across a conversation boundary. */
	resetSessionState(options: { preserveCost?: boolean } = {}): void {
		this.#resetAdvisorSessionState(options.preserveCost === true);
	}

	/** Drop the recorded spend once a conversation boundary has committed. */
	clearCost(): void {
		this.#advisorCosts.clear();
		this.#advisorSubscriptionSlugs.clear();
	}

	/**
	 * Replace the ledger with the spend recorded for the session becoming active.
	 * `providersBySlug` (from {@link loadAdvisorTranscriptCosts}) re-derives the
	 * subscription attribution the torn-down runtime can no longer report.
	 */
	restoreCost(costs: ReadonlyMap<string, number>, providersBySlug?: ReadonlyMap<string, ReadonlySet<string>>): void {
		this.#advisorCosts = new Map(costs);
		this.#advisorSubscriptionSlugs = this.#deriveSubscriptionSlugs(costs, providersBySlug);
	}

	/**
	 * Slugs whose restored spend ran on a provider currently using subscription
	 * credentials — the persisted-spend equivalent of the live {@link isUsingSubscription}
	 * check, so resumed sessions attribute subscription usage without a catalog scan.
	 */
	#deriveSubscriptionSlugs(
		costs: ReadonlyMap<string, number>,
		providersBySlug: ReadonlyMap<string, ReadonlySet<string>> | undefined,
	): Set<string> {
		const slugs = new Set<string>();
		if (!providersBySlug) return slugs;
		const auth = this.#host.modelRegistry.authStorage;
		for (const [slug, providers] of providersBySlug) {
			if ((costs.get(slug) ?? 0) <= 0) continue;
			for (const provider of providers) {
				if (auth.credentials.hasSubscription(provider)) {
					slugs.add(slug);
					break;
				}
			}
		}
		return slugs;
	}

	/** Capture the current per-advisor spend ledger. */
	costSnapshot(): ReadonlyMap<string, number> {
		return new Map(this.#advisorCosts);
	}
	/**
	 * Freeze active recorder writes after everything billed so far. The returned
	 * baseline and byte snapshot therefore describe the same turn boundary.
	 */
	beginCostRestoreSnapshot(): {
		costsAtSnapshot: ReadonlyMap<string, number>;
		ready: Promise<unknown>;
		release: () => void;
	} {
		const costsAtSnapshot = this.costSnapshot();
		const gate = Promise.withResolvers<void>();
		this.#advisorCostSnapshotBarrier = gate.promise;
		const ready = Promise.all(this.#advisors.map(advisor => advisor.recorder.blockWritesUntil(gate.promise)));
		let released = false;
		return {
			costsAtSnapshot,
			ready,
			release: () => {
				if (released) return;
				released = true;
				if (this.#advisorCostSnapshotBarrier === gate.promise) this.#advisorCostSnapshotBarrier = undefined;
				gate.resolve();
			},
		};
	}

	/**
	 * Restore spend persisted at `costsAtSnapshot`, then add only the process-local
	 * delta billed after that fixed transcript snapshot. This preserves turns
	 * completed while the background scan runs without double-counting entries
	 * the scan already includes.
	 */
	restoreInitialCost(
		costs: ReadonlyMap<string, number>,
		costsAtSnapshot: ReadonlyMap<string, number>,
		providersBySlug?: ReadonlyMap<string, ReadonlySet<string>>,
	): void {
		const restored = new Map(costs);
		const subscription = this.#deriveSubscriptionSlugs(costs, providersBySlug);
		for (const [slug, current] of this.#advisorCosts) {
			const accrued = current - (costsAtSnapshot.get(slug) ?? 0);
			if (accrued <= 0) continue;
			restored.set(slug, (restored.get(slug) ?? 0) + accrued);
			// The delta billed after the snapshot carries its own live attribution.
			if (this.#advisorSubscriptionSlugs.has(slug)) subscription.add(slug);
		}
		this.#advisorCosts = restored;
		this.#advisorSubscriptionSlugs = subscription;
	}

	/**
	 * Rebind every live advisor to the active primary conversation's provider
	 * identity (session id, prompt-cache key, credential + metadata resolvers,
	 * telemetry). Invoked on every provider-session change — including branch
	 * paths that skip conversation restore — so advisors never keep emitting the
	 * previous conversation's session id/metadata (issue #6625).
	 */
	refreshProviderIdentity(): void {
		for (const advisor of this.#advisors) this.#refreshAdvisorProviderIdentity(advisor);
	}

	/**
	 * Re-primes advisor transcript views after an in-conversation history rewrite.
	 * `compacted` marks a rewrite that replaced history with a summary, which releases refusal pins.
	 */
	resetAllRuntimes(reason?: string, options?: { compacted?: boolean }): void {
		this.#resetAllAdvisorRuntimes(reason, options?.compacted === true);
	}

	/** Re-aligns advisor delivered prefixes after an in-place rewrite their contexts already cover. */
	rebaseDeliveredPrefixes(reason: string): void {
		for (const advisor of this.#advisors) advisor.runtime.rebaseDeliveredPrefix(reason);
	}

	/** Latest aggregate recorder-close barrier. */
	recorderClosed(): Promise<void> {
		return this.#advisorRecorderClosed;
	}

	/** Named advisors the primary is parked on, between `advisor_catchup_start` and its end; else undefined. */
	get catchupAdvisors(): readonly string[] | undefined {
		return this.#catchupAdvisors;
	}

	/** Whether a user interrupt currently suppresses advisor-driven auto-resume. */
	get autoResumeSuppressed(): boolean {
		return this.#advisorAutoResumeSuppressed;
	}

	set autoResumeSuppressed(value: boolean) {
		this.#advisorAutoResumeSuppressed = value;
	}

	/** Tracks persistence of a visible advisor card emitted outside the primary loop. */
	trackCardEvent(processing: Promise<void>): void {
		this.#pendingAdvisorCardEvents.add(processing);
		void processing.finally(() => this.#pendingAdvisorCardEvents.delete(processing)).catch(() => {});
	}

	/** Waits for all advisor-card persistence handlers currently in flight. */
	async waitForPendingCardEvents(): Promise<void> {
		await Promise.allSettled(this.#pendingAdvisorCardEvents);
	}

	// Advisor runtime lifecycle
	// -------------------------------------------------------------------------
	#advisorImmuneTurnLimit(): number {
		const immuneTurns = cfgAdvisorImmuneTurns.get(this.#host.settings);
		if (!Number.isFinite(immuneTurns) || immuneTurns <= 0) return 0;
		return Math.trunc(immuneTurns);
	}

	#isAdvisorInterruptImmuneTurnActive(): boolean {
		return isAdvisorInterruptImmuneTurnActive({
			completedTurns: this.#advisorPrimaryTurnsCompleted,
			immuneTurnStart: this.#advisorInterruptImmuneTurnStart,
			immuneTurns: this.#advisorImmuneTurnLimit(),
		});
	}

	#advisorMaxNotesPerUpdate(config?: AdvisorConfig): number {
		const clamp = (value: unknown): number | undefined =>
			typeof value === "number" && Number.isFinite(value) && value >= 1
				? Math.min(ADVISOR_MAX_BUDGET_PER_UPDATE, Math.trunc(value))
				: undefined;

		return (
			clamp(config?.maxNotesPerUpdate) ??
			clamp(this.#advisorSharedMaxNotesPerUpdate) ??
			clamp(cfgAdvisorMaxNotesPerUpdate.get(this.#host.settings)) ??
			ADVISOR_DEFAULT_BUDGET_PER_UPDATE
		);
	}

	// The next primary turn number starts the immune-turn window. While the
	// interrupting steer is still in flight, completedTurns is lower than this
	// start, so duplicate concern/blocker advice is also downgraded.
	#recordAdvisorInterruptDelivered(): void {
		this.#advisorInterruptImmuneTurnStart = this.#advisorPrimaryTurnsCompleted + 1;
	}

	/**
	 * One advisor's provider session id under the active primary conversation.
	 * The primary's account pools follow it: an advisor is part of that session.
	 */
	#advisorProviderSessionId(slug: string): string | undefined {
		const providerSessionId = getOrCreateAdvisorProviderSessionId(
			this.#advisorProviderSessionIds,
			this.#host.sessionId(),
			slug,
		);
		if (providerSessionId) this.#host.restrictOAuthAccounts(providerSessionId);
		return providerSessionId;
	}

	/** Rebind one advisor to the active primary conversation's provider identity. */
	#refreshAdvisorProviderIdentity(advisor: ActiveAdvisor): void {
		const primaryProviderSessionId = this.#host.sessionId();
		const providerSessionId = this.#advisorProviderSessionId(advisor.slug);
		advisor.providerSessionId = providerSessionId;
		advisor.agent.sessionId = providerSessionId;
		advisor.agent.promptCacheKey = this.#host.agent.promptCacheKey ?? providerSessionId;
		advisor.agent.getApiKey = requestModel => this.#host.modelRegistry.resolver(requestModel, providerSessionId);
		advisor.agent.setMetadataResolver(
			providerSessionId
				? provider => buildSessionMetadata(providerSessionId, provider, this.#host.modelRegistry.authStorage)
				: undefined,
		);

		const telemetry = advisor.agent.telemetry;
		if (telemetry?.agent) {
			advisor.agent.setTelemetry({
				...telemetry,
				sessionId: telemetrySessionId(this.#host.agent.telemetry, primaryProviderSessionId),
				agent: {
					...telemetry.agent,
					id: advisor.slug
						? `${primaryProviderSessionId}-advisor-${advisor.slug}`
						: `${primaryProviderSessionId}-advisor`,
				},
			});
		}
	}

	/**
	 * Re-prime the advisor across a conversation boundary: `/new`, `/branch`,
	 * `/btw`, `/tree`, and session switch/resume. Beyond {@link AdvisorRuntime.reset}
	 * (which only re-primes the advisor's transcript view and is also fired by
	 * within-conversation rewrites like compaction/shake/rewind), this clears the
	 * session-level interrupt latches so the prior conversation's cooldown cannot
	 * leak into the new one: the post-interrupt immune-turn window
	 * (`#advisorPrimaryTurnsCompleted`, `#advisorInterruptImmuneTurnStart`) and the
	 * user-interrupt auto-resume suppression flag. It also drops advisor deliveries
	 * still queued against the prior conversation — pending asides in the yield
	 * queue (advisor entries use `skipIdleFlush`, so they linger until the next
	 * `drainLazy` rather than self-flushing), interrupting cards parked in the
	 * agent steer/follow-up queues, and preserved cards deferred to the next turn —
	 * so none of them inject into the new conversation.
	 */
	#resetAdvisorSessionState(preserveCost: boolean): void {
		if (!preserveCost) {
			this.#advisorCosts.clear();
			this.#advisorSubscriptionSlugs.clear();
		}
		// Mute the recorder across the re-prime: AdvisorRuntime.reset() aborts the advisor
		// loop, and that abort can emit an `aborted` message_end we must not attribute to
		// either session's transcript. Detach, reset, then re-attach the live agent's feed.
		for (const a of this.#advisors) {
			a.agentUnsubscribe?.();
			a.agentUnsubscribe = undefined;
			a.runtime.reset("conversation-boundary");
			// A reset aborts any pending provider-block wait; clear its budget so the new
			// conversation starts with a fresh retry allowance (issue #11947).
			this.#resetRecoveryBudgets(a);
			this.#releaseRefusalPin(a);
			// Resets the emission guard and every tool-side note state together.
			a.adviseTool.resetDeliveredNotes();
			a.resetToolState?.();
			a.eligibleUpdates = 0;
			a.reviewOwed = false;
			this.#attachAdvisorRecorderFeed(a);
		}
		this.#advisorPrimaryTurnsCompleted = 0;
		this.#advisorPrimaryWillContinue = false;
		this.#advisorContinuation = undefined;
		this.#advisorInterruptImmuneTurnStart = undefined;
		this.#advisorAutoResumeSuppressed = false;
		this.#advisorBoundaryNotes = [];
		this.#advisorBoundaryGuidanceLastTurn = undefined;
		this.#host.yieldQueue.clear("advisor");
		this.#host.extractQueuedAdvisorCards();
		this.#host.dropPendingAdvisorCards();
	}

	#resolveAdvisorRuntimeDescriptors(emitWarnings: boolean): AdvisorRuntimeDescriptor[] {
		const legacy = !this.#advisorConfigs?.length;
		const roster: AdvisorConfig[] = legacy ? [{ name: "default" }] : this.#advisorConfigs!;
		const descriptors: AdvisorRuntimeDescriptor[] = [];
		const usedSlugs = new Set<string>();
		const sessionKind = this.#host.agentKind?.() ?? "main";
		for (const config of roster) {
			if (
				(config.scope === "main" && sessionKind !== "main") ||
				(config.scope === "subagent" && sessionKind !== "sub")
			) {
				continue;
			}
			let slug = legacy ? "" : slugifyAdvisorName(config.name);
			if (slug) {
				let candidate = slug;
				let n = 2;
				while (usedSlugs.has(candidate)) candidate = `${slug}-${n++}`;
				slug = candidate;
				usedSlugs.add(slug);
			}
			// Per-advisor toggle: skip disabled advisors but keep them in the
			// status map so they show `○` rather than disappearing.
			if (config.enabled === false) {
				this.#advisorStatuses.set(slug, { name: config.name, status: "paused" });
				continue;
			}
			// Roster entries default to every-turn review; the roster-less default
			// advisor leaves both unset and follows the cadence settings live.
			const reviewMode: AdvisorReviewMode | undefined = legacy
				? undefined
				: config.reviewMode === "agent-end"
					? "agent-end"
					: "turn";
			const configuredReviewInterval = config.reviewInterval;
			const reviewInterval = legacy
				? undefined
				: typeof configuredReviewInterval === "number" &&
					  Number.isSafeInteger(configuredReviewInterval) &&
					  configuredReviewInterval >= 1
					? configuredReviewInterval
					: 1;
			// Catch-up override: schema-validated for WATCHDOG.yml entries, clamped
			// defensively for editor-supplied configs. `undefined` inherits the
			// global `advisor.syncBacklog` dynamically at each boundary; an explicit
			// "off" wins over a global strict/numeric policy.
			const syncBacklog: AdvisorSyncBacklog | undefined =
				config.syncBacklog !== undefined &&
				(ADVISOR_SYNC_BACKLOG_MODES as readonly string[]).includes(config.syncBacklog)
					? config.syncBacklog
					: undefined;

			// Resolve the advisor's model: an explicit `model` override wins; else the
			// `advisor` role chain. A model that fails to resolve skips just this advisor.
			let model: Model | undefined;
			let thinkingLevel: ThinkingLevel | undefined;
			// `auto` is a session-level selector with no per-advisor classifier, so
			// `concreteThinkingLevel` erases it. Remember the choice: the advisor
			// then tracks whatever the primary turn's classifier resolved to.
			let autoThinking = false;
			if (config.model) {
				const resolved = resolveModelOverride([config.model], this.#host.modelRegistry, this.#host.settings);
				model = resolved.model;
				autoThinking = resolved.thinkingLevel === AUTO_THINKING;
				thinkingLevel = concreteThinkingLevel(resolved.thinkingLevel);
				if (!model) {
					this.#advisorStatuses.set(slug, {
						name: config.name,
						status: "no_model",
						unavailableModel: config.model,
					});
					if (emitWarnings) {
						this.#host.emitNotice(
							"warning",
							`Advisor "${config.name}": no model matched "${config.model}"`,
							"advisor",
						);
					}
					continue;
				}
			} else {
				const sel = resolveAdvisorRoleSelection(this.#host.settings, this.#host.modelRegistry.getAvailable());
				if (!sel) {
					this.#advisorStatuses.set(slug, { name: config.name, status: "no_model" });
					if (emitWarnings) {
						logger.debug("advisor enabled but no model assigned to the 'advisor' role; advisor inactive", {
							advisor: config.name,
						});
					}
					continue;
				}
				model = sel.model;
				autoThinking = sel.thinkingLevel === AUTO_THINKING;
				thinkingLevel = concreteThinkingLevel(sel.thinkingLevel);
			}
			// Clamp the effort against the resolved model. Historically we defaulted
			// to `ThinkingLevel.Medium` unconditionally, which threw at first stream
			// on reasoning models that expose no controllable effort surface
			// (e.g. `devin-agent`: Cascade routes by sibling model id, not a wire
			// param; `getSupportedEfforts` returns `[]`). `resolveThinkingLevelForModel`
			// preserves an explicit `off`, clamps a concrete effort into the model's
			// supported range, and returns `undefined` for reasoning models without
			// controllable efforts — for that case we forward `Inherit` so no effort
			// is sent and reasoning stays enabled (matching the `auto`-path fix for
			// Devin models via `clampAutoThinkingEffort`). See #4579.
			const requestedLevel = autoThinking
				? automaticThinkingLevel(model, this.#autoAdvisorThinkingLevel())
				: (thinkingLevel ?? automaticThinkingLevel(model, ThinkingLevel.Medium));
			const resolvedLevel = resolveThinkingLevelForModel(model, requestedLevel);
			const advisorThinkingLevel: ThinkingLevel = resolvedLevel ?? ThinkingLevel.Inherit;
			// Record the status entry now (in roster order) so the Map's insertion
			// order matches the configured roster even when earlier advisors were
			// skipped as paused/no_model. The build loop overwrites this to "running"
			// without changing insertion order.
			this.#advisorStatuses.set(slug, { name: config.name, status: "running" });
			descriptors.push({
				config,
				name: config.name,
				slug,
				model,
				thinkingLevel: advisorThinkingLevel,
				reviewMode,
				reviewInterval,
				syncBacklog,
				autoThinking,
				// An `auto` advisor's concrete level changes every turn; signing the
				// resolved level would make each change look like a config edit and
				// rebuild the advisor, losing its context. Sign the selector instead.
				// Cadence and catch-up resolve at each boundary rather than at build
				// time, so they stay out of the signature.
				signature: this.#advisorRuntimeSignature(
					config,
					slug,
					model,
					autoThinking ? AUTO_THINKING : advisorThinkingLevel,
				),
			});
		}
		return descriptors;
	}

	#advisorRuntimeSignature(
		config: AdvisorConfig,
		slug: string,
		model: Model,
		thinkingLevel: ThinkingLevel | typeof AUTO_THINKING,
	): string {
		const tools = config.tools?.length ? config.tools.join("\u001e") : "";
		const instructions = config.instructions?.trim() ?? "";
		const budget = this.#advisorMaxNotesPerUpdate(config);
		// The service tier is bound at build time, so a `tier.advisor` edit must rebuild.
		const tier = cfgTierAdvisor.get(this.#host.settings);
		const scope = config.scope ?? "all";
		const includeReasoning = config.includeReasoning !== false ? "1" : "0";
		return [
			config.name,
			slug,
			formatModelStringWithRouting(model),
			thinkingLevel,
			tools,
			instructions,
			budget,
			tier,
			scope,
			includeReasoning,
		].join("\u001f");
	}

	#advisorRuntimeMatchesCurrentConfig(): boolean {
		const descriptors = this.#resolveAdvisorRuntimeDescriptors(false);
		if (descriptors.length !== this.#advisors.length) return false;
		for (let i = 0; i < descriptors.length; i++) {
			if (descriptors[i].signature !== this.#advisors[i].signature) return false;
		}
		return true;
	}

	/**
	 * Replace the live advisors in place. Each successor keeps its predecessor's
	 * cadence phase and resumes at its cursor with the captured-but-unreviewed
	 * updates, so a rebuild never drops turns the cadence skipped.
	 */
	#rebuildAdvisorRuntime(emitWarnings = true): boolean {
		const carried = new Map<string, AdvisorCarry>();
		for (const advisor of this.#advisors) {
			carried.set(advisor.slug, {
				held: advisor.runtime.releaseHeld(),
				eligibleUpdates: advisor.eligibleUpdates,
				reviewOwed: advisor.reviewOwed,
			});
		}
		this.#stopAdvisorRuntime();
		return this.#buildAdvisorRuntime(true, emitWarnings, carried);
	}

	#buildAdvisorRuntime(
		seedToCurrent = false,
		emitWarnings = true,
		carried?: ReadonlyMap<string, AdvisorCarry>,
	): boolean {
		if (this.#host.isDisposed()) return false;
		if (this.#advisors.length > 0) return true;
		if (!this.#advisorEnabled) return false;

		// Rebuild the status map from scratch so removed/renamed advisors don't
		// leave stale entries. #resolveAdvisorRuntimeDescriptors populates every
		// entry (`paused`/`no_model`/`running`) in roster order; the build loop
		// below confirms `running` for successfully built advisors.
		this.#advisorStatuses.clear();
		const descriptors = this.#resolveAdvisorRuntimeDescriptors(emitWarnings);

		// Advisor service tier (`tier.advisor`): "none" (default) runs the advisor
		// on standard processing; "inherit" tracks the session's live per-family
		// tiers per request (like the main agent, including /fast toggles); a
		// concrete value is broadcast across families and applied to the advisor
		// model's family. One value for all advisors.
		const advisorTierSetting = cfgTierAdvisor.get(this.#host.settings);
		const advisorTierMap =
			advisorTierSetting === "inherit"
				? undefined
				: serviceTierForAllFamilies(serviceTierSettingToTier(advisorTierSetting));
		const advisorServiceTierResolver = (model: Model): ServiceTier | undefined =>
			advisorTierSetting === "inherit"
				? this.#host.effectiveServiceTier(model)
				: resolveModelServiceTier(advisorTierMap, model);

		for (const descriptor of descriptors) {
			const {
				config,
				slug,
				model: advisorModel,
				name: advisorName,
				thinkingLevel: advisorThinkingLevel,
				autoThinking: advisorAutoThinking,
				signature,
			} = descriptor;
			const budgetPerUpdate = this.#advisorMaxNotesPerUpdate(config);
			// The tool owns admission end-to-end: the guard decides acceptance,
			// suppression reason, and pending-note displacement; the tool routes
			// accepted notes and acknowledges truthfully. No separate accept wrapper.
			const emissionGuard = new AdvisorEmissionGuard({ budgetPerUpdate });
			const adviseTool = new AdviseTool(
				(note, severity, turn) => this.#routeAdvice(advisorRef, note, severity, turn),
				emissionGuard,
			);

			const systemPrompt = [prompt.render(advisorSystemPrompt, { max_notes_per_update: budgetPerUpdate })];
			if (this.#advisorContextPrompt) systemPrompt.push(this.#advisorContextPrompt);
			if (this.#advisorMemoryPrompt) systemPrompt.push(this.#advisorMemoryPrompt);
			if (this.#advisorWatchdogPrompt) systemPrompt.push(this.#advisorWatchdogPrompt);
			if (this.#advisorSharedInstructions) systemPrompt.push(this.#advisorSharedInstructions);
			if (config.instructions?.trim()) systemPrompt.push(config.instructions.trim());

			// The default roster additionally gets `recall` when the active memory
			// backend built it (MemoryRecallTool.createIf — hindsight/mnemopi only;
			// sharpshooter/local expose no recall tool, so the extra name filters
			// nothing there). The advisor's instance reads the same bank as the
			// primary. Explicit `tools` lists stay user-owned and are not widened.
			const names =
				config.tools === undefined ? new Set([...ADVISOR_DEFAULT_TOOL_NAMES, "recall"]) : new Set(config.tools);
			// A fresh slate per advisor: tool state such as repeat-read counts must
			// reflect this advisor's own reads, not its siblings' (#18834).
			const slate = this.#advisorTools?.create(names);
			const tools = (slate?.tools ?? []).filter(t => names.has(t.name));
			const advisorLoopTools: AgentTool<any>[] = [adviseTool, ...tools];
			const advisorToolMap = new Map<string, AgentTool<any>>();
			for (const tool of advisorLoopTools) {
				advisorToolMap.set(tool.name, tool);
				if (tool.customWireName !== undefined) advisorToolMap.set(tool.customWireName, tool);
			}
			let quarantinedAdvisorOutput: string | undefined;
			let currentAdvisorInput = "";

			const primaryProviderSessionId = this.#host.sessionId();
			const advisorSessionLabel = slug
				? `${primaryProviderSessionId}-advisor-${slug}`
				: `${primaryProviderSessionId}-advisor`;
			const advisorProviderSessionId = this.#advisorProviderSessionId(slug);

			// Thread the primary's telemetry into the advisor loop so the advisor
			// model's GenAI spans + usage/cost hooks fire stamped with the local advisor
			// identity. `conversationId` is cleared so provider telemetry falls back to
			// the UUIDv7 provider session id, not the local `-advisor` label.
			const advisorTelemetry = this.#host.agent.telemetry
				? {
						...this.#host.agent.telemetry,
						agent: {
							id: advisorSessionLabel,
							name: slug ? `${MODEL_ROLES.advisor.name}: ${advisorName}` : MODEL_ROLES.advisor.name,
							description: formatModelString(advisorModel),
						},
						conversationId: undefined,
						sessionId: telemetrySessionId(this.#host.agent.telemetry, primaryProviderSessionId),
					}
				: undefined;
			// Mirror the SDK's provider-shaping options (streamFn/onPayload/...,
			// providerSessionState, promptCacheKey, transformProviderContext) so each
			// advisor's requests cache, route, and obfuscate like the main turn.
			// `promptCacheKey` preserves an explicitly pinned provider cache key
			// unchanged so tan/shared-session advisor calls read the exact shard the
			// parent turn populated. Otherwise the advisor uses its provider UUIDv7 so
			// Codex request identity remains UUID-shaped while local labels keep the
			// `-advisor` suffix.
			const advisorPromptCacheKey = this.#host.agent.promptCacheKey ?? advisorProviderSessionId;
			// On the Cursor provider every tool runs server-side and is dispatched
			// back through `cursorExecHandlers`; without this bridge the advisor's
			// own tools (including the MCP `advise` tool) return `toolNotFound` and
			// no advice is ever routed (issue #5680). Mirrors the primary agent's
			// bridge (`sdk.ts`), scoped to this advisor's granted tool set.
			// Cursor's native `delete` frame removes files directly, bypassing the
			// tool map, so gate it on the advisor actually holding a file-mutating
			// tool. A default read-only advisor (advise/read/grep/glob) never gets
			// to delete workspace files it was never granted (issue #5680 review).
			const advisorCanMutateFiles = advisorToolMap.has("write") || advisorToolMap.has("edit");
			// `pi_edit` speaks `replace`'s `old_string`/`new_string` schema, which the
			// advisor's ordinary `EditTool` (built at the session's configured
			// `edit.mode`) may not accept. The bridge map
			// swaps in a `replace` instance for the exec channel only — the
			// advisor's own loop keeps the tool it was given — and only when
			// `edit` was actually granted.
			// The primary's context, scoped to this advisor: a tool that cancels
			// (`ask`) stops the advisor, and `bash` / `toolInterceptor` judge commands
			// against the tools the advisor has, not the primary's.
			const getAdvisorScopedToolContext: SessionAdvisorsOptions["getToolContext"] = toolCall => {
				const context = this.#advisorGetToolContext?.(toolCall);
				if (!context) return undefined;
				return {
					...context,
					abort: () => advisorAgent.abort(),
					toolNames: advisorAgent.state.tools.map(tool => tool.name),
				};
			};
			const advisorCursorExecHandlers = async () => {
				const [{ CursorExecHandlers }, { bridgeToolMap }] = await Promise.all([
					import("../cursor"),
					import("../cursor-bridge-tools"),
				]);
				return new CursorExecHandlers({
					cwd: this.#host.sessionManager.getCwd(),
					getCwd: () => this.#host.sessionManager.getCwd(),
					tools: bridgeToolMap(advisorToolMap, slate?.createEditTool),
					// Approval mode, per-tool policies and `autoApprove` live only on
					// this context; without it every bridge tool fails closed to
					// `always-ask`.
					getToolContext: () => getAdvisorScopedToolContext(),
					getJudge: (purpose, s) => this.#host.getJudge?.(purpose, s),
					allowDirectFileMutation: advisorCanMutateFiles,
					// Gated on the advisor's own grant: the factory builds a fresh
					// tool, so handing it over unconditionally would give a roster
					// without `grep` a search tool it was denied.
					createGrepTool: advisorToolMap.has("grep") ? slate?.createGrepTool : undefined,
					// Advisors share the session's live MCP connections, so their
					// resource frames answer from the same catalog the primary sees.
					// Not gated on a tool grant: reading what a server advertises is
					// not the same permission as calling one of its tools.
					mcpResources: this.#advisorMcpResources,
				});
			};
			const baseAdvisorStreamFn = this.#advisorStreamFn ?? streamSimple;
			const advisorStreamFn: StreamFn = async (requestModel, context, streamOptions) => {
				if (
					cfgOffline.get(this.#host.settings) &&
					requestModel.provider !== this.#host.agent.state.model?.provider
				) {
					throw new Error("Advisor model is outside the active provider under --offline.");
				}
				// A rate limit on a model with a usable next chain entry fast-fails
				// after one request; recovery then judges the 429 by its class and
				// moves forward to that entry when `retry.fallbackOn` walks that class
				// (`#recoverAdvisorTurn`). The look-ahead resolves the next route's key
				// (`router.choose`), so a chain of only keyless entries leaves the
				// model's provider retries on. A route recovery sent back for a class
				// it does not walk keeps the provider's retries for the rest of the batch.
				// A request whose move would end the batch (its third failed request)
				// keeps them too: the successor would never be sent.
				const route = formatModelStringWithRouting(requestModel);
				const takeRateLimit =
					advisorRef.runtime.canMoveFailingBatch &&
					advisorRef.keepRateLimitRetriesFor !== route &&
					supportsRateLimitRetryControl(requestModel) &&
					(await this.#advisorHasUsableRouteNow(advisorRef, requestModel, streamOptions?.signal));
				advisorRef.rateLimitFastFailed = takeRateLimit ? route : undefined;
				// Read per request so transport setting changes reach existing advisors. Advisors share the
				// session's provider state, so a latch they flip there reaches the session too.
				const options = {
					...this.#host.observeProviderLatches(streamOptions ?? {}),
					preferWebsockets: streamOptions?.preferWebsockets ?? this.#host.preferWebsockets(requestModel),
					cursorRole: streamOptions?.cursorRole ?? ("main" as const),
					...(takeRateLimit ? { retryRateLimits: false } : {}),
				};
				// The advisor bills its own lane, whose ledger counts delivered replies only: an attempt
				// a retry discards stays out of it rather than landing in the primary session's journal.
				options.onDiscardedAttempt ??= () => {};
				if (requestModel.api === "openai-codex-responses") {
					return baseAdvisorStreamFn(requestModel, context, {
						...options,
						codexSseMaxAttempts: ADVISOR_CODEX_SSE_MAX_ATTEMPTS,
					});
				}
				if (requestModel.api === "google-generative-ai" || requestModel.api === "google-vertex") {
					return baseAdvisorStreamFn(requestModel, context, { ...options, acceptEmptyResponse: true });
				}
				return baseAdvisorStreamFn(requestModel, context, options);
			};
			const advisorAgent = new Agent({
				initialState: {
					systemPrompt,
					model: advisorModel,
					thinkingLevel: toReasoningEffort(advisorThinkingLevel),
					tools: advisorLoopTools,
				},
				sessionId: advisorProviderSessionId,
				promptCacheKey: advisorPromptCacheKey,
				providerSessionState: this.#host.providerSessionState,
				cursorExecHandlers: advisorCursorExecHandlers,
				cwdResolver: () => this.#host.sessionManager.getCwd(),
				getToolContext: getAdvisorScopedToolContext,
				getApiKey: requestModel => this.#host.modelRegistry.resolver(requestModel, advisorProviderSessionId),
				streamFn: advisorStreamFn,
				textToolCalls: requestModel => textToolCallsAllowed(this.#host.settings, requestModel),
				// Maintenance installs compactionSummary messages; the core Agent's
				// default converter drops custom roles and would discard their replay.
				convertToLlm: (messages, reader) => this.#host.convertToLlmForSideRequest(messages, reader),
				onPayload: this.#host.onPayload,
				onResponse: this.#host.onResponse,
				onSseEvent: this.#host.onSseEvent,
				// Built per advisor: the transform keeps per-conversation state (the
				// date/cwd reminder), and each advisor is a conversation of its own.
				transformProviderContext: this.#createTransformProviderContext?.(),
				intentTracing: false,
				transformAssistantMessage: message => {
					quarantinedAdvisorOutput = quarantineAdvisorUnsafeOutput(
						message,
						buildAdvisorQuarantineSourceText(currentAdvisorInput, advisorAgent.state.messages),
					);
				},
				// A turn whose only tool calls are `advise` has nothing left to do:
				// without this the model is re-invoked over the whole prefix just to
				// say "done" (measured at ~6% of advisor spend, zero notes). Stop the
				// review through the same graceful terminal path the primary's
				// `yield` tool uses — the tool batch persists and `onTurnEnd` still
				// runs. A turn that advises and keeps investigating is untouched.
				// Fire on the LAST advise block, not the first: the batch starts
				// records in index order and a not-yet-started sibling would see the
				// aborted signal and become a skipped placeholder — a lost note.
				afterToolCall: ctx => {
					if (ctx.toolCall.name !== adviseTool.name) return undefined;
					if (ctx.isError) return undefined;
					let lastAdviseId: string | undefined;
					for (const block of ctx.assistantMessage.content) {
						if (block.type !== "toolCall") continue;
						if (block.name !== adviseTool.name) return undefined;
						lastAdviseId = block.id;
					}
					if (ctx.toolCall.id === lastAdviseId) advisorAgent.abort(TERMINAL_TOOL_RESULT_ABORT_REASON);
					return undefined;
				},
				telemetry: advisorTelemetry,
				serviceTier: undefined,
				serviceTierResolver: advisorServiceTierResolver,
			});
			advisorAgent.setDisableReasoning(shouldDisableReasoning(advisorThinkingLevel));
			// An advisor's runs are this tree's model calls: in its scope, as the primary agent's are.
			advisorAgent.modelCallScope = this.#host.agent.modelCallScope;
			advisorAgent.setModelResolver(model => this.#host.modelRegistry.fitContextWindow(model, this.#host.settings));
			// Pin the advisor's own request head: its tool slate and model are final here.
			advisorAgent.commitWireTools();
			let advisorReviewStopped = false;
			// Where the running review's messages begin; mid-review compaction moves it.
			let advisorReviewStart = 0;
			let advisorReviewCompacted = false;
			// The advisor's own loop needs the same repeated-tool-call bound the
			// primary gets from `LoopGuards`; nothing else stops it reissuing one
			// failing call until the update is abandoned.
			const advisorLoopGuard = new AdvisorLoopGuard({
				settings: this.#host.settings,
				name: advisorName,
				liveMessages: () => advisorAgent.state.messages,
				appendMessage: message => advisorAgent.appendMessage(message),
				abort: reason => {
					advisorReviewStopped = true;
					advisorAgent.abort(reason);
				},
			});
			advisorAgent.setOnTurnEnd(async (messages, signal, context) => {
				if (signal?.aborted) return;
				advisorLoopGuard.recordTurn(messages, context);
				if (!signal || !context?.willContinue || advisorReviewStopped) return;
				// Drain-time maintenance cannot bound one long review: its reads keep
				// growing the context, so check again before every continuing call.
				// One compaction attempt per review: afterwards only earlier reviews'
				// summary and retained tail precede it, and re-summarizing them (or
				// retrying a failed attempt) would bill a call per turn for little.
				const maintained = await this.#maintainAdvisorContextMidRun(
					advisorRef,
					messages,
					advisorReviewStart,
					!advisorReviewCompacted,
					signal,
				);
				advisorReviewStart = maintained.reviewStart;
				advisorReviewCompacted ||= maintained.attempted;
				if (maintained.stop) {
					advisorReviewStopped = true;
					advisorAgent.abort(new Error("Advisor review stopped at its context window"));
				}
			});

			const advisorAgentFacade: AdvisorAgent = {
				prompt: async input => {
					let quarantined: string | undefined;
					advisorLoopGuard.reset();
					advisorReviewStopped = false;
					advisorReviewStart = advisorAgent.state.messages.length;
					advisorReviewCompacted = false;
					try {
						quarantinedAdvisorOutput = undefined;
						// Multi-message input (candidate 4) must serialize deterministically
						// for quarantine source text; reuse the session history formatter
						// rather than ad-hoc joins so all message kinds (text/tool/
						// custom/structured) are preserved exactly as rendered.
						currentAdvisorInput = Array.isArray(input)
							? formatSessionHistoryMarkdown(input, { watchedRoles: true })
							: input;
						// Agent.prompt's overloads accept string OR AgentMessage[] but not
						// the union, so narrow first; both branches intentionally identical.
						if (Array.isArray(input)) await advisorAgent.prompt(input);
						else await advisorAgent.prompt(input);
						quarantined = quarantinedAdvisorOutput;
					} finally {
						if (advisorReviewStopped) {
							// A loop guard or context-window stop is a deliberate, bounded silent review, not
							// a provider failure for AdvisorRuntime to retry/fallback.
							advisorAgent.state.error = undefined;
							advisorReviewStopped = false;
						}
						quarantinedAdvisorOutput = undefined;
						currentAdvisorInput = "";
					}
					if (quarantined) throw new AdvisorOutputQuarantinedError(quarantined);
				},
				abort: reason => advisorAgent.abort(reason),
				reviewStart: () => advisorReviewStart,
				reset: () => {
					advisorLoopGuard.reset();
					advisorReviewStopped = false;
					advisorAgent.reset();
					advisorAgent.commitWireTools();
				},
				rollbackTo: count => {
					// Drop the failed user batch + synthetic assistant-error turn
					// `Agent.#runLoop` appended for a turn ending in `stopReason: "error"`.
					const messages = advisorAgent.state.messages;
					if (count < messages.length) {
						messages.length = count;
						// A mid-review compaction counted the dropped review in its usage
						// boundary; later assistants must anchor again.
						const summary = messages.findLast(
							(message): message is AdvisorCompactionSummaryMessage => message.role === "compactionSummary",
						);
						if (summary && (summary.advisorUsageAnchorStartIndex ?? 0) > count) {
							summary.advisorUsageAnchorStartIndex = count;
						}
					}
					advisorAgent.state.error = undefined;
				},
				state: advisorAgent.state,
				get lastRunStop() {
					return advisorAgent.lastRunStop;
				},
			};

			// Persist this advisor's turns to `<session>/__advisor[.<slug>].jsonl`
			// (resolved lazily so it follows session switches) for stats attribution
			const { AdvisorTranscriptRecorder }: typeof Recorder = require("../advisor/transcript-recorder");
			// and Agent Hub observability, without registering it as a peer. It goes
			// to the session's own storage, beside the rest of its transcript tree.
			const recorder = new AdvisorTranscriptRecorder(
				() => this.#host.sessionManager.getSessionFile(),
				() => this.#host.sessionManager.getCwd(),
				advisorTranscriptFilename(slug),
				// On the advisor on→off→on toggle, wait for the prior recorders' closes
				// so two SessionManagers never hold the same file at once.
				this.#advisorCostSnapshotBarrier
					? Promise.all([this.#advisorRecorderClosed, this.#advisorCostSnapshotBarrier])
					: this.#advisorRecorderClosed,
				this.#host.sessionManager.getStorage(),
			);
			// Masks the transcript exactly as the session's own manager masks the session file.
			recorder.setStoreMasking(this.#host.sessionManager.storeMasking);
			const runtime = new AdvisorRuntime(advisorAgentFacade, {
				snapshotMessages: () => this.#host.agent.state.messages,
				maintainContext: (incoming, signal) => this.#maintainAdvisorContext(advisorRef, incoming, signal),
				obfuscator: this.#host.obfuscator(),
				// The advisor reads the transcript as text, where an image is only `[image]`: any description is
				// better, so made ones always stand in, and new ones are made when the advisor or the primary
				// cannot see images (the primary's requests carry them then anyway).
				prepareImageDescriptions: async (messages, signal) => {
					const descriptions = this.#host.imageDescriptions;
					const describeFor = descriptions?.textOnlyModel(
						advisorRef.agent.requireModel(),
						this.#host.agent.state.model,
					);
					if (!descriptions || !describeFor) return;
					try {
						await descriptions.prepare(messages, describeFor, signal);
					} catch (err) {
						// An aborted review leaves undescribed images as `[image]`; the next batch describes them.
						logger.debug("advisor image descriptions not prepared", { err: String(err) });
					}
				},
				withImageDescriptions: message => this.#host.imageDescriptions?.withDescriptions(message) ?? message,
				includeReasoning: descriptor.config.includeReasoning,
				getModelIdentity: () => formatModelString(advisorRef.agent.requireModel()),
				beginAdvisorUpdate: inProgress => {
					advisorRef.recorder.beginTurn();
					// Flushes the deferred backlog on the in-progress→completed
					// transition (notes already cleared admission when reserved) and
					// resets the guard's per-update budget for this prompt's live
					// notes — both owned by the tool now. A queued WIP review may
					// start after a terminal boundary flushed deferred notes; do not
					// re-arm in-progress deferral.
					advisorRef.adviseTool.beginUpdate(
						inProgress && this.#advisorPrimaryWillContinue,
						advisorRef.pendingCoveredTurn,
					);
				},
				// The batch's held routes stay until it is served or dropped (`#resetRecoveryBudgets`).
				onTurnError: (error, failedMessages, signal) =>
					this.#recoverAdvisorTurn(advisorRef, error, failedMessages, signal),
				onTurnSuccess: async () => {
					// Commit the delivered batch so retries of a failed turn stay deduped
					// while this successful turn's context is persisted once (issue #9553).
					advisorRef.recorder.commitTurn();
					// A completed turn ended the provider-block episode — start the next
					// block's bounded wait budget fresh.
					this.#resetRecoveryBudgets(advisorRef);
					const fallback = advisorRef.routedFallback;
					if (!fallback || fallback.served) return;
					fallback.served = true;
					await this.#host.emitSessionEvent({
						type: "retry_fallback_succeeded",
						model: formatRetryFallbackSelector(advisorRef.agent.requireModel(), advisorRef.thinkingLevel),
						role: fallback.role,
					});
				},
				onTurnAbandoned: () => {
					advisorRef.recorder.abandonTurn();
					// The dropped batch ends this episode; the next batch gets a fresh budget.
					this.#resetRecoveryBudgets(advisorRef);
				},
				notifyFailure: error => {
					this.#advisorStatuses.set(slug, { name: advisorName, status: "error" });
					const message = error instanceof Error ? error.message : String(error);
					this.#host.emitNotice(
						"warning",
						`Advisor${slug ? ` "${advisorName}"` : ""} unavailable for ${formatModelString(advisorAgent.requireModel())}: ${message}`,
						"advisor",
					);
				},
				notifyQuotaExhausted: () => {
					this.#advisorStatuses.set(slug, { name: advisorName, status: "quota_exhausted" });
					this.#host.emitNotice(
						"warning",
						`Advisor "${advisorName}" quota exhausted — paused until a credential is available or the advisor is reset.`,
						"advisor",
					);
				},
				watchQuotaRecovery: resume => this.#watchAdvisorQuotaRecovery(advisorRef, resume),
				notifyIdle: () => {
					// Repaint on every idle transition, streaming or not: the status
					// line masks `yielded` back to open while the primary streams, so
					// mid-turn drain completions stay open, while post-yield
					// completions — including the quota/halt latches, which can land
					// after the agent_end repaint — close the eye without waiting for
					// an unrelated event.
					void this.#host
						.emitSessionEvent({ type: "advisor_yielded" })
						.catch(err => logger.debug("advisor yield notification failed", { err: String(err) }));
				},
			});

			const advisorRef: ActiveAdvisor = {
				name: advisorName,
				slug,
				agent: advisorAgent,
				runtime,
				adviseTool,
				resetToolState: slate?.resetState,
				releaseToolState: slate?.release,
				recorder,
				recorderClosed: Promise.resolve(),
				model: advisorModel,
				thinkingLevel: advisorThinkingLevel,
				autoThinking: advisorAutoThinking,
				providerSessionId: advisorProviderSessionId,
				reviewMode: descriptor.reviewMode,
				reviewInterval: descriptor.reviewInterval,
				syncBacklog: descriptor.syncBacklog,
				eligibleUpdates: carried?.get(slug)?.eligibleUpdates ?? 0,
				reviewOwed: carried?.get(slug)?.reviewOwed ?? false,
				pendingCoveredTurn: 0,
				requested: { model: advisorModel, thinkingLevel: advisorThinkingLevel, autoThinking: advisorAutoThinking },
				refusedRoutes: new Set(),
				heldRoutes: new Set(),
				refusalWalk: new RefusalWalk(),
				routePassReason: undefined,
				routeFromLevel: undefined,
				batchTokens: undefined,
				routeAutoThinking: false,
				routedFallback: undefined,
				providerWaitRetries: 0,
				credentialSwitches: undefined,
				signature,
			};
			// One choice of the route for each batch, by the session's router, at the advisor's run boundary.
			advisorAgent.setRouteHook(
				request => this.#chooseAdvisorRoute(advisorRef, request),
				change => this.#installAdvisorRoute(advisorRef, change),
			);
			this.#refreshAdvisorProviderIdentity(advisorRef);
			this.#attachAdvisorRecorderFeed(advisorRef);
			const held = carried?.get(slug)?.held;
			if (held) runtime.adoptHeld(held);
			else if (seedToCurrent) runtime.seedTo(this.#host.agent.state.messages.length);
			this.#advisorStatuses.set(slug, { name: advisorName, status: "running" });
			this.#advisors.push(advisorRef);
		}

		// One shared non-blocking aside channel for all advisors; the build callback
		// aggregates every advisor's queued nits into one card (each entry already
		// carries its own `advisor` name).
		if (this.#advisors.length > 0 && !this.#advisorYieldQueueUnsubscribe) {
			this.#advisorYieldQueueUnsubscribe = this.#host.yieldQueue.register<AdvisorNote>("advisor", {
				build: entries =>
					entries.length === 0
						? null
						: ({
								role: "custom",
								customType: "advisor",
								display: true,
								attribution: "agent",
								timestamp: Date.now(),
								content: formatAdvisorBatchContent(entries),
								details: { notes: entries } satisfies AdvisorMessageDetails,
							} satisfies CustomMessage),
				skipIdleFlush: true,
			});
		}

		return this.#advisors.length > 0;
	}

	/** Whether the primary's tail (past advisor cards) is a terminal answer with no queued input that starts a turn. */
	#hasTerminalTextAnswerWithoutQueuedWork(): boolean {
		if (this.#host.hasDrainableQueuedMessages() || this.#host.hasPendingNextTurnMessages()) return false;
		const messages = this.#host.agent.state.messages;
		let tail = messages.length - 1;
		while (tail >= 0 && isAdvisorCard(messages[tail])) tail--;
		return isTerminalTextAssistantAnswer(messages[tail]);
	}

	/**
	 * Route one accepted advice note from `advisor` to the primary. Concern and
	 * blocker interrupt the running agent through the steering channel; a plain nit
	 * rides the non-interrupting YieldQueue aside during streaming. After a terminal
	 * text answer with no queued work, a note below `advisor.continueSeverity` is
	 * preserved as a visible advisor card, while one at or above it wakes the
	 * primary for one continuation. After a deliberate user interrupt auto-resume is
	 * suppressed while idle/unwinding (the note becomes a preserved card re-entering
	 * on resume); a live-streaming turn is steered in directly. Never re-runs
	 * admission — the note cleared the emission guard inside AdviseTool when it was
	 * emitted, so a deferred flush replays the backlog without re-filtering.
	 */
	#routeAdvice(advisor: ActiveAdvisor, note: string, severity?: AdvisorSeverity, turn?: number): void {
		// The implicit single ("default") advisor stamps no source name, so its
		// agent-facing `<advisory>` bytes stay identical to the pre-multi-advisor path.
		const source = advisor.slug ? advisor.name : undefined;
		// Inside a terminal-boundary callback (deferred flush + catch-up wait) the
		// loop still reports streaming, so a delivered note would steer a fresh turn
		// — waking the primary to act on advice produced against work that already
		// finished, and N simultaneous notes would force N separate deliveries
		// (#4840's spurious post-completion calls; N blockers = N identical "Done"
		// continuations). Buffer everything — nits, concerns, blockers — and deliver
		// once when the window closes: any note at `advisor.continueSeverity` steers
		// one merged continuation, otherwise one preserved card re-enters context on
		// the next user turn.
		if (this.#advisorTerminalBoundaryOpen) {
			this.#advisorBoundaryNotes.push({
				note,
				severity,
				advisor: source,
				turn: turn ?? this.#advisorPrimaryTurnsCompleted,
			});
			return;
		}
		const notes: AdvisorNote[] = [{ note, severity, advisor: source }];
		const terminalAnswerNoQueuedWork = this.#hasTerminalTextAnswerWithoutQueuedWork();
		// A note that lands after the boundary window closed (catch-up off, or a
		// review slower than its wait) gets exactly what the merged boundary flush
		// would have granted it. The loop may still report streaming here, and an
		// aside would be drained into an extra turn that skips the continuation latch.
		if (this.#terminalUnwindActive && terminalAnswerNoQueuedWork) {
			this.#deliverAdvisorBatch(
				notes,
				formatAdvisorBatchContent(notes),
				this.#continuesFinishedRun(severity),
				advisor,
			);
			return;
		}
		const channel = resolveAdvisorDeliveryChannel({
			severity,
			continueSeverity: cfgAdvisorContinueSeverity.get(this.#host.settings),
			autoResumeSuppressed: this.#advisorAutoResumeSuppressed,
			preserveOnly: this.#preserveAdvisorAdvice,
			// Key on the live agent-core loop, not session `isStreaming` (which also
			// counts `#promptInFlightCount` during post-turn unwind). Only a running
			// loop consumes a steer at its next boundary.
			streaming: this.#host.agent.state.isStreaming && !this.#preserveTerminalYieldAdvice,
			aborting: this.#host.abortInProgress(),
			terminalAnswerNoQueuedWork,
			interruptImmuneTurnActive: this.#isAdvisorInterruptImmuneTurnActive(),
		});
		if (channel === "aside") {
			this.#host.yieldQueue.enqueue("advisor", { note, severity, advisor: source });
			return;
		}
		this.#deliverAdvisorBatch(notes, formatAdvisorBatchContent(notes), channel === "steer", advisor);
	}

	/**
	 * Merged delivery of everything routed during a terminal-boundary window.
	 * One message per boundary, carrying every note with per-advisor and
	 * per-severity attribution, headed by {@link ADVISOR_BOUNDARY_GUIDANCE} so
	 * the primary reads stale review output critically. Steering is decided per
	 * note by the same {@link resolveAdvisorDeliveryChannel} policy live routing
	 * uses — user-stop suppression, headless/terminal-yield preservation, and
	 * the post-interrupt cooldown all gate a final-review continuation exactly
	 * as they gate a live steer. The batch steers at most ONE continuation, only
	 * when a note qualifies on its own merits: its severity meets
	 * `advisor.continueSeverity` (the advisor continuation latch prevents a
	 * cascade). Otherwise preserves as a single visible card.
	 */
	#flushAdvisorBoundaryNotes(): void {
		if (this.#advisorBoundaryNotes.length === 0) return;
		// Newest turn first, then severity: the latest notes describe the current
		// state of the work; older ones may already be resolved by it.
		const notes = [...this.#advisorBoundaryNotes].sort(compareAdvisorNotes);
		this.#advisorBoundaryNotes = [];
		for (const n of notes) {
			if (n.turn !== undefined && this.#advisorPrimaryTurnsCompleted > n.turn) {
				n.turnsAgo = this.#advisorPrimaryTurnsCompleted - n.turn;
			}
		}
		const showGuidance =
			this.#advisorBoundaryGuidanceLastTurn === undefined ||
			this.#advisorPrimaryTurnsCompleted - this.#advisorBoundaryGuidanceLastTurn >= ADVISOR_BOUNDARY_GUIDANCE_TURNS;
		if (showGuidance) this.#advisorBoundaryGuidanceLastTurn = this.#advisorPrimaryTurnsCompleted;
		const batch = formatAdvisorBatchContent(notes, { currentTurn: this.#advisorPrimaryTurnsCompleted });
		const content = showGuidance ? `${ADVISOR_BOUNDARY_GUIDANCE}\n${batch}` : batch;
		this.#deliverAdvisorBatch(
			notes,
			content,
			notes.some(n => this.#continuesFinishedRun(n.severity)),
		);
	}

	/**
	 * Whether a note against a finished primary run may start one continuation:
	 * its severity meets `advisor.continueSeverity` (even when the tail is not a
	 * clean answer) and the shared delivery policy would steer it. `streaming` is
	 * forced false — the turn IS final even while the loop still reports
	 * streaming, so "steer" means triggering one latched continuation turn, never
	 * steering into the completed one; it also keeps user-stop suppression
	 * independent of the exact unwind state.
	 */
	#continuesFinishedRun(severity: AdvisorSeverity | undefined): boolean {
		const continueSeverity = cfgAdvisorContinueSeverity.get(this.#host.settings);
		if (!meetsAdvisorSeverity(severity, continueSeverity)) return false;
		const channel = resolveAdvisorDeliveryChannel({
			severity,
			continueSeverity,
			autoResumeSuppressed: this.#advisorAutoResumeSuppressed,
			preserveOnly: this.#preserveAdvisorAdvice,
			streaming: false,
			aborting: this.#host.abortInProgress(),
			terminalAnswerNoQueuedWork: this.#hasTerminalTextAnswerWithoutQueuedWork(),
			interruptImmuneTurnActive: this.#isAdvisorInterruptImmuneTurnActive(),
		});
		return channel === "steer";
	}

	/**
	 * Deliver one advisor batch as a steer, or as a visible card when steering
	 * is technically impossible. A steered batch only continues the run when the
	 * session can actually start (or is already running) a turn. One idle case
	 * cannot, so `sendCustomMessage({ triggerTurn: true })` would silently bury
	 * the card in `#pendingNextTurnMessages` until the next user prompt —
	 * strictly worse than the visible preserved card. Preserve instead:
	 *  - ACP bridges with `deferAgentInitiatedTurns`: the client cannot show an
	 *    agent-initiated turn as busy, so idle triggers are refused (#5628 review).
	 */
	#deliverAdvisorBatch(notes: AdvisorNote[], content: string, steer: boolean, producer?: ActiveAdvisor): void {
		const details = { notes } satisfies AdvisorMessageDetails;
		if (steer) {
			// Plan mode preserves would-be-steering advice as a visible card:
			// only user-driven turns converge on ask/resolve.
			const planModePreservesAdvice = this.#host.planModeState()?.enabled === true;
			const cannotAutoTrigger =
				!this.#host.agent.state.isStreaming && this.#host.clientBridge()?.deferAgentInitiatedTurns === true;
			if (!planModePreservesAdvice && !cannotAutoTrigger) {
				// Arm the post-interrupt immune window only now that a turn is actually
				// being steered/triggered. A merely preserved card never interrupts, so
				// arming earlier would downgrade the next `advisor.immuneTurns` worth of
				// real concerns/blockers to skip-idle-flush asides (#5628 review).
				this.#recordAdvisorInterruptDelivered();
				// A steer into a run still working only redirects it; one delivered
				// while idle or past a terminal boundary starts a continuation that
				// revises the reviewed work. It supersedes every review of that work
				// still running or queued, so none can re-raise what is being fixed;
				// each advisor that lost one reviews at the continuation's end instead.
				if (!this.#host.agent.state.isStreaming || this.#terminalUnwindActive) {
					this.#advisorContinuation = { userMessage: lastPrimaryUserMessage(this.#host.agent.state.messages) };
					for (const advisor of this.#advisors) {
						if (advisor.runtime.supersede(advisor === producer)) advisor.reviewOwed = true;
					}
				}
				void this.#host
					.sendCustomMessage(
						{ customType: "advisor", content, display: true, attribution: "agent", details },
						{ deliverAs: "steer", triggerTurn: true },
					)
					.catch(err => logger.debug("advisor delivery failed", { err: String(err) }));
				return;
			}
		}
		this.#host.preserveAdvisorCard({
			role: "custom",
			customType: "advisor",
			content,
			display: true,
			attribution: "agent",
			details,
			timestamp: Date.now(),
		});
	}

	/** Re-prime every advisor's transcript view after an in-conversation history rewrite. */
	#resetAllAdvisorRuntimes(reason: string | undefined, compacted: boolean): void {
		for (const a of this.#advisors) {
			a.runtime.reset(reason);
			// Match the conversation-boundary re-prime: a reset must not carry a
			// pending wait's provider-block budget into the reset conversation.
			this.#resetRecoveryBudgets(a);
			if (compacted) this.#releaseRefusalPin(a);
		}
	}

	#stopAdvisorRuntime(): void {
		// Detach each recorder feed BEFORE aborting its advisor agent: dispose() aborts
		// the loop, and an abort emits a final `message_end` we must not enqueue against
		// a closing recorder (it would reopen and resurrect an already-released file).
		const closes: Promise<void>[] = [];
		for (const a of this.#advisors) {
			a.agentUnsubscribe?.();
			a.agentUnsubscribe = undefined;
			a.runtime.dispose();
			// Torn down for good: a rebuild builds a fresh slate.
			a.releaseToolState?.();
			// Capture each close so dispose()/`/delete` can await the queued open+append+close —
			// the last advisor turn would otherwise be lost on a fast process exit.
			a.recorderClosed = a.recorder.close();
			closes.push(a.recorderClosed);
		}
		this.#advisorRecorderClosed = Promise.all(closes).then(() => {});
		this.#advisors = [];
		this.#advisorYieldQueueUnsubscribe?.();
		this.#advisorYieldQueueUnsubscribe = undefined;
	}

	#recordAdvisorCost(advisor: ActiveAdvisor, message: AssistantMessage): void {
		const cost = message.usage.cost.total;
		this.#advisorCosts.set(advisor.slug, (this.#advisorCosts.get(advisor.slug) ?? 0) + cost);
		// Capture credential attribution now so subscription spend survives
		// the advisor runtime being torn down (#10131).
		if (cost > 0 && Number.isFinite(cost) && this.#host.modelRegistry.isUsingSubscription(advisor.model)) {
			this.#advisorSubscriptionSlugs.add(advisor.slug);
		}
	}

	/** Subscribe the advisor agent's finalized messages into the transcript recorder.
	 *  Idempotent-by-replacement: callers detach the prior feed first. Kept separate
	 *  so the re-prime path can mute the feed across an abort-driven reset. */
	#attachAdvisorRecorderFeed(advisor: ActiveAdvisor): void {
		advisor.agentUnsubscribe = advisor.agent.subscribe(event => {
			if (event.type !== "message_end") return;
			if (event.message.role === "assistant") this.#recordAdvisorCost(advisor, event.message);
			advisor.recorder.record(event.message);
		});
	}

	/**
	 * The level an `auto` advisor runs at: the effort the primary agent is
	 * running at — the classifier's pick under `auto`, the pinned level
	 * otherwise — so the advisor follows a mid-session switch in either
	 * direction. When the primary has no effort (`off`, `inherit`, unset) it is
	 * the `medium` default an advisor without a configured level gets. One
	 * source for build, review-boundary retune and fallback restore, so a live
	 * advisor always matches what a fresh build would give it.
	 */
	#autoAdvisorThinkingLevel(): ThinkingLevel {
		return this.#host.agent.state.thinkingLevel ?? ThinkingLevel.Medium;
	}

	/**
	 * Re-point every `auto` advisor at {@link #autoAdvisorThinkingLevel} — the
	 * primary turn's level, or the build-time default while the primary is off.
	 *
	 * Deliberately not a route install ({@link #installAdvisorRoute}): the model is unchanged, and a
	 * route install pins the tool head anew, which would throw away the advisor's cached prefix on
	 * every turn. Only the effort moves here.
	 */
	#retuneAutoThinkingAdvisors(): void {
		const requested = this.#autoAdvisorThinkingLevel();
		for (const advisor of this.#advisors) {
			// An `auto` advisor on its requested route, and an advisor on a route its chain named `:auto`, follow the
			// primary's effort; a fallback route a concrete or bare entry named keeps the effort that entry gave it.
			const onRequestedRoute =
				formatModelStringWithRouting(advisor.model) === formatModelStringWithRouting(advisor.requested.model);
			const followsPrimary = onRequestedRoute ? advisor.requested.autoThinking : advisor.routeAutoThinking;
			if (!followsPrimary || advisor.runtime.disposed) continue;
			const next =
				resolveThinkingLevelForModel(advisor.model, automaticThinkingLevel(advisor.model, requested)) ??
				ThinkingLevel.Inherit;
			if (next === advisor.thinkingLevel) continue;
			advisor.agent.setThinkingLevel(toReasoningEffort(next));
			advisor.agent.setDisableReasoning(shouldDisableReasoning(next));
			advisor.thinkingLevel = next;
		}
	}

	#canReplayAdvisorHistory(advisor: ActiveAdvisor, model: Model): boolean {
		return advisor.agent.state.messages.every(
			message =>
				message.role !== "compactionSummary" ||
				canReplayRemoteCompaction((message as AdvisorCompactionSummaryMessage).preserveData, model),
		);
	}

	/** Release refusal pins so the next review may retry the configured primary. */
	#releaseRefusalPin(advisor: ActiveAdvisor): void {
		advisor.refusedRoutes.clear();
		advisor.heldRoutes.clear();
	}

	/**
	 * The routes an advisor's batch may go to, in order: its requested model at its requested effort (the
	 * primary's live effort for an `auto` advisor), then the models of its chain (`advisor` role hint, the
	 * chain of the model and the chain that owns it), each at the effort its entry names, once per route.
	 * With retries or model fallback off, the requested model alone. While a fallback serves the advisor, its
	 * requested model is a return (`returning`): a walk-only cooldown holds it.
	 */
	#advisorRouteCandidates(advisor: ActiveAdvisor): RouteCandidate[] {
		const { model: requested, autoThinking } = advisor.requested;
		const requestedLevel = autoThinking
			? automaticThinkingLevel(requested, this.#autoAdvisorThinkingLevel())
			: advisor.requested.thinkingLevel;
		const selector = formatRetryFallbackSelector(requested, requestedLevel);
		const first: RouteCandidate = {
			model: requested,
			spelling: selector,
			thinkingLevel: requestedLevel,
			requested: true,
		};
		if (advisor.routedFallback) first.returning = true;
		const candidates: RouteCandidate[] = [first];
		const retrySettings = cfgRetry.get(this.#host.settings);
		if (!retrySettings.enabled || !retrySettings.modelFallback) return candidates;
		const routes = new Set([formatModelStringWithRouting(requested)]);
		const registry = this.#host.modelRegistry;
		// The advisor role's chain, then each named model's own chain, as for the session's candidates.
		const walked: Array<{ selector: string; model: Model }> = [{ selector, model: requested }];
		for (let index = 0; index < walked.length; index++) {
			const { selector: from, model: fromModel } = walked[index];
			for (const role of this.#host.retryFallbackChainKeys(from, fromModel, { roleHint: "advisor" })) {
				for (const entry of this.#host.findRetryFallbackCandidates(role, from, fromModel)) {
					const model =
						resolveModelOverride([entry.raw], registry, this.#host.settings).model ??
						registry.find(entry.provider, entry.id);
					if (!model) continue;
					const route = formatModelStringWithRouting(model);
					if (routes.has(route)) continue;
					routes.add(route);
					// A `:auto` fallback entry follows the primary's resolved effort, like an `auto` advisor; on a
					// model whose thinking is unverified that is no effort.
					const auto = entry.thinkingLevel === AUTO_THINKING;
					const thinkingLevel =
						entry.thinkingLevel === AUTO_THINKING
							? automaticThinkingLevel(model, this.#autoAdvisorThinkingLevel())
							: entry.thinkingLevel;
					candidates.push({ model, spelling: entry.raw, thinkingLevel, autoThinking: auto });
					walked.push({ selector: entry.raw, model });
				}
			}
		}
		return candidates;
	}

	/**
	 * Whether `advisor` passes over `model` whatever else is open: it refused the advisor's content, or is a route
	 * the batch walked away from. A route that cannot replay the advisor's provider-native compaction is only
	 * passed over while another open route keeps the history ({@link #advisorRouteRequest}); when it serves, the
	 * batch's maintenance gives it a history it reads ({@link #maintainAdvisorContext}).
	 */
	#advisorExcludes(advisor: ActiveAdvisor, model: Model): boolean {
		const route = formatModelStringWithRouting(model);
		if (advisor.refusalWalk.skips(model)) return true;
		return advisor.refusedRoutes.has(route) || advisor.heldRoutes.has(route);
	}

	/**
	 * The compaction method the advisor's history compacts with, `remote` when the configured order names it, else
	 * `soft`; undefined when the order names no method. Automatic compaction (`compaction.enabled`) is read apart.
	 */
	#advisorCompactionMethod(): "remote" | "soft" | undefined {
		const methods = resolveCompactionMethodOrder(cfgCompaction.get(this.#host.settings).methodOrder);
		if (methods.length === 0) return undefined;
		return methods.includes("remote") ? "remote" : "soft";
	}

	/**
	 * Whether the advisor's history, with a batch of `batchTokens`, fits a route without compaction: its count is
	 * under that route's compaction threshold (a route with no known window fits). The history is counted once;
	 * each route is judged on the tool definitions it is sent and its own window and threshold, whether or not
	 * automatic compaction is on, as a session's context is (`SessionMaintenance.contextFitsModel`): an oversized
	 * request overflows either way.
	 */
	#advisorContextFit(advisor: ActiveAdvisor, batchTokens: number): (model: Model) => boolean {
		const agent = advisor.agent;
		// Provider usage (including cache reads and generated output) is the
		// trustworthy anchor for accumulated context. Add only the trailing incoming
		// delta to that arm. Floor it by a full local estimate — fixed advisor system
		// prompt, the tool definitions the request declares (a tool taken off the
		// roster that a kept declaration still sends included, counted again only
		// when its sent definition changes), stored messages, and incoming delta —
		// so provider under-reporting or payload transforms cannot suppress
		// maintenance. Schema overhead depends on the model, so each route is
		// judged against its own schema policy.
		const providerContextTokens = this.#estimateAdvisorContextTokens(advisor) + batchTokens;
		const localTokens =
			agent.tokenizer.countTokens(agent.state.systemPrompt) +
			agent.tokenizer.countMessages(agent.state.messages, { excludeEncryptedReasoning: true }) +
			batchTokens;
		const fitting = new Map<string, boolean>();
		return model => {
			const route = formatModelStringWithRouting(model);
			let fit = fitting.get(route);
			if (fit === undefined) {
				const tokens = compactionContextTokens(
					providerContextTokens,
					localTokens +
						estimateContextToolSchemaTokens(agent, agent.tokenizer, model, {
							sourceRevision: this.#host.settings.revision,
						}),
				);
				// The threshold, which no compaction method moves, judged with automatic compaction on or off.
				const settings = resolveMethodSettings(resolveModelCompactionSettings(this.#host.settings, model), "soft");
				fit = !shouldCompact(tokens, model.contextWindow ?? 0, { ...settings, enabled: true });
				fitting.set(route, fit);
			}
			return fit;
		};
	}

	/**
	 * What the advisor's router is asked for a batch: {@link #advisorRouteCandidates}, passing over a route
	 * {@link #advisorExcludes} names and a route other than the requested model that does not keep the advisor's
	 * history as it is while another candidate that is not cooling keeps it. A route keeps the history when it
	 * replays the history's provider-native compaction and, as the session's own runs judge a route
	 * (`TurnRecovery.routeRequest`), when the history fits its window (`fits`, once the batch was counted). A route
	 * that does not keep it still serves when no other open route does, on the history its maintenance brings it to
	 * (compacted, or a fresh context the route reads). The requested model is asked whatever it keeps, so the first
	 * batch after its cooldown goes back to it.
	 */
	#advisorRouteRequest(
		advisor: ActiveAdvisor,
		fits: ((model: Model) => boolean) | undefined,
	): Omit<RouteRequest<RouteCandidate>, "signal"> {
		const candidates = this.#advisorRouteCandidates(advisor);
		const excluded = (model: Model): boolean => this.#advisorExcludes(advisor, model);
		const keeps = (model: Model): boolean => this.#canReplayAdvisorHistory(advisor, model) && (fits?.(model) ?? true);
		const router = this.#host.modelRouter();
		let anotherKeeps: boolean | undefined;
		const passedOver = (model: Model): boolean => {
			if (keeps(model)) return false;
			anotherKeeps ??= candidates.some(
				candidate =>
					!excluded(candidate.model) && router.cooldownOf(candidate) === undefined && keeps(candidate.model),
			);
			return anotherKeeps;
		};
		return {
			candidates,
			excludes: candidate =>
				excluded(candidate.model) || (candidate.requested !== true && passedOver(candidate.model)),
		};
	}

	/**
	 * The route the advisor's next batch will most likely take: the router's answer at once
	 * ({@link ModelRouter.chooseNow}, no key read) to {@link #advisorRouteRequest}; with no open route, the requested
	 * model. The batch's hook makes the full choice over the same request.
	 */
	#advisorRouteNow(advisor: ActiveAdvisor, fits: (model: Model) => boolean): Model {
		const answer = this.#host.modelRouter().chooseNow(this.#advisorRouteRequest(advisor, fits));
		return answer.kind === "model" ? answer.candidate.model : advisor.requested.model;
	}

	/**
	 * The advisor agent's route hook (`Agent.setRouteHook`): the route that serves the batch about to run,
	 * from the session's router over {@link #advisorRouteRequest}, its key read for the advisor's provider
	 * session: a route the batch's history does not fit, as its maintenance counted the batch
	 * ({@link ActiveAdvisor.batchTokens}), serves only when no other open route does. The batch runs at the effort
	 * of the candidate's spelling, else the requested effort, on the requested route too, so an advisor back on its
	 * primary runs at its configured effort again. A cooldown past `retry.maxDelayMs` ends the run with the router's
	 * stop, which ends the batch's walk, and the runtime keeps the batch to go with the next update
	 * ({@link AdvisorRuntime}): nothing goes to a cooling route, no retry resends the batch once the cooldown ends and
	 * no failure is recorded. With no route that can serve and none cooling, the candidate {@link keylessServing}
	 * gives serves (the requested model when the router passed it over for its key alone, else the first candidate it
	 * passed over so), and its own key resolution fails the batch; when there is none, every candidate is passed over
	 * by the advisor's own tests (a route that refused this content, one the batch walked away from), and the run ends
	 * with the stop `no_route`, which the runtime ends the batch with as it does a cooldown's, sending nothing.
	 *
	 * When only one route may serve and it is not cooling ({@link ModelRouter.soleServing}), no key read can change
	 * the answer (without a key, {@link keylessServing} serves it too), so it is answered at once: a batch on the route
	 * the advisor holds then takes no asynchronous step before its request, as before the advisor had a route hook,
	 * and a review a continuation's final boundary schedules has gone out when that continuation's run settles.
	 */
	#chooseAdvisorRoute(
		advisor: ActiveAdvisor,
		request: AgentRouteRequest,
	): AgentRouteChoice | Promise<AgentRouteChoice> {
		const fits =
			advisor.batchTokens !== undefined ? this.#advisorContextFit(advisor, advisor.batchTokens) : undefined;
		const routeRequest = this.#advisorRouteRequest(advisor, fits);
		const sole = request.signal.aborted ? undefined : this.#host.modelRouter().soleServing(routeRequest);
		if (sole) return this.#serveAdvisorRoute(advisor, request, sole);
		return this.#chooseAdvisorRouteByKey(advisor, request, routeRequest);
	}

	/** {@link #chooseAdvisorRoute} through the router's full choice, which reads each candidate's key. */
	async #chooseAdvisorRouteByKey(
		advisor: ActiveAdvisor,
		request: AgentRouteRequest,
		routeRequest: Omit<RouteRequest<RouteCandidate>, "signal">,
	): Promise<AgentRouteChoice> {
		const router = this.#host.modelRouter();
		const answer = await router.choose({
			...routeRequest,
			keySessionId: advisor.providerSessionId,
			signal: request.signal,
		});
		switch (answer.kind) {
			case "model":
				// The failure the record site walked away from names the move; else why earlier routes were passed over.
				advisor.routePassReason ??= answer.passedOver;
				return this.#serveAdvisorRoute(advisor, request, answer.candidate);
			case "wait":
				return { wait: Math.max(0, answer.cooling.untilMs - Date.now()) };
			case "blocked":
				// The kept batch chooses from the requested model again, the routes it walked away from included.
				this.#resetRecoveryBudgets(advisor);
				return { blocked: router.stopFor(answer.cooling) };
			case "none": {
				const keyless = keylessServing(answer.keyless, [advisor.requested.model]);
				if (keyless) return this.#serveAdvisorRoute(advisor, request, keyless);
				this.#resetRecoveryBudgets(advisor);
				const route = formatModelStringWithRouting(advisor.requested.model);
				return {
					blocked: {
						code: "no_route",
						reason: `No model the advisor may use can serve this review: ${route} and the models of its chain are passed over by the advisor (a model that refused this content, or one the review walked away from), and none is cooling, so the review ends without a request.`,
						retryable: false,
						route,
					},
				};
			}
			case "aborted":
				return { model: request.model };
		}
	}

	/** The choice that serves the advisor's batch on `candidate`, at the effort {@link #chooseAdvisorRoute} names. */
	#serveAdvisorRoute(advisor: ActiveAdvisor, request: AgentRouteRequest, candidate: RouteCandidate): AgentRouteChoice {
		const { model } = candidate;
		advisor.routeAutoThinking = candidate.autoThinking === true;
		// An `:auto` entry's level stands even when it is none (unverified thinking).
		const named = candidate.autoThinking
			? candidate.thinkingLevel
			: (candidate.thinkingLevel ?? advisor.requested.thinkingLevel);
		const level = resolveThinkingLevelForModel(model, named) ?? ThinkingLevel.Inherit;
		if (formatModelStringWithRouting(model) !== formatModelStringWithRouting(request.model)) {
			advisor.routeFromLevel = advisor.thinkingLevel;
			advisor.thinkingLevel = level;
			return { model, thinkingLevel: toReasoningEffort(level) };
		}
		if (level !== advisor.thinkingLevel) {
			advisor.agent.setThinkingLevel(toReasoningEffort(level));
			advisor.agent.setDisableReasoning(shouldDisableReasoning(level));
			advisor.thinkingLevel = level;
		}
		// No move: no reason waits for a later one.
		advisor.routePassReason = undefined;
		return { model: request.model };
	}

	/**
	 * Follows a route the advisor's hook installed (the agent holds `to` and its effort): the reasoning
	 * switch and the pinned tool head follow the model, and a route other than the requested one is a
	 * fallback, announced as `retry_fallback_applied`; a run back on the requested route ends it.
	 */
	async #installAdvisorRoute(advisor: ActiveAdvisor, change: { from: Model; to: Model }): Promise<void> {
		advisor.agent.setDisableReasoning(shouldDisableReasoning(advisor.thinkingLevel));
		advisor.agent.commitWireTools();
		advisor.model = change.to;
		const toRoute = formatModelStringWithRouting(change.to);
		this.#host.settings.getStorage()?.recordModelUsage(toRoute);
		if (toRoute === formatModelStringWithRouting(advisor.requested.model)) {
			advisor.routedFallback = undefined;
			return;
		}
		const from = formatRetryFallbackSelector(change.from, advisor.routeFromLevel ?? advisor.thinkingLevel);
		advisor.routeFromLevel = undefined;
		const role = this.#host.resolveRetryFallbackRole(from, change.from, "advisor") ?? "advisor";
		advisor.routedFallback = { role, served: false };
		const reason = advisor.routePassReason;
		advisor.routePassReason = undefined;
		await this.#host.emitSessionEvent({ type: "retry_fallback_applied", from, to: toRoute, role, reason });
	}

	/**
	 * Whether a rate limit on the model an advisor request runs on has another
	 * route that can serve now: retries and model fallback are on, and the router —
	 * resolving the next route's key, the same walk {@link #recoverAdvisorTurn} uses
	 * to move — would move the batch off `model` to a route that serves now. A chain
	 * of only keyless entries leaves the model's provider retries on. Whether
	 * `retry.fallbackOn` walks the 429 depends on its class (a usage limit or not),
	 * which only the received 429 tells: recovery judges it there and sends a class
	 * it does not walk back to the route with the provider's retries. Reads nothing
	 * it mutates.
	 */
	async #advisorHasUsableRouteNow(advisor: ActiveAdvisor, model: Model, signal?: AbortSignal): Promise<boolean> {
		const retrySettings = cfgRetry.get(this.#host.settings);
		if (!retrySettings.enabled || !retrySettings.modelFallback) return false;
		const currentRoute = formatModelStringWithRouting(model);
		const next = await this.#host.modelRouter().choose({
			candidates: this.#advisorRouteCandidates(advisor),
			excludes: candidate =>
				formatModelStringWithRouting(candidate.model) === currentRoute ||
				this.#advisorExcludes(advisor, candidate.model),
			keySessionId: advisor.providerSessionId,
			signal,
		});
		return next.kind === "model";
	}

	/**
	 * Apply the advisor's configured provider-failure fallback chain after
	 * same-provider credential rotation has no usable sibling. `error` is a provider's failure of a request
	 * the batch's run sent, on the route its hook installed for the run (the agent's model): a batch the hook
	 * stopped before any request never comes here ({@link AdvisorRuntime} ends it with its stop).
	 */
	async #recoverAdvisorTurn(
		advisor: ActiveAdvisor,
		error: unknown,
		failedMessages: readonly AgentMessage[],
		signal: AbortSignal,
	): Promise<AdvisorTurnRecovery> {
		if (error instanceof AdvisorOutputQuarantinedError) return false;

		const failedMessage = failedMessages.findLast(
			(message): message is AssistantMessage => message.role === "assistant",
		);
		const assistantFailure = failedMessage?.stopReason === "error" ? failedMessage : undefined;
		if (assistantFailure?.content.some(block => block.type === "toolCall")) return false;

		const currentModel = advisor.agent.requireModel();
		const message = assistantFailure?.errorMessage ?? (error instanceof Error ? error.message : String(error));
		const errorId = assistantFailure
			? AIError.classifyMessage({
					api: currentModel.api,
					errorId: assistantFailure.errorId,
					errorMessage: message,
					errorStatus: assistantFailure.errorStatus,
					errorRequiresCompaction: assistantFailure.errorRequiresCompaction,
					errorRetryAfterMs: assistantFailure.errorRetryAfterMs,
				})
			: AIError.classify(error, currentModel.api);
		if (AIError.is(errorId, AIError.Flag.Abort) || AIError.is(errorId, AIError.Flag.UserInterrupt)) return false;
		// Text-ambiguous overflows waive the veto; usage-backed do not — see AIError.isTextAmbiguousContextOverflow (#9235).
		const contextWindow = currentModel.contextWindow ?? 0;
		const overflowVeto =
			(AIError.is(errorId, AIError.Flag.ContextOverflow) ||
				(assistantFailure !== undefined && AIError.isContextOverflow(assistantFailure, contextWindow))) &&
			!AIError.isTextAmbiguousContextOverflow(errorId, assistantFailure, contextWindow);
		if (overflowVeto) {
			return false;
		}

		const accountPolicyDenial = AIError.is(errorId, AIError.Flag.AccountPolicy);
		if (accountPolicyDenial) {
			const rotation = await this.#host.modelRegistry.authStorage.limits.rotate(
				currentModel.provider,
				advisor.providerSessionId,
				{
					error: message,
					modelId: currentModel.id,
					signal,
					retryAfterMs: assistantFailure?.errorRetryAfterMs,
					credentialId: assistantFailure?.credentialId,
				},
			);
			if (rotation.switched && this.#spendCredentialSwitch(advisor, currentModel.provider)) return true;
		}

		const retryAfterMs = extractProviderRetryHint(
			currentModel.provider,
			message,
			currentModel.baseUrl,
			assistantFailure?.errorRetryAfterMs,
		);
		// A `cyber_policy` refusal judges the batch, not the account or the route: it marks no usage limit and cools no
		// route, so nothing outlives the batch; the batch's own walk skips its OpenAI routes (`refusal-walk.ts`).
		const cyberPolicyRefusal = AIError.isCyberPolicyRefusal(assistantFailure) || AIError.isCyberPolicyRefusal(error);
		if (cyberPolicyRefusal)
			advisor.refusalWalk.note(currentModel, AIError.isCyberPolicyRefusal(error) ? error : assistantFailure);
		const usageLimit =
			!cyberPolicyRefusal &&
			(AIError.is(errorId, AIError.Flag.UsageLimit) ||
				isUsageLimitOutcome(extractHttpStatusFromError(error), message, assistantFailure?.errorRetryAfterMs));
		// The request fast-failed this 429 because another route could take it. Recovery walks only the class
		// `retry.fallbackOn` admits; a 429 of the other class goes back to its route with the provider's own
		// retries, as if it had never fast-failed — before any usage-limit bookkeeping, which those retries would
		// have come before. The route keeps its retries for the rest of the batch, so this happens once per batch
		// and route. The replay leaves the batch's failure count as it was (`"replay"`): the resend, which carries
		// the provider's retries, is the request whose outcome counts, so a route that keeps refusing still ends
		// the batch, and an earlier walk's failures cannot end it before the promised retries run.
		const fastFailedRoute = advisor.rateLimitFastFailed;
		advisor.rateLimitFastFailed = undefined;
		if (
			fastFailedRoute === formatModelStringWithRouting(currentModel) &&
			(assistantFailure?.errorStatus ?? extractHttpStatusFromError(error)) === 429 &&
			!retryFallbackAdmits(cfgRetry.get(this.#host.settings).fallbackOn, usageLimit)
		) {
			advisor.keepRateLimitRetriesFor = fastFailedRoute;
			return "replay";
		}
		let usageRetryAtMs: number | undefined;
		let usageBlockedUntilMs: number | undefined;
		let usageRequestedBlockedUntilMs: number | undefined;
		let usageReportResetAtMs: number | undefined;
		let usagePriorBlockedUntilMs: number | undefined;
		let usagePriorBlockedUntilTimed: boolean | undefined;
		if (usageLimit) {
			const outcome = await this.#host.modelRegistry.authStorage.limits.markReached(
				currentModel.provider,
				advisor.providerSessionId,
				{
					retryAfterMs,
					providerTimed: retryAfterMs !== undefined,
					modelScoped: AIError.isModelScopedLimit(assistantFailure ?? error),
					baseUrl: currentModel.baseUrl,
					modelId: currentModel.id,
					signal,
				},
			);
			if (outcome.switched && this.#spendCredentialSwitch(advisor, currentModel.provider)) return true;
			usageRetryAtMs = outcome.retryAtMs;
			usageBlockedUntilMs = outcome.blockedUntilMs;
			usageRequestedBlockedUntilMs = outcome.requestedBlockedUntilMs;
			usageReportResetAtMs = outcome.reportResetAtMs;
			usagePriorBlockedUntilMs = outcome.priorBlockedUntilMs;
			usagePriorBlockedUntilTimed = outcome.priorBlockedUntilTimed;
		}
		// A provider-timed transient rejection (Codex `turn_rate_limit_exceeded`
		// "Codex is at capacity" with Retry-After) clears on its own: wait out the
		// stated window like the primary retry loop instead of burning the
		// runtime's three 1s retries and dropping the batch.
		const timedRateLimit = !usageLimit && retryAfterMs !== undefined && AIError.is(errorId, AIError.Flag.Transient);
		if (!assistantFailure && !accountPolicyDenial && !usageLimit && !timedRateLimit) return false;

		const retrySettings = cfgRetry.get(this.#host.settings);
		// A usage-limit or timed rate-limit error with no sibling credential and no
		// usable model fallback is not automatically fatal: wait out the block and
		// retry, mirroring the primary turn-recovery. Only a wait past
		// retry.maxDelayMs / an exhausted budget falls through to the runtime.
		const waitOrDecline = (): Promise<boolean> =>
			usageLimit || timedRateLimit
				? this.#waitOutAdvisorProviderBlock(
						advisor,
						retrySettings,
						usageLimit,
						{
							retryAtMs: usageRetryAtMs,
							blockedUntilMs: usageBlockedUntilMs,
							requestedBlockedUntilMs: usageRequestedBlockedUntilMs,
							retryAfterMs,
							reportResetAtMs: usageReportResetAtMs,
							priorBlockedUntilMs: usagePriorBlockedUntilMs,
							priorBlockedUntilTimed: usagePriorBlockedUntilTimed,
						},
						signal,
					)
				: Promise.resolve(false);
		if (!retrySettings.enabled || !retrySettings.modelFallback) return waitOrDecline();
		if (!retryFallbackAdmits(retrySettings.fallbackOn, usageLimit)) return waitOrDecline();
		// The one record site of the advisor: when another route of its chain serves now, or cools within
		// the bound, the failed route is recorded and the runtime retries the batch, whose run's route hook
		// chooses that route (or waits for it). The requested model the batch's last walk left is held back only
		// until this walk: the route that walk chose has taken the batch, and this one may go back to it once its
		// cooldown ends (or wait for it), as the session's walk does (`TurnRecovery.#routeAfterFailure`).
		const currentRoute = formatModelStringWithRouting(currentModel);
		advisor.heldRoutes.delete(formatModelStringWithRouting(advisor.requested.model));
		const router = this.#host.modelRouter();
		const next = await router.choose({
			candidates: this.#advisorRouteCandidates(advisor),
			excludes: candidate =>
				formatModelStringWithRouting(candidate.model) === currentRoute ||
				this.#advisorExcludes(advisor, candidate.model),
			keySessionId: advisor.providerSessionId,
			signal,
		});
		if (next.kind === "aborted") return waitOrDecline();
		// A classifier refusal cools the refused route like any failure that walks, for the fixed time (`cause:
		// "refusal"`), whatever the walk finds, and the advisor passes over the route besides until a compaction or new
		// conversation replaces the content.
		const refusal = assistantFailure !== undefined && isClassifierRefusal(assistantFailure);
		const errorMessage = `Advisor request failed: ${message}`;
		const failure: RouteFailure = refusal
			? { cause: "refusal", errorMessage }
			: { cause: usageLimit ? "usage" : "error", retryAfterMs, errorMessage };
		if (!refusal && !usageLimit && assistantFailure?.errorStatus === 429) failure.rateLimited = true;
		if (refusal && !AIError.isCyberPolicyRefusal(assistantFailure)) advisor.refusedRoutes.add(currentRoute);
		if (next.kind === "none") {
			// No other route can serve and none is cooling. A provider block is waited out, and any other failure is
			// retried on the same route by the runtime (sami's same-model retry), which a cooldown would hold back. A
			// refusal, which the runtime resends to the refusing route no more, ends the batch, and cools that route
			// as every walk that finds nothing does.
			if (refusal && !cyberPolicyRefusal) router.recordFailure(currentModel, failure);
			return waitOrDecline();
		}
		if (!cyberPolicyRefusal) router.recordFailure(currentModel, failure);
		if (next.kind === "model" || next.kind === "wait") {
			// The batch does not go back to a fallback it walked away from, even once its cooldown ends, so a batch whose
			// fallbacks keep failing ends; the requested model is held until the next walk (above).
			advisor.heldRoutes.add(currentRoute);
			advisor.routePassReason = errorMessage;
			return "switched";
		}
		return waitOrDecline();
	}

	/**
	 * Spend one credential switch from the advisor's one-pool-traversal budget
	 * (stored accounts minus the failing one), the bound the main agent puts on
	 * account-policy rotation. Returns false once spent: the auth layer's
	 * `switched` only says a sibling looks unblocked, not that the next request
	 * will use it.
	 */
	#spendCredentialSwitch(advisor: ActiveAdvisor, provider: string): boolean {
		const spent = advisor.credentialSwitches?.provider === provider ? advisor.credentialSwitches.count : 0;
		if (spent >= this.#host.modelRegistry.authStorage.credentials.list(provider).length - 1) return false;
		advisor.credentialSwitches = { provider, count: spent + 1 };
		return true;
	}

	/** Start the next failing batch with fresh provider-wait and credential-switch budgets. */
	#resetRecoveryBudgets(advisor: ActiveAdvisor): void {
		advisor.providerWaitRetries = 0;
		advisor.credentialSwitches = undefined;
		advisor.keepRateLimitRetriesFor = undefined;
		advisor.heldRoutes.clear();
		// A served or dropped batch ends its request; the next batch walks with nothing skipped.
		advisor.refusalWalk = new RefusalWalk();
	}

	/** Resume only on a newly unblocked or newly added candidate for the paused request. */
	#watchAdvisorQuotaRecovery(advisor: ActiveAdvisor, resume: () => void): () => void {
		const auth = this.#host.modelRegistry.authStorage;
		const { provider, id: modelId } = advisor.agent.requireModel();
		const sessionId = advisor.providerSessionId;
		let previous = new Map(
			auth.limits.credentialBlocks(provider, sessionId, modelId).map(block => [block.credentialId, block]),
		);
		let timer: NodeJS.Timeout | undefined;
		let queued = false;
		let stopped = false;
		const check = (): void => {
			queued = false;
			if (stopped) return;
			clearTimeout(timer);
			try {
				const current = auth.limits.credentialBlocks(provider, sessionId, modelId);
				const now = Date.now();
				let nextDeadline = Infinity;
				for (const block of current) {
					if (block.blockedUntilMs === undefined) {
						const prior = previous.get(block.credentialId);
						// A guessed backoff expiring is not evidence of restored quota,
						// even if an unrelated auth change happens to arrive afterward.
						if (
							prior === undefined ||
							(prior.blockedUntilMs !== undefined && (prior.providerTimed || prior.blockedUntilMs > now))
						) {
							this.#resetRecoveryBudgets(advisor);
							resume();
							return;
						}
					} else if (block.providerTimed) {
						nextDeadline = Math.min(nextDeadline, block.blockedUntilMs);
					}
				}
				previous = new Map(current.map(block => [block.credentialId, block]));
				if (Number.isFinite(nextDeadline)) {
					timer = setTimeout(check, Math.min(MAX_ADVISOR_QUOTA_TIMER_MS, Math.max(1, nextDeadline - now))).unref();
				}
			} catch (err) {
				logger.debug("advisor credential recovery check failed", { err: String(err) });
			}
		};
		const scheduleCheck = (): void => {
			// Pool notifications precede some local mutations' final bookkeeping.
			// Defer the read and coalesce changes to credentials and their blocks.
			if (queued || stopped) return;
			queued = true;
			queueMicrotask(check);
		};
		const unsubscribe = auth.credentials.onGeneration(scheduleCheck);
		scheduleCheck();
		return () => {
			stopped = true;
			unsubscribe();
			clearTimeout(timer);
		};
	}

	/**
	 * Wait out a transient provider block (usage limit or timed rate limit) and
	 * signal a retry, or decline. A declined usage limit latches
	 * {@link AdvisorRuntime}'s quota state; a declined rate limit falls to the
	 * runtime's generic 3-strike retry, so its spent budget is kept until the
	 * batch succeeds or is abandoned. See {@link planAdvisorUsageLimitWait} for
	 * the wait-vs-decline decision; the wait is abortable via `signal`
	 * (reset/dispose/session transition).
	 */
	async #waitOutAdvisorProviderBlock(
		advisor: ActiveAdvisor,
		retry: { enabled: boolean; baseDelayMs: number; maxDelayMs: number; maxRetries: number },
		latchesOnDecline: boolean,
		timing: {
			retryAtMs?: number;
			blockedUntilMs?: number;
			requestedBlockedUntilMs?: number;
			retryAfterMs?: number;
			reportResetAtMs?: number;
			priorBlockedUntilMs?: number;
			priorBlockedUntilTimed?: boolean;
		},
		signal: AbortSignal,
	): Promise<boolean> {
		const waitMs = planAdvisorUsageLimitWait({
			retryAtMs: timing.retryAtMs,
			blockedUntilMs: timing.blockedUntilMs,
			requestedBlockedUntilMs: timing.requestedBlockedUntilMs,
			retryAfterMs: timing.retryAfterMs,
			reportResetAtMs: timing.reportResetAtMs,
			priorBlockedUntilMs: timing.priorBlockedUntilMs,
			priorBlockedUntilTimed: timing.priorBlockedUntilTimed,
			retry,
			attempt: advisor.providerWaitRetries,
			nowMs: Date.now(),
		});
		if (waitMs === undefined) {
			// A wait past retry.maxDelayMs or an exhausted budget. A latching usage
			// limit resets the counter so a fresh episode after a reset starts over.
			// A rate limit keeps it spent: resetting would grant a new budget on the
			// runtime's next retry and the batch would never be dropped.
			if (latchesOnDecline) advisor.providerWaitRetries = 0;
			return false;
		}
		const attempt = advisor.providerWaitRetries + 1;
		logger.debug("advisor waiting out provider block", {
			advisor: advisor.name,
			waitMs,
			attempt,
		});
		await scheduler.wait(waitMs, { signal });
		// An aborted pause/reset did not reach a provider retry and must not
		// consume budget in the resumed/reset conversation.
		advisor.providerWaitRetries = attempt;
		return true;
	}

	/**
	 * Promotes the advisor's model to its larger-context target, and returns that target. A promotion is a
	 * choice of the advisor's model, as prewalk's is of the session's: it writes the requested model only,
	 * keeping the requested effort (a configured `model:...:high` keeps its suffix), and the next batch's
	 * route hook chooses the route that serves it ({@link #chooseAdvisorRoute}): the target, or a route of its
	 * chain while the target cools.
	 */
	async #promoteAdvisorContextModel(
		advisor: ActiveAdvisor,
		currentModel: Model,
		signal: AbortSignal,
	): Promise<Model | undefined> {
		if (!cfgContextPromotionEnabled.get(this.#host.settings)) return undefined;
		const contextWindow = currentModel.contextWindow ?? 0;
		if (contextWindow <= 0) return undefined;
		const targetModel = await this.#host.resolveContextPromotionTarget(currentModel, contextWindow, signal);
		if (!targetModel || !this.#canReplayAdvisorHistory(advisor, targetModel)) return undefined;
		signal.throwIfAborted();
		advisor.requested = { ...advisor.requested, model: targetModel };
		logger.debug("Advisor context promotion requested a larger model on overflow", {
			advisor: advisor.name,
			from: `${currentModel.provider}/${currentModel.id}`,
			to: `${targetModel.provider}/${targetModel.id}`,
		});
		return targetModel;
	}

	async #maintainAdvisorContext(
		advisor: ActiveAdvisor,
		incoming: AgentMessage,
		signal: AbortSignal,
	): Promise<boolean> {
		const agent = advisor.agent;
		// Prior reviews' `read`/`grep`/`glob` output is re-sent on every later
		// request; the deltas the advisor reviews and the notes it wrote (carried
		// in `advise` tool-call arguments) are never touched, and the latest review
		// is kept intact. Runs before the compaction gate because it is the
		// advisor's own context hygiene, not a compaction method; it has its own
		// `advisor.evictStaleResults` switch.
		//
		// On a prefix-bound thinking model the `prunedAt` marker also drops the
		// signed thinking of every assistant after the cut, the latest review
		// included. What is lost is reasoning its notes and the deltas already
		// cover.
		if (cfgAdvisorEvictStaleResults.get(this.#host.settings)) {
			const eviction = evictStaleToolResults(agent.state.messages, agent.tokenizer);
			if (eviction.evicted > 0) {
				logger.debug("advisor evicted stale tool results", {
					advisor: advisor.name,
					evicted: eviction.evicted,
					tokensSaved: eviction.tokensSaved,
				});
			}
		}
		const incomingTokens = agent.tokenizer.countMessage(incoming);
		return this.#compactAdvisorContext(advisor, incomingTokens, agent.state.messages.length, "pre_turn", signal);
	}

	/**
	 * Bound a review that is still running, at a continuing turn end. Compacts
	 * past the threshold and swaps the result into the loop's `live` history.
	 * Only earlier reviews are summarized; this one, from `reviewStart`, stays
	 * verbatim so a failed review still rolls back to its start.
	 * Returns the review's start in the rewritten history, whether compaction
	 * was attempted, and whether the review must stop because its context still
	 * fills the advisor's window: compaction is off, failed, or wants a
	 * re-prime, which only the next drain can do.
	 */
	async #maintainAdvisorContextMidRun(
		advisor: ActiveAdvisor,
		live: AgentMessage[],
		reviewStart: number,
		compact: boolean,
		signal: AbortSignal,
	): Promise<{ reviewStart: number; attempted: boolean; stop: boolean }> {
		const agent = advisor.agent;
		// The turn reaches `state.messages` through the loop's queued events; let
		// them land, and skip a turn whose history has not caught up so a late
		// append cannot duplicate a message into the compacted history.
		if (agent.state.messages.at(-1) !== live.at(-1)) await Bun.sleep(0);
		const stored = agent.state.messages;
		if (stored.length !== live.length || stored.at(-1) !== live.at(-1)) {
			return { reviewStart, attempted: false, stop: false };
		}
		let attempted = false;
		if (compact) {
			try {
				attempted = await this.#compactAdvisorContext(advisor, 0, reviewStart, "mid_turn", signal);
			} catch (error) {
				if (signal.aborted) return { reviewStart, attempted: false, stop: false };
				logger.warn("Advisor mid-review compaction failed", { advisor: advisor.name, error: String(error) });
				attempted = true;
			}
		}
		const compacted = agent.state.messages;
		if (compacted !== stored) {
			replaceLiveMessages(live, compacted);
			reviewStart = compacted.length - (stored.length - reviewStart);
			attempted = true;
		}
		const contextWindow = agent.requireModel().contextWindow ?? 0;
		const stop = contextWindow > 0 && this.#estimateAdvisorContextTokens(advisor) >= contextWindow;
		return { reviewStart, attempted, stop };
	}

	/**
	 * Promote or compact the advisor's context once it passes the compaction
	 * threshold, summarizing only messages before `keepFrom`; the rest stay
	 * verbatim after the retained tail. Returns true when the caller should
	 * re-prime instead.
	 */
	async #compactAdvisorContext(
		advisor: ActiveAdvisor,
		incomingTokens: number,
		keepFrom: number,
		phase: CodexCompactionContext["phase"],
		signal: AbortSignal,
	): Promise<boolean> {
		const agent = advisor.agent;
		if (phase === "pre_turn") advisor.batchTokens = incomingTokens;
		const fits = this.#advisorContextFit(advisor, incomingTokens);
		const heldModel = agent.requireModel();
		const routeNow = phase === "mid_turn" ? heldModel : this.#advisorRouteNow(advisor, fits);
		let advisorModel =
			formatModelStringWithRouting(routeNow) === formatModelStringWithRouting(heldModel)
				? heldModel
				: routeNow;
		if (!this.#canReplayAdvisorHistory(advisor, advisorModel)) return true;
		if (fits(advisorModel)) return false;
		const compactionMethod = this.#advisorCompactionMethod();
		if (!compactionMethod) return true;
		if (
			phase === "pre_turn" &&
			cfgCompaction.get(this.#host.settings).enabled &&
			(await this.#promoteAdvisorContextModel(advisor, advisorModel, signal))
		) {
			advisorModel = this.#advisorRouteNow(advisor, fits);
			if (!this.#canReplayAdvisorHistory(advisor, advisorModel)) return true;
			if (fits(advisorModel)) return false;
		}
		const compactionSettings = resolveMethodSettings(
			resolveModelCompactionSettings(this.#host.settings, advisorModel),
			compactionMethod,
		);
		const messages = agent.state.messages;
		const previousSummary = messages.findLast(
			(message): message is AdvisorCompactionSummaryMessage => message.role === "compactionSummary",
		);
		const kept = messages.slice(keepFrom);
		const hasNativeHistory = previousSummary?.providerPayload?.type === "openaiResponsesHistory";

		// 2. Run compaction on advisor messages
		const pathEntries: SessionEntry[] = messages.slice(0, keepFrom).map((message, i) => {
			const id = `msg-${i}`;
			const parentId = i > 0 ? `msg-${i - 1}` : null;
			const timestamp = String(message.timestamp || Date.now());

			if (message.role === "compactionSummary") {
				const advisorSummary = message as AdvisorCompactionSummaryMessage;
				return {
					type: "compaction",
					id,
					parentId,
					// ISO like every CompactionEntry: the next round reads this
					// back as previousSummaryTimestamp (the reused rewrite marker),
					// and a millis string does not survive `new Date()` (NaN marker).
					timestamp: new Date(message.historyRewriteAt ?? (message.timestamp || Date.now())).toISOString(),
					summary: message.summary,
					shortSummary: message.shortSummary,
					firstKeptEntryId: advisorSummary.firstKeptEntryId || `msg-${i + 1}`,
					tokensBefore: message.tokensBefore,
					preserveData: advisorSummary.preserveData,
				} satisfies CompactionEntry;
			}

			return {
				type: "message",
				id,
				parentId,
				timestamp,
				message,
			} satisfies SessionMessageEntry;
		});

		const availableModels = this.#host.modelRegistry.getAvailable();
		let candidates = this.#host.resolveCompactionModelCandidates(advisorModel, availableModels);
		if (hasNativeHistory) {
			candidates = candidates.filter(
				candidate =>
					this.#canReplayAdvisorHistory(advisor, candidate) &&
					shouldUseProviderNativeCompaction(candidate, compactionSettings),
			);
		}
		if (candidates.length === 0) {
			if (hasNativeHistory) {
				throw new NativeCompactionError(new Error("No compaction model can preserve advisor native history"));
			}
			// No compaction candidates, fallback to re-prime
			return true;
		}
		const advisorProviderSessionId = this.#advisorProviderSessionId(advisor.slug);
		// Advisors no longer retain the pre-compaction originals. Prepare opaque
		// history only for an eligible native writer, independently of whether the
		// advisor reader itself can create a new compaction. Without such a writer,
		// the empty-candidate failure above preserves the existing history.
		const preparation = prepareCompaction(
			pathEntries,
			compactionSettings,
			hasNativeHistory ? candidates[0] : advisorModel,
			agent.tokenizer,
		);
		if (!preparation) {
			if (hasNativeHistory) {
				throw new NativeCompactionError(new Error("Cannot prepare advisor native history for compaction"));
			}
			// Cannot prepare compaction, fallback to re-prime
			return true;
		}

		const advisorCompactionThinkingLevel: ThinkingLevel | undefined = agent.state.disableReasoning
			? ThinkingLevel.Off
			: agent.state.thinkingLevel;

		// Advisor maintenance uses LLM/native compaction rather than snapcompact's
		// image renderer, but native creation still requires the remote method.

		let compactResult: CompactionResult | undefined;
		let lastError: unknown;
		let nativeCompactionFailure: { error: NativeCompactionError; provider: string } | undefined;
		// Instrument the advisor's overflow-compaction one-shot like the primary
		// compaction path so the advisor model's maintenance call also emits spans.
		const telemetry = resolveTelemetry(agent.telemetry, advisorProviderSessionId);
		// Billed to the primary session; the summary stays in the advisor's own history.
		const journal = journalCompletion(this.#host.sessionManager, {
			purpose: "compaction:advisor",
			usageOnly: true,
		});

		const codexCompaction = this.#host.createCodexCompactionContext({
			trigger: "auto",
			reason: "context_limit",
			phase,
		});
		// After OpenAI refuses the advisor history with `cyber_policy`, this compaction's walk skips its other OpenAI
		// and unknown-family candidates (`refusal-walk.ts`).
		const walk = new RefusalWalk();
		for (const candidate of walk.candidates(candidates, model => model)) {
			const apiKey = await this.#host.modelRegistry.getApiKey(candidate, advisorProviderSessionId, { signal });
			if (!apiKey) continue;
			if (
				nativeCompactionFailure &&
				(candidate.provider !== nativeCompactionFailure.provider ||
					!shouldUseProviderNativeCompaction(candidate, compactionSettings))
			) {
				throw nativeCompactionFailure.error;
			}
			// A foreign native target can summarize readable history, but its opaque
			// output cannot replace history consumed by this advisor's active model.
			const candidatePreparation =
				candidate.provider === advisorModel.provider && isOpenAiRemoteCompactionApi(advisorModel.api)
					? preparation
					: { ...preparation, settings: { ...compactionSettings, remoteEnabled: false } };

			// The advisor overflow-compaction one-shot bypasses the advisor `Agent`,
			// so its installed metadata resolver never runs. Emit the same
			// `metadata.user_id` identity here (resolved per candidate provider,
			// after the session-sticky credential is selected) so summarization
			// requests carry the advisor session id like every other advisor call
			// (issue #6625).
			const advisorMetadata = advisorProviderSessionId
				? buildSessionMetadata(advisorProviderSessionId, candidate.provider, this.#host.modelRegistry.authStorage)
				: undefined;
			try {
				compactResult = await compact(
					candidatePreparation,
					candidate,
					this.#host.modelRegistry.resolver(candidate, advisorProviderSessionId),
					undefined,
					signal,
					{
						thinkingLevel: advisorCompactionThinkingLevel,
						convertToLlm: messages => this.#host.convertToLlmForSideRequest(messages, candidate),
						materializeRequestImages: values => this.#host.sessionManager.resolveRequestImages(values),
						isUserAuthored: isUserAuthoredMessage,
						telemetry,
						tools: agent.state.tools,
						// The advisor's own live prompt, so a provider-native compaction
						// re-issues the advisor's request shape and reads its cached prefix.
						remoteSystemPrompt: agent.state.systemPrompt,
						sessionId: advisorProviderSessionId,
						promptCacheKey: advisorProviderSessionId,
						metadata: advisorMetadata,
						providerSessionState: this.#host.providerSessionState,
						preferWebsockets: this.#host.preferWebsockets(candidate),
						textVerbosity: cfgTextVerbosity.get(this.#host.settings),
						codexAccessPrograms: cfgProvidersOpenaiCodexDaybreak.get(this.#host.settings),
						codexCompaction,
						// The default transport, wrapped so every provider attempt is journaled.
						completeImpl: async (requestModel, requestContext, requestOptions) => {
							const message = await completeSimple(requestModel, requestContext, requestOptions);
							journal?.(message);
							return message;
						},
						onRemoteUsage: journal,
						// The advisor's loop holds its own turns at `/pause`, but this
						// one-shot bypasses it: hold every request the pass sends.
						beforeDispatch: agentPauseGate.dispatchHold(signal),
					},
				);
				break;
			} catch (error) {
				if (signal.aborted) throw error;
				walk.note(candidate, error);
				const id = AIError.classify(error, candidate.api);
				if (error instanceof NativeCompactionError && !AIError.is(id, AIError.Flag.AuthFailed)) {
					nativeCompactionFailure ??= { error, provider: candidate.provider };
					lastError = nativeCompactionFailure.error;
					continue;
				}
				lastError = error;
			}
		}

		if (!compactResult && nativeCompactionFailure) throw nativeCompactionFailure.error;

		if (!compactResult) {
			if (hasNativeHistory) {
				throw new NativeCompactionError(
					lastError ?? new Error("No compaction model can preserve advisor native history"),
				);
			}
			logger.warn("Advisor compaction failed, falling back to re-prime", { error: String(lastError) });
			return true;
		}

		const summary = compactResult.summary;
		const shortSummary = compactResult.shortSummary;
		const firstKeptEntryId = compactResult.firstKeptEntryId;
		const tokensBefore = compactResult.tokensBefore;
		const providerPayload = getOpenAiRemoteCompactionPayload(compactResult);
		if (hasNativeHistory && !providerPayload) {
			throw new NativeCompactionError(new Error("Compaction result did not preserve advisor native history"));
		}
		if (!canReplayRemoteCompaction(compactResult.preserveData, advisorModel)) {
			throw new NativeCompactionError(new Error("Compaction result cannot be replayed by the advisor model"));
		}
		// Native replacement history already contains the retained tail. Replaying
		// that tail again as raw messages duplicates turns and tool-call IDs. A
		// prefix-only compaction (`providerReplayThroughEntryId`: the tail could not
		// fit the window) stops before the tail, so the tail replays as raw messages.
		const recentMessages =
			providerPayload && compactResult.providerReplayThroughEntryId === undefined ? [] : preparation.recentMessages;

		// The retained messages still carry provider usage from before this
		// compaction. Record their exact array boundary on the in-memory summary so
		// only assistants appended afterward can become the next usage anchor.
		const advisorUsageAnchorStartIndex = recentMessages.length + kept.length + 1;
		const anthropicPayload = getAnthropicCompactionPayload(compactResult.preserveData);
		// A native summary replays its block on later requests, so its rewrite
		// marker must precede the retained tail: the commit time would make
		// `historyRewriteAt` newer than the tail and strip its bound thinking
		// on the very next request. Reuse the previous compaction's marker when
		// one exists, else sit just before the retained tail. Local summaries
		// use the commit time, which the summary always keeps as its timestamp.
		const firstRetained = preparation.recentMessages[0] ?? kept[0];
		const historyRewriteAt =
			anthropicPayload === undefined
				? undefined
				: preparation.previousSummaryTimestamp !== undefined
					? new Date(preparation.previousSummaryTimestamp).getTime()
					: firstRetained
						? firstRetained.timestamp - 1
						: undefined;
		const summaryMessage = {
			...createCompactionSummaryMessage(summary, tokensBefore, new Date().toISOString(), {
				shortSummary,
				historyRewriteAt,
				// Carry provider-native replay state on the in-memory summary so
				// later advisor requests replay it instead of ordinary summary text.
				providerPayload: anthropicPayload ?? providerPayload,
			}),
			firstKeptEntryId,
			advisorUsageAnchorStartIndex,
			preserveData: compactResult.preserveData,
		} satisfies AdvisorCompactionSummaryMessage;

		agent.replaceMessages([summaryMessage, ...recentMessages, ...kept]);
		this.#releaseRefusalPin(advisor);
		return false;
	}
	/**
	 * Prevent advisor notes from starting hidden primary turns while a headless
	 * caller prints and drains the final primary response, and send each
	 * advisor's cadence-held updates so the drain reviews a final yield the
	 * review cadence skipped.
	 */
	prepareForHeadlessAdvisorDrain(): void {
		this.#preserveAdvisorAdvice = true;
		for (const advisor of this.#advisors) advisor.runtime.flushHeld();
	}

	/** Preserve advisor output for a terminal yield whose loop is unwinding. */
	prepareForTerminalYieldAdvisorDrain(): void {
		this.#preserveAdvisorAdvice = true;
		this.#preserveTerminalYieldAdvice = true;
	}

	/** Clear terminal-unwind delivery when a new primary run starts. */
	onPrimaryAgentStart(): void {
		this.#terminalUnwindActive = false;
	}

	/** Restore normal advisor routing when the primary starts or continues work. */
	onPrimaryTurnStart(): void {
		this.#terminalUnwindActive = false;
		if (!this.#preserveTerminalYieldAdvice) return;
		this.#preserveTerminalYieldAdvice = false;
		this.#preserveAdvisorAdvice = false;
	}

	async #waitForPendingAdvisorCardEvents(timeoutMs: number): Promise<boolean> {
		const deadline = Date.now() + Math.max(0, timeoutMs);
		while (this.#pendingAdvisorCardEvents.size > 0) {
			const remainingMs = deadline - Date.now();
			if (remainingMs <= 0) return false;
			const settled = Promise.allSettled(this.#pendingAdvisorCardEvents).then(() => true as const);
			const { promise: timedOut, resolve } = Promise.withResolvers<false>();
			const timer = setTimeout(() => resolve(false), remainingMs);
			try {
				if (!(await Promise.race([settled, timedOut]))) return false;
			} finally {
				clearTimeout(timer);
			}
		}
		return true;
	}

	/**
	 * Wait for active advisor reviews and their emitted card events before a
	 * headless caller disposes the session. Returns `false` and logs work disposal
	 * will abandon when the shared deadline expires or an advisor stops for good
	 * (halt, quota pause). A failing advisor releases the drain at once unless
	 * `waitThroughRecovery` is set: then its retry and fallback-chain recovery is
	 * waited through instead of being abandoned mid-switch. With
	 * `strictWithoutDeadline`, an advisor whose catch-up policy is `strict` is
	 * waited on without the deadline, as at every primary boundary, and its card
	 * events then get a full `timeoutMs` of their own. Callers bound by a hard
	 * teardown deadline (subagent cleanup) leave it unset.
	 */
	async waitForAdvisorCatchup(timeoutMs: number, options?: AdvisorCatchupOptions): Promise<boolean> {
		let deadline = Date.now() + timeoutMs;
		const globalSyncBacklog = cfgAdvisorSyncBacklog.get(this.#host.settings);
		const strict = this.#advisors.map(
			advisor => options?.strictWithoutDeadline === true && (advisor.syncBacklog ?? globalSyncBacklog) === "strict",
		);
		const results = await Promise.all(
			this.#advisors.map((advisor, index) =>
				advisor.runtime.waitForCatchup(strict[index] ? undefined : timeoutMs, 1, undefined, options),
			),
		);
		if (strict.includes(true)) deadline = Math.max(deadline, Date.now() + timeoutMs);
		const cardEventsCaughtUp = await this.#waitForPendingAdvisorCardEvents(Math.max(0, deadline - Date.now()));
		const abandoned = this.#advisors.filter(
			(advisor, index) => results[index] === false && advisor.runtime.backlog > 0,
		);
		if (abandoned.length > 0 || !cardEventsCaughtUp) {
			logger.warn("advisor shutdown drain incomplete; disposal will abandon reviews or cards", {
				timeoutMs,
				advisors: abandoned.map(advisor => ({ name: advisor.name, backlog: advisor.runtime.backlog })),
				pendingAdvisorCards: this.#pendingAdvisorCardEvents.size,
			});
			return false;
		}
		return true;
	}
	/**
	 * Enable or disable the advisor for this session. The setting is overridden for the session,
	 * and the runtime is started or stopped to match.
	 *
	 * @returns true when the advisor is actively running after the call.
	 */
	setAdvisorEnabled(enabled: boolean): boolean {
		this.#advisorEnabled = enabled;
		if (enabled) {
			if (this.#advisors.length > 0 && !this.#advisorRuntimeMatchesCurrentConfig()) {
				return this.#rebuildAdvisorRuntime();
			}
			return this.#buildAdvisorRuntime(true);
		}
		this.#stopAdvisorRuntime();
		return false;
	}

	/**
	 * Toggle the advisor setting and start/stop the runtime accordingly.
	 *
	 * @returns true when the advisor is actively running after the call.
	 */
	toggleAdvisorEnabled(): boolean {
		return this.setAdvisorEnabled(!this.#advisorEnabled);
	}

	/**
	 * WATCHDOG.yml problems found during startup discovery (dropped entries,
	 * unparseable files). Pulled by the interactive mode AFTER the UI subscribes
	 * to session events — a constructor-time `emitNotice` would fire before any
	 * listener exists and be lost.
	 */
	get configWarnings(): readonly string[] {
		return this.#advisorConfigWarnings;
	}

	/** Discover the current WATCHDOG.yml roster before applying it to the session. */
	async reloadConfigs(): Promise<{ count: number; warnings: string[] }> {
		const cwd = this.#host.sessionManager.getCwd();
		const { advisors, sharedInstructions, sharedMaxNotesPerUpdate, warnings } = await discoverAdvisorConfigs(
			cwd,
			this.#advisorConfigDir,
		);
		const count = this.applyAdvisorConfigs(advisors, sharedInstructions, sharedMaxNotesPerUpdate);
		return { count, warnings };
	}

	/**
	 * Replace the live advisor roster from an edited `WATCHDOG.yml` (the `/advisor
	 * configure` save path). Swaps the configs + shared baseline, then rebuilds the
	 * runtimes in place so the change applies without a restart. When the advisor is
	 * disabled the new configs are simply stored for the next enable.
	 *
	 * @returns the number of advisors active after the rebuild.
	 */
	applyAdvisorConfigs(
		advisors: AdvisorConfig[],
		sharedInstructions: string | undefined,
		sharedMaxNotesPerUpdate?: number,
	): number {
		this.#advisorConfigs = advisors;
		this.#advisorSharedInstructions = sharedInstructions;
		this.#advisorSharedMaxNotesPerUpdate = sharedMaxNotesPerUpdate;
		this.#rebuildAdvisorRuntime();
		return this.#advisors.length;
	}

	/**
	 * Swap the project context prompt handed to advisor sessions after context
	 * files change (`/reload keep` edit/disable). Rebuilds live runtimes in
	 * place so the next advisor turn evaluates against the current instructions;
	 * a no-op when the rendered prompt is unchanged.
	 */
	setContextPrompt(contextPrompt: string | undefined): void {
		if (contextPrompt === this.#advisorContextPrompt) return;
		this.#advisorContextPrompt = contextPrompt;
		if (!this.#advisorEnabled || this.#advisors.length === 0) return;
		this.#rebuildAdvisorRuntime();
	}

	/**
	 * Store the memory backend's developer instructions for advisor system
	 * prompts. Unlike {@link setContextPrompt} this never rebuilds live
	 * runtimes: hindsight/mnemopi refresh their instructions on every turn
	 * (per-turn recall snippets), and tearing the advisor down each time would
	 * drop its prompt cache. Live advisors pick the new
	 * value up at the next natural runtime build (compaction, reset, toggle).
	 */
	setMemoryPrompt(memoryPrompt: string | undefined): void {
		this.#advisorMemoryPrompt = memoryPrompt;
	}

	/**
	 * Whether the advisor setting is enabled for this session.
	 */
	isAdvisorEnabled(): boolean {
		return this.#advisorEnabled;
	}

	/**
	 * Whether a live advisor agent is attached to this session. True only when
	 * `advisor.enabled` is set for this session (subagents opt in per agent via
	 * frontmatter `advisor` / `task.agentAdvisor`) AND a model resolved for the
	 * `advisor` role — i.e. the actual runtime exists, not merely the setting.
	 * Drives the status-line badge and `/dump advisor`.
	 */
	isAdvisorActive(): boolean {
		return this.#advisors.length > 0;
	}

	/**
	 * The names of the tools available to advisors this session (the pool a
	 * `/advisor configure` editor lists). The advisor is a full agent, so this is the
	 * full built tool set; a tool whose optional factory returns null (e.g. lsp with
	 * no servers) is absent.
	 */
	getAdvisorAvailableToolNames(): string[] {
		return [...(this.#advisorTools?.names() ?? [])];
	}

	/**
	 * The live advisor `Agent`, or `undefined` when no advisor runtime is
	 * attached. Surfaced for diagnostics (`/dump advisor` already serializes
	 * its transcript via {@link formatAdvisorHistoryAsText}) and so callers can
	 * verify the advisor inherits the session's provider-shaping options
	 * (`streamFn`, `promptCacheKey`, `providerSessionState`, ...).
	 */
	getAdvisorAgent(): Agent | undefined {
		return this.#advisors[0]?.agent;
	}

	/**
	 * Lightweight advisor status for the status line and pause screen: the
	 * configured flag and each advisor's status, yield and pause state, and review backlog.
	 * Avoids re-tokenizing the advisor transcript on every render frame.
	 */
	getAdvisorStatusOverview(): { configured: boolean; advisors: AdvisorStatusOverviewEntry[] } {
		// Override stale map entries with live runtime status: failureNotified/quotaExhausted
		// clear on reset() but #advisorStatuses lags until the next build.
		const liveStatusBySlug = new Map<
			string,
			{
				status: AdvisorRuntimeStatus;
				model: Pick<Model, "provider" | "id">;
				yielded: boolean;
				canReview: boolean;
				backlog: number;
				isPaused: boolean;
			}
		>();
		for (const a of this.#advisors) {
			liveStatusBySlug.set(a.slug, {
				model: { provider: a.model.provider, id: a.model.id },
				status: a.runtime.quotaExhausted ? "quota_exhausted" : a.runtime.failureNotified ? "error" : "running",
				backlog: a.runtime.backlog,
				yielded: a.runtime.yielded,
				canReview: !a.runtime.quotaExhausted && !a.runtime.halted && !a.runtime.disposed,
				isPaused: a.agent.isPaused,
			});
		}
		const advisors = [...this.#advisorStatuses.entries()].map(([slug, { name, status }]) => {
			const live = liveStatusBySlug.get(slug);
			return {
				name,
				status: live?.status ?? status,
				model: live?.model,
				backlog: live?.backlog ?? 0,
				isPaused: live?.isPaused ?? false,
				// The eye only closes after the primary itself has yielded: while it
				// is streaming, an advisor that can still accept review work may
				// receive (and comment on) new deltas even when its backlog is
				// empty. Advisors that cannot accept work — no live runtime
				// (paused/no-model) or a quota-exhausted/halted runtime — stay
				// yielded regardless of the primary's stream state.
				yielded: live?.canReview && this.#host.agent.state.isStreaming ? false : (live?.yielded ?? true),
			};
		});
		return { configured: this.#advisorEnabled, advisors };
	}

	/** Return cumulative advisor cost recorded for the current session. */
	getAdvisorCost(): number {
		let cost = 0;
		for (const advisorCost of this.#advisorCosts.values()) cost += advisorCost;
		return cost;
	}
	/**
	 * Whether advisor spend should be attributed to a subscription plan.
	 * With live advisors it reflects their current models; once the runtime is
	 * gone it consults the attribution recorded as spend accrued, so the status
	 * line never rescans the model catalog per render (#10131).
	 */
	isUsingSubscription(): boolean {
		if (this.#advisors.length > 0) {
			return this.#advisors.some(a => this.#host.modelRegistry.isUsingSubscription(a.model));
		}
		return this.#advisorSubscriptionSlugs.size > 0;
	}
	/**
	 * Return structured advisor stats for the status command and TUI panel.
	 */
	getAdvisorStats(): AdvisorStats {
		const configured = this.#advisorEnabled;
		const liveAdvisors = this.#advisors.map(a => this.#computeAdvisorStat(a));
		// Build the complete roster from #advisorStatuses, which already has the
		// correct de-duped slugs as keys. Live advisors (from #advisors) carry full
		// token/cost data; disabled/no-model/quota-exhausted advisors appear as
		// skeleton entries with just name + status so the status line renders a dot.
		const liveStatBySlug = new Map(this.#advisors.map((a, i) => [a.slug, liveAdvisors[i]]));
		const roster: PerAdvisorStat[] = [];
		for (const [slug, entry] of this.#advisorStatuses) {
			const live = liveStatBySlug.get(slug);
			if (live) {
				roster.push(live);
			} else {
				roster.push({
					name: entry.name,
					status: entry.status,
					unavailableModel: entry.unavailableModel,
					contextWindow: 0,
					contextTokens: 0,
					tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					cost: this.#advisorCosts.get(slug) ?? 0,
					messages: { user: 0, assistant: 0, total: 0 },
				});
			}
		}
		const active = liveAdvisors.length > 0;
		const cost = this.getAdvisorCost();
		if (liveAdvisors.length === 0) {
			return {
				configured,
				active,
				contextWindow: 0,
				contextTokens: 0,
				tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				cost,
				messages: { user: 0, assistant: 0, total: 0 },
				advisors: roster,
			};
		}
		const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
		const messages = { user: 0, assistant: 0, total: 0 };
		let contextTokens = 0;
		for (const a of liveAdvisors) {
			tokens.input += a.tokens.input;
			tokens.output += a.tokens.output;
			tokens.reasoning += a.tokens.reasoning;
			tokens.cacheRead += a.tokens.cacheRead;
			tokens.cacheWrite += a.tokens.cacheWrite;
			tokens.total += a.tokens.total;
			messages.user += a.messages.user;
			messages.assistant += a.messages.assistant;
			messages.total += a.messages.total;
			contextTokens += a.contextTokens;
		}
		// Single-advisor displays read the top-level model/window directly; surface the
		// first advisor's so the legacy status line stays byte-identical.
		return {
			configured,
			active,
			model: liveAdvisors[0].model,
			contextWindow: liveAdvisors[0].contextWindow,
			contextTokens,
			tokens,
			cost,
			messages,
			advisors: roster,
		};
	}

	/** Compute one advisor's stats slice (tokens, cost, context, message counts). */
	#computeAdvisorStat(advisor: ActiveAdvisor): PerAdvisorStat {
		const model = advisor.agent.requireModel();
		const messages = advisor.agent.state.messages;
		const contextTokens = this.#estimateAdvisorContextTokens(advisor);
		let input = 0;
		let output = 0;
		let reasoning = 0;
		let cacheRead = 0;
		let cacheWrite = 0;
		let totalTokens = 0;
		let user = 0;
		let assistant = 0;
		for (const message of messages) {
			if (message.role === "user") user++;
			if (message.role === "assistant") {
				assistant++;
				const assistantMsg = message as AssistantMessage;
				input += assistantMsg.usage.input;
				output += assistantMsg.usage.output;
				reasoning += assistantMsg.usage.reasoningTokens ?? 0;
				cacheRead += assistantMsg.usage.cacheRead;
				cacheWrite += assistantMsg.usage.cacheWrite;
				totalTokens += assistantMsg.usage.totalTokens;
			}
		}
		return {
			name: advisor.name,
			status: advisor.runtime.quotaExhausted
				? "quota_exhausted"
				: advisor.runtime.failureNotified
					? "error"
					: "running",
			model,
			contextWindow: model.contextWindow ?? 0,
			contextTokens,
			tokens: { input, output, reasoning, cacheRead, cacheWrite, total: totalTokens },
			cost: this.#advisorCosts.get(advisor.slug) ?? 0,
			messages: { user, assistant, total: messages.length },
			sessionId: advisor.agent.sessionId,
		};
	}

	/**
	 * Format a concise advisor status line for ACP/text output.
	 */
	formatAdvisorStatus(): string {
		const stats = this.getAdvisorStats();
		const missingRole = "no model is assigned to the 'advisor' role";
		if (!stats.active && stats.advisors.length === 0) {
			return stats.configured ? `Advisor setting is enabled, but ${missingRole}.` : "Advisor is disabled.";
		}
		if (stats.advisors.length <= 1) {
			const s = stats.advisors[0];
			if (s && s.status === "no_model") {
				if (!stats.configured) return "Advisor is disabled.";
				return s.unavailableModel === undefined
					? `Advisor setting is enabled, but ${missingRole}.`
					: `Advisor "${s.name}": configured model "${s.unavailableModel}" is unavailable.`;
			}
			const contextLine =
				s.contextWindow > 0
					? `Context: ${s.contextTokens.toLocaleString()} / ${s.contextWindow.toLocaleString()} tokens (${Math.round((s.contextTokens / s.contextWindow) * 100)}%)`
					: `Context: ${s.contextTokens.toLocaleString()} tokens`;
			const spendParts = [`${s.tokens.input.toLocaleString()} input`, `${s.tokens.output.toLocaleString()} output`];
			if (s.tokens.cacheRead > 0) spendParts.push(`${s.tokens.cacheRead.toLocaleString()} cache read`);
			if (s.tokens.cacheWrite > 0) spendParts.push(`${s.tokens.cacheWrite.toLocaleString()} cache write`);
			const spendLine = `Spend: ${spendParts.join(", ")}, $${stats.cost.toFixed(4)}`;
			if (!s.model || s.status !== "running") return `Advisor "${s.name}" is ${s.status.replace("_", " ")}.`;
			return `Advisor is enabled (${s.model.provider}/${s.model.id}). ${contextLine}. ${spendLine}.`;
		}
		const lines = [`Advisors enabled (${stats.advisors.length}):`];
		for (const s of stats.advisors) {
			if (s.status === "no_model") {
				const reason =
					s.unavailableModel === undefined
						? missingRole
						: `configured model "${s.unavailableModel}" is unavailable`;
				lines.push(`  • ${s.name} [no_model] — ${reason}`);
				continue;
			}
			const ctx =
				s.contextWindow > 0
					? `${s.contextTokens.toLocaleString()} / ${s.contextWindow.toLocaleString()} (${Math.round((s.contextTokens / s.contextWindow) * 100)}%)`
					: `${s.contextTokens.toLocaleString()}`;
			lines.push(
				`  • ${s.name}${s.model && s.status === "running" ? ` (${s.model.provider}/${s.model.id})` : ` [${s.status}]`} — context ${ctx} tokens, $${s.cost.toFixed(4)}`,
			);
		}
		lines.push(
			`Totals: ${stats.tokens.input.toLocaleString()} input, ${stats.tokens.output.toLocaleString()} output, $${stats.cost.toFixed(4)}.`,
		);
		return lines.join("\n");
	}

	/**
	 * Estimate the advisor's current context tokens. A successful provider usage
	 * after the latest advisor compaction is ground truth for the prompt plus its
	 * generated output; only messages after that anchor are estimated. Usage from
	 * retained pre-compaction messages is stale and must not immediately retrigger
	 * maintenance on the newly compacted context.
	 * Usage reported before the newest tool-result eviction is stale the same way.
	 */
	#estimateAdvisorContextTokens(advisor: ActiveAdvisor): number {
		const messages = advisor.agent.state.messages;
		return estimateTranscriptTokens(messages, advisor.agent.tokenizer, {
			anchorFromIndex: advisorAnchorSearchStart(messages),
			// Evicted tool results were rewritten in place; usage reported before
			// the newest eviction still counts the removed bytes.
			skipPrunedAnchors: true,
			excludeEncryptedReasoning: true,
		});
	}

	/**
	 * Format the advisor agent's own transcript (its system prompt, config,
	 * tools, and the markdown deltas it received plus its thinking/advise/read
	 * calls) as plain text — the advisor-side equivalent of
	 * {@link formatSessionAsText}. Returns null when no advisor is active.
	 */
	formatAdvisorHistoryAsText(options?: { compact?: boolean }): string | null {
		if (this.#advisors.length === 0) return null;
		const dump = (a: ActiveAdvisor): string =>
			options?.compact
				? formatSessionHistoryMarkdown(a.agent.state.messages, { audience: "human" })
				: formatSessionDumpText({
						messages: a.agent.state.messages,
						systemPrompt: a.agent.state.systemPrompt,
						model: a.agent.requireModel(),
						thinkingLevel: a.agent.state.thinkingLevel,
						tools: a.agent.state.tools,
					});
		if (this.#advisors.length === 1) return dump(this.#advisors[0]);
		return this.#advisors
			.map(
				a =>
					`### Advisor: ${a.name} (${a.agent.requireModel().provider}/${a.agent.requireModel().id})\n\n${dump(a)}`,
			)
			.join("\n\n");
	}
}
