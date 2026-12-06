/**
 * AgentSession - Core abstraction for agent lifecycle and session management.
 *
 * This class is shared between all run modes (interactive, print, rpc).
 * It encapsulates:
 * - Agent state access
 * - Event subscription with automatic session persistence
 * - Model and thinking level management
 * - Compaction (manual and auto)
 * - Bash execution
 * - Session switching and branching
 *
 * Modes use this class and add their own I/O layer on top.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { isPromise } from "node:util/types";

import {
	type AfterToolCallContext,
	type AfterToolCallResult,
	type Agent,
	AgentBusyError,
	type AgentContext,
	type AgentContinueOptions,
	type AgentEvent,
	type AgentMessage,
	type AgentRouteChoice,
	type AgentRouteRequest,
	type AgentRouteStop,
	type AgentState,
	type AgentTool,
	type AgentToolCall,
	type AgentToolContext,
	type AgentToolResult,
	type AgentTurnEndContext,
	agentPauseGate,
	AppendOnlyContextManager,
	type AsideMessage,
	type BeforeToolCallContext,
	type BeforeToolCallResult,
	currentToolExecution,
	type InputMessageReplacements,
	onToolExecutionEnd,
	type PreparedInputContext,
	type PreparedInputThinking,
	type QueuedMessagePreparation,
	type QueuedMessageQueue,
	resolveTelemetry,
	type StreamFn,
	TERMINAL_TOOL_RESULT_ABORT_REASON,
	ThinkingLevel,
	type ToolChoiceDirective,
	type ToolExecution,
	unpairedToolCallTail,
} from "@oh-my-pi/pi-agent-core";
import {
	type CompactionPreparation,
	type CompactionResult,
	calculatePromptTokens,
	collectEntriesForBranchSummary,
	generateBranchSummary,
	type ShakeConfig,
} from "@oh-my-pi/pi-agent-core/compaction";
import type {
	AnthropicFallbackCreditHandle,
	AssistantMessage,
	CodexCompactionContext,
	Context,
	ImageContent,
	Judge,
	Message,
	MessageAttribution,
	Model,
	OAuthAccountIdentity,
	ProviderResponseMetadata,
	ProviderSessionState,
	ResetCreditAccountStatus,
	ResetCreditRedeemOutcome,
	ResetCreditTarget,
	ServiceTier,
	ServiceTierByFamily,
	ServiceTierFamily,
	SimpleStreamOptions,
	TextContent,
	ToolCall,
	ToolChoice,
	ToolResultMessage,
	UsageReport,
	UserMessage,
} from "@oh-my-pi/pi-ai";
import { type Effort, runInModelCallScope, serviceTierFamily, streamSimple } from "@oh-my-pi/pi-ai";
import { AuthBrokerRemovalNotRecordedError } from "@oh-my-pi/pi-ai/auth-broker/remote-store";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { resetOpenAICodexHistoryAfterCompaction } from "@oh-my-pi/pi-ai/providers/openai-codex-state";
import type { OpenAIResponsesPrefixStore } from "@oh-my-pi/pi-ai/providers/openai-responses-prefix";
import { filterAppendOnlyMessages, isAppendOnlyModel } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { onProviderFallback } from "@oh-my-pi/pi-ai/providers/provider-fallbacks";
import {
	isAnthropicMessagesModel,
	isEmptyErrorTurn,
	withCredentialRedaction,
} from "@oh-my-pi/pi-ai/providers/transform-messages";
import { wireModel } from "@oh-my-pi/pi-ai/providers/wire-model";
import { markPerCallContextMessage } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { supportsOutputTokenLimit } from "@oh-my-pi/pi-catalog/compat/output-limits";
import { requiresNativeTools, requiresToolFreeHistoryForToolOptOut } from "@oh-my-pi/pi-catalog/compat/tools";
import { modelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import type { CatalogPolicyInputs } from "@oh-my-pi/pi-catalog/types";
import { type EditStore, type PowerAssertionOptions } from "@oh-my-pi/pi-natives";
import {
	$env,
	escapeXmlText,
	formatDuration,
	getAgentDbPath,
	isBunTestRuntime,
	isInteractiveHost,
	isRecord,
	jsonDeepEquals,
	logger,
	postmortem,
	prompt,
	Serial,
	Snowflake,
	stringifyDeepJson,
	stringProperty,
	structuredCloneDeep,
	toError,
	untilAborted,
	withTimeout,
	withFileLock,
} from "@oh-my-pi/pi-utils";
import { writeArchive } from "@oh-my-pi/pi-utils/ar";
import { frameDataBytesBudget, readerIncludesThinking } from "@oh-my-pi/snapcompact";
import { sameItems } from "@oh-my-pi/pi-tui/native/memo";
import type { AdvisorConfig } from "@oh-my-pi/pi-tui/overlays/advisor-config";
import { formatUsageResetWindow } from "@oh-my-pi/pi-tui/overlays/usage-display";
import { type LoadAdvisorTranscriptCostsOptions, loadAdvisorTranscriptCosts } from "../advisor";
import { type AsyncJob, AsyncJobManager, type AsyncJobManagerApi } from "../async";
import { classifyAutoPrewalk } from "../auto-prewalk/classifier";
import { reset as resetCapabilities } from "../capability";
import type { EffectiveExtensionRoots } from "../capability/types";
import type { SessionAccountPoolScope } from "../config/account-pools";
import { shouldEnableAppendOnlyContext } from "../config/append-only-context-mode";
import type { ModelRegistry } from "../config/model-registry";
import {
	disabledProviderIds,
	formatModelStringWithRouting,
	getModelMatchPreferences,
	type ResolvedModelRoleValue,
	resolveCliModel,
	resolveSessionModelSelector,
	sessionModelDiscoveryProviders,
} from "../config/model-resolver";
import { resolveRetiredSessionModel, retiredSessionModelMigrationProviders } from "./retired-session-model";
import { expandPromptTemplate, type PromptTemplate } from "../config/prompt-templates";
import { buildServiceTierByFamily, isServiceTierForFamily, serviceTierSettingToTier } from "../config/service-tier";
import { combine, type SettingChange, type SettingsScope } from "../config/registry";
import { type Settings, withActiveSettings } from "../config/settings";
import { RawSseDebugBuffer } from "@oh-my-pi/pi-tui/apps/debug/raw-sse-buffer";
import { getEditStore } from "../edit/store";
import { releaseCompletionHandles } from "../eval/completion-bridge";
import { releaseJudgmentBatches } from "../eval/judgment-batch-bridge";
import type { EvalPreludeDefinition } from "../eval/preludes";
import type { PythonResult } from "../eval/py/executor";
import { EVAL_STATE_CONTEXT_TYPE, formatEvalStateContext, isEvalStateContext } from "../eval/state";
import { WorkPoolRegistry } from "../task/workpool";
import { type BashResult, drainAbortedShells, releaseShellSessions } from "../exec/bash-executor";
import type { TtsrManager } from "../export/ttsr";
import type { LoadedCustomCommand } from "../extensibility/custom-commands";
import type { CustomTool } from "../extensibility/custom-tools/types";
import type {
	ExtensionCommandContext,
	ExtensionPathEntry,
	ExtensionRunner,
	ExtensionUIContext,
	PreparedExtension,
	SessionBeforeBranchResult,
	SessionBeforeSwitchResult,
	SessionBeforeTreeResult,
	SessionStopEventResult,
	ToolInfo,
	TreePreparation,
} from "../extensibility/extensions";
import { emitSessionShutdownEvent, TOP_LEVEL_AGENT, UNAVAILABLE_ANNOTATIONS } from "../extensibility/extensions";
import { extensionEventFromSessionEvent } from "../extensibility/extensions/lifecycle-mirror";
import { ManagedTimers } from "../extensibility/extensions/managed-timers";
import { createExtensionModelQuery } from "../extensibility/extensions/model-api";
import type {
	CompactOptions,
	ContextUsage,
	WithdrawnQueuedInput,
	WithdrawQueuedResult,
} from "../extensibility/extensions/types";
import type { CustomCommandContext } from "../extensibility/custom-commands/types";
import { SkillDescriptionCatalog } from "../extensibility/skill-descriptions";
import {
	type BuiltSkillPromptMessage,
	loadSkillPrompt,
	renderSkillPromptMessage,
	type Skill,
	type SkillPromptInput,
	type SkillRediscoveryHost,
	type SkillWarning,
} from "../extensibility/skills";
import { expandSlashCommand, type FileSlashCommand, loadSlashCommands } from "../extensibility/slash-commands";
import { normalizeToolEventInput, resolveToolEventInput } from "../extensibility/tool-event-input";
import { GoalRuntime } from "../goals/runtime";
import type { GoalModeState, GoalTokenUsage } from "../goals/state";
import type { HindsightSessionState } from "../hindsight/state";
import { InternalUrlRouter, type LocalProtocolOptions } from "../internal-urls";
import { type ChainJudge, hasNativeJudge, journalJudgmentUsage, resolveJudge, sharedJudgmentCache } from "../judgment";
import type { IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import type { JobWidgetEntry } from "@oh-my-pi/pi-tui/tools/job-widget";
import type { DaemonCompletionNotification } from "../launch/protocol";
import {
	type ConversationRecall,
	findConversationRecall,
	findDeliveredRecallChanges,
	MEMORY_RECALL_CHANGES_MESSAGE_TYPE,
	MEMORY_RECALL_MESSAGE_TYPE,
} from "../memory-backend/recall-entry";
import { getMnemopiSessionState, type MnemopiSessionState, setMnemopiSessionState } from "../mnemopi/state";
import { MAGIC_KEYWORDS, type MagicKeywordContext, type MagicKeywordId } from "../modes/magic-keywords";
import { containsMagicKeyword } from "@oh-my-pi/pi-tui/prompt/magic-keywords";
import { theme } from "@oh-my-pi/pi-tui/theme";
import { parseTurnBudget, type TurnBudget } from "../modes/turn-budget";
import { computeNonMessageTokens } from "@oh-my-pi/pi-tui/status-line/context-usage";
import { type PlanApprovalDetails, resolveApprovedPlan } from "../plan-mode/approved-plan";
import { listPlanFiles, readPlanFile, resolvePlanFilePath } from "../plan-mode/plan-files";
import { loadOverallPlanReference } from "../plan-mode/plan-handoff";
import type { PlanModeState } from "../plan-mode/state";
import goalModeContextPrompt from "../prompts/goals/goal-mode-context.md" with { type: "text" };
import goalTodoContextPrompt from "../prompts/goals/goal-todo-context.md" with { type: "text" };
import anthropicUsageWrapUpPrompt from "../prompts/system/anthropic-usage-wrap-up.md" with { type: "text" };
import autoContinuePrompt from "../prompts/system/auto-continue.md" with { type: "text" };
import checkpointActiveNoticeTemplate from "../prompts/system/checkpoint-active-notice.md" with { type: "text" };
import interruptedThinkingTemplate from "../prompts/system/interrupted-thinking.md" with { type: "text" };
import manualContinuePrompt from "../prompts/system/manual-continue.md" with { type: "text" };
import planModeActivePrompt from "../prompts/system/plan-mode-active.md" with { type: "text" };
import planModeReferencePrompt from "../prompts/system/plan-mode-reference.md" with { type: "text" };
import planModeToolDecisionReminderPrompt from "../prompts/system/plan-mode-tool-decision-reminder.md" with { type: "text" };
import rewindReportTemplate from "../prompts/system/rewind-report.md" with { type: "text" };
import sessionStopBlockedPrompt from "../prompts/system/session-stop-blocked.md" with { type: "text" };
import sessionPersistenceErrorPrompt from "../prompts/system/session-persistence-error.md" with { type: "text" };
import sideChannelNoToolsReminder from "../prompts/system/side-channel-no-tools.md" with { type: "text" };
import titleCardPrompt from "../prompts/system/title-card.md" with { type: "text" };
import titleForkPrompt from "../prompts/system/title-fork.md" with { type: "text" };
import skillfulNoticePrompt from "../prompts/system/skillful-notice.md" with { type: "text" };
import vibeModeActivePrompt from "../prompts/system/vibe-mode-active.md" with { type: "text" };
import {
	deobfuscateAssistantContent,
	deobfuscateSessionContext,
	deobfuscateToolArguments,
	obfuscateProviderContext,
} from "../secrets/message-transform";
import type { SecretObfuscator } from "../secrets/obfuscator";
import { USER_AWAIT_ID } from "../registry/agent-awaits";
import { type AgentRef, AgentRegistry, type AgentRegistryApi } from "../registry/agent-registry";
import { cfgSecretsEnabled } from "../secrets/settings";
import { releaseSharpshooterSession } from "../sharpshooter/backend";
import { flushSharpshooterExtraction } from "../sharpshooter/extract";
import { toolReadsSkillUris } from "../system-prompt";
import {
	AUTO_THINKING,
	type ConfiguredThinkingLevel,
	clampThinkingLevelToCeiling,
	parseConfiguredThinkingLevel,
	resolveProvisionalAutoLevel,
	resolveThinkingLevelForModel,
	shouldDisableReasoning,
	toReasoningEffort,
} from "@oh-my-pi/pi-tui/thinking";
import { isAttachmentOnlyTitleInput, isLowSignalTitleInput } from "../tiny/text";
import type { AcceptedModelAlias, ImageAttachmentEntry, ToolSession } from "../tools";
import { resolveApproval } from "../tools/approval";
import { type ApprovalGrantStore, getApprovalGrants } from "../tools/approval-cache";
import { type AskToolDetails } from "@oh-my-pi/pi-tui/tools/ask";
import { recoverAskHtml } from "../tools/ask";
import {
	armIdleCloseForOwner,
	cancelIdleCloseForOwner,
	freezeTabsForOwner,
	releaseIdleTabsForOwner,
	releaseTabsForOwner,
} from "../tools/browser/tab-supervisor";
import type { CheckpointState, CompletedRewindState } from "../tools/checkpoint";
import {
	beginComputerTurnForOwner,
	endComputerTurnForOwner,
	releaseComputerSessionsForOwner,
	resumeComputerTurnForOwner,
	resumeComputerUseForOwner,
	revokeComputerControlForOwner,
} from "../tools/computer/supervisor";
import { isAutoQaEnabled } from "../tools/report-tool-issue";
import {
	buildResolveReminderMessage,
	isPreviewResolutionToolCall,
	isProposeToolCall,
	type PlanProposalHandler,
	writeDeviceDispatch,
} from "../tools/resolve";
import { PROPOSE_DEVICE_NAME } from "@oh-my-pi/pi-tui/tools/resolve";
import { supportsExternalThinking } from "../tools/think";
import { PREWALK_MODEL_CHANGE_ROLE, USER_TODO_EDIT_CUSTOM_TYPE } from "./session-entries";
import type { TodoPhase } from "@oh-my-pi/pi-tui/tools/todo";
import { isTaskToolDetails, settledTaskDetails } from "@oh-my-pi/pi-tui/tools/task";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import { currentThreadId, isMainThread } from "../thread/identity";
import { registerLocalSession } from "../thread/session-directory";
import { prewarmSubagentWorker } from "../thread/subagent-worker";
import { SubagentSpawnSignal } from "../thread/subagent-spawn-signal";
import type { WorkPoolYieldItem } from "../task/workpool-yield";
import type { AgentDefinition } from "../task/types";
import type { PerCallModelAdvertisement } from "../task/model-approval";
import type { ModelMention } from "@oh-my-pi/pi-tui/prompt/model-mention-syntax";
import { ModelMentionRegistry, type ResolvedModelMention } from "./model-mentions";
import { parseCommandArgs } from "../utils/command-args";
import type { EditModeSetting } from "../edit/settings";
import { resolveFileDisplayMode } from "../utils/file-display-mode";
import { extractFileMentions, generateFileMentionMessages } from "../utils/file-mentions";
import { normalizeModelContextImages } from "../utils/image-loading";
import { TokenRateMeter } from "../utils/token-rate";
import { resumeCommand } from "../utils/resume-command";
import {
	formatCardTitle,
	keepTitleCard,
	parseCardReply,
	parseCardTitleReply,
	splitCardTitle,
} from "../utils/title-card";
import { generateSessionTitle, nerdGlyphsActive } from "../utils/title-generator";
import { buildNamedToolChoice, isToolChoiceActive } from "../utils/tool-choice";
import type { VibeModeState } from "../vibe/state";
import type { BlockedKind } from "../utils/run-status";
import {
	type AgentSessionEvent,
	type AgentSessionEventListener,
	type ToolCallRunMark,
	UNNAMED_USER_WAIT_PROMPT,
} from "./agent-session-events";
import { type AgentViewSession, isLocalAgentSession, type ToolExecutionUpdateEvent } from "./agent-session-handle";
import {
	asyncJobSnapshot,
	asyncJobTree,
	cancelOwnedAsyncJob,
	inspectAsyncJob,
	requestJobTreeCaptions,
	runningJobWidgets,
} from "./async-job-views";
import type {
	AgentSessionConfig,
	AgentSessionDisposeOptions,
	AsyncJobInspection,
	AsyncJobSnapshot,
	AsyncJobTree,
	CommandMetadataChangedListener,
	ContextUsageBreakdown,
	DroppedPrompt,
	EphemeralTurnOptions,
	EphemeralTurnResult,
	FollowUpOptions,
	FreshSessionResult,
	HandoffResult,
	InputOrigin,
	ModelCycleResult,
	OwnedJobsEnd,
	Prewalk,
	PromptOptions,
	QueuedInputAdmission,
	QueuedMessageTarget,
	ResetSessionContextResult,
	ResolvedRoleModel,
	RestoredQueuedMessage,
	RoleModelCycle,
	RoleModelCycleResult,
	SendUserMessageOptions,
	SessionHandoffOptions,
	SessionOAuthAccountList,
	SessionStats,
	SideConversationNotices,
	SteerOptions,
	UsageFallbackConfirmer,
} from "./agent-session-types";
import { AppendOnlyResponses } from "./append-only-responses";
import { writeArtifact } from "./artifacts";
import { type PowerAssertionHandle, startPowerAssertion } from "./power-assertion-backend";
import { renderAttachmentSourceNotice } from "./attachment-source-notice";
import { formatArtifactErrorNotice, type OutputMeta, stripOutputNotice } from "@oh-my-pi/pi-tui/tools/output-meta";
import { truncateMiddle } from "@oh-my-pi/pi-tui/tools/streaming-output";
import {
	ASYNC_INLINE_RESULT_MAX_CHARS,
	ASYNC_PREVIEW_MAX_CHARS,
	ASYNC_PREVIEW_TAIL_CHARS,
	ASYNC_RESULT_MESSAGE_TYPE,
	type AsyncResultEntry,
	buildAsyncResultBatchMessage,
} from "./async-job-delivery";
import { type BashExecuteOptions, BashRunner, type BashRunnerHost } from "./bash-runner";
import {
	checkpointStartedAtFromEntry,
	completedRewindFromEntry,
	isSuccessfulCheckpointEntry,
	semanticToolResult,
} from "./checkpoint-entries";
import type { ClientBridge } from "./client-bridge";
import {
	type ClaudeResetAction,
	type ClaudeResetPlan,
	claudeResetStatusesFromReports,
	planClaudeResetRedemptions,
} from "./claude-auto-reset";
import {
	type CodexAutoRedeemCoordinator,
	type CodexResetAction,
	type CodexResetPlan,
	type CodexResetTrigger,
	type ResetRecoveryResult,
	ATTEMPT_COOLDOWN_MS,
	resetAccountLockKey,
	defaultCodexAutoRedeemCoordinator,
	headlessApprovedResetActions,
	isTerminalRedeemOutcome,
	overlayLiveResetCredits,
	planCodexResetRedemptions,
	REDEEM_RETRY_DEFER_MS,
	resetPlanSettings,
	SWEEP_MIN_INTERVAL_MS,
	shouldEvaluateCodexAutoRedeem,
	shouldPromptCodexAutoRedeem,
} from "./codex-auto-reset";
import { approvedPlanFileOf } from "./cold-message";
import { promptCacheEntryLapsed } from "./prompt-cache-entry";
import { COST_GATE_NOTICE_SOURCE, type CostCapRefusal, CostGate, type CostGateApi } from "./cost-gate";
import { CREDENTIAL_DISABLED_NOTICE_SOURCE } from "./credential-disabled-notice";
import { CyberPolicyClosure, type CyberPolicyClosureApi, installCyberPolicyGuard } from "./cyber-policy-closure";
import { installModelCooldownGuard } from "./model-cooldown-guard";
import {
	keylessServing,
	ModelCooldownError,
	ModelRouter,
	noRouteStop,
	type RecordedCooldown,
	type RouteCandidate,
	type RouteRequest,
} from "./model-router";
import { recordCredentialPin, seedCredentialPins } from "./credential-pin";
import { type DateCwdReminderInjector, isDateCwdReminderControl } from "./date-cwd-reminder";
import { EvalRunner, type EvalRunnerHost, type PythonExecuteOptions } from "./eval-runner";
import {
	collectPendingToolCalls,
	createInterruptedToolResults,
	createInterruptedTurnAbortMessage,
	hasRestorableTurn,
	INTERRUPTED_TURN_ERROR,
	ownedJobsAbortReason,
	RESTORE_SKIPPED_CALL_DETAIL,
	restoreSkippedCallReason,
	type RestoreSkippedCalls,
	plainTurnAbortReason,
	SESSION_EXIT_CUSTOM_TYPE,
	type SessionExitData,
	summarizeToolArguments,
	TOOL_EXECUTION_START_CUSTOM_TYPE,
	type ToolExecutionStartData,
} from "./exit-diagnostics";
import { IdleMaintenance, type IdleMaintenanceOptions } from "./idle-maintenance";
import {
	commitRecordReceipts,
	discardRecordReceipts,
	IrcBridge,
	type IrcBridgeHost,
	type IrcPendingSnapshot,
} from "./irc-bridge";
import {
	buildLaunchCompletionBatchMessage,
	isLaunchCompletionOwner,
	LAUNCH_COMPLETION_MESSAGE_TYPE,
	type LaunchCompletionEntry,
} from "./launch-completion";
import {
	type BashExecutionMessage,
	buildReplanTitleContext,
	buildTitleDriftTurns,
	CHECKPOINT_ACTIVE_REMINDER_TYPE,
	type CustomMessage,
	type CustomMessagePayload,
	convertMessagesForContextView,
	convertToLlm,
	dedupeEphemeralReply,
	demoteInterruptedThinking,
	didSessionMessagesChange,
	ensureInputThinkingOwner,
	type FileMentionMessage,
	type HookMessage,
	inputThinkingOwner,
	INTERRUPTED_THINKING_MESSAGE_TYPE,
	type InterruptedThinkingDetails,
	isExcludedFromContext,
	kPersistedSessionEntryId,
	type PersistedAssistantMessage,
	titleContextWordCount,
	isUserAuthoredMessage,
	isUserInterruptAbort,
	isUserInvokedSkillPrompt,
	logProviderTurnError,
	normalizeCustomMessagePayload,
	operatorTitleText,
	type PythonExecutionMessage,
	REWIND_REPORT_MESSAGE_TYPE,
	SILENT_ABORT_MARKER,
	SKILL_PROMPT_MESSAGE_TYPE,
	sanitizeAssistantForReparentedHistory,
	USER_INTERRUPT_LABEL,
	replaceLiveMessages,
	VIBE_MODE_CONTEXT_MESSAGE_TYPE,
} from "./messages";
import {
	effortChangeKeepsPrefix,
	type InputThinkingCandidate,
	ModelControls,
	type ModelControlsHost,
	type ThinkingStateSnapshot,
} from "./model-controls";
import {
	type AutoPrewalkStart,
	isPrewalkPlanNudge,
	PrewalkCoordinator,
	type PrewalkCoordinatorHost,
	type PrewalkRestartResult,
} from "./prewalk";
import {
	IMAGE_ATTACHMENT_DESCRIPTION_TYPE,
	isAdvisorCard,
	isDisplayableQueuedMessage,
	isHiddenUserCompanion,
	isRestorableQueuedMessage,
	isUserAuthoredQueuedMessage,
	isUserQueuedMessage,
	matchingQueuedGroups,
	queueChipText,
	queuedInputTag,
	queuedUserGroupStart,
	SESSION_AGENT_NOTICE_TYPE,
	takeQueuedGroups,
	toRestoredQueuedMessage,
} from "./queued-messages";
import { checkCodexBalance, readResetMarker, resetLockPath, withResetFence } from "./reset-fence";
import {
	areCandidatesOf,
	type ModelCandidates,
	readModelCandidatesEntry,
	type ServingModel,
} from "./retry-fallback-chains";
import {
	type AdvisorCatchupOptions,
	type AdvisorStats,
	type AdvisorStatusOverviewEntry,
	SessionAdvisors,
	type SessionAdvisorsHost,
} from "./session-advisors";
import type { SessionContext, TranscriptSessionContextOptions } from "./session-context";
import {
	buildSessionContext,
	getRestorableSessionModels,
	isOrphanedSyntheticResult,
	isTranscriptEntry,
} from "./session-context";
import {
	type CacheRefreshOutcome,
	type CacheWarmer,
	type CacheWarmingMode,
	type CacheWarmingStatus,
	observedPromptCacheTier,
	observedPromptCacheTtlMs,
	type PromptCacheChange,
	type PromptCacheEntry,
	promptTokensOf,
	requestedModelId,
	resolvePromptCacheTier,
	sendsNonDefaultToolChoice,
} from "./cache-warmer";
import { prewarmUnlessPaused } from "./connection-prewarm";
import { type ObservedPromptCacheEntry, promptCacheStatus } from "./prompt-cache-status";
import { PromptFollowUps } from "./prompt-follow-ups";
import type { PromptCacheStatus } from "@oh-my-pi/pi-tui/status-line/host";
import { isUserRequestEntry, transcriptEntryMessage, userTurnDraft } from "@oh-my-pi/pi-tui/chat/transcript-entry";
import { isSettledJobFrame } from "@oh-my-pi/pi-tui/chat/tool-execution";
import { anonymizeSessionTranscripts } from "./session-anonymizer";
import {
	formatSessionDumpText,
	formatSubagentDumpText,
	type SessionDumpArchive,
	type SessionDumpLiveState,
} from "./session-dump-format";
import { collectSubSessions, type SubSession } from "./sub-sessions";
import type {
	BranchSummaryEntry,
	HeldChangeBase,
	LivePromptBuild,
	NewSessionOptions,
	SessionEntry,
} from "./session-entries";
import { SessionHandoff, type SessionHandoffHost } from "./session-handoff";
import {
	COMPACTION_CHECK_NONE,
	createCodexCompactionContext as createMaintenanceCodexCompactionContext,
	SessionMaintenance,
	type SessionMaintenanceHost,
} from "./session-maintenance";
import { classifyTitleDrift } from "./title-drift-classifier";
import {
	cleanupEmptyMoveSession,
	copySessionArtifacts,
	extractSessionInit,
	newestCopiedEntryId,
	type PersistedSessionInit,
	type SessionContextBuildOptions,
	SessionExclusiveStopError,
	type SessionManager,
} from "./session-manager";
import { movesConversation } from "./session-listing";
import { SessionMemory, type SessionMemoryHost } from "./session-memory";
import { buildSessionMetadata } from "./session-metadata";
import { SessionProviderBoundary, type SessionProviderBoundaryHost } from "./session-provider-boundary";
import { kRequestImagePlaceholder, SessionStatsTracker, type SessionStatsTrackerHost } from "./session-stats";
import {
	type BasePromptRebuildOptions,
	customMessagesByType,
	customMessagesOf,
	type PreparedMemoryRecall,
	promptDigestOfEntry,
	type RefreshSkillsOptions,
	SessionTools,
	type SessionToolsHost,
	type SettingsChangeOptions,
	type SystemPromptPreparation,
	toolsDigestOfEntry,
} from "./session-tools";
import { promptCacheModelKey, resolveKimiApiFormat, resolveWebsocketPreference } from "./settings-stream-fn";
import type { ShakeMode, ShakeResult } from "./shake-types";
import { SESSION_OPEN_CLAIM_WAIT_MS } from "./sql-session-storage";
import { ProviderFallbackRecord } from "./provider-fallback-record";
import { carryImageDrops, type RecordedImageDrop, recordedImageDrops } from "./provider-image-budget";
import { ToolChoiceQueue } from "./tool-choice-queue";
import { planTurnPersistence, sameMessageContent, sessionMessagePersistenceKey } from "./turn-persistence";
import {
	MODEL_FALLBACK_NOTICE_TYPE,
	type RetryFallbackStateSnapshot,
	TurnRecovery,
	type TurnRecoveryHost,
} from "./turn-recovery";
import { YieldQueue } from "./yield-queue";

export * from "./agent-session-events";
export * from "./agent-session-types";
export { ModelCooldownError } from "./model-router";
export type { AdvisorStats, AdvisorStatusOverviewEntry, PerAdvisorStat } from "./session-advisors";

const SESSION_STOP_CONTINUATION_CAP = 8;
/** Assistant thinking+reply words a deferred auto-title waits for before retitling from context. */
const DEFERRED_TITLE_MIN_WORDS = 40;
/** Cap on the forked title request itself (measured p90 2.3s). */
const TITLE_FORK_TIMEOUT_MS = 15_000;
/** Cap on the judgment that decides whether a `title.refreshAfterPrompts` check regenerates the title. */
const TITLE_DRIFT_JUDGE_TIMEOUT_MS = 15_000;

import { LoopGuards, type StreamGuardsHost, StreamingEditGuard } from "./stream-guards";
import { EAGER_TODO_PRELUDE_MESSAGE_TYPE, TodoTracker, type TodoTrackerHost } from "./todo-tracker";
import { TtsrCoordinator, type TtsrCoordinatorHost } from "./ttsr-coordinator";

import { cfgAdvisorEnabled, cfgAdvisorMaxNotesPerUpdate } from "../advisor/settings";
import { cfgBrowserEnabled, cfgBrowserFreezeOnTurnEnd, cfgBrowserIdleCloseSec } from "../tools/browser/settings";
import {
	cfgClaudeResets,
	cfgClaudeResetsAutoRedeem,
	cfgCodexResets,
	cfgCodexResetsAutoRedeem,
	cfgDefaultThinkingLevel,
	cfgExternalThinking,
	cfgPowerSleepPrevention,
	cfgPrewalkAutoTarget,
	cfgPrewalkEnabled,
	cfgPrewalkInto,
	cfgProviderAppendOnlyContext,
	cfgProvidersCacheWarming,
	cfgProvidersCacheRetention,
	cfgProvidersAntigravityEndpoint,
	cfgRetryCyberPolicyCooldownMs,
	cfgRetryModelFallback,
	cfgRetryUsageAwareFallback,
	cfgSampling,
	cfgSkillful,
	cfgThinkingBudgets,
	cfgTierAdvisor,
	cfgTierAnthropic,
	cfgTierGoogle,
	cfgTierOpenai,
	cfgProvidersAnthropicSlowMode,
	type ResetAutoRedeemMode,
} from "./settings";
import { type AnthropicSlowModeLane, anthropicSlowModeLanes, formatUsageLimitLabel } from "./anthropic-slow-mode";
import type { UsageLimitState } from "./usage-limit";
import { cfgInterruptMode } from "../modes/settings";
import { cfgFollowUpMode } from "../modes/settings";
import { cfgSteeringMode } from "../modes/settings";
import { cfgDisabledProviders, cfgModelRoles } from "../config/model-settings";
import { cfgEvalJs, cfgEvalPy, cfgEvalToolsEnabled, cfgEvalWorkpoolFreshAgents } from "../eval/settings";
import { cfgExtensions, type SkillsSettings } from "../extensibility/settings";
import {
	cfgImagesAutoResize,
	cfgMagicKeyword,
	cfgMagicKeywordsEnabled,
	cfgThemeDark,
	cfgThemeLight,
} from "../modes/settings";
import { cfgTaskBatch, cfgTaskDisabledAgents, perCallModelEnabled } from "../task/settings";
import { isScoutSpawnable } from "../task/spawn-policy";
import {
	cfgBranchSummaryReserveTokens,
	cfgCompactionModelThresholds,
	cfgCompactionModelThresholdsEnabled,
	cfgExtendedContext,
	cfgWorkspaceAdditionalDirectories,
} from "./context-settings";
import {
	cfgTitleGenerator,
	cfgTitleIcons,
	cfgTitleRefreshAfterPrompts,
	cfgTitleRefreshOnReplan,
	type TitleIcons,
} from "../utils/title-settings";
import {
	cfgArchiveEnabled,
	cfgComputerEnabled,
	cfgRatchetEnabled,
	cfgDevAutoqa,
	cfgDevAutoqaConsent,
	cfgTodoEnabled,
	cfgToolsApproval,
} from "../tools/settings";
import { cfgTtsrJudge } from "../export/ttsr-settings";

/** Advisor settings whose edit toggles or rebuilds a running advisor. */
const cfgAdvisorRuntimeInputs = combine({
	enabled: cfgAdvisorEnabled,
	maxNotesPerUpdate: cfgAdvisorMaxNotesPerUpdate,
	tier: cfgTierAdvisor,
});
/** Settings behind the session's extra workspace roots and the auto-QA prompt note. */
const cfgWorkspacePromptInputs = combine({
	additionalDirectories: cfgWorkspaceAdditionalDirectories,
	autoqa: cfgDevAutoqa,
	autoqaConsent: cfgDevAutoqaConsent,
});

const PLAN_MODE_REMINDER_MAX = 3;
/** Custom message type of the plan mode instructions. */
const PLAN_MODE_CONTEXT_MESSAGE_TYPE = "plan-mode-context";
/** Custom message type of the approved-plan reference. */
const PLAN_MODE_REFERENCE_MESSAGE_TYPE = "plan-mode-reference";
/**
 * Custom session entry written when the prompt sent next carries the approved plan in its own text (the
 * plan-approved prompt, {@link AgentSession.markPlanReferenceSent}): a branch that holds it and grows past it carries
 * the plan as a reference message would.
 */
const PLAN_REFERENCE_PROMPT_ENTRY_TYPE = "plan-reference-prompt";
/** Custom message type of the goal mode instructions. */
const GOAL_MODE_CONTEXT_MESSAGE_TYPE = "goal-mode-context";
const POST_PROMPT_DRAIN_TIMEOUT_MS = 5_000;
const AGENT_START_POLICY_MAX_ATTEMPTS = 3;
/** Why a background delivery's receipt is discarded when a session transition drops its record unwritten. */
const RECORDS_LEFT_WITH_SESSION = "The session the record was sent to was replaced before it reached the transcript";
/** Why a background delivery's receipt is discarded when its session is disposed before the record is written. */
const RECORDS_LEFT_WITH_DISPOSED_SESSION = "Session disposed before the records reached it";

/** A cooldown the session's router recorded, kept in its transcript so a resume in a new process keeps it. */
const MODEL_COOLDOWN_ENTRY_TYPE = "model-cooldown";
interface ModelCooldownEntryData {
	/** The cooling route (`provider/id` with its `@upstream`); absent for the cyber_policy hold. */
	route?: string;
	untilMs: number;
	cause?: string;
	/** Only walks read the route's cooldown (`RouteFailure.walkOnly`); absent for one that holds every request. */
	walkOnly?: true;
	/** The session tree's hold on every OpenAI route after OpenAI's refusal, until `untilMs` (the closure names its cause). */
	openAiHold?: true;
}

/**
 * How long the first turn waits for deferred UI/RPC MCP startup (the sdk's startup barrier
 * uses it too): covers the 250ms startup window, config load, and servers that connect soon
 * after, while a hung server costs at most 1.5s.
 */
export const MCP_DISCOVERY_TURN_WAIT_MS = 1500;
/** Vision descriptions gate admission; stay under the RPC clients' 30 s request timeout. */
const IMAGE_DESCRIPTION_ADMISSION_TIMEOUT_MS = 20_000;
/** Marks work running inside the deferred extension load so it never waits on itself. */
const deferredExtensionLoadScope = new AsyncLocalStorage<true>();
/**
 * Entries an entry fork at a branch's newest message carries when they follow it ({@link AgentSession.fork}): records
 * outside the model context that change no model, mode or thinking state, which the session writes after a reply
 * (warm refreshes and other usage, hold and image-drop records, titles, labels, credential pins).
 */
const FORK_TRAILING_RECORD_TYPES: Partial<Record<SessionEntry["type"], true>> = {
	custom: true,
	model_usage: true,
	label: true,
	title_change: true,
	credential_pin: true,
};
/**
 * One session transition in its session's tree of transitions. Transitions it starts itself queue
 * on its `childTail`; it hands its parent's queue on once it and every one in `nested` settled.
 */
interface SessionTransitionTurn {
	readonly parent: SessionTransitionTurn | undefined;
	readonly nested: Set<Promise<unknown>>;
	childTail: Promise<void>;
	released: boolean;
}
/**
 * Marks work running inside session transitions with the innermost transition of each session on
 * the path (so one that goes through another session still counts as nested in its own), and the
 * body a transition's entry point is about to run, so a transition started from inside one queues
 * among that one's own instead of behind it.
 */
const sessionTransitionTurnScope = new AsyncLocalStorage<{
	readonly turns: ReadonlyMap<object, SessionTransitionTurn>;
	readonly body?: { readonly session: object; entered: boolean };
}>();
/** The values a preparation's rollback can bring back. */
type PreparationValue = "model" | "thinking" | "retryFallback";
/**
 * The writes of the model, the thinking level and the retry-fallback state that a queued batch's or a wake's
 * preparation made itself: in its handlers, its commit and its undo.
 */
interface PreparationWrites {
	/** The session's write count of each value when the preparation began. */
	readonly start: Readonly<Record<PreparationValue, number>>;
	/**
	 * For each value the preparation wrote: the session's write count right after its latest own write, or `false`
	 * from the first own write that found a write of another's since the preparation's previous own write (or since it
	 * began). A write of another's after the latest own write leaves that count behind the session's, which
	 * `#preparationOwns` reads as not the preparation's either.
	 */
	readonly own: Partial<Record<PreparationValue, number | false>>;
}
/** What a preparation's rollback can bring back: the values from before it ran, and which of them it wrote itself. */
interface PreparationRollback {
	/** The requested model before the preparation ran: a handler's switch writes it, and the router serves it. */
	readonly model: Model | undefined;
	readonly thinking: ThinkingStateSnapshot;
	readonly retryFallback: RetryFallbackStateSnapshot;
	readonly writes: PreparationWrites;
}
/**
 * Carries the {@link PreparationWrites} of the preparation whose handlers, commit or undo started the current async
 * chain: a write made there is that preparation's own, and one the user or the session makes anywhere else is not.
 */
const preparationWriteScope = new AsyncLocalStorage<PreparationWrites>();

/** A failed preparation, not a provider failure: the ordinary input can still be restored. */
class AgentStartPolicyChangedError extends Error {
	constructor() {
		super("System prompt changed repeatedly during before_agent_start; original input was not delivered.");
		this.name = "AgentStartPolicyChangedError";
	}
}

/** A missing model or credential rejects a prompt before it reaches the agent. */
class PromptPreflightError extends Error {}

/**
 * A user prompt was dropped before reaching the agent or session file.
 *
 * `refusal` is the cost-gate refusal of the prompt's own dispatch, when the gate refused it, and
 * `message` then names it; resubmitting after the refusal is cleared is safe. Callers of
 * {@link AgentSession.prompt} and {@link AgentSession.promptCustomMessage} opt in with `throwOnDrop`.
 */
export class PromptDroppedError extends Error {
	readonly refusal: CostCapRefusal | undefined;

	constructor(refusal?: CostCapRefusal) {
		super(refusal?.message ?? "Prompt dropped before provider dispatch.");
		this.refusal = refusal;
		this.name = "PromptDroppedError";
	}
}

/**
 * A transcript snapshot ({@link AgentSession.fork} at an entry, a /btw branch) was
 * refused because a turn, user command, or maintenance pass could still write into
 * the transcript. RPC maps it to the `session_busy` error code.
 */
export class SessionBusyError extends Error {
	constructor(action: string) {
		super(`Cannot ${action} while session maintenance or user work is still running`);
		this.name = "SessionBusyError";
	}
}

/**
 * Call back the sender of a steer ({@link SteerOptions.onTaken}, the `onHeld`
 * of {@link PromptOptions.idleSteer}). A sender on another thread answers with
 * a Promise nobody awaits; a failure is logged as `label`, never thrown into the run.
 */
function callSteerSender(callback: () => void, label: string): void {
	try {
		const result = callback() as unknown;
		if (isPromise(result)) result.catch(err => logger.warn(`${label} rejected`, { error: String(err) }));
	} catch (err) {
		logger.warn(`${label} threw`, { error: String(err) });
	}
}

/** Result of {@link AgentSession.navigateTree}. */
export interface NavigateTreeResult {
	editorText?: string;
	/** Image attachments of the target user message, parallel to the positional `[Image #N]` markers in {@link editorText}. */
	editorImages?: ImageContent[];
	cancelled: boolean;
	aborted?: boolean;
	summaryEntry?: BranchSummaryEntry;
	/** Raw session context built during navigation — pass to renderInitialMessages to skip a second O(N) walk. */
	sessionContext?: SessionContext;
	/**
	 * Set when `targetId` is an `ask` toolResult, `options.allowAskReopen`
	 * was set, and `options.reanswerAskResult` was not supplied: nothing was
	 * mutated. The caller must re-open the ask form from this `html`,
	 * then call `navigateTree(targetId, { ...options,
	 * reanswerAskResult })` with the produced result to actually branch
	 * (issue #5642).
	 */
	reopenAsk?: { toolCallId: string; html: string };
	/**
	 * `true` when this call committed a new sibling answer for an `ask`
	 * re-answer (`reanswerAskResult` was applied). The interactive caller
	 * resumes the agent via {@link AgentSession.resumeAfterAskReanswer} *after* rebuilding
	 * its transcript, so the resumed turn never renders against the stale
	 * pre-rebuild UI (issue #6483).
	 */
	askReanswerCommitted?: boolean;
}

const EXPERIMENTAL_CONTEXT_REQUIRED_TOOLS: Record<string, true> = {
	context_notes: true,
	new_context: true,
	read: true,
	grep: true,
};

/** Internal marker for hook messages queued through the agent loop */
// ============================================================================
// Constants
// ============================================================================

const noOpUIContext: ExtensionUIContext = {
	select: async (_title, _options, _dialogOptions) => undefined,
	confirm: async (_title, _message, _dialogOptions) => false,
	input: async (_title, _placeholder, _dialogOptions) => undefined,
	notify: () => {},
	onTerminalInput: () => () => {},
	rerenderMessage: () => {},
	refreshTranscript: () => {},
	getLinkClicksAvailable: () => false,
	setStatus: () => {},
	setWorkingMessage: () => {},
	setWidget: () => {},
	setTitle: () => {},
	custom: async () => undefined as never,
	setEditorText: () => {},
	pasteToEditor: () => {},
	getEditorText: () => "",
	editor: async () => undefined,
	addAutocompleteProvider: () => {},
	get theme() {
		return theme;
	},
	getAllThemes: () => Promise.resolve([]),
	getTheme: () => Promise.resolve(undefined),
	setTheme: _theme => Promise.resolve({ success: false, error: "UI not available" }),
	setFooter: () => {},
	setHeader: () => {},
	setEditorComponent: () => {},
	getEditorComponent: () => undefined,
	getToolsExpanded: () => false,
	setToolsExpanded: () => {},
};

// ============================================================================
// AgentSession Class
// ============================================================================

type AgentEndEvent = Extract<AgentEvent, { type: "agent_end" }>;

export type StopRoute =
	| "normal"
	| "no-assistant-message"
	| "skip-post-turn-maintenance"
	| "skip-superseded-speculative-maintenance"
	| "successful-yield"
	| "active-goal-compaction-blocked"
	| "aborted"
	| "trailing-tool-call"
	| "compaction-blocked"
	| "maintenance-failed";

export type StopContinuation = "allowed" | "refused";

const STOP_CONTINUATION: Record<StopRoute, StopContinuation> = {
	normal: "allowed",
	"no-assistant-message": "refused",
	"skip-post-turn-maintenance": "refused",
	"skip-superseded-speculative-maintenance": "refused",
	"successful-yield": "refused",
	"active-goal-compaction-blocked": "refused",
	aborted: "refused",
	"trailing-tool-call": "refused",
	"compaction-blocked": "refused",
	"maintenance-failed": "refused",
};

type DeferredAgentEnd = {
	event: AgentEndEvent;
	messages: AgentMessage[];
	lastAssistantMessage: AssistantMessage | undefined;
	generation: number;
	promptSequence: number;
	stopAfterAsyncWork?: { route: StopRoute; continuation: StopContinuation };
};

type HiddenStopContinuationEnd = Pick<DeferredAgentEnd, "event" | "messages" | "generation" | "promptSequence"> & {
	dropped?: true;
};

type AgentRunStopState = {
	deferredEnd?: DeferredAgentEnd;
	droppedContinuation?: StopContinuation;
	hiddenContinuationEnd?: HiddenStopContinuationEnd;
};

/** How a settle describes what happens next; see {@link AgentSession} `#settleAgentEnd`. */
type AgentEndSettleOptions = { willContinue?: boolean; awaitingAsyncWork?: boolean };

type PostPromptSkipReason = "aborted" | "stale-generation";

/** Request inputs outside the transcript that are part of the prompt cache key. */
interface PromptCacheShape {
	/** The model the request goes out as ({@link promptCacheModelKey}). */
	model: string;
	modelName: string;
	/** The API the request goes out on. */
	api: string;
	thinkingLevel: ThinkingLevel | undefined;
	/** {@link thinkingLevel} as the cached prefix tells levels apart ({@link promptCacheThinkingKey}). */
	thinkingKey: string;
	tools: string;
	systemPrompt: number | bigint;
	retention: string;
}

/**
 * `level` as the cached prefix tells thinking levels apart on `model`, in the Kimi Code API format `kimiApiFormat` its
 * requests go out in: where a change between two levels other than off keeps the prefix
 * ({@link effortChangeKeepsPrefix}), those levels share one key; off changes the request's thinking and keeps its own.
 * Elsewhere each level keeps its own key: the request sends it as its own effort, ahead of every cached message.
 */
function promptCacheThinkingKey(
	model: Model | undefined,
	level: ThinkingLevel | undefined,
	kimiApiFormat: SimpleStreamOptions["kimiApiFormat"],
): string {
	if (level === undefined || level === "off" || model === undefined) return level ?? "";
	return effortChangeKeepsPrefix(model, kimiApiFormat) ? "effort" : level;
}

/** The Kimi Code API formats a request can name ({@link wireModel}); without one it goes out in its catalog's. */
const KIMI_API_FORMATS = ["openai", "anthropic"] as const satisfies readonly SimpleStreamOptions["kimiApiFormat"][];

/**
 * Whether a reply on `model` recorded on the API `api` went out as another wire model than a request on `model` goes
 * out as now, on `wireApi`, the API of its wire model in the Kimi Code API format the request goes out in
 * ({@link wireModel}): `api` is not `wireApi`, but one a format sends `model` on. A reply on an API no format sends
 * `model` on (a wrapper transport whose replies name its inner client's API, as Factory Droid's Gemini route) tells
 * nothing of the wire it went out as.
 */
function repliedOnOtherWire(model: Model, api: Model["api"], wireApi: string): boolean {
	return api !== wireApi && KIMI_API_FORMATS.some(format => wireModel(model, { kimiApiFormat: format }).api === api);
}

/**
 * The model a request on `model` goes out as in the Kimi Code API format `kimiApiFormat`, as a prompt cache change
 * names it: the model's name and the API its wire model goes out on ({@link wireModel}).
 */
function promptCacheModelLabel(
	model: Model | undefined,
	kimiApiFormat: SimpleStreamOptions["kimiApiFormat"],
): Pick<PromptCacheShape, "modelName" | "api"> {
	return { modelName: model?.name ?? "no model", api: model ? wireModel(model, { kimiApiFormat }).api : "" };
}

/**
 * The change of the model the requests go out as from `from` to `to`, each named with the API it goes out on when
 * only that differs (a Kimi Code API format switch keeps the model's name).
 */
function modelCacheChange(
	from: Pick<PromptCacheShape, "modelName" | "api">,
	to: Pick<PromptCacheShape, "modelName" | "api">,
): Extract<PromptCacheChange, { kind: "model" }> {
	return from.modelName === to.modelName && from.api !== to.api
		? { kind: "model", from: `${from.modelName} (${from.api})`, to: `${to.modelName} (${to.api})` }
		: { kind: "model", from: from.modelName, to: to.modelName };
}

/** The newest main-loop request: its transcript, model, active tools, shape and messages. */
interface PromptCacheArm {
	readonly sessionId: string;
	readonly model: Model;
	/** The active tools when it was armed. */
	readonly tools: AgentTool[];
	shape: PromptCacheShape;
	readonly messages: readonly AgentMessage[];
}

/** What a branch says about the prompt cache its newest cached reply left. */
interface BranchPromptCacheObservation {
	reply: AssistantMessage;
	/** Send time of the latest warm refresh after the reply that left the entry cached; 0 without one. */
	warmedAt: number;
	/** The latest warm refresh after the reply neither read nor wrote the cache. */
	refreshMissed: boolean;
	/** A compaction follows the reply. */
	compacted: boolean;
	/** Digest of the base prompt the reply was produced under; undefined when none is recorded. */
	promptDigest: string | undefined;
	/** Digest of the tool definitions the reply's request declared; undefined when none is recorded. */
	toolsDigest: string | undefined;
	/**
	 * Lifetime the provider named for the entry, from the newest reply of the same model that reported its
	 * cache-write split (a reply that only read the entry reports none); undefined when no reply named one.
	 */
	reportedTtlMs: number | undefined;
}

/**
 * A branch view folded up to `scanned`. The session manager extends its
 * memoized view in place on append and hands out a new array otherwise, so a
 * later read of the same array folds only the appended entries.
 */
interface BranchPromptCacheScan {
	branch: readonly SessionEntry[];
	scanned: number;
	/** Newest system prompt digest recorded in the scanned entries. */
	digest: string | undefined;
	/** Newest tool definitions digest recorded in the scanned entries. */
	toolsDigest: string | undefined;
	observation: BranchPromptCacheObservation | undefined;
	/** The newest reply's model and the lifetime it named for the entry it wrote; see `reportedTtlMs`. */
	reported: { provider: string; model: string; ttlMs: number } | undefined;
}

/** Folds `scan.branch`'s unscanned entries into what the newest reply that read or wrote the prompt cache left. */
function scanBranchPromptCache(scan: BranchPromptCacheScan): void {
	const { branch } = scan;
	for (let index = scan.scanned; index < branch.length; index++) {
		const entry = branch[index]!;
		const digest = promptDigestOfEntry(entry);
		if (digest !== null) {
			scan.digest = digest;
			continue;
		}
		const toolsDigest = toolsDigestOfEntry(entry);
		if (toolsDigest !== null) {
			scan.toolsDigest = toolsDigest;
			continue;
		}
		const observation = scan.observation;
		if (entry.type === "compaction") {
			if (observation) observation.compacted = true;
			continue;
		}
		// `/clear` starts a new transcript: nothing before the boundary is a prefix of the next request.
		if (entry.type === "reset_boundary") {
			scan.observation = undefined;
			scan.reported = undefined;
			continue;
		}
		// Failed, replaced and outdated refreshes carry no outcome: they say nothing about this entry.
		if (entry.type === "model_usage" && entry.cacheRefresh !== undefined) {
			if (!observation) continue;
			const { sentAt, hit } = entry.cacheRefresh;
			// A refresh that wrote the prefix again left it cached from its send, as a hit does.
			const cached = hit || entry.usage.cacheWrite > 0;
			observation.warmedAt = cached ? sentAt : 0;
			observation.refreshMissed = !cached;
			continue;
		}
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const reply = entry.message;
		const cachedTokens = reply.usage.cacheRead + reply.usage.cacheWrite;
		const abortedAfterDispatch =
			reply.stopReason === "aborted" &&
			cachedTokens === 0 &&
			reply.usage.input === 0 &&
			reply.usage.output === 0 &&
			reply.promptCacheModelKey !== undefined &&
			scan.digest !== undefined;
		if (reply.stopReason === "error" || (cachedTokens <= 0 && !abortedAfterDispatch)) continue;
		const ttlMs = observedPromptCacheTtlMs(reply.usage);
		if (ttlMs !== undefined) scan.reported = { provider: reply.provider, model: reply.model, ttlMs };
		const reported = scan.reported;
		scan.observation = {
			reply,
			warmedAt: 0,
			refreshMissed: false,
			compacted: false,
			promptDigest: scan.digest,
			toolsDigest: scan.toolsDigest,
			reportedTtlMs:
				reported?.provider === reply.provider && reported.model === reply.model ? reported.ttlMs : undefined,
		};
	}
	scan.scanned = branch.length;
}

type QueuedUsagePreflight = {
	signal: AbortSignal;
	detach: () => void;
};

type AgentContinueSkipReason =
	| PostPromptSkipReason
	| "session-unavailable"
	| "should-continue-false"
	| "post-restore-unavailable";

type ScheduledAgentContinueOptions = {
	source: string;
	delayMs?: number;
	generation?: number;
	shouldContinue?: () => boolean;
	/** The tool choice the continued run's first turn goes out with: a retried turn's own (see `Agent.continue`). */
	toolChoice?: ToolChoice;
	/** Queue eligibility alone, without the scheduling checks this continuation changes. */
	hasQueuedInput?: () => boolean;
	onSkip?: (reason: AgentContinueSkipReason) => void;
	onError?: (error: unknown) => void;
	/** Messages the continued turn answers, handed to the turn observer (see `#startTurnObservation`). */
	turnRecords?: AgentMessage[];
};

type ScheduledAgentContinueRequest = {
	schedulerToken: number;
	options: ScheduledAgentContinueOptions;
	stopState: AgentRunStopState;
	generation: number;
};

type AgentContinueOutcome =
	| { status: "completed" }
	| { status: "no-queued-input" }
	| { status: "skipped"; reason: AgentContinueSkipReason }
	| { status: "failed"; error: unknown };

/**
 * Reported by `#dispatchPrompt` to `prompt()`, and by a custom message's dispatch to `sendCustomMessage`:
 * whether the prompt took the session — a turn dispatched or queued, or the agent already owning one.
 * Distinct from the public return value, which stays `true` for a dropped
 * prompt. A dispatch that `agent.prompt` rejects started no turn and claims
 * nothing. `routeStop` is the stop the turn a custom message started ended with
 * ({@link AgentSession.lastRouteStop}, read for that turn's own runs).
 */
type PromptDispatchOutcome = {
	sessionClaimed: boolean;
	routeStop?: AgentRouteStop;
	/** Set while the outcome identifies a pending run setup. */
	setupGeneration?: number;
	setupAdmission?: QueuedInputAdmission;
};

type CustomPromptOptions = Pick<
	PromptOptions,
	| "streamingBehavior"
	| "toolChoice"
	| "onPromptAdmitted"
	| "onPromptQueued"
	| "followUps"
	| "throwOnDrop"
	| "inputAdmission"
	| "origin"
> & { queueChipText?: string; queueOnly?: boolean };

interface ActiveQueuedInputAdmission extends QueuedInputAdmission {
	readonly tag: string;
	readonly queue: WithdrawnQueuedInput["queue"];
	readonly controller: AbortController;
	/** The record is provisional until this admission hands it to a queue. */
	modelMentionRecord?: AgentMessage;
	withdrawn: boolean;
	requiresCompetingRun?: boolean;
}

interface AcceptedAliasOwner {
	readonly signal?: AbortSignal;
	state: "pending" | "recorded" | "discarded";
}

interface DrainedAsideRun {
	idle: Promise<void>;
	/** The prompt maps to its companions; companion keys are present only until emitted. */
	pending: Map<AgentMessage, readonly AgentMessage[] | undefined>;
}

/**
 * A `deliverAs: "aside"` send with `triggerTurn` between the call and the moment its record is
 * queued, folded or prompted. While it is open, the turn it asks for is still promised but no
 * record of it is queued yet, so `agent_end` must not be published as terminal.
 */
type TurnRequestingAsideAdmission = {
	/** {@link AgentSession} `#userInterruptCount` when the send was made; a later interrupt folds the aside. */
	userInterruptCount: number;
	/** {@link AgentSession} `#sessionGeneration` of the session the record is sent to; a committed transition drops the aside. */
	sessionGeneration: number;
	/** Closes the window; safe to call more than once. */
	settle: () => void;
};

/**
 * Stands in for records that have left the IRC queues and are not yet in one again: inside a wake
 * ({@link AgentSession} `#wakeForIrc`) or inside an agent-initiated turn
 * (`#promptAgentInitiatedMessage`). While one is held, the `agent_end` those records carry is
 * visible to nothing else, so only its release may decide that end.
 */
type RecordCustody = {
	/** Decides the open end unless something else still owes the turn; safe to call more than once. */
	release: () => void;
	/** Gives the records to a turn, whose own end decides instead; safe to call more than once. */
	handOff: () => void;
};

interface TaggedPrewalkSwitch {
	/** The serving route before the selection: a delivery rebuilds its history when the route moved off its boundary. */
	previousRoute: Model | undefined;
	ready: Promise<void>;
	withdraw(): Promise<void> | undefined;
}

type OrderedInputBudget = { value: TurnBudget | null; order: number };

type TaggedInputEffects = {
	/** undefined leaves the previous budget alone; null opens an uncapped window. */
	budget?: OrderedInputBudget;
	discardDeferredPlanChoice?: () => void;
	noteUserTurn?: boolean;
	/** A later interrupt supersedes this input's permission to wake the session. */
	resumeAtInterrupt?: number;
};

/** One turn bracketed by the installed turn observer; see {@link AgentSession} `#startTurnObservation`. */
type TurnObservation = {
	finish: (error?: unknown) => void | Promise<void>;
	/** The observed turn returned; the observation only waits for owned async work. */
	turnEnded: boolean;
	closed: boolean;
	turnError: unknown;
};

type ActiveAgentContinue = {
	schedulerToken: number;
	turnEnded: boolean;
	source: string;
	coalescedSources: Map<string, (() => boolean) | undefined>;
	promise: Promise<AgentContinueOutcome>;
};

type SessionTitleSource = "auto" | "user";
/** What refreshed an automatic title: a todo-init replan, or a judge finding it stale after `title.refreshAfterPrompts` operator prompts. */
type SessionNameTrigger = "replan" | "drift";
type SetSessionNameWithTrigger = (
	name: string,
	source?: SessionTitleSource,
	trigger?: SessionNameTrigger,
) => Promise<boolean>;

/** The operator's latest message while an auto-titled session is unnamed: what its title names. */
interface TitleInput {
	sessionId: string;
	/** Title-model text: the typed prompt, or a `/skill:` chip rather than the expanded skill body. */
	text: string;
	/** Its reply has started a non-thinking block for a title fork to read. */
	replied: boolean;
	/** A title request ran for it; an interrupt clears this so its next reply tries again. */
	tried: boolean;
}

/**
 * The persistence keys of the message entries on the current branch from the cut
 * on (the first entry the model context keeps of the latest compaction), and of
 * the entries before it only their newest timestamp: a session holds no key for
 * a message a compaction summarized.
 */
interface PersistedMessageKeys {
	/** The (session file, leaf id) the index describes; any other means it is stale. */
	anchor: string;
	keys: Set<string>;
	/** How many entries of the branch precede the cut. */
	cut: number;
	/**
	 * The newest timestamp of a message entry before the cut. A key holds its
	 * message's timestamp, so a message stamped later matches no entry there.
	 */
	newestBeforeCut: number;
}

const INTERRUPTED_THINKING_MIN_CHARS = 60;
const SESSION_CWD_CHANGE_REJECTED = Symbol("sessionCwdChangeRejected");

/**
 * Translate a `power.sleepPrevention` mode into `PowerAssertion.start` options,
 * or `undefined` when the mode asks for no assertion at all.
 */
export function powerAssertionOptions(mode: "off" | "idle" | "display" | "system"): PowerAssertionOptions | undefined {
	if (mode === "off") return undefined;
	return {
		reason: "omp agent session",
		idle: true,
		display: mode === "display" || mode === "system",
		system: mode === "system",
		user: mode === "system",
	};
}

/**
 * Snapshot a live subagent for `/dump all`: registry status/heartbeat, the
 * partial assistant message still streaming (never persisted until
 * `message_end`), and tool calls dispatched but not finished.
 */
function captureLiveDumpState(ref: AgentRef): SessionDumpLiveState | undefined {
	const session = ref.session;
	if (!session) return undefined;
	const state = session.agent.state;
	let streamMessage = state.streamMessage;
	// The secret obfuscator lives with the session; a session homed on another
	// thread dumps its stream message as the provider saw it (placeholders).
	const obfuscator = isLocalAgentSession(session) ? session.obfuscator : undefined;
	if (streamMessage?.role === "assistant" && obfuscator?.hasSecrets()) {
		streamMessage = { ...streamMessage, content: deobfuscateAssistantContent(obfuscator, streamMessage.content) };
	}
	// Tools run after their assistant message ends, so pending calls live in the newest
	// persisted assistant turns; scan backwards and stop once every pending id is named.
	const toolNames = new Map<string, string>();
	const messages = state.messages;
	for (let i = messages.length - 1; i >= 0 && toolNames.size < state.pendingToolCalls.size; i--) {
		const message = messages[i];
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type === "toolCall" && state.pendingToolCalls.has(block.id)) toolNames.set(block.id, block.name);
		}
	}
	return {
		status: ref.status,
		capturedAt: Date.now(),
		lastActivity: ref.lastActivity,
		activity: ref.activity,
		busy: session.isStreaming,
		streamMessage,
		pendingToolCalls: [...state.pendingToolCalls].map(id => `${toolNames.get(id) ?? "unknown"} (${id})`),
	};
}

/**
 * Why {@link AgentSession.runEphemeralTurn} would reject a `maxTokens` cap on `model`, or
 * `undefined` when it honors one.
 */
function ephemeralMaxTokensRejection(model: Model): string | undefined {
	const thinking = model.thinking;
	const budgetThinking = thinking?.mode === "budget" || thinking?.mode === "anthropic-budget-effort";
	if (budgetThinking && thinking.requiresEffort && !thinking.suppressWhenOff) {
		return "requires budget thinking and cannot preserve maxTokens for ephemeral turns";
	}
	// Do not silently start an unbounded request when discovery or transport
	// policy says the output limit will be omitted or overwritten.
	if (!supportsOutputTokenLimit(model)) return "does not support maxTokens for ephemeral turns";
	return undefined;
}

/** True for transcript messages that create, use, or report on eval runtime state. */
function isEvalActivity(message: AgentMessage): boolean {
	if (message.role === "pythonExecution" || (message.role === "toolResult" && message.toolName === "eval")) {
		return true;
	}
	return (
		message.role === "assistant" && message.content.some(block => block.type === "toolCall" && block.name === "eval")
	);
}

/**
 * The copy of a tool update that {@link AgentSession.activeToolExecutionUpdates}
 * keeps. A returned background call keeps its settled frame for the session's
 * life, so a settled `task` frame keeps only what its settled card draws
 * ({@link settledTaskDetails}); every other update is kept as emitted.
 */
function keptToolExecutionUpdate(event: ToolExecutionUpdateEvent): ToolExecutionUpdateEvent {
	const details: unknown = event.partialResult?.details;
	if (event.toolName !== "task" || !isSettledJobFrame(details) || !isTaskToolDetails(details)) return event;
	return { ...event, partialResult: { ...event.partialResult, details: settledTaskDetails(details) } };
}

/**
 * The log context of the agent whose session's transcript `sessionManager` writes: its records name the session, and
 * the getter follows every re-key (new session, resume, fork, relocation off a contended file). Made outside the
 * session's constructor so that the getter keeps the manager and nothing else: a timer set while the agent's records
 * are logged (the logger's batch flush) keeps the async context it was set in, this object included, and a getter made
 * in the constructor keeps the constructor's whole scope, with what the session was built from, until that timer runs.
 */
function agentLogContext(sessionManager: SessionManager): Readonly<Record<string, unknown>> {
	return {
		get sessionId() {
			return sessionManager.getSessionId();
		},
	};
}

export class AgentSession implements SettingsScope, AgentViewSession {
	/**
	 * Cross-thread identity token (`${homeThreadId}:${snowflake}`), unique per
	 * session object across threads. Thread bridges encode a session by this key
	 * and decode it back to the local object on its home thread.
	 */
	readonly instanceKey: string = `${currentThreadId()}:${Snowflake.next()}`;
	readonly agent: Agent;
	readonly sessionManager: SessionManager;
	readonly settings: Settings;
	/** Session-start policy, independent of the selected project memory backend. */
	readonly memoryEnabled: boolean;
	#costGate: CostGateApi;
	/** False for a subagent, whose gate belongs to its session tree's root. */
	readonly #ownsCostGate: boolean;
	#costCapRefusal: CostCapRefusal | undefined;
	/** The session tree's cyber-policy closure (`cyber-policy-closure.ts`). */
	readonly #cyberPolicyClosure: CyberPolicyClosureApi;
	/** Set when this session made the closure (no root gave it one): it records and restores the hold's end. */
	readonly #ownedCyberPolicyClosure: CyberPolicyClosure | undefined;
	/** The end of the closure's hold this session last wrote to its transcript. */
	#recordedCyberPolicyEnd: number | undefined;
	/** The session's model router: the agent's route hook asks it once per run (`model-router.ts`). */
	readonly #router: ModelRouter;
	/**
	 * The model the session asked for: a person's, an extension's, prewalk's, a plan handoff's, startup's or a
	 * resume's choice. The route serving a run is the agent's model, which only the router's answer writes: the
	 * run's hook ({@link #chooseRoute}) and the re-route after the requested model changes ({@link #serveRequestedModel}).
	 */
	#requestedModel: Model | undefined;
	/** An explicit selection made during a run that no between-run view or run boundary has followed yet. */
	#requestedRoutePending = false;
	/** The stop the last run of this session's agent ended with when its route hook let no request go out. */
	#lastRouteStop: AgentRouteStop | undefined;
	/** The run {@link #lastRouteStop} ended, numbered as {@link #runCount} numbers it. */
	#lastRouteStopRun = 0;
	/**
	 * Numbers the runs of this session's agent as they start (`agent_start`), so a caller that started a run reads
	 * the stop of that run and of the runs continuing it, never one an earlier run ended with while it awaited.
	 */
	#runCount = 0;
	/**
	 * Whether the last run ended on a route stop, and no run has started since. Queued steers, follow-ups and IRC
	 * records then wait for a later run (the next prompt) instead of restarting at once a run the same stop would
	 * end; a run that starts takes them at its own polls.
	 */
	#routeStopped = false;
	/** The edit mode the agent's model had when the run's hook chose another route; its switch then compares with it. */
	#routeFromEditMode: EditModeSetting | undefined;
	/** Why the run's hook passed over the routes before the one it chose: the route change's reason. */
	#routePassReason: string | undefined;
	/**
	 * Set when a choice the run made (prewalk's or plan-yolo's hand-off, a context promotion) ends it at a turn
	 * boundary ({@link #continueInNewRun}): the continuation's source, so the next run's hook serves that choice.
	 */
	#runContinueSource: string | undefined;
	/** Entries of tools mounted under `xd://`; empty when virtual devices are unmounted. */
	getXdevToolEntries: () => Array<{ name: string; summary: string }>;
	readonly yieldQueue: YieldQueue;
	editStore?: EditStore;

	/** Materializes this session's live extension-root policy per discovery call. */
	readonly #extensionRoots: () => EffectiveExtensionRoots;

	/**
	 * Session-local extension roots for post-startup rediscovery. Subagents may
	 * inherit the owning session's provider so recursive task discovery preserves
	 * explicit roots, mode, configured roots, and provenance.
	 */
	get effectiveExtensionRoots(): EffectiveExtensionRoots {
		return this.#extensionRoots();
	}

	/** Parent-imported extension factories, forwarded to session forks (`/tan`) to rebind runtime providers. */
	readonly #preparedExtensions: readonly PreparedExtension[] | undefined;

	/**
	 * Session-independent imported extension factories safe to rebind in child
	 * sessions. A `/tan` fork forwards these as `preloadedPreparedExtensions`
	 * so the child re-registers the parent's runtime providers.
	 */
	get preparedExtensions(): readonly PreparedExtension[] | undefined {
		return this.#preparedExtensions;
	}

	/** Source paths of the parent's loaded extensions; forwarded to `/tan` forks as the prepared-extension fallback. */
	readonly #extensionPaths: readonly ExtensionPathEntry[] | undefined;

	/** Source entries of loaded extensions, forwarded to child sessions when prepared factories are unavailable. */
	get extensionPaths(): readonly ExtensionPathEntry[] | undefined {
		return this.#extensionPaths;
	}

	#powerAssertion: PowerAssertionHandle | undefined;
	#scopedModelsRefresher: (() => Promise<void>) | undefined;

	readonly configWarnings: string[] = [];
	/** Construction skipped fallback-chain validation; {@link validateRetryFallbackChains} still owes it. */
	#fallbackChainValidationDeferred = false;

	readonly #models: ModelControls;
	readonly #tools: SessionTools;
	readonly #appendOnlyResponses: AppendOnlyResponses;
	readonly #prewalk: PrewalkCoordinator;
	readonly #queuedPrewalkSwitches = new WeakMap<AgentMessage, TaggedPrewalkSwitch>();
	readonly #prewalkRollbacks = new Set<Promise<void>>();
	#modelSelectionRevision = 0;

	readonly #providerBoundary: SessionProviderBoundary;
	#promptTemplates: PromptTemplate[];
	#slashCommands: FileSlashCommand[];
	/** Tail of the serialized {@link refreshSkillsAndCommands} chain. */
	#skillsAndCommandsRefresh: Promise<void> = Promise.resolve();
	/**
	 * Raw text the caller originally submitted for a queued plain `role: "user"`
	 * message — before slash/custom-command rewriting, prompt-template expansion,
	 * or `^model` mention substitution. Recorded by `#queueUserMessage`, the same
	 * point `#queueCustomMessage` stamps `__queueChipText` for skill invocations;
	 * a side map (not a message field) because `UserMessage` has no free-form
	 * details slot to carry it, and it must never reach the model or persisted
	 * session content. `removeQueuedMessage` matches against it so an RPC client
	 * removing by the exact text it submitted can find its own transformed queued
	 * entry without unsafely replaying a (possibly side-effecting) slash/custom
	 * command.
	 */
	readonly #queuedMessageRawText = new WeakMap<AgentMessage, string>();
	/** {@link SteerOptions.queueId} of a queued steer, for a take-back of exactly that message. */
	readonly #queuedMessageIds = new WeakMap<AgentMessage, string>();
	/** {@link SteerOptions.onTaken} of a queued steer, called when a run emits that message. */
	readonly #queuedMessageTaken = new WeakMap<AgentMessage, () => void>();

	// Event subscription state
	#unsubscribeAgent?: () => void;
	#unsubscribeQueueChange?: () => void;
	/** Agent message count when {@link #disconnectFromAgent} unsubscribed; messages past it reached no persisting handler. */
	#disconnectedMessageCount?: number;
	#cancelExitRecorder?: () => void;
	#cancelFatalRecoveryHint?: () => void;
	#exitRecorded = false;
	/**
	 * Cut-off calls `restoreInterruptedTurn` does not run again, each with the subagents it
	 * started that `omp --restore` relaunched and those it relaunched earlier that are not
	 * running now ({@link RestoreSkippedCalls}); {@link #beforeToolCall} blocks each once.
	 * Cleared when the continuation's run ends.
	 */
	#restoreSkippedCalls: Map<string, { relaunched: readonly string[]; ran: readonly string[] }> | undefined;
	/**
	 * The calls {@link #beforeToolCall} blocked as restore skips, until {@link #afterToolCall} marks
	 * each one's result with {@link RESTORE_SKIPPED_CALL_DETAIL}.
	 */
	readonly #restoreSkippedResults = new Set<string>();
	/** Last observed `workspace.additionalDirectories`, diffed on change to add/remove only settings-seeded roots. */
	#settingsWorkspaceDirectories: readonly string[] = [];
	/** Last observed auto-QA gate; the system prompt advertises `xd://report_issue` only while it holds. */
	#autoQaEnabled = false;
	/** Teardowns registered via {@link addDisposer} (including settings listeners bound to this session); drained on dispose. */
	#disposers: Array<() => void> = [];
	/** Releases registered via {@link addRetainedMemoryRelease}; every post-dispose memory release runs them all. */
	#retainedMemoryReleases: Array<() => void> = [];
	/** Idle recap and idle compaction, once the owner opts in via {@link enableIdleMaintenance}. */
	#idleMaintenance: IdleMaintenance | undefined;
	/** Last (enable, providerId) tuple resolved by `#syncAppendOnlyContext` — used to skip no-op invalidations. */
	#lastAppendOnlyResolution?: { enable: boolean; providerId: string | undefined };
	#eventListeners: AgentSessionEventListener[] = [];
	#activeToolExecutionUpdates = new Map<string, Extract<AgentSessionEvent, { type: "tool_execution_update" }>>();
	/**
	 * Each call this session has run, by id: which run of that id is the current one, and whether
	 * it is over. A surface that was looking elsewhere saw none of these events, so on the way
	 * back it compares the mark it kept ({@link toolCallRun}) with the mark now: the same run,
	 * still open, is the only answer that lets a record it parked come back. A call the session
	 * never ran has no mark at all and is nobody's to overrule.
	 *
	 * The map is cleared when a logical session transition recycles tool-call ids, but the
	 * numbering is not: a surface can be holding a record from before that transition, and a mark
	 * that counts from one again would make the next run of a recycled id look like the run that
	 * record describes. A mark is unique for as long as this session object lives.
	 */
	#toolCallRuns = new Map<string, { sequence: number; settled: boolean }>();
	/** Runs this session has started, ever: the source of the number in a mark. */
	#toolCallRunSeq = 0;
	/** True once {@link dispose} begins: nothing this session was asking will ever be answered. */
	#settledEverything = false;
	#runStateListeners = new Set<(state: "running" | "idle") => void>();
	/** Epoch ms the current run went `running`; undefined while idle. */
	#runStartedAt: number | undefined;
	#settledAgentEnds = new WeakSet<AgentEndEvent>();
	#sessionStopPasses = new WeakSet<AgentEndEvent>();
	/** Keep overlapping stop passes paired with their extension end notifications. */
	readonly #stopAgentEndSerial = new Serial();
	#agentRunStopState: AgentRunStopState = {};
	/** The `agent_end` {@link #flushPendingAgentEnd} re-tagged non-terminal for a stranded IRC
	 *  record or an admitted `triggerTurn` aside. A user interrupt that folds that turn away
	 *  publishes it terminal ({@link #settleCancelledContinuation}), so a subscriber waiting for
	 *  the settle is not left waiting for a turn that will never run. */
	#continuationAgentEnd: Extract<AgentSessionEvent, { type: "agent_end" }> | undefined;
	#commandMetadataChangedListeners: CommandMetadataChangedListener[] = [];
	#sessionChangeCallbacks = new Set<() => void>();
	#observedSessionId: string | undefined;

	/** Hidden next-prompt context. Served-model notices instead wait for any model request the session already owes. */
	#pendingNextTurnMessagesValue: CustomMessage[] = [];
	#scheduledHiddenNextTurnGenerationValue: number | undefined = undefined;
	/** Resolvers woken on any change to an input that {@link queuedMessageCount} reads, or on dispose. */
	readonly #queueDrainWaiters = new Set<() => void>();

	get #pendingNextTurnMessages(): readonly CustomMessage[] {
		return this.#pendingNextTurnMessagesValue;
	}
	set #pendingNextTurnMessages(messages: CustomMessage[]) {
		this.#pendingNextTurnMessagesValue = messages;
		this.#wakeQueueDrainWaiters();
	}

	get #scheduledHiddenNextTurnGeneration(): number | undefined {
		return this.#scheduledHiddenNextTurnGenerationValue;
	}
	set #scheduledHiddenNextTurnGeneration(generation: number | undefined) {
		if (this.#scheduledHiddenNextTurnGenerationValue === generation) return;
		this.#scheduledHiddenNextTurnGenerationValue = generation;
		this.#wakeQueueDrainWaiters();
	}

	#pushPendingNextTurnMessage(message: CustomMessage): void {
		this.#pendingNextTurnMessagesValue.push(message);
		this.#wakeQueueDrainWaiters();
	}

	#wakeQueueDrainWaiters(): void {
		for (const wake of this.#queueDrainWaiters) wake();
		this.#queueDrainWaiters.clear();
	}
	/** Queued messages a session path took out of the agent queues to put back later (follow-ups
	 *  parked behind an IRC wake turn, a session switch's rollback snapshot), in queue order. */
	readonly #heldQueuedMessages = new Set<AgentMessage>();
	readonly #heldQueuedMessageQueues = new WeakMap<AgentMessage, QueuedMessageQueue>();
	/** Held messages taken back meanwhile; their holder does not put them back. */
	readonly #withdrawnHeldMessages = new WeakSet<AgentMessage>();
	readonly #queuedInputAdmissions = new Set<ActiveQueuedInputAdmission>();
	/** Groups visible to queue listeners during their synchronous publication. */
	readonly #publishingQueuedInputs = new WeakMap<
		AgentMessage,
		{ withdrawn: boolean; admission?: ActiveQueuedInputAdmission }
	>();
	/** Wake records waiting for history replacement, before they own a run. */
	readonly #parkedIrcWakes = new Set<AgentMessage[]>();
	/** Tagged inputs opening their own runs, until emission starts or the run ends. */
	readonly #runOpeners = new Set<AgentMessage>();
	#drainedAsideRun?: DrainedAsideRun;
	readonly #ircRollbackSnapshots = new Set<IrcPendingSnapshot>();
	/** Queued extension/agent messages that an editor-restoring interrupt withdrew
	 *  (`clearQueue({ forInterrupt: true })`). The abort that follows takes them out of the
	 *  queues and records them in the transcript without starting a turn. */
	#interruptWithdrawnMessages = new WeakSet<AgentMessage>();
	/** A turn ended on its own since the last run-stopping user interrupt, so background
	 *  completions may wake the session again. Separate from the suppression latch, which
	 *  still holds the user's own queued follow-up until they resume deliberately. */
	#turnSettledSinceUserInterrupt = false;
	#queuedMessageDrainScheduled = false;
	/** A single model-only notebook reminder queued for the current prompt generation. */
	#experimentalContextNotesReminder: { prompt: string; generation: number } | undefined;
	#planModeState: PlanModeState | undefined;
	#vibeModeState: VibeModeState | undefined;
	/**
	 * The branch entry the newest vibe mode note went out after (null: before the first entry), unset until one goes
	 * out while vibe mode is on. The note is never persisted, so this is the branch's record that it carried one
	 * ({@link #branchCarriesVibeModeNote}).
	 */
	#vibeModeNoteSentAfter: string | null | undefined;
	#goalModeState: GoalModeState | undefined;
	#goalRuntime: GoalRuntime;
	readonly #advisors: SessionAdvisors;
	/** Resolves once the resume-time advisor spend backfill settles. */
	#advisorCostRestore: Promise<void> = Promise.resolve();
	#goalTurnCounter = 0;
	/**
	 * Whether the current branch carries the approved-plan reference, so no request sends it again: read from the
	 * branch whenever the session loads one ({@link #syncPlanReferenceToBranch}: at startup, on a switch, a `/tree` move
	 * or a rewind), and set when this process sends it.
	 */
	#planReferenceSent = false;
	#planReferencePath = "local://PLAN.md";
	#planReferenceApproval: symbol | undefined;
	/** Provisional references, keyed by message identity so recorded history is never removed. */
	readonly #unrecordedPlanReferences = new WeakMap<AgentMessage, symbol>();
	#clientBridge: ClientBridge | undefined;
	#allowAcpAgentInitiatedTurns = false;
	/** Session file created by this session's `/move`; removed on dispose if it stayed empty. */
	#movedFromEmptySessionFile?: string;

	readonly #maintenance: SessionMaintenance;

	// Branch summarization state
	#branchSummaryAbortController: AbortController | undefined = undefined;

	readonly #handoff: SessionHandoff;

	// Retry state
	readonly #recovery: TurnRecovery;
	#textOutputCommitted = true;
	#stopTimeTodoRemindersEnabled = true;
	#planModeReminderCount = 0;
	#planModeReminderAwaitingProgress = false;
	readonly #taggedInputEffects = new WeakMap<AgentMessage, TaggedInputEffects>();
	#inputBudgetOrder = 0;
	#appliedInputBudgetOrder = 0;
	// Effort stays pending after the other tagged effects commit to the transcript.
	#pendingInputThinking: WeakMap<object, InputThinkingCandidate> | undefined;
	readonly #todo: TodoTracker;
	readonly #modelMentions: ModelMentionRegistry;
	readonly #pendingModelMentions = new WeakMap<QueuedInputAdmission | AgentMessage, Set<ModelMention>>();
	readonly #previewModelNotices = new WeakSet<CustomMessage>();
	readonly #acceptedAliasOwners = new WeakMap<AgentMessage, AcceptedAliasOwner>();
	#workPoolYieldItems: readonly WorkPoolYieldItem[] = [];
	/** Item set matching the last successfully rebuilt provider prompt. The base
	 *  prompt starts consistent with the empty set; every later value is a
	 *  snapshot taken after a prompt rebuild resolves. Rollback restores this —
	 *  never the merely requested previous set, which may belong to a transition
	 *  that itself failed. Never mutated in place; replaced wholesale. */
	#lastPublishedWorkPoolYieldItems: readonly WorkPoolYieldItem[] = [];
	/** Serialized tail of pooled-turn yield contract transitions; never rejects. */
	#workPoolYieldTransition: Promise<void> = Promise.resolve();
	#titleRefreshInFlight: Promise<void> | undefined = undefined;
	/** Resolved TITLE_SYSTEM.md override applied to every automatic session-title
	 *  generation path. Refresh via {@link AgentSession.setTitleSystemPrompt} when
	 *  the session cwd changes. */
	#titleSystemPrompt: string | undefined;
	/** Name the session from the operator's messages (see {@link AgentSessionConfig.autoTitle}). */
	readonly #autoTitle: boolean;
	#titleGenerationInFlightFor: string | undefined;
	/** First-message auto-title that may be retried from conversation context.
	 *  Once the operator's message has been declined — by the title model (too
	 *  ambiguous, e.g. a pasted image plus "help"), or before any request by the
	 *  deterministic pre-filter in {@link #noteTitleInput} (a greeting, or a
	 *  request that is all attachment or markup) — AND the assistant has
	 *  replied, the title is regenerated once from the recent
	 *  user/assistant/thinking turns. At most one such request per operator
	 *  message: no assistant turn ever arms it. */
	#deferredTitle: { sessionId: string; declined: boolean; replied: boolean; words: number } | undefined;
	/** What the next automatic title names (see {@link #maybeStartTitle}). */
	#titleInput: TitleInput | undefined;
	/** Operator prompts since the last title check, toward `title.refreshAfterPrompts`. */
	#titleDrift: { sessionId: string; prompts: number } | undefined;
	#titleProviderSessionId: string | undefined;
	#titleProviderParentSessionId: string | undefined;
	/** Host hook invoked when a typed user prompt is dropped before dispatch;
	 *  see {@link setPromptDropped}. */
	#promptDropped: ((prompt: DroppedPrompt) => void) | undefined;
	#titleGenerationAbortController = new AbortController();
	#toolChoiceQueue = new ToolChoiceQueue();

	readonly #bash: BashRunner;

	readonly #eval: EvalRunner;
	readonly #evalToolSession: ToolSession | undefined;
	/** Manager owned by this top-level session; subagents borrow but never dispose it. */
	readonly #ownedAsyncJobManager: AsyncJobManager | undefined;
	/** Manager of this session's root, used for its own job queries and deliveries. */
	readonly #asyncJobManager: AsyncJobManagerApi | undefined;
	/** Clears this session's owner delivery sink registration; set when a manager + agent id exist. */
	#unregisterAsyncDeliverySink: (() => void) | undefined;
	#unsubscribeAsyncJobSettled: (() => void) | undefined;
	#unsubscribeAsyncDeliverySettled: (() => void) | undefined;
	/**
	 * Async-delivery generation, bumped on every session transition that evicts
	 * this owner's jobs (see {@link AgentSession.#cancelOwnAsyncJobs}). Stamped
	 * onto each queued async-result follow-up so a delivery formatted or drained
	 * across a `/new` or `/resume` is dropped regardless of job-id reuse.
	 */
	#asyncDeliveryEpoch = 0;

	readonly #irc: IrcBridge;
	#ircWakeTurnObserver:
		| ((records: AgentMessage[]) => ((error?: unknown) => void | Promise<void>) | undefined)
		| undefined;
	/** Active {@link holdIrcWakes} holds. */
	#ircWakeHolds = 0;
	/** IRC wakes waiting out a context replacement (see {@link #wakeForIrc}). */
	#ircWakesAwaitingCompaction = 0;
	/** {@link subscribeIrcWakeHolds} listeners. */
	readonly #ircWakeHoldListeners = new Set<() => void>();
	/** Set while an `awaitingAssignment` session has not started its first prompt; see {@link #wakeForIrc}. */
	#ircAwaitingAssignment = false;
	/** The observation whose monitor is attached; at most one at a time. */
	#openTurnObservation: TurnObservation | undefined;
	// Agent identity (registry id) used for IRC routing and job ownership.
	#agentId: string | undefined;
	/** Registry recording this agent blocked on the user while a {@link waitForUser} dialog is open. */
	readonly #agentRegistry: AgentRegistryApi | undefined;
	#agentKind: "main" | "sub" = "main";
	/** The session's spawn policy ({@link AgentSessionConfig.spawns}). */
	readonly #spawns: string;
	#providerSessionId: string | undefined;
	#freshProviderSessionId: string | undefined;
	/** OAuth account pools enforced on this session's key lookups; lifted on dispose. */
	#accountPoolScope: SessionAccountPoolScope | undefined;
	#inheritedProviderPromptCacheKey: string | undefined;
	#autolearnCaptureAbortController: AbortController | undefined;
	#autolearnCaptureTask: Promise<void> | undefined;
	#isDisposed = false;
	/**
	 * Aborted by {@link beginDispose}: the lifetime every wait this session owns
	 * is combined with, so work parked on something no caller's signal covers
	 * (a `/pause` hold on a side turn) unwinds when the session goes away.
	 */
	#disposeAbortController = new AbortController();
	#modelDiscoveryAbortController = new AbortController();
	/** Process-wide by default (double-spend safety across sessions); injectable for tests. */
	#resetCoordinator: CodexAutoRedeemCoordinator;
	/** Each turn stream may adopt a peer's confirmed reset once, not retry on it indefinitely. */
	#adoptedResetMarkers = new Map<string, number>();
	// Extension system
	#extensionRunner: ExtensionRunner | undefined = undefined;
	#getEvalPreludes: (() => readonly EvalPreludeDefinition[]) | undefined;
	#reconcileBrowserMcpFilter: AgentSessionConfig["reconcileBrowserMcpFilter"];
	#setMcpServerInstructionsSource: AgentSessionConfig["setMcpServerInstructionsSource"];
	#skillDescriptions: SkillDescriptionCatalog;
	#promptSkillsSource: readonly Skill[] | undefined;
	#promptSkills: readonly Skill[] = [];
	/**
	 * Backs `ctx.setInterval`/`setTimeout`/`clearTimer` for the runner-less
	 * command-context fallback (SDK embeddings with no extension runner). Lazily
	 * created; cleared on dispose alongside the runner's own timers (#5664).
	 */
	#fallbackExtensionTimers: ManagedTimers | undefined = undefined;
	#turnIndex = 0;
	#messageEndPersistenceTail: Promise<void> = Promise.resolve();
	#pendingMessageEndPersistence = new Map<string, Promise<void>>();
	#persistedMessageKeys: PersistedMessageKeys | undefined;

	// Custom commands (TypeScript slash commands)
	#customCommands: LoadedCustomCommand[] = [];
	/** MCP prompt commands (updated dynamically when prompts are loaded) */
	#mcpPromptCommands: LoadedCustomCommand[] = [];

	// Model registry for API key resolution
	#modelRegistry: ModelRegistry;
	/** Main thread only: spots streaming spawning tool calls so a subagent worker boots ahead of dispatch. */
	readonly #spawnSignal = isMainThread() ? new SubagentSpawnSignal() : undefined;
	/** Creation-time permission for switchSession to keep the current model when a target's saved model is unrestorable. */
	readonly #allowSessionModelFallback: boolean;
	readonly #disableModelFallback: boolean;
	/** Creation-time: false when the extension UI context cannot reach a human (ACP without form elicitation). */
	readonly #interactivePrompts: boolean;
	/** Newest usage reports, cached by fetchUsageReports. */
	#usageReports: UsageReport[] | undefined;
	#usageFallbackConfirmer: UsageFallbackConfirmer | undefined;
	#usagePreflightAbortControllers = new Set<AbortController>();
	/** In-flight vision descriptions that gate prompt admission; abort() cancels them. */
	#imageDescriptionAbortControllers = new Set<AbortController>();
	#queuedMessageDrainBlocked = false;
	/**
	 * The system prompt override the latest {@link #prepareAgentStart} committed (undefined when it committed none), for
	 * the run in progress: a batch of agent messages continues that run while the agent still sends what it committed.
	 * A run's end unsets it: `agent_end` does, and abort() does for a run it ends while the session is disconnected
	 * (`/compact`, `/new`, a session switch). A session transition and a prompt that ends before its run goes live unset
	 * it too, so a batch that starts a later run is prepared for that run.
	 */
	#preparedRun: { systemPrompt: string[] | undefined } | undefined;
	/** Monotonic count of `agent_start` events emitted on this session; detects attempts that end without starting a run. */
	#runEpoch = 0;
	/**
	 * Whether the `agent.continue()` run currently starting still needs a wake preparation if no delivered batch
	 * prepared it before its first model call. Cleared once that first call is prepared or when the attempt ends.
	 */
	#continueNeedsWakePreparation = false;
	/** Deferred model/history restore run before the next model call (or when the attempt ends) after a withdrawn batch's handler switched models. */
	#pendingWithdrawnBatchRestore: (() => Promise<void>) | undefined;
	/** How many times anyone wrote the model, the thinking level and the retry-fallback state ({@link #noteStateWrite}). */
	readonly #stateWrites: Record<PreparationValue, number> = { model: 0, thinking: 0, retryFallback: 0 };
	/** Model whose compaction boundary the running loop's `context.messages` currently reflects. */
	#activeLoopHistoryModel: Model | undefined;
	/** Messages already persisted/recorded in the active loop; anything else in `context.messages` is staged. */
	#activeLoopBaseMessages = new Set<AgentMessage>();
	readonly #preparedMemoryRecalls = new WeakMap<PreparedInputContext, PreparedMemoryRecall>();
	/**
	 * Next-run steers (`SteerOptions.holdUntilNextRun`): they wait on the steering
	 * queue until a run's steering poll takes them, and no queued-message drain
	 * starts a turn for them alone.
	 */
	#nextRunSteers = new WeakSet<AgentMessage>();
	#modeExitDrainSuppressionDepth = 0;
	#usagePreflightReadyForNextModelCall = false;
	#usagePreflightReadyModel: Model | undefined;
	#detachUsageBeforeQueueDequeue: (() => void) | undefined;
	#detachUsageBeforeModelCall: (() => void) | undefined;
	/**
	 * The run a user prompt started went live after the prompt sent what was due of the withheld prompt changes and
	 * wrote its hidden notices from what stayed withheld: the run's first model call carries what those notices say,
	 * so it releases nothing more unless the prompt cache entry lapsed since
	 * ({@link #releaseWithheldPromptChangesIfDue}); the next call does.
	 */
	#promptSentWithheldChanges = false;
	/** Claude account lane (`cred:<id>`/`key:<hash>`) that served the latest Anthropic request. */
	#anthropicSlowModeLane: string | undefined;
	/** `<lane>#<window>` of the wrap-up window this session already told the model about. */
	#anthropicWrapUpHinted: string | undefined;

	#transformContext: (messages: AgentMessage[], signal?: AbortSignal) => AgentMessage[] | Promise<AgentMessage[]>;
	#onPayload: SimpleStreamOptions["onPayload"] | undefined;
	#onResponse: SimpleStreamOptions["onResponse"] | undefined;
	/**
	 * Providers/models (`${provider}/${id}`) whose runtime context window has
	 * already been re-probed after their first successful inference this session,
	 * so a lazy-load local model (LM Studio JIT, llama.cpp cold start) is
	 * refreshed exactly once rather than on every response (#9001).
	 */
	#lazyContextRefreshed = new Set<string>();
	#onSseEvent: SimpleStreamOptions["onSseEvent"] | undefined;
	#sideStreamFn: StreamFn;
	#convertToLlm: (messages: AgentMessage[], model?: Model) => Message[] | Promise<Message[]>;
	#disconnectOwnedMcpManager: (() => Promise<void>) | undefined;

	readonly #ttsr: TtsrCoordinator;
	readonly #stats: SessionStatsTracker;

	/** One-shot flag for expected internal plan-mode aborts. Approval actions may
	 *  abort the post-approval continuation before compaction, execution, or
	 *  manual refinement. Consumed inside `#handleAgentEvent` for the matching
	 *  `message_end` + `stopReason: "aborted"`; callers clear it in `finally` so
	 *  it cannot leak into later unrelated aborts. */
	#planInternalAbortPending = false;
	#pendingAbortErrorId?: number;

	#postPromptTasks = new Set<Promise<unknown>>();
	#postPromptTasksPromise: Promise<void> | undefined = undefined;
	#postPromptTasksResolve: (() => void) | undefined = undefined;
	/**
	 * Records emitted via `#recordWithoutTurn` (not a run's input), so `#persistMessageEnd` does not mark
	 * `startedTurn`.
	 */
	readonly #withoutTurnRecords = new WeakSet<AgentMessage>();
	#postPromptTasksAbortController = new AbortController();
	/**
	 * Cancels each turn's pre-dispatch setup (memory-backend auto-recall and other awaited
	 * preparation in {@link #prepareAgentStart}) when {@link abort} runs. Bumping
	 * {@link #promptGeneration} only makes the cooperative `isCurrent()` checks return false; a
	 * blocking network recall cannot observe that until it resolves, so Esc would otherwise stall
	 * for the full recall timeout (issue #12668). Setups can overlap (a prompt, a hidden next-turn
	 * message's or a compaction continuation's prompt, an IRC wake, a turn-triggering custom
	 * message), so each keeps its own controller here while it runs.
	 */
	readonly #turnSetupAbortControllers = new Set<AbortController>();
	/**
	 * Deferred UI/RPC MCP discovery still in flight (see `sdk.ts`). A turn waits on it,
	 * bounded, so its system prompt already carries the MCP routes and instructions;
	 * otherwise the prompt changes on the next turn and the provider prompt cache misses.
	 */
	#pendingMCPDiscovery: Promise<void> | undefined;
	/**
	 * Startup-deferred extensions (see `startup-deferral.ts`): the loader binding
	 * them into this session, then its in-flight run once started. Submissions and
	 * turns await the run so the first request carries their tools and hooks.
	 */
	#deferredExtensionLoader: (() => Promise<void>) | undefined;
	#deferredExtensionLoad: Promise<void> | undefined;
	#activeAgentContinue: ActiveAgentContinue | undefined;
	#agentContinueSchedulerToken = 0;

	readonly #streamingEditGuard: StreamingEditGuard;
	readonly #loopGuards: LoopGuards;
	#promptInFlightCount = 0;
	/**
	 * Brackets owned by a client-submitted prompt (`#prompt`) only: claimed
	 * synchronously at submission, before any dispatch preprocessing await, and
	 * released when the dispatched turn settles. Autonomous in-flight runs —
	 * IRC wakes (`#wakeForIrc`), idle yield injections, scheduler continuations,
	 * agent-initiated turns, auto-continues, queued-hidden drains — raise
	 * `#promptInFlightCount` but not this, so steer admission
	 * (`joinActiveTurn`), the dispatch-live park, and the defer-client drain
	 * gate can key on real client ownership: a steer must never inject into a
	 * run whose output the client has no prompt turn for (its events would be
	 * dropped by the ACP host).
	 */
	#clientPromptInFlightCount = 0;
	/**
	 * Every dialog open and waiting for the user's answer, keyed by a per-wait
	 * id, in the order the dialogs opened. While any is open the computer turn
	 * is ended. The oldest is the one published and replayed: when it settles
	 * while others are still open, the next one is published in its place, so no
	 * surface keeps naming a dialog that is gone. `execution` is the run that
	 * claimed the call, when one did: its end withdraws the claim, so a dialog
	 * still open over a finished run stops naming a call another run may reuse.
	 */
	#openUserWaits = new Map<
		number,
		{ prompt: string; kind?: BlockedKind; toolCallId?: string; execution?: ToolExecution }
	>();
	#userWaitSeq = 0;
	/**
	 * The `user_wait_start` frame currently published for the open dialogs, kept
	 * so a surface that attaches mid-wait (a focus rebuild) can replay it;
	 * undefined while no dialog waits.
	 */
	#openUserWait: Extract<AgentSessionEvent, { type: "user_wait_start" }> | undefined;
	/** Whether the open dialogs ended a prompt's computer turn, which goes on once they settle. */
	#userWaitEndedTurn = false;
	/** True while a `user_wait_start` frame is being delivered, so a dialog a listener opens
	 *  republishes after the frame in flight rather than inside it — a later listener must never
	 *  see an older snapshot last. */
	#publishingUserWait = false;
	/** A publication that arrived while one was being delivered, to be recomputed after it. */
	#userWaitPublishPending = false;
	#inFlightEpoch = 0;
	#abortInProgress = false;
	/** Forced sends still unwinding, including while their pending agent_end is flushed. */
	#forcedQueuedMessageDeliveryCount = 0;
	/** In-flight {@link abort} calls (and {@link resume} interrupt handoffs, and IRC wakes and agent-initiated messages until they dispatch their turn); each settles after scheduling the turn that follows, which {@link waitForIdle} must observe. */
	#abortUnwinds = new Set<Promise<void>>();
	/** Submissions accepted by prompt()/promptCustomMessage()/sendCustomMessage() that have not
	 *  yet dispatched a turn, queued, or bailed. Preprocessing (manual-compaction wait, slash
	 *  commands, image normalization, vision description) runs before #promptInFlightCount is
	 *  incremented, so `isStreaming` alone cannot tell a host that a submission is admitted. */
	#admittedSubmissionCount = 0;
	#admittedSubmissionsSettled: PromiseWithResolvers<void> | undefined;
	/** Prompt preparation that can open a run, separate from settlement of local command handlers. */
	readonly #pendingRunSetups = new Set<PromptDispatchOutcome>();
	// Wire-level agent_end emission deferred until #promptInFlightCount drops to 0.
	// Internal extension hooks and post-emit work (auto-retry, auto-compaction, todo
	// checks in #handleAgentEvent) still fire on the original schedule — only the
	// `#emit(event)` that reaches external subscribers (rpc-mode stdout, ACP bridge,
	// Cursor exec, TUI listeners) is held back. Without this, a client that resumes
	// on `agent_end` can fire its next `prompt` before #promptWithMessage's finally
	#promptGeneration = 0;
	// abort() can finish in a message_end listener before queued settle work runs.
	#activeAgentPromptGeneration = this.#promptGeneration;
	/** Bumped by newSession()/switchSession() at the same point they clear the pending IRC/aside
	 *  queue (restored on a rolled-back switchSession()). A message-queueing call that spans an
	 *  await (image normalization, vision description) captures this before the await and checks
	 *  it again right before enqueueing into IrcBridge, so a record started for the outgoing
	 *  session cannot land in a different session's queue after the transition. Deliberately
	 *  distinct from #promptGeneration, which also changes on a plain abort() — asides must still
	 *  enqueue and fold/resume normally across an in-session interrupt, only a session identity
	 *  change should drop them. */
	#sessionGeneration = 0;
	/** Bumped by every user interrupt (abort with {@link USER_INTERRUPT_LABEL}), live run or not. */
	#userInterruptCount = 0;
	/** Extension asides sent with `triggerTurn`, each mapped to {@link #userInterruptCount} when it was sent. */
	readonly #turnRequestingAsides = new WeakMap<AgentMessage, number>();
	/** `triggerTurn` asides sent but not yet queued, folded or prompted (see {@link #admitTurnRequestingAside}). */
	readonly #admittedTurnRequestingAsides = new Set<TurnRequestingAsideAdmission>();
	/** Records out of every IRC queue and not yet given to a turn (see {@link RecordCustody}). */
	#recordsInCustody = 0;
	/** Records a turn already owns; its own end supersedes any open one (see {@link RecordCustody}). */
	#recordsInTurn = 0;
	/** Latest `session_init` of the transcript the model calls ran on; `init` is null when it has none. */
	#sessionInit: { sessionFile: string | undefined; init: PersistedSessionInit | null } | undefined;
	/** The generation changes switchSession has made and may still undo, each settling when its
	 *  switch commits or restores its previous generation on rollback. A switch started from
	 *  another one's hooks and not awaited outlives it, so they settle in any order: each switch
	 *  removes only its own (see #beginSessionGenerationChange), and every promise held here is
	 *  still pending. newSession never rolls its generation back, so it does not delay stale
	 *  aside/SDK calls. */
	readonly #pendingSessionGenerationChanges = new Set<Promise<void>>();
	/** Readiness barrier for the outermost session/transcript transition, including all
	 *  hooks and rollback reconciliation, independently of when its generation settles. */
	#sessionTransitionSettled: Promise<void> | undefined;
	#resolveSessionTransition: (() => void) | undefined;
	#sessionTransitionDepth = 0;
	/** Root of this session's transition tree: transitions requested from outside any running one queue on it. */
	readonly #sessionTransitionRoot: SessionTransitionTurn = {
		parent: undefined,
		nested: new Set(),
		childTail: Promise.resolve(),
		released: false,
	};
	/** Transitions requested from outside and not yet released (queued, running, or awaiting nested ones). */
	#queuedSessionTransitions = 0;
	/** Each using declaration disposes one depth, so nested transitions reuse this token. */
	readonly #sessionTransitionScope: Disposable = {
		[Symbol.dispose]: () => {
			if (--this.#sessionTransitionDepth !== 0) return;
			const resolve = this.#resolveSessionTransition;
			this.#sessionTransitionSettled = undefined;
			this.#resolveSessionTransition = undefined;
			resolve?.();
			// Deliveries held while the transcript was swapped go to whichever session it settled on.
			this.yieldQueue.requestIdleFlush();
		},
	};
	#promptSequence = 0;
	#postTurnHandoffSpeculation: { timestamp: number; completion: Promise<void> } | undefined;
	#pendingAgentEndEmit: AgentSessionEvent | undefined;
	#inFlightSettledCallbacks: Array<() => void | Promise<void>> = [];
	#sessionStopContinuationCount = 0;
	#sessionStopHookActive = false;
	#obfuscator: SecretObfuscator | undefined;
	/** Last `skillful` value applied to this session; dedupes {@link setSkillful} and its setting watch. */
	#skillfulApplied = false;
	#checkpointState: CheckpointState | undefined = undefined;
	#pendingRewindReport: string | undefined = undefined;
	#lastCompletedRewind: CompletedRewindState | undefined = undefined;
	#rewoundToolResultIds = new Set<string>();
	#lastSuccessfulYieldToolCallId: string | undefined = undefined;
	/**
	 * Sticky across an in-flight prompt run: a successful `yield` makes the run
	 * terminal for execution purposes, so any trailing empty/aborted assistant
	 * stop must NOT trigger empty-stop/unexpected-stop/compaction continuations.
	 * Cleared before every new prompt turn so the next turn evaluates cleanly.
	 */
	#yieldTerminationPending = false;
	#synchronouslyTerminatedYieldToolCallIds = new Set<string>();
	#providerSessionState = new Map<string, ProviderSessionState>();
	/**
	 * Instruction-section notices sent on earlier questions of a keyed side conversation (such as a `/btw` topic),
	 * keyed by the session and the topic ({@link EphemeralTurnOptions.topicId}), not by the provider lineage, which a
	 * failed or cancelled turn rotates. Follow-ups replay each earlier turn's notices in their original position and
	 * append new notices at the current question's boundary instead of rewriting the prefix before earlier turns. The
	 * base's last message object is this process's check that the base is the one they were computed against.
	 */
	#sideConversationNotices = new Map<
		string,
		{ notices: SideConversationNotices; baseLastMessage: AgentMessage | undefined }
	>();
	/** The session's record of the fallbacks {@link #providerSessionState} keeps. */
	readonly #providerFallbacks: ProviderFallbackRecord;
	readonly #cacheWarmer: CacheWarmer | undefined;
	/** The main loop's date/cwd reminder injector, told of each compaction. */
	readonly #dateCwdReminder: DateCwdReminderInjector | undefined;
	/** Transcript the warmer was last armed for: its confirmed entry describes no other transcript. */
	#promptCacheArmSessionId: string | undefined;
	/** Each armed main-loop request's dispatch hook, keyed by the context it was armed with. */
	readonly #promptCacheDispatch = new WeakMap<Context, () => void>();
	/**
	 * The newest main-loop request, recorded with or without a warmer: a side request repeats that request's prefix
	 * only while none of it changed (see {@link promptCacheExpiresAt}); the warmer compares against its shape; a provider
	 * fallback recounts its tools ({@link #onProviderFallback}). It holds a copy of the messages until dispose releases
	 * memory.
	 */
	#lastRequestArm: PromptCacheArm | undefined;
	/** {@link #promptCacheShape} for the inputs it was last built from. */
	#promptCacheShapeMemo:
		| {
				model: Model | undefined;
				systemPrompt: unknown;
				kimiApiFormat: SimpleStreamOptions["kimiApiFormat"];
				shape: PromptCacheShape;
		  }
		| undefined;
	/** {@link #branchPromptCacheObservation}'s fold of the current branch view. */
	#branchPromptCacheScan: BranchPromptCacheScan | undefined;
	#hindsightSessionState: HindsightSessionState | undefined = undefined;
	readonly #memory: SessionMemory;
	readonly rawSseDebugBuffer: RawSseDebugBuffer;

	#resetPromptMaintenanceState(): void {
		this.#recovery.resetForNewPrompt();
		this.#maintenance.resetForNewPrompt();
		this.#yieldTerminationPending = false;
	}

	#acquirePowerAssertion(): void {
		if (isBunTestRuntime()) return;
		if (this.#powerAssertion) return;
		const options = powerAssertionOptions(cfgPowerSleepPrevention.get(this.settings));
		if (!options) return;
		this.#powerAssertion = startPowerAssertion(options);
	}

	#releasePowerAssertion(): void {
		const assertion = this.#powerAssertion;
		this.#powerAssertion = undefined;
		if (!assertion) return;
		try {
			assertion.stop();
		} catch (error) {
			logger.warn("Failed to release power assertion", { error: String(error) });
		}
	}

	/** Suspend turn-scoped sleep prevention only once the agent has actually parked. */
	#onAgentPauseChange(paused: boolean): void {
		if (paused) {
			this.#releasePowerAssertion();
			this.#endComputerTurn();
		} else if (this.#promptInFlightCount > 0) {
			this.#acquirePowerAssertion();
			this.#resumeComputerTurn();
		}
	}

	#beginInFlight(): number {
		this.#promptInFlightCount++;
		if (this.#promptInFlightCount === 1) {
			this.#acquirePowerAssertion();
			this.#beginComputerTurn();
		}
		return this.#inFlightEpoch;
	}

	#endInFlight(epoch: number, onSettled?: () => void | Promise<void>): void {
		if (onSettled) this.#inFlightSettledCallbacks.push(onSettled);
		// Abort has already taken an earlier epoch's bracket out of the count, so its late finalizer leaves the
		// count to a newer turn; with none in flight it still settles, since a turn begun while abort() was
		// finishing has its bracket reset by it and ends here.
		if (epoch === this.#inFlightEpoch) this.#promptInFlightCount = Math.max(0, this.#promptInFlightCount - 1);
		if (this.#promptInFlightCount !== 0) return;
		// No run is in flight, whichever path started it: the hook prompt a preparation set for that run (one a queued
		// batch it took set too) no longer governs what a rebuild sends.
		this.#tools.clearTurnSystemPromptOverride();
		this.yieldQueue.requestIdleFlush();
		this.#releasePowerAssertion();
		this.#endComputerTurn();
		this.#flushPendingAgentEnd();
		this.#maybeFinishDeferredAgentEnd();
		// The in-flight bracket drained: wake steers parked on a dispatch that
		// settled without ever going live (setup failure, abort, disposal) —
		// they re-check liveness and keep their content.
		this.#wakeDispatchLiveWaiters();
		if (this.#inFlightSettledCallbacks.length === 0) {
			this.#drainStrandedQueuedMessages();
			return;
		}
		void this.#flushInFlightSettledCallbacks().finally(() => this.#drainStrandedQueuedMessages());
	}

	/**
	 * Runs `dialog`, which waits for the user's answer (`ask`, a tool approval, an extension prompt), with the
	 * computer turn ended, so an unattended Mac sleeps and locks on its own timer rather than showing the pending
	 * question. Once the last open dialog settles, if a prompt is still in flight, the turn goes on: the run still active
	 * in it (a dialog can be that run's control confirmation) and later runs hold the display again. While it is open,
	 * the agent counts as blocked on the user ({@link USER_AWAIT_ID}), so a peer's wait for its reply ends.
	 *
	 * `prompt` names what is being asked and `options.kind` classifies it (an
	 * approval of an operation, or a question). The bracket is published as
	 * `user_wait_start`/`user_wait_end` so every surface that shows run state —
	 * the terminal title a tmux pane shows, the OSC 7501 record, an RPC host —
	 * reports a session waiting for a person instead of one still working, and
	 * names what it waits on even when it attached after the dialog opened.
	 * Both are optional because this method is public API: an SDK caller written
	 * against the one-argument signature keeps compiling, and its wait is
	 * published under {@link UNNAMED_USER_WAIT_PROMPT} rather than as a frame
	 * with no `prompt`, which a strict wire decoder would reject.
	 */
	async waitForUser<T>(
		dialog: () => Promise<T>,
		prompt?: string,
		options?: { kind?: BlockedKind; toolCallId?: string; toolCallExecution?: ToolExecution; toolCallOwned?: boolean },
	): Promise<T> {
		const waitId = ++this.#userWaitSeq;
		if (this.#openUserWaits.size === 0) {
			this.#userWaitEndedTurn = this.#promptInFlightCount > 0;
			this.#endComputerTurn();
		}
		const releaseUserHold = this.#agentId
			? this.#agentRegistry?.awaits.hold(this.#agentId, [USER_AWAIT_ID], { interruptible: false })
			: undefined;
		const claim = this.#owningToolCall(options);
		this.#openUserWaits.set(waitId, {
			prompt: prompt ?? UNNAMED_USER_WAIT_PROMPT,
			...(options?.kind ? { kind: options.kind } : {}),
			...claim,
		});
		// The claim expires with the run that made it, not with whatever publishes next: a surface
		// replaying the last frame must never read a call this dialog no longer speaks for.
		const dropClaimWatch = claim?.execution
			? onToolExecutionEnd(claim.execution, () => this.#publishOpenUserWait())
			: undefined;
		this.#publishOpenUserWait();
		try {
			return await dialog();
		} finally {
			releaseUserHold?.();
			dropClaimWatch?.();
			this.#openUserWaits.delete(waitId);
			if (this.#openUserWaits.size === 0) {
				this.#openUserWait = undefined;
				this.#emit({ type: "user_wait_end" });
				if (this.#promptInFlightCount > 0) {
					if (!this.#userWaitEndedTurn) this.#beginComputerTurn();
					else this.#resumeComputerTurn();
				}
			} else {
				// The dialog that was named may be the one that just settled, and
				// so may one that was never published: the oldest still open takes
				// its place, and the published calls lose the one that went.
				this.#publishOpenUserWait();
			}
		}
	}

	/**
	 * What a dialog is recorded against. A caller that names the call it is asking about asserts
	 * that about this moment and is taken at its word. A dialog from a `ui` handed to one call
	 * carries the run that `ui` belongs to, and belongs to that run alone: when the run is over, or
	 * when no run of its call was ever found, the dialog names no call rather than borrowing the
	 * one executing around it. With neither, the run that raised the dialog is read from the async
	 * context the loop binds around `tool.execute`: a host that opens its own approval through the
	 * plain `waitForUser` therefore still says which call owes the answer, without naming it and
	 * without anyone reading its words.
	 *
	 * Everything here is scoped to this session's agent and to one run. Two agents in a process can
	 * hold the same call id at once; an interrupted call that `retry` runs again is a new run of
	 * the same id; and work that outlives a run (a timer a tool left behind) sees that run finished
	 * and claims no call. The call being executed need not have been announced yet: the loop
	 * buffers `tool_execution_start` while `execute` already runs, which is how a host's own
	 * approval opens before its call is announced.
	 */
	#owningToolCall(
		options: { toolCallId?: string; toolCallExecution?: ToolExecution; toolCallOwned?: boolean } | undefined,
	): { toolCallId: string; execution?: ToolExecution } | undefined {
		const owner = this.agent;
		const named = options?.toolCallId;
		if (named !== undefined) {
			// Pair a named call with the run that is making the claim, when there is one, so the
			// claim expires with that run rather than with the turn.
			const executing = currentToolExecution(owner);
			return executing?.toolCallId === named ? { toolCallId: named, execution: executing } : { toolCallId: named };
		}
		if (options?.toolCallOwned || options?.toolCallExecution) {
			// Only this agent's own run: another agent's call of the same id, and an executor bound
			// to no agent, are not this session's to answer for. A `ui` whose run is over, or which
			// never found one, claims nothing — the run executing around it is not its.
			const captured = options.toolCallExecution;
			const mine = captured?.owner === owner && typeof captured?.toolCallId === "string";
			return mine && !captured.finished ? { toolCallId: captured.toolCallId, execution: captured } : undefined;
		}
		const executing = currentToolExecution(owner);
		return executing === undefined ? undefined : { toolCallId: executing.toolCallId, execution: executing };
	}

	/**
	 * Publish the oldest open dialog as the session's wait, beside every tool call whose dialog is
	 * open, unless the same question over the same calls is already published. A second dialog
	 * opening behind the first does not change what is asked, but it does change which calls are
	 * waiting, and a surface tracking a call needs that: a younger dialog's call can be answered
	 * without the oldest dialog's words ever changing. The first settling behind a second
	 * republishes too, so no surface keeps reporting a dialog that is gone, a classification that
	 * belongs to one, or a call whose own wait has ended.
	 *
	 * Delivery is one frame at a time. A listener that opens a dialog while handling a frame would
	 * otherwise have the newer snapshot delivered inside the older one, leaving every listener
	 * after it reading a list that omits a call still open — which says that call was answered.
	 * Such a publication is recomputed and delivered after the frame in flight.
	 */
	#publishOpenUserWait(): void {
		if (this.#publishingUserWait) {
			this.#userWaitPublishPending = true;
			return;
		}
		const frame = this.#openUserWaits.values().next().value;
		if (frame === undefined) return;
		// A dialog whose claiming run has ended keeps standing, but stops naming its call: the id
		// is free for another run, and saying this dialog is that run's would hand one run's answer
		// to another.
		const toolCalls = [...this.#openUserWaits.values()]
			.map(open => (open.execution?.finished ? undefined : open.toolCallId))
			.filter((id): id is string => id !== undefined);
		const published = this.#openUserWait;
		const samePrompt = frame.prompt === published?.prompt && frame.kind === published?.kind;
		const sameCalls =
			toolCalls.length === (published?.toolCalls?.length ?? 0) &&
			toolCalls.every((id, index) => id === published?.toolCalls?.[index]);
		if (published !== undefined && samePrompt && sameCalls) return;
		this.#openUserWait = {
			type: "user_wait_start",
			prompt: frame.prompt,
			...(frame.kind ? { kind: frame.kind } : {}),
			...(toolCalls.length > 0 ? { toolCalls } : {}),
		};
		this.#publishingUserWait = true;
		try {
			this.#emit(this.#openUserWait);
		} finally {
			this.#publishingUserWait = false;
		}
		if (this.#userWaitPublishPending) {
			this.#userWaitPublishPending = false;
			this.#publishOpenUserWait();
		}
	}

	/**
	 * Computer runs keep the display awake until {@link #endComputerTurn}. Only a top-level session marks turns: a
	 * subagent's turn can end mid-way through its parent's, so its runs keep the native grace period instead.
	 */
	#beginComputerTurn(): void {
		if (this.#agentKind !== "main" || this.#openUserWaits.size > 0) return;
		beginComputerTurnForOwner(this.#eval.getKernelOwnerId());
	}

	/** Continues a turn whose display hold a dialog or pause released, re-holding the display for its active run. */
	#resumeComputerTurn(): void {
		if (this.#agentKind !== "main" || this.#openUserWaits.size > 0) return;
		resumeComputerTurnForOwner(this.#eval.getKernelOwnerId());
	}

	#endComputerTurn(): void {
		if (this.#agentKind !== "main") return;
		endComputerTurnForOwner(this.#eval.getKernelOwnerId());
	}

	async #flushInFlightSettledCallbacks(): Promise<void> {
		const callbacks = this.#inFlightSettledCallbacks;
		this.#inFlightSettledCallbacks = [];
		for (const callback of callbacks) {
			try {
				await callback();
			} catch (error) {
				logger.warn("In-flight settle callback failed", { error: String(error) });
			}
		}
	}

	/** A steer/follow-up can land after the agent loop's final queue poll, or
	 *  after an abort stops an auto-continued queued turn. In both cases the
	 *  agent-core queue still owns the message, but no loop is left to poll it.
	 *  Runs whenever the session settles; the guard makes it a no-op when the
	 *  queue was consumed normally or a new turn already started. */
	#drainStrandedQueuedMessages(): void {
		if (this.#abortInProgress) return;
		// Session transitions (newSession/`/new`, compact, model-switch, session-switch,
		// dispose) call #disconnectFromAgent() BEFORE `await abort()`, so abort's own
		// finally lands here with no listener attached. Auto-resuming now would snapshot
		// the still-old context (the transition hasn't reached agent.reset() yet), start a
		// stale provider turn that races the reset, and — once reconnected — append its
		// output to the fresh session (issue #5800). A disconnected session never owns the
		// queue: the transition does. newSession/switchSession drop the queue (reset /
		// clearAllQueues), so nothing survives; compaction preserves it and re-drains itself
		// after #reconnectToAgent (see compact()'s finally); an explicit prompt flushes it
		// in every case.
		if (this.#unsubscribeAgent === undefined) return;
		// A concern steered into a resumed streaming run after a user interrupt can
		// strand at the turn tail (steered past the loop's final boundary poll). While
		// that interrupt's suppression is still in effect, reclaim such advisor steers
		// as visible advice once idle — mirroring abort's #extractInterruptedQueuedMessages —
		// so they neither auto-resume the run the user stopped (a queued steer that is
		// not a next-run steer otherwise bypasses the latch in #canAutoContinueForFollowUp)
		// nor linger to flush at the next prompt. Real user steers/follow-ups are left untouched.
		if (this.#advisors.autoResumeSuppressed && !this.isStreaming) {
			for (const card of this.#extractQueuedAdvisorCards()) {
				this.#preserveAdvisorCard(card);
			}
		}
		this.#scheduleQueuedMessageDrain();
		this.#resumeStrandedIrcAsides();
	}

	/** IRC records that arrive after the loop's final aside poll — or while an abort skipped that
	 *  poll — land in pending IRC queues with no loop left to drain them; the queued-message drain's
	 *  gate (#hasDrainableQueuedMessages()) does not count peer IRC interrupts. Once idle, wake a turn
	 *  so the agent responds to the peer. Skip only when a queued steer/follow-up will itself drive a
	 *  resume turn whose aside poll already consumes these (no double-wake). */
	#resumeStrandedIrcAsides(): void {
		// One bracket over every exit, drain or not. Each guard below leaves the records somewhere
		// — a queue, a fold, a wake, a client's next turn — and the single release asks the one
		// question about all of them, so a resume that refuses can neither leave an open
		// `agent_end` behind it nor publish one another carrier still owes.
		const custody = this.#takeRecordCustody();
		try {
			if (
				this.#modeExitDrainSuppressionDepth > 0 ||
				this.#isDisposed ||
				this.isStreaming ||
				!this.#irc.hasPending()
			) {
				return;
			}
			// A pooled yield contract means a pool turn owns this worker (installed,
			// dispatching, or dispatch-imminent). Waking here would either emit keyed
			// yields against its items or re-queue into the deferral path forever, so
			// leave the records pending until the contract clears.
			if (this.#workPoolYieldItems.length > 0) {
				return;
			}
			// Session transitions call #disconnectFromAgent() BEFORE `await abort()`, and only bump
			// #sessionGeneration/clear the IRC queue several awaits later once they reach agent.reset().
			// A normalization await that resolves in that gap sees an unchanged generation and an idle,
			// non-streaming session, so without this guard it would wake/fold into the still-old context
			// and race the transition's own reset — same rationale as #drainStrandedQueuedMessages.
			if (this.#unsubscribeAgent === undefined) return;
			// The last run ended on a route stop: a wake now would end on it again (see #routeStopped).
			if (this.#routeStopped) return;
			// An ACP client that defers agent-initiated turns owns the turn lifecycle: with no client
			// prompt in flight it can neither show nor cancel a turn started here, and ACP v1 cannot
			// represent one after its client turn ended. Leave the records queued, as the aside branches
			// of #dispatchCustomMessage do; the client's next turn takes them at its first aside poll.
			if (this.#acpDefersAgentInitiatedTurns()) return;
			if (this.#canAutoContinueForFollowUp()) return;
			// Parked wake records resume alongside ordinary stranded asides; they were
			// already decided wake-intended at deferral time. From the drain until the release the
			// records are in no queue, so only this bracket can see what they still owe.
			const records = [...this.#irc.drainDeferredWakes(), ...this.#irc.drainPending()];
			const wake = this.#foldStrandedIrcAsidesBeforeWake(records);
			if (wake.length > 0) this.#wakeForIrc(wake);
		} finally {
			custody.release();
		}
	}

	/**
	 * A transition that has disconnected the agent but not yet bumped `#sessionGeneration` owns the
	 * records left in the IRC queues: its bump discards them ({@link #discardOutgoingIrcRecords})
	 * and a rollback restores them without draining. Resume once the transition settles, so a
	 * restored record waits for a turn of its own instead of for the next unrelated prompt. A
	 * commit leaves no record and no turn, so the decision below publishes the end an earlier run
	 * held open for the turn they promised; the generation tells the two apart, because a rollback
	 * restores it and its records still wake.
	 */
	#resumeIrcRecordsAfterSessionTransition(sessionGeneration: number): void {
		void this.waitForSessionTransition()
			.then(async () => {
				if (await this.#sessionGenerationChanged(sessionGeneration)) return;
				this.#resumeStrandedIrcAsides();
			})
			.catch(error => logger.warn("IRC record resume after a session transition failed", { error: String(error) }))
			// Every way out of the wait — the records went with a committed transcript, they woke,
			// they folded, or the wait itself failed — ends here, so none of them can leave the end
			// they carried open. A record that still wakes, or a wake that now holds them, makes
			// this a no-op.
			.finally(() => this.#settleCancelledContinuation());
	}

	/**
	 * Hands one aside record to a transition that has disconnected the agent, from any
	 * {@link #dispatchCustomMessage} branch that can no longer deliver it itself. The
	 * `triggerTurn` marker travels with it: without it a restored record is an ordinary aside,
	 * which plan mode or an earlier interrupt's suppression folds instead of giving it the turn it
	 * was promised ({@link #strandedRecordWakes}).
	 */
	#parkAsideForSessionTransition(
		record: AgentMessage,
		options: { triggerTurn: boolean; userInterruptCount: number; sessionGeneration: number },
	): void {
		if (options.triggerTurn) this.#turnRequestingAsides.set(record, options.userInterruptCount);
		this.#irc.queueAside([record]);
		this.#resumeIrcRecordsAfterSessionTransition(options.sessionGeneration);
	}

	/** Folds the records ahead of the first one that starts a turn (#strandedRecordWakes) into
	 *  context and returns that record with every record after it, for one turn: records keep the
	 *  order IrcBridge queued them in. Returns nothing to wake when no record starts a turn. */
	#foldStrandedIrcAsidesBeforeWake(records: AgentMessage[]): AgentMessage[] {
		const firstWake = records.findIndex(record => this.#strandedRecordWakes(record));
		const foldCount = firstWake < 0 ? records.length : firstWake;
		this.#recordWithoutTurn(records.slice(0, foldCount));
		return records.slice(foldCount);
	}

	/** Whether a stranded IRC/aside record starts a turn, or folds into context when no earlier record starts one. */
	#strandedRecordWakes(record: AgentMessage): boolean {
		// An extension aside sent with `triggerTurn` asked for a turn, the way a steer or follow-up
		// with `triggerTurn` does. It gets one unless a user interrupt happened after it was sent;
		// an earlier interrupt still in effect, or plan mode, does not fold it.
		const requestedAtInterruptCount = this.#turnRequestingAsides.get(record);
		if (requestedAtInterruptCount !== undefined) {
			// A user interrupt since the send folds it, whether or not that interrupt latched
			// suppression: since #17243 an Esc on an idle session latches none, and the gates below
			// would then start the very turn the user stopped.
			return requestedAtInterruptCount === this.#userInterruptCount;
		}
		// Plan mode: fold stranded IRC asides into context without waking an
		// autonomous turn. Convergence to ask/resolve stays user-driven.
		if (this.#planModeState?.enabled) return false;
		// A user interrupt is still in effect (it reclaimed advisor cards, and an
		// editor-restoring one recorded the visible agent work it withdrew, to keep the run
		// the user stopped from auto-resuming). Only a real peer IRC message justifies waking a fresh
		// turn here; extension/user asides fold into context like plan mode above,
		// staying user-driven until the next deliberate prompt.
		if (this.#advisors.autoResumeSuppressed) return record.role === "custom" && record.customType === "irc:incoming";
		return true;
	}

	/** Append messages to the transcript without starting a turn; the next turn sends them to the
	 *  model. Used for stranded IRC/extension asides (the records #foldStrandedIrcAsidesBeforeWake
	 *  folds), advisor cards, and messages an interrupt records. All records
	 *  (custom and non-custom alike) route through emitExternalEvent so message_end both appends to
	 *  context and notifies event listeners — #persistMessageEnd handles custom-role persistence
	 *  (sessionManager.appendCustomMessageEntry) from that event, and a displayable custom aside that
	 *  went stranded mid-stream gets the message_end its sender's rebuild-skip decision expects
	 *  (extension-ui-controller's #applyCustomMessageDisplay). A background delivery's receipt settles
	 *  here, where its record reaches the transcript. */
	#recordWithoutTurn(records: readonly AgentMessage[]): void {
		if (records.length === 0) return;
		if (!this.#unsubscribeAgent) {
			this.#discardIrcRecords(records, new Error(RECORDS_LEFT_WITH_SESSION));
			return;
		}
		const replacements = this.#prepareInputMessages(records);
		const settled = this.#settleInputMessages(records);
		this.#onInputMessagesEmitted(records, replacements);
		const emit = (record: AgentMessage): void => {
			this.#withoutTurnRecords.add(record);
			this.agent.emitExternalEvent({ type: "message_start", message: record });
			this.agent.emitExternalEvent({ type: "message_end", message: record });
			commitRecordReceipts([record]);
		};
		for (const record of records) {
			const replacement = settled?.get(record) ?? replacements?.get(record);
			if (replacement) {
				for (const message of replacement) emit(message);
			} else {
				emit(record);
			}
		}
	}

	/** Re-validates a #sessionGeneration snapshot captured before an aside/SDK call's await.
	 *  A mismatch alone does not mean the record's source session is gone —
	 *  switchSession() restores the exact prior generation on rollback — so wait out any in-flight
	 *  generation change (#pendingSessionGenerationChanges) and recheck rather than discarding immediately.
	 *  Returns true when the caller should drop its record (no in-flight transition to wait for, or
	 *  the generation is still different once one settles); false once the generation matches again. */
	async #sessionGenerationChanged(sessionGeneration: number): Promise<boolean> {
		while (this.#sessionGeneration !== sessionGeneration) {
			if (this.#pendingSessionGenerationChanges.size === 0) return true;
			// Every change held here is still pending, so each pass waits for a real settle: the loop
			// cannot spin on a settled promise, which would starve the event loop and every timer.
			await Promise.race(this.#pendingSessionGenerationChanges);
		}
		return false;
	}

	/**
	 * Records a generation change a switch may still undo, for {@link #sessionGenerationChanged}.
	 * The switch settles it once it commits or restores the previous generation; disposing settles
	 * it too, so no exit path leaves it pending for good.
	 */
	#beginSessionGenerationChange(): Disposable & { settle: () => void } {
		const change = Promise.withResolvers<void>();
		this.#pendingSessionGenerationChanges.add(change.promise);
		const settle = (): void => {
			this.#pendingSessionGenerationChanges.delete(change.promise);
			change.resolve();
		};
		return { settle, [Symbol.dispose]: settle };
	}

	/** Fire-and-forget wake turn for incoming IRC — idle delivery and stranded-aside resume both
	 *  route here. Wrapped in #beginInFlight/#endInFlight so the turn is tracked and its settle
	 *  re-drains anything that stranded during it.
	 *
	 *  The wake takes custody of its records for its whole run. From here they are in no IRC
	 *  queue, so {@link #ircContinuationOwed} can no longer see the `agent_end` they carry as a
	 *  pending record — the custody stands in for them, which is both why no other path may decide
	 *  that end while the wake lives and why the single release below is where it is decided.
	 *  Every way {@link #runIrcWake} can end reaches that release: a park, a drop, a deferral, an
	 *  interrupt that folds the records, a prompt that fails. */
	#wakeForIrc(wakeRecords: AgentMessage[]): void {
		const custody = this.#takeRecordCustody();
		void this.#runIrcWake(wakeRecords, custody)
			.catch(error => logger.warn("IRC wake failed before its turn", { error: String(error) }))
			.finally(() => custody.release());
	}

	/** The body of one {@link #wakeForIrc}; see that method for the custody contract. A user
	 *  interrupt may have intentionally left a follow-up queued behind an invalid tail (seam #5);
	 *  the wake turn's loop would otherwise drain it, so park the follow-up queue across the wake
	 *  and restore it after. It stays queued post-wake because #canAutoContinueForFollowUp
	 *  suppresses follow-up auto-resume while a user interrupt is in effect, even though the wake
	 *  left a provider-valid tail. */
	async #runIrcWake(wakeRecords: AgentMessage[], custody: RecordCustody): Promise<void> {
		if (this.#modeExitDrainSuppressionDepth > 0) {
			this.#irc.queueAside(wakeRecords);
			return;
		}
		// The owner has not prompted the assignment yet: a wake turn now would run on the
		// system prompt alone and the assignment would then lose the prompt race (#17587).
		// Parent records ride the first prompt's turn (#promptWithMessage flushes asides);
		// a peer's keep a wake turn of their own once that run allows it, as under a hold.
		if (this.#ircAwaitingAssignment) {
			for (const record of wakeRecords) {
				if (this.#irc.isPeerMessage(record)) this.#irc.queueDeferredWake([record]);
				else this.#irc.queueAside([record]);
			}
			return;
		}
		// Compaction replaces history without this wake owning the turn. Wait without
		// claiming the session, then decide afresh; the records remain in this closure.
		const contextReplacement = this.#maintenance.waitForContextReplacement();
		if (contextReplacement) {
			const promptGeneration = this.#promptGeneration;
			const sessionGeneration = this.#sessionGeneration;
			this.#ircWakesAwaitingCompaction++;
			this.#parkedIrcWakes.add(wakeRecords);
			this.#notifyIrcWakeHolds();
			try {
				await contextReplacement;
				// A transition (/new, /clear, a switch) aborts long before it replaces the transcript, so
				// let it settle first: only then does the session generation say which transcript is live.
				if (this.isSessionTransitioning) await this.waitForSessionTransition();
				// The transcript these records were sent to was replaced (/new, /clear, a switch): drop them with it.
				if (
					this.#sessionGeneration !== sessionGeneration &&
					(await this.#sessionGenerationChanged(sessionGeneration))
				) {
					this.#discardIrcRecords(wakeRecords, new Error(RECORDS_LEFT_WITH_SESSION));
					return;
				}
				// The record can be withdrawn while either wait above holds the wake.
				if (wakeRecords.length === 0) return;
				if (this.#isDisposed) {
					this.#discardIrcRecords(wakeRecords, new Error(RECORDS_LEFT_WITH_DISPOSED_SESSION));
					return;
				}
				this.#parkedIrcWakes.delete(wakeRecords);
				if (this.hasAdmittedSubmission) {
					// Input admitted during the compaction goes first. Prompt setup folds pending IRC
					// into its turn; whatever is still pending once it settles wakes as usual.
					this.#irc.queueAside(wakeRecords);
					await this.waitForAdmittedSubmissions();
					this.#resumeStrandedIrcAsides();
					return;
				}
				if (this.#promptGeneration !== promptGeneration) {
					// An abort during the wait never saw this wake start, so it does not cancel it: the records
					// take the stranded-aside path, which wakes for IRC messages as a delivery right after the
					// abort would, and folds other asides while the user's interrupt holds.
					this.#irc.queueAside(wakeRecords);
					this.#resumeStrandedIrcAsides();
					return;
				}
				this.#wakeForIrc(wakeRecords);
			} catch (error) {
				if (this.#parkedIrcWakes.has(wakeRecords)) this.#discardInputReservations(wakeRecords);
				logger.warn("IRC wake after compaction failed", { error: String(error) });
			} finally {
				this.#parkedIrcWakes.delete(wakeRecords);
				this.#ircWakesAwaitingCompaction--;
				this.#notifyIrcWakeHolds();
			}
			return;
		}
		// While a driven run holds wakes, its monitor would take this turn's answer
		// as the run's result: park a non-parent message for a turn of its own.
		let records = wakeRecords;
		if (this.#ircWakeHolds > 0) {
			const held = records.filter(record => this.#irc.isPeerMessage(record));
			if (held.length > 0) {
				this.#irc.queueDeferredWake(held);
				// Classify what is left again: a record that only rode a held peer's wake folds.
				records = this.#foldStrandedIrcAsidesBeforeWake(records.filter(record => !this.#irc.isPeerMessage(record)));
				if (records.length === 0) return;
			}
		}
		// Park only a *blocked* follow-up (one a user interrupt is intentionally holding); an
		// already-resumable follow-up can ride the wake turn normally without reordering.
		const parkedFollowUps =
			this.agent.peekSteeringQueue().length === 0 &&
			this.agent.peekFollowUpQueue().length > 0 &&
			!this.#canAutoContinueForFollowUp()
				? [...this.agent.peekFollowUpQueue()]
				: [];
		const parkedQueueDrainBlocked = parkedFollowUps.length > 0 && this.#queuedMessageDrainBlocked;
		if (parkedFollowUps.length > 0) {
			this.#holdQueuedMessages(parkedFollowUps, "followUp");
			this.agent.replaceQueues([...this.agent.peekSteeringQueue()], []);
			if (parkedQueueDrainBlocked) this.#queuedMessageDrainBlocked = false;
		}
		// The wake observer is attached only once prompt ownership is won below: a
		// deferred wake runs no turn, so observing it would capture the next
		// turn's yield/output and relay it as this wake's reply.
		let observation: TurnObservation | undefined;
		this.#resetPromptMaintenanceState();
		// Capture the generation before the wake so its post-prompt recovery wait
		// bails the instant an abort (which bumps #promptGeneration) supersedes
		// this wake — otherwise the wait would follow a successor turn (a queued
		// follow-up or another stranded IRC wake started by abort cleanup),
		// delaying the observation's finish and mis-attributing the successor's RPC
		// progress to this now-dead wake monitor.
		const generation = this.#promptGeneration;
		// Captured with the records: a session transition that commits during the wait below owns
		// them no more, and a user interrupt during it folds them (both rechecked before dispatch).
		const sessionGeneration = this.#sessionGeneration;
		const userInterruptCount = this.#userInterruptCount;
		const releaseOpeners = this.#trackRunOpeners(records);
		const inFlightEpoch = this.#beginInFlight();
		// waitForIdle() reads a pending unwind as busy. Hold one until the turn is dispatched or the wake gives up on it,
		// so a host that waits for idle after the delivery never mistakes the turn's preparation for the end of the wake.
		const dispatch = Promise.withResolvers<void>();
		this.#abortUnwinds.add(dispatch.promise);
		const dispatched = (): void => {
			if (this.#abortUnwinds.delete(dispatch.promise)) dispatch.resolve();
		};
		let turnError: unknown;
		let prepared = false;
		// An abort ends the wake's waits and hooks at once, as it ends a prompt's setup, from here until its preparation
		// ends.
		const setupAbort = new AbortController();
		this.#turnSetupAbortControllers.add(setupAbort);
		try {
			// A pooled-turn yield transition (item-set mutation + prompt rebuild) may be
			// in flight when the wake lands. Starting the turn on the stale prompt would
			// advertise one yield schema while the runtime enforces the other, so join
			// the transition before building the turn from a consistent contract.
			await this.whenWorkPoolYieldSettled();
			// The turn applies the extensions' system prompt, as every run start does. Its preparation awaits, so it runs
			// before the checks below, and it commits right before the dispatch.
			let preparation: QueuedMessagePreparation;
			try {
				preparation = await this.#prepareAgentStart(
					records[0],
					"",
					undefined,
					generation,
					setupAbort.signal,
					"direct",
					"wake",
				);
			} catch (error) {
				// The records keep their place in the transcript, without a turn.
				this.#recordWithoutTurn(records);
				throw error;
			} finally {
				this.#turnSetupAbortControllers.delete(setupAbort);
			}
			// A session transition (/new, switchSession) can commit during the wait above: it
			// clears the IRC queues and bumps #sessionGeneration so the outgoing transcript's
			// records stay out of the new one. These records left those queues before the wait,
			// so drop them here instead of prompting them into the new session. A rolled-back
			// switch restores the generation, so wait that transition out before deciding.
			if (
				this.#sessionGeneration !== sessionGeneration &&
				(await this.#sessionGenerationChanged(sessionGeneration))
			) {
				releaseOpeners?.();
				logger.debug("IRC wake turn dropped with its session");
				this.#discardIrcRecords(records, new Error(RECORDS_LEFT_WITH_SESSION));
				return;
			}
			// A dispose during the wait above leaves no turn to take the records: a disposed session resumes none,
			// and its own discard of what its queues held may have run already. Discard them here.
			if (this.#isDisposed) {
				this.#discardIrcRecords(records, new Error(RECORDS_LEFT_WITH_DISPOSED_SESSION));
				return;
			}
			// A transition that disconnected the agent has not reached its reset yet: leave the
			// records queued, where it clears them on success and restores them on rollback. A
			// pooled contract still owns this worker, so park them where its turns cannot flush
			// them unobserved, exactly as the pooled branch below and the AgentBusyError path do.
			if (this.#unsubscribeAgent === undefined) {
				releaseOpeners?.();
				if (this.#workPoolYieldItems.length > 0) this.#irc.queueDeferredWake(records);
				else this.#irc.queueAside(records);
				this.#resumeIrcRecordsAfterSessionTransition(sessionGeneration);
				return;
			}
			// The checks below are synchronous and atomic with the dispatch:
			// agent.prompt() claims streaming with no await in between, and the
			// yield contract above mutates synchronously, so no install can
			// interleave here.
			if (this.#workPoolYieldItems.length > 0) {
				releaseOpeners?.();
				// A pooled turn owns this worker (installed, running, or
				// dispatch-imminent): park wake-intended records where pooled
				// turns cannot flush them, for a monitored wake after clearing.
				// Flushing them as ordinary asides would feed them to the batch
				// with no observer to reply to the sender.
				this.#irc.queueDeferredWake(records);
				logger.debug("IRC wake turn parked while pooled");
				return;
			}
			if (this.agent.state.isStreaming) {
				releaseOpeners?.();
				this.#irc.queueAside(records);
				logger.debug("IRC wake turn deferred behind the running turn");
				return;
			}
			// The client prompt that owned the session can have released ownership during the
			// wait above, after the busy branch of #dispatchCustomMessage checked it. A turn
			// started now is one the ACP client can neither show nor cancel, so keep the records
			// for its next turn; the drain leaves them queued while ownership is released.
			if (this.#acpDefersAgentInitiatedTurns()) {
				releaseOpeners?.();
				this.#irc.queueAside(records);
				logger.debug("IRC wake turn deferred to the ACP client's next turn");
				return;
			}
			// A user interrupt during the wait above folds the records it would have folded
			// had it come first: a triggerTurn aside sent before it no longer starts this turn.
			if (this.#userInterruptCount !== userInterruptCount) {
				records = this.#foldStrandedIrcAsidesBeforeWake(records);
				if (records.length === 0) return;
			}
			// An abort during the preparation supersedes what it prepared: as after an abort during the compaction
			// wait above, the records take the stranded-aside path.
			if (preparation.commit() === undefined) {
				releaseOpeners?.();
				this.#irc.queueAside(records);
				this.#resumeStrandedIrcAsides();
				return;
			}
			prepared = true;
			observation = this.#startTurnObservation(records);
			// The turn owns the records from here, and its own `agent_end` is what a subscriber
			// waits for. Hand the custody over before the prompt rather than holding it across the
			// turn, where it would make that turn's end look as if it had a continuation of its own.
			custody.handOff();
			const run = this.agent.prompt(records);
			dispatched();
			await run;
		} catch (error) {
			releaseOpeners?.();
			if (error instanceof AgentBusyError) {
				// Lost the prompt race after passing the checks above: an
				// ordinary running turn takes these as asides, but a pooled
				// turn must not flush them, so park them instead.
				if (this.#workPoolYieldItems.length > 0) {
					this.#irc.queueDeferredWake(records);
					logger.debug("IRC wake turn parked while pooled");
				} else {
					this.#irc.queueAside(records);
					logger.debug("IRC wake turn deferred behind the running turn");
				}
			} else {
				turnError = error;
				logger.warn("IRC wake turn failed", { error: String(error) });
				// A record the failed turn never wrote to the transcript is discarded; one it wrote settled there.
				this.#discardIrcRecords(records, toError(error));
			}
		} finally {
			releaseOpeners?.();
			this.#turnSetupAbortControllers.delete(setupAbort);
			dispatched();
			try {
				await this.#waitForPostPromptRecovery(generation);
			} catch (error) {
				turnError ??= error;
				logger.warn("IRC wake turn recovery failed", { error: String(error) });
			}
			// The per-turn before_agent_start override lives only for this turn.
			if (prepared) this.#tools.clearTurnSystemPromptOverride();
			this.#usagePreflightReadyForNextModelCall = false;
			this.#usagePreflightReadyModel = undefined;
			// The follow-up this wake parked belongs to the session that parked it: a transition
			// that committed during the wait above dropped that session's queues on purpose. A
			// switch that rolls back restores the generation, so wait that out before deciding.
			if (parkedFollowUps.length > 0) {
				const generationChanged = await this.#sessionGenerationChanged(sessionGeneration);
				const restored = this.#releaseHeldQueuedMessages(parkedFollowUps);
				if (generationChanged) {
					this.#discardInputReservations(restored);
				} else if (restored.length > 0) {
					this.agent.replaceQueues(
						[...this.agent.peekSteeringQueue()],
						[...restored, ...this.agent.peekFollowUpQueue()],
					);
					this.#queuedMessageDrainBlocked ||= parkedQueueDrainBlocked;
				}
			}
			// Release the in-flight bracket BEFORE settling owned async work.
			this.#endInFlight(inFlightEpoch);
			await this.#finishTurnObservation(observation, turnError);
		}
	}

	/**
	 * Starts the installed turn observer (the task executor's subagent run monitor)
	 * for a turn about to run. At most one observation is open per session, so a
	 * turn's `yield` is never seen by two monitors.
	 *
	 * An open observation whose turn has ended is only waiting for owned async work
	 * (see {@link #finishTurnObservation}). A new wake or user prompt supersedes it:
	 * it is finalized now with its own turn's outcome, and the new turn gets a fresh
	 * monitor. Later async-result continuations then belong to the new turn. An
	 * observation whose turn is still running means the caller is about to lose the
	 * prompt race (AgentBusyError), so nothing is started.
	 */
	#startTurnObservation(records: AgentMessage[]): TurnObservation | undefined {
		const open = this.#openTurnObservation;
		if (open) {
			if (!open.turnEnded) return undefined;
			void this.#closeTurnObservation(open);
		}
		let finish: TurnObservation["finish"] | undefined;
		try {
			finish = this.#ircWakeTurnObserver?.(records);
		} catch (error) {
			logger.warn("Turn observer failed to start", { error: String(error) });
		}
		if (!finish) return undefined;
		const observation: TurnObservation = { finish, turnEnded: false, closed: false, turnError: undefined };
		this.#openTurnObservation = observation;
		return observation;
	}

	/**
	 * Finishes a turn observation once the turn's owned async work has settled.
	 * Call only after the turn released its in-flight bracket: the bracket
	 * withholds the yield-queue's idle flush, so settling inside it would deadlock
	 * the very delivery the settle awaits (robomp review on #13703).
	 *
	 * Owner-scoped background work continues past the turn: the async-result
	 * continuation is where the agent may finally yield. Keeping the observer
	 * attached across that pause (settle = jobs → deliveries → idle) lets the
	 * monitor still see the eventual yield — finishing first would unsubscribe it
	 * and the completion would dead-letter with no parent-owned job and no
	 * refreshed artifact (#11564). Settles immediately when nothing is pending;
	 * an interrupt cancels the jobs and settles the wait normally. A newer turn
	 * may close the observation first (see {@link #startTurnObservation}).
	 */
	async #finishTurnObservation(observation: TurnObservation | undefined, turnError: unknown): Promise<void> {
		if (!observation) return;
		observation.turnEnded = true;
		observation.turnError = turnError;
		try {
			await this.settleAsyncWork();
		} catch (error) {
			logger.warn("Turn observation async-work settle failed", { error: String(error) });
		}
		await this.#closeTurnObservation(observation);
	}

	/** Runs an observation's finish exactly once; the observer detaches synchronously before the first await. */
	async #closeTurnObservation(observation: TurnObservation): Promise<void> {
		if (observation.closed) return;
		observation.closed = true;
		if (this.#openTurnObservation === observation) this.#openTurnObservation = undefined;
		try {
			await observation.finish(observation.turnError);
		} catch (error) {
			logger.warn("Turn observer failed to finish", { error: String(error) });
		}
	}

	/** Remove advisor concern/blocker cards from the agent-core steer/follow-up
	 *  queues and return them. Used by the stranded-queue drain while a user interrupt is
	 *  in effect, so an advisor card steered in after the user stopped cannot auto-resume
	 *  the run, and by the advisor host to drop queued cards at a conversation boundary;
	 *  real user follow-ups stay queued. (The abort path itself uses
	 *  #extractInterruptedQueuedMessages.) */
	#extractQueuedAdvisorCards(): CustomMessage[] {
		const steering = this.agent.peekSteeringQueue();
		const followUp = this.agent.peekFollowUpQueue();
		const cards = [...steering, ...followUp].filter(isAdvisorCard);
		if (cards.length === 0) return [];
		this.agent.replaceQueues(
			steering.filter(m => !isAdvisorCard(m)),
			followUp.filter(m => !isAdvisorCard(m)),
		);
		this.#reconcileQueuedMessageDrain();
		return cards;
	}

	/** Remove the queued messages an abort must not auto-resume on and return them in queue
	 *  order: the agent work an editor-restoring interrupt withdrew ({@link clearQueue} with
	 *  `forInterrupt`), and on a user interrupt also advisor cards. Real user input stays queued.
	 *  Synchronous and await-free so it runs before the abort path polls the queue. */
	#extractInterruptedQueuedMessages(userInterrupt: boolean): AgentMessage[] {
		const interrupted = (m: AgentMessage) =>
			this.#interruptWithdrawnMessages.has(m) || (userInterrupt && isAdvisorCard(m));
		const steering = this.agent.peekSteeringQueue();
		const followUp = this.agent.peekFollowUpQueue();
		const extracted = [...steering, ...followUp].filter(interrupted);
		if (extracted.length === 0) return [];
		this.agent.replaceQueues(
			steering.filter(m => !interrupted(m)),
			followUp.filter(m => !interrupted(m)),
		);
		this.#reconcileQueuedMessageDrain();
		return extracted;
	}

	/** Move forced user follow-ups and their adjacent hidden companions behind existing steers.
	 *  A continuation polls steers before its first model call; follow-ups are otherwise
	 *  polled only after that call, and a user interrupt suppresses their idle drain. */
	#promoteForcedFollowUps(): void {
		if (this.agent.state.isStreaming) return;
		const followUp = this.agent.peekFollowUpQueue();
		const promoted: AgentMessage[] = [];
		const remaining: AgentMessage[] = [];
		let cursor = 0;
		for (let i = 0; i < followUp.length; i++) {
			if (!isUserAuthoredQueuedMessage(followUp[i])) continue;
			const start = queuedUserGroupStart(followUp, i);
			remaining.push(...followUp.slice(cursor, start));
			promoted.push(...followUp.slice(start, i + 1));
			cursor = i + 1;
		}
		if (promoted.length === 0) return;
		remaining.push(...followUp.slice(cursor));
		this.agent.replaceQueues([...this.agent.peekSteeringQueue(), ...promoted], remaining);
	}

	/** Record a suppressed advisor concern as visible, persisted advice without
	 *  triggering a turn. When the agent is idle (the normal post-interrupt case,
	 *  including the post-prompt unwind window where the core loop has ended), emit
	 *  message_start/message_end like #flushPendingIrcAsides so #handleAgentEvent
	 *  renders it live (TUI/ACP) and persists it as a CustomMessageEntry. Only while
	 *  an abort is still tearing a live turn down do we park it hidden, so abort's
	 *  settle step replays it once idle — never appended into a live streamMessage. */
	#preserveAdvisorCard(card: CustomMessage): void {
		if (this.#abortInProgress && this.isStreaming) {
			this.#pushPendingNextTurnMessage(card);
			return;
		}
		this.#recordWithoutTurn([card]);
	}

	#resetInFlight(): void {
		this.#inFlightEpoch++;
		this.#promptInFlightCount = 0;
		this.#clientPromptInFlightCount = 0;
		this.yieldQueue.requestIdleFlush();
		this.#releasePowerAssertion();
		this.#endComputerTurn();
		this.#flushPendingAgentEnd();
		// The abort/disposal cleared every in-flight bracket: wake steers
		// parked on a dispatch that will never go live — they re-check
		// `#abortInProgress` and keep their content.
		this.#wakeDispatchLiveWaiters();
		if (this.#inFlightSettledCallbacks.length === 0) {
			this.#drainStrandedQueuedMessages();
			return;
		}
		void this.#flushInFlightSettledCallbacks().finally(() => this.#drainStrandedQueuedMessages());
	}

	#flushPendingAgentEnd(): void {
		const pending = this.#pendingAgentEndEmit;
		if (!pending) return;
		this.#pendingAgentEndEmit = undefined;
		if (pending.type !== "agent_end" || pending.isTerminal === false) {
			this.#emit(pending);
			return;
		}

		// `agent_end` is deferred until the prompt count reaches zero, but it is
		// emitted immediately before the settle drain schedules work that arrived
		// after the loop's final queue/aside poll. Such a tail arrival is a real
		// continuation, not a terminal stop: mark this end non-terminal so
		// subscribers wait through the queued steer/follow-up or stranded IRC wake.
		// An abort flushes here before its own `finally` drain, which delivers a queued steer
		// (interrupt-and-send) and wakes the stranded records #strandedRecordWakes decides for,
		// so both count during an abort: a send that reaches the session while the abort unwinds
		// (an extension timer, an `agent_end` handler, an SDK caller) carries the interrupt count
		// abort() took before its awaits, so the drain starts the turn that send asked for.
		// What the IRC side still owes is #ircContinuationOwed's single rule, shared with the
		// decision that later publishes this end terminal. A mode exit
		// (#modeExitDrainSuppressionDepth) suppresses the queue drain only for the length of its
		// teardown — runModeExitTeardown re-schedules it the moment the depth returns to zero — so
		// work parked behind it is a continuation, not a stop, and `canDrain` does not count it.
		// The prompt can unwind before abort() reaches its own idle barrier. Once
		// the core loop is idle its claimed inputs have been restored, so promote
		// forced follow-ups before deciding whether this end is terminal.
		if (this.#forcedQueuedMessageDeliveryCount > 0) this.#promoteForcedFollowUps();
		const canDrain = this.#unsubscribeAgent !== undefined;
		const queuedContinuation = canDrain && !this.#queuedMessageDrainBlocked && this.#canAutoContinueForFollowUp();
		const ircContinuation = this.#ircContinuationWillFollow();
		const emitted = queuedContinuation || ircContinuation ? { ...pending, isTerminal: false } : pending;
		// A queued steer or follow-up runs on its own and settles with its own end; only the IRC
		// continuation can be folded away by an interrupt before any turn starts.
		this.#continuationAgentEnd = ircContinuation && !queuedContinuation ? emitted : undefined;
		this.#emit(emitted);
	}

	/**
	 * Discards the IRC records of the session a `#sessionGeneration` bump leaves behind, and returns
	 * them so a transition that can still roll back may restore them with `IrcBridge.restorePending`.
	 * Every site that bumps the generation calls this: a record left behind rides the next unrelated
	 * prompt into the new transcript, and a turn it promised never runs.
	 *
	 * @param settle settles the records at once ({@link #settleDiscardedIrcRecords}). A transition
	 * that can still roll back passes `false` and settles them at its own commit point instead,
	 * because a rollback restores the records and they wake again.
	 */
	#discardOutgoingIrcRecords(settle: boolean): IrcPendingSnapshot {
		const discarded = this.#irc.clearPending();
		if (settle) this.#settleDiscardedIrcRecords(discarded);
		return discarded;
	}

	/**
	 * Settles the IRC records a committed transition or a dispose discarded: the receipt of a background
	 * delivery among them is discarded with `reason`, since it never reached the transcript, and the end
	 * an earlier run left open for a turn one of them promised is published.
	 */
	#settleDiscardedIrcRecords(discarded: IrcPendingSnapshot, reason = RECORDS_LEFT_WITH_SESSION): void {
		this.#discardIrcRecords(
			[...discarded.interrupts, ...discarded.asides, ...discarded.deferredWakes],
			new Error(reason),
		);
		this.#settleCancelledContinuation();
	}

	#discardIrcRecords(records: readonly AgentMessage[], error: Error): void {
		this.#discardInputReservations(records);
		discardRecordReceipts(records, error);
	}

	/**
	 * Publish the terminal end of a run whose promised continuation nothing will run after all.
	 * No-op when no end is open, when a later run settled one, and — the point of the single
	 * predicate — when anything still owes that turn, so one path's failure can never decide an
	 * end another live record owns.
	 */
	#settleCancelledContinuation(): void {
		const open = this.#continuationAgentEnd;
		if (!open) return;
		if (this.#ircContinuationOwed()) return;
		this.#continuationAgentEnd = undefined;
		this.#emit({ ...open, isTerminal: true });
	}

	/**
	 * Whether anything still owes this session the turn an open `agent_end` was left for, which is
	 * the only question {@link #settleCancelledContinuation} may act on. Records a wake or a send
	 * has already given to a turn count here: that turn's own end supersedes the open one
	 * ({@link #settleAgentEnd}), and until it does nobody else may publish it — otherwise one
	 * path's failure ends a run while the turn it was held open for is still streaming.
	 */
	#ircContinuationOwed(): boolean {
		if (this.#isDisposed) return false;
		return this.#recordsInTurn > 0 || this.#ircContinuationWillFollow();
	}

	/**
	 * Whether a continuation will follow an `agent_end` about to be published: the same rule, minus
	 * the records a turn already owns, because that turn publishes its own end and so is not a
	 * continuation *of* this one. {@link #flushPendingAgentEnd} asks this when it tags an end
	 * non-terminal, so the promise is recorded and decided against one rule and cannot be recorded
	 * by one reading and forgotten by another.
	 *
	 * A pause does not cancel: a mode exit's teardown, a transition that has not committed and a
	 * pooled yield contract each hold the turn back and then resume it, so it is still owed. Only
	 * disposal, and an ACP client that owns the turn lifecycle (it can neither show nor cancel a
	 * turn the agent starts, so the records wait for its next prompt as context), end the promise.
	 */
	#ircContinuationWillFollow(): boolean {
		if (this.#isDisposed) return false;
		if (this.#recordsInCustody > 0) return true;
		// After a route stop #resumeStrandedIrcAsides does not wake, so stranded records promise no follow-up
		// run. An admitted aside still does: its own send starts that run once its record is ready (the idle
		// aside branch of #dispatchCustomMessage), so the end stays open until the send settles.
		if (
			!this.#routeStopped &&
			!this.#acpDefersAgentInitiatedTurns() &&
			this.#irc.somePending(record => this.#strandedRecordWakes(record))
		) {
			return true;
		}
		// In an ACP session that defers agent-initiated turns, an admitted aside lands in the
		// client's run or its next turn (the aside branches of #dispatchCustomMessage), never in a
		// turn of its own, so it holds no agent_end open there.
		return (
			!(this.#clientBridge?.deferAgentInitiatedTurns === true && !this.#allowAcpAgentInitiatedTurns) &&
			this.#hasAdmittedAsideTurn()
		);
	}

	/** @see RecordCustody for what custody means and why its release is the only decision point. */
	#takeRecordCustody(): RecordCustody {
		this.#recordsInCustody++;
		let state: "held" | "in-turn" | "released" = "held";
		const moveTo = (next: "in-turn" | "released"): void => {
			if (state === next || state === "released") return;
			if (state === "held") this.#recordsInCustody--;
			else this.#recordsInTurn--;
			if (next === "in-turn") this.#recordsInTurn++;
			state = next;
		};
		return {
			handOff: () => moveTo("in-turn"),
			release: () => {
				moveTo("released");
				this.#settleCancelledContinuation();
			},
		};
	}

	/**
	 * Whether a `triggerTurn` aside admitted in this session still owes it a turn. An admission of
	 * a session the transcript replaced, or one a later user interrupt overtook, promises nothing
	 * here: its own send folds or drops it.
	 */
	#hasAdmittedAsideTurn(): boolean {
		for (const aside of this.#admittedTurnRequestingAsides) {
			if (
				aside.userInterruptCount === this.#userInterruptCount &&
				aside.sessionGeneration === this.#sessionGeneration
			) {
				return true;
			}
		}
		return false;
	}

	/**
	 * Opens the window in which a `triggerTurn` aside is promised a turn but has no record queued
	 * yet, for {@link #flushPendingAgentEnd}. The caller settles it once the record is queued,
	 * folded or prompted. The admission belongs to the session its record is sent to (the dispatch
	 * re-takes the generation after any startup-deferred extension load): a send still normalizing
	 * across a committed `/new` or `switchSession` holds no `agent_end` of the replacement
	 * transcript open, since its own record is dropped by the generation check.
	 */
	#admitTurnRequestingAside(userInterruptCount: number): TurnRequestingAsideAdmission {
		const admission: TurnRequestingAsideAdmission = {
			userInterruptCount,
			sessionGeneration: this.#sessionGeneration,
			settle: () => this.#admittedTurnRequestingAsides.delete(admission),
		};
		this.#admittedTurnRequestingAsides.add(admission);
		return admission;
	}

	/**
	 * Arm prewalk outside the normal startup path so an explicit slash command starts immediately.
	 */
	armPrewalk(target: Model, thinkingLevel?: ConfiguredThinkingLevel): boolean {
		return this.#prewalk.arm(target, thinkingLevel);
	}

	/**
	 * Cancel only this session's pending prewalk without changing the active model or settings, and keep
	 * `prewalk.auto` from arming again until `/new`.
	 */
	disarmPrewalk(): void {
		this.#prewalk.disarm();
		this.#prewalk.suppressAuto();
	}

	/** Restore a planning model and re-arm prewalk without partially applying a rejected restart. */
	restartPrewalk(
		source: Model,
		sourceThinkingLevel: ConfiguredThinkingLevel | undefined,
		target: Model,
		targetThinkingLevel: ConfiguredThinkingLevel | undefined,
	): Promise<PrewalkRestartResult> {
		return this.#prewalk.restart(source, sourceThinkingLevel, target, targetThinkingLevel);
	}

	/** Validate the active plan artifact and shape an `xd://propose` result for review-mode hosts. */
	async preparePlanForReview(title: string): Promise<AgentToolResult<PlanApprovalDetails>> {
		const state = this.getPlanModeState();
		if (!state?.enabled) {
			throw new ToolError("Plan mode is not active.");
		}
		const { planFilePath, title: resolvedTitle } = await resolveApprovedPlan({
			suppliedTitle: title,
			statePlanFilePath: state.planFilePath,
			readPlan: url => this.#readPlanFile(url),
			listPlanFiles: () => this.#listPlanFiles(),
		});
		return {
			content: [{ type: "text", text: "Plan ready for review." }],
			details: { planFilePath, title: resolvedTitle, planExists: true },
		};
	}

	async #readPlanFile(planFilePath: string): Promise<string | null> {
		return readPlanFile(planFilePath, {
			localProtocolOptions: this.#localProtocolOptions(),
			cwd: this.sessionManager.getCwd(),
		});
	}

	/** `local://` URLs of plan files in the session-local root, newest first —
	 *  a fallback for `resolveApprovedPlan` when the agent dropped `extra.title`. */
	async #listPlanFiles(): Promise<string[]> {
		return listPlanFiles({ localProtocolOptions: this.#localProtocolOptions() });
	}

	/** Live generation tok/s for the working row; fed by this session's own streamed deltas. */
	readonly tokenRate: TokenRateMeter;

	constructor(config: AgentSessionConfig) {
		this.agent = config.agent;
		this.tokenRate = new TokenRateMeter(text => this.agent.tokenizer.countTokens(text));
		this.#reseedTokenRate();
		this.agent.setQueuedMessageGrouping(
			(previous, next) =>
				isHiddenUserCompanion(previous) && (isHiddenUserCompanion(next) || isUserQueuedMessage(next)),
		);
		this.sessionManager = config.sessionManager;
		// Only a recorded approval may turn a draft file into an execution reference, and a reference the loaded branch
		// carries goes out no second time.
		this.#syncPlanReferenceToBranch();
		this.settings = config.settings;
		this.#ownsCostGate = config.costGate === undefined;
		this.#costGate = config.costGate ?? this.#createCostGate();
		if (config.cyberPolicyClosure) {
			this.#cyberPolicyClosure = config.cyberPolicyClosure;
		} else {
			this.#ownedCyberPolicyClosure = new CyberPolicyClosure(() => cfgRetryCyberPolicyCooldownMs.get(this.settings));
			this.#cyberPolicyClosure = this.#ownedCyberPolicyClosure;
		}
		// The closure is the scope of this tree's model calls: the agent's runs, its advisors' runs and the
		// session's own work enter it, so another tree's guard in this process never holds them, and theirs
		// never records this tree's refusals. Set before anything copies it (the advisors, built below).
		this.agent.modelCallScope = this.#cyberPolicyClosure;
		this.#skillDescriptions = config.skillDescriptions ?? new SkillDescriptionCatalog();
		this.memoryEnabled = config.memoryEnabled ?? true;
		this.#modelRegistry = config.modelRegistry;
		this.#requestedModel = this.agent.state.model;
		this.#router = new ModelRouter({
			registry: this.#modelRegistry,
			settings: this.settings,
			closure: () => this.#cyberPolicyClosure,
			sessionId: () => this.sessionId,
			onRecord: cooldown => this.#recordCooldownEntry(cooldown),
		});
		this.#allowSessionModelFallback = config.allowSessionModelFallback === true;
		this.#disableModelFallback = config.disableModelFallback === true;
		this.#interactivePrompts = config.interactivePrompts !== false;
		this.#extensionRoots =
			config.extensionRoots ??
			(() => ({
				explicit: config.additionalExtensionPaths ?? [],
				mode: config.disableExtensionDiscovery ? "explicit-only" : "merge",
				configured: cfgExtensions.get(this.settings),
				configuredLevel: this.settings.extensionsSourceLevel(),
			}));
		this.#preparedExtensions = config.preparedExtensions;
		this.#extensionPaths = config.extensionPaths;
		this.#resetCoordinator = config.codexResetCoordinator ?? defaultCodexAutoRedeemCoordinator;
		const bashHost: BashRunnerHost = {
			agent: this.agent,
			sessionManager: this.sessionManager,
			settings: this.settings,
			extensionRunner: () => this.#extensionRunner,
			isStreaming: () => this.isStreaming,
		};
		this.#bash = new BashRunner(bashHost);
		// Power assertions are taken per turn (see #beginInFlight); nothing acquired here.
		const evalHost: EvalRunnerHost = {
			agent: this.agent,
			sessionManager: this.sessionManager,
			settings: this.settings,
			evalToolSession: config.evalToolSession,
			extensionRunner: () => this.#extensionRunner,
			isStreaming: () => this.isStreaming,
			appendSessionMessage: message => {
				this.agent.appendMessage(message);
				this.sessionManager.appendMessage(message);
			},
		};
		this.#eval = new EvalRunner(evalHost, {
			kernelOwnerId: config.evalKernelOwnerId ?? `agent-session:${Snowflake.next()}`,
		});
		this.#evalToolSession = config.evalToolSession;
		this.#appendLiveEvalStateContext();
		const ircHost: IrcBridgeHost = {
			agent: this.agent,
			sessionManager: this.sessionManager,
			isDisposed: () => this.#isDisposed,
			isStreaming: () => this.isStreaming,
			planModeEnabled: () => this.#planModeState?.enabled === true,
			emitSessionEvent: event => this.#emitSessionEvent(event),
			wakeForIrc: records => this.#wakeForIrc(records),
		};
		this.#irc = new IrcBridge(ircHost);
		const prewalkHost: PrewalkCoordinatorHost = {
			agent: this.agent,
			sessionManager: this.sessionManager,
			settings: this.settings,
			model: () => this.#requestedModel ?? this.model,
			configuredThinkingLevel: () => this.configuredThinkingLevel(),
			restoreThinkingLevel: level => this.#models.restoreThinkingLevel(level),
			resolveDefaultPrewalk: () => this.#resolveDefaultPrewalk(),
			resolveAutoPrewalkTarget: warn => this.#resolveAutoPrewalkTarget(warn),
			classifyAutoPrewalk: (request, signal) =>
				classifyAutoPrewalk(
					{ request, history: this.agent.state.messages },
					{
						settings: this.settings,
						registry: this.#modelRegistry,
						sessionId: this.sessionId,
						signal,
						onUsage: journalJudgmentUsage(this.sessionManager),
						telemetry: this.agent.telemetry,
					},
				),
			emitNotice: (level, message, source) => this.emitNotice(level, message, source),
			setModelTemporary: (model, thinkingLevel) =>
				this.#models.setModelTemporary(model, thinkingLevel, { prewalk: true }, "automatic"),
			setActiveToolsByName: names => this.setActiveToolsByName(names),
			restoreNonMCPToolPresentation: (nonMCPToolNames, nonMCPMountedToolNames, registeredToolNames) =>
				this.restoreNonMCPToolPresentation(nonMCPToolNames, nonMCPMountedToolNames, registeredToolNames),
			getAllToolNames: () => this.getAllToolNames(),
			getActiveToolNames: () => this.getActiveToolNames(),
			getEnabledToolNames: () => this.getEnabledToolNames(),
			getMountedXdevToolNames: () => this.getMountedXdevToolNames(),
			hasBuiltInTool: name => this.hasBuiltInTool(name),
			getPlanModeState: () => this.getPlanModeState(),
			setPlanModeState: state => this.setPlanModeState(state),
			getPlanReferencePath: () => this.getPlanReferencePath(),
			setPlanProposalHandler: handler => this.setPlanProposalHandler(handler),
			waitForSessionMessagePersistence: message => this.#waitForSessionMessagePersistence(message),
			localProtocolOptions: () => this.#localProtocolOptions(),
			continueInNewRun: source => this.#continueInNewRun(source),
		};
		this.#prewalk = new PrewalkCoordinator(prewalkHost, {
			prewalk: config.prewalk,
			planYolo: config.planYolo,
			suppressAutoPrewalk: config.suppressAutoPrewalk,
		});
		const todoHost: TodoTrackerHost = {
			agent: this.agent,
			sessionManager: this.sessionManager,
			settings: this.settings,
			requestSettings: () => this.#tools.requestSettings,
			model: () => this.model,
			agentKind: () => this.#agentKind,
			emitSessionEvent: event => this.#emitSessionEvent(event),
			scheduleAgentContinue: options => this.#scheduleAgentContinue(options),
			promptGeneration: () => this.#promptGeneration,
			hasPendingAsyncWake: () => this.#hasPendingAsyncWake(),
			getActiveToolNames: () => this.getActiveToolNames(),
			getEnabledToolNames: () => this.getEnabledToolNames(),
			toolRegistry: () => this.#tools.registry,
			planModeEnabled: () => this.#planModeState?.enabled === true,
			prewalkWillHandoff: () => this.#prewalk.willHandoff,
			consumeLastServedToolChoiceLabel: () => this.#toolChoiceQueue.consumeLastServedLabel(),
		};
		this.#todo = new TodoTracker(todoHost);
		this.#modelMentions = new ModelMentionRegistry({
			sessionManager: this.sessionManager,
			modelRegistry: this.#modelRegistry,
			scopedModels: () => this.scopedModels.map(s => s.model),
			inheritedAgents: config.inheritedSessionAgents,
		});
		this.#ownedAsyncJobManager = config.ownedAsyncJobManager;
		this.#asyncJobManager = config.asyncJobManager ?? config.ownedAsyncJobManager;
		const modelControlsHost: ModelControlsHost = {
			agent: this.agent,
			settings: this.settings,
			modelRegistry: this.#modelRegistry,
			sessionManager: this.sessionManager,
			providerSessionState: this.#providerSessionState,
			// A person's model and effort controls act on the requested model: a route's effort is fitted per run.
			model: () => this.#requestedModel ?? this.model,
			sessionId: () => this.sessionId,
			promptGeneration: () => this.#promptGeneration,
			resolveActiveEditMode: () => this.#tools.resolveActiveEditMode(),
			syncAfterModelChange: (previousEditMode, previousModel, options) =>
				this.#tools.syncAfterModelChange(previousEditMode, previousModel, options),
			trackModelSwitch: modelSwitch => this.#tools.trackModelSwitch(modelSwitch),
			setModelWithProviderSessionReset: async (model, selection = "explicit", onModelSelected, isCurrent) => {
				if (selection === "explicit") this.#prewalk.releaseHandoff();
				await this.#setModelWithProviderSessionReset(model, onModelSelected, isCurrent);
			},
			applyThinkingLevel: level => this.#applyThinkingLevel(level),
			clearInheritedProviderPromptCacheKey: () => this.#clearInheritedProviderPromptCacheKey(),
			magicKeywordEnabled: keyword => this.#magicKeywordEnabled(keyword),
			emit: event => {
				// Counted before the fan-out: a subscriber that withdraws a batch reads the count this write left.
				if (event.type === "thinking_level_changed") this.#noteStateWrite("thinking");
				this.#emit(event);
			},
			emitSessionEvent: event => this.#emitSessionEvent(event),
			emitNotice: (level, message, source) => this.emitNotice(level, message, source),
		};
		this.#models = new ModelControls(modelControlsHost, {
			scopedModels: config.scopedModels,
			thinkingLevel: config.thinkingLevel,
			thinkingLevelCeiling: config.thinkingLevelCeiling,
			serviceTierByFamily: config.serviceTierByFamily,
		});

		this.#promptTemplates = config.promptTemplates ?? [];
		this.#slashCommands = config.slashCommands ?? [];
		this.#extensionRunner = config.extensionRunner;
		// `ctx.models.recordFailure` records a failure the extension classified with this session's router; it makes
		// no switch, the next run's route hook chooses. `ctx.models.cooldownUntil` reads the same cooldowns, and
		// `ctx.models.current()` the route serving the session.
		this.#extensionRunner?.setModelCooldowns?.({
			recordFailure: (model, failure) =>
				this.#router.recordFailure(model, {
					cause: "extension",
					untilMs: failure.untilMs,
					errorMessage: failure.reason,
				}),
			cooldownUntil: model => this.#router.cooldownUntil(model),
			current: () => this.agent.state.model,
		});
		this.#cacheWarmer = config.cacheWarmer;
		this.#dateCwdReminder = config.dateCwdReminder;
		if (config.cacheWarmer) {
			const warmer = config.cacheWarmer;
			warmer.onWarmed = (message, extensionOverride, refresh) =>
				this.#recordCacheWarmUsage(message, extensionOverride, refresh);
			warmer.onRefreshStart = refresh => void this.#emitSessionEvent({ type: "cache_warming_start", ...refresh });
			warmer.onRefreshEnd = refresh => void this.#emitSessionEvent({ type: "cache_warming_end", ...refresh });
			this.subscribeRunState(state => {
				if (state === "idle") warmer.onAgentSettled();
			});
			cfgProvidersCacheWarming.listen(this, () => warmer.onModeChanged());
		}
		this.#getEvalPreludes = config.getEvalPreludes;
		this.#reconcileBrowserMcpFilter = config.reconcileBrowserMcpFilter;
		this.#setMcpServerInstructionsSource = config.setMcpServerInstructionsSource;
		this.#customCommands = config.customCommands ?? [];
		const recoveryHost: TurnRecoveryHost = {
			agent: this.agent,
			sessionManager: this.sessionManager,
			settings: this.settings,
			modelRegistry: this.#modelRegistry,
			configWarnings: this.configWarnings,
			model: () => this.model,
			contextFitsModel: (model, excludedMessage) => this.#maintenance.contextFitsModel(model, excludedMessage),
			getContextUsage: () => this.getContextUsage(),
			textOutputCommitted: () => this.#textOutputCommitted,
			thinkingLevel: () => this.thinkingLevel,
			servingThinkingLevel: () =>
				this.agent.state.disableReasoning ? ThinkingLevel.Off : this.agent.state.thinkingLevel,
			configuredThinkingLevel: () => this.configuredThinkingLevel(),
			setThinkingLevel: level => this.#models.setThinkingLevel(level),
			thinkingLevelCeiling: () => this.#models.thinkingLevelCeiling,
			modelFallbackDisabled: () => this.#disableModelFallback,
			hasUsageFallbackConfirmer: () => this.#usageFallbackConfirmer !== undefined,
			cyberPolicyClosure: () => this.#cyberPolicyClosure,
			requestedModel: () => this.#requestedModel,
			modelRouter: () => this.#router,
			isDisposed: () => this.#isDisposed,
			isStreaming: () => this.isStreaming,
			isCompacting: () => this.isCompacting,
			abortInProgress: () => this.#abortInProgress,
			streamingEditAbortTriggered: () => this.#streamingEditGuard.abortTriggered,
			promptGeneration: () => this.#promptGeneration,
			promptSequence: () => this.#promptSequence,
			unexpectedStopAbortSignal: () => this.#postPromptTasksAbortController.signal,
			sessionId: () => this.sessionId,
			emitSessionEvent: event => this.#emitSessionEvent(event),
			queueHiddenNextTurnMessage: async message => {
				await this.sendCustomMessage(
					{
						customType: message.customType,
						content: message.content,
						display: false,
						details: message.details,
						attribution: "agent",
					},
					{ deliverAs: "nextTurn" },
				);
			},
			scheduleAgentContinue: options => this.#scheduleAgentContinue(options),
			waitForSessionMessagePersistence: message => this.#waitForSessionMessagePersistence(message),
			appendSessionMessage: message => this.#appendSessionMessage(message),
			persistedAssistantEntryId: message => (message as PersistedAssistantMessage)[kPersistedSessionEntryId],
			sessionMessageAlreadyPersisted: message => this.#sessionMessageAlreadyPersisted(message),
			resolveActiveEditMode: () => this.#tools.resolveActiveEditMode(),
			syncAfterModelChange: (previousEditMode, previousModel, options) =>
				this.#tools.syncAfterModelChange(previousEditMode, previousModel, options),
			resetCurrentResponsesProviderSession: reason => this.#resetCurrentResponsesProviderSession(reason),
			maybeAutoRedeemReset: activeBlockUnblockAtMs => this.#maybeAutoRedeemReset(activeBlockUnblockAtMs),
			runAutoCompaction: (reason, willRetry, options) =>
				this.#maintenance.runAutoCompaction(reason, willRetry, options),
			shakeForRequestBodyReadTimeout: generation => this.#maintenance.shakeForRequestBodyReadTimeout(generation),
			withBashBranchTransition: operation => this.#bash.withBranchTransition(operation),
		};
		this.#fallbackChainValidationDeferred = config.deferRetryFallbackValidation === true;
		this.#recovery = new TurnRecovery(recoveryHost, {
			deferFallbackChainValidation: this.#fallbackChainValidationDeferred,
			exclusiveRetryFallbackRole: config.exclusiveRetryFallbackRole,
			modelCandidates: config.modelCandidates,
			unexpectedStopJudgeTimeoutMs: config.unexpectedStopJudgeTimeoutMs,
		});
		this.#detachUsageBeforeQueueDequeue = this.agent.addBeforeQueuedMessageDequeueHook(async signal => {
			// A withdrawn batch's model undo comes first: the check reads the model the next request goes to.
			await this.#drainPendingWithdrawnBatchRestore();
			if (
				!cfgRetryUsageAwareFallback.get(this.settings) ||
				// A run that `agent.continue()` starts is checked at step 4, on the model its first request's preparation
				// leaves, unless nothing can switch that model: then its batch is checked here, before the dequeue.
				(this.#continueNeedsWakePreparation && !this.#continuationKeepsModel()) ||
				(this.#usagePreflightReadyForNextModelCall && this.#usagePreflightReadyModel === this.model)
			) {
				return;
			}
			const preflight = await this.#runQueuedUsageAwarePreflight(signal, () => this.agent.hasQueuedMessages());
			if (preflight === false) {
				signal?.throwIfAborted();
				throw new DOMException("Usage preflight cancelled", "AbortError");
			}
		});
		this.agent.prepareQueuedMessages = this.#prepareQueuedUserMessages;
		// The ready flag the hook sets belongs to its batch: a dequeue that ends without one leaves no flag behind.
		this.agent.onEmptyQueuedMessageDequeue = () => {
			this.#usagePreflightReadyForNextModelCall = false;
			this.#usagePreflightReadyModel = undefined;
		};
		// Past the point where a storage makes turns wait on its queued transcript appends, each model request
		// waits until it admits more: a backend that falls behind slows the turn, and the loop's abort signal ends
		// the wait.
		this.addDisposer(this.agent.addBeforeModelCallHook(signal => this.sessionManager.waitForAppendAdmission(signal)));
		// Single request admission point before each model call, in fixed order:
		// (a) settle what governs the run (an open turn's preparation, a confirmed delivered batch, or else the wake);
		// (b) run that wake preparation if needed;
		// (c) reconcile `context.messages` with any model switch across a native-compaction boundary while
		//     preserving messages staged for this request and not yet persisted;
		// (d) run usage admission on the model the request goes to (reconciling again if fallback switches models).
		this.#detachUsageBeforeModelCall = this.agent.addBeforeModelCallHook((signal, context) =>
			this.#admitModelCall(signal, context),
		);
		const statsHost: SessionStatsTrackerHost = {
			session: this,
			agent: this.agent,
			sessionManager: this.sessionManager,
			modelRegistry: this.#modelRegistry,
			model: () => this.model,
			sessionId: () => this.sessionId,
		};
		this.#stats = new SessionStatsTracker(statsHost);
		const memoryHost: SessionMemoryHost = {
			agent: this.agent,
			settings: this.settings,
			modelRegistry: this.#modelRegistry,
			isDisposed: () => this.#isDisposed,
			cwd: () => this.sessionManager.getCwd(),
			addDisposer: dispose => this.addDisposer(dispose),
			emitNotice: (level, message, source) => this.emitNotice(level, message, source),
			memoryBackendSession: () => this,
			getHindsightSessionState: () => this.getHindsightSessionState(),
			setHindsightSessionState: state => this.setHindsightSessionState(state),
			getMnemopiSessionState: () => this.getMnemopiSessionState(),
			takeMnemopiSessionState: () => setMnemopiSessionState(this, undefined),
			setBaseSystemPrompt: prompt => {
				this.#tools.setBaseSystemPrompt(prompt);
				this.agent.setSystemPrompt(prompt);
			},
			refreshBaseSystemPrompt: options => this.#tools.refreshBaseSystemPrompt(undefined, options),
			replaceMemoryTools: (tools, options) => this.#tools.replaceMemoryTools(tools, options),
		};
		this.#memory = new SessionMemory(memoryHost, {
			memoryEnabled: this.memoryEnabled,
			memoryAgentDir: config.memoryAgentDir,
			memoryTaskDepth: config.memoryTaskDepth,
			createMemoryTools: config.createMemoryTools,
			recall: scope => findConversationRecall(this.sessionManager.getBranchView(), scope),
			recallChanges: scope => findDeliveredRecallChanges(this.sessionManager.getBranchView(), scope),
		});
		// Resolve the wire service-tier per request so the Fireworks Priority
		// toggle scopes priority to Fireworks alone, without mutating the shared
		// session `serviceTier` that drives `/fast` and OpenAI/Anthropic priority.
		this.agent.serviceTierResolver = model => this.#models.effectiveServiceTier(model);
		this.#titleSystemPrompt = config.titleSystemPrompt;
		this.#autoTitle = config.autoTitle === true;
		this.#transformContext = config.transformContext ?? (messages => messages);
		const sideStreamFn = config.sideStreamFn ?? streamSimple;
		// Compaction summaries, handoff documents, branch summaries and side
		// turns all reach a provider through this one function, outside any
		// agent loop, so `/pause` holds each of their requests here. The
		// request's own signal or this session's disposal ends the whole wait,
		// the request's own hold included, and fails the request with that
		// reason: a human releases `/pause`, and a disposed session must not pay
		// for its held requests on resume. The request's own hold runs after the
		// wait, and again after any pause engaged while it ran, so a caller's
		// check of what changed under the pause sees the state after it.
		// Each side request names the route its caller chose (`#chooseSideRoute`) before it built the request; one
		// that names a cooling route is refused here, before anything is sent.
		this.#sideStreamFn = (model, context, options) => {
			const cooling = this.#router.cooldown(model);
			if (cooling) {
				throw new ModelCooldownError({
					code: "model_cooldown",
					reason: `${cooling.route} cools until ${new Date(cooling.untilMs).toISOString()}${cooling.cause ? ` (${cooling.cause})` : ""}, so no side request goes to it.`,
					retryable: true,
					route: cooling.route,
					retryAtMs: cooling.untilMs,
				});
			}
			const disposed = this.#disposeAbortController.signal;
			const lifetime = options?.signal ? AbortSignal.any([options.signal, disposed]) : disposed;
			return sideStreamFn(model, context, {
				...options,
				// The main loop's thinking budgets and Kimi Code API format, read per request as the session's primary
				// stream reads them: a side request that sends the main request's prefix (a side turn, the handoff, an
				// on-demand compaction) reads its cache only with the same thinking parameters, on the same endpoint.
				thinkingBudgets:
					options?.thinkingBudgets ?? this.agent.thinkingBudgets ?? cfgThinkingBudgets.get(this.settings),
				kimiApiFormat: resolveKimiApiFormat(this.settings, options?.kimiApiFormat),
				beforeDispatch: agentPauseGate.dispatchHold(lifetime, options?.beforeDispatch),
			});
		};
		this.#onPayload = config.onPayload;
		this.rawSseDebugBuffer = config.rawSseDebugBuffer ?? new RawSseDebugBuffer();
		// Avoid wrapping in an `async` closure when no user callback is configured: the
		// outer await on `#onResponse` (provider-response.ts) tolerates a sync void return,
		// and skipping the wrapper drops a per-event `newPromiseCapability` allocation that
		// shows up as ~3.5% self time in streaming profiles.
		const configuredOnResponse = config.onResponse;
		this.#onResponse = configuredOnResponse
			? async (response, model, signal) => {
					this.rawSseDebugBuffer.recordResponse(response, model);
					this.#stats.ingestProviderUsageHeaders(response, model);
					await this.#maybeRefreshLazyLocalContext(response, model);
					await configuredOnResponse(response, model, signal);
				}
			: (response, model) => {
					this.rawSseDebugBuffer.recordResponse(response, model);
					this.#stats.ingestProviderUsageHeaders(response, model);
					// Returns void (no allocation) unless a one-time lazy-model
					// refresh is actually due, preserving the sync fast path.
					return this.#maybeRefreshLazyLocalContext(response, model);
				};
		const configuredOnSseEvent = config.onSseEvent;
		this.#onSseEvent = configuredOnSseEvent
			? (event, model) => {
					this.rawSseDebugBuffer.recordEvent(event, model);
					configuredOnSseEvent(event, model);
				}
			: (event, model) => {
					this.rawSseDebugBuffer.recordEvent(event, model);
				};
		this.agent.setProviderResponseInterceptor(this.#onResponse);
		this.agent.setRawSseEventInterceptor(this.#onSseEvent);
		this.agent.setOnTurnEnd(async (messages, signal, context) => {
			if (signal?.aborted) return;
			const rewindReport = this.#extractRewindReport(messages);
			if (rewindReport) {
				this.#pendingRewindReport = undefined;
				await this.#applyRewind(rewindReport, messages, context);
			}
			this.#loopGuards.recordTurn(messages, context);
			await this.#prewalk.advanceAtTurnEnd(messages, context);
			if (context?.willContinue) this.#steerAnthropicWrapUp();
			await this.#advisors.onPrimaryTurnEnd(messages, context?.willContinue, signal);
			await this.#maintenance.maintainContextMidRun(messages, signal, context);
		});
		this.yieldQueue = new YieldQueue({
			// A transition swaps the transcript under the agent: hold idle deliveries until it
			// settles, so a result from the outgoing session cannot start a turn in the target.
			isStreaming: () => this.isStreaming || this.isSessionTransitioning,
			injectIdle: async (messages, signal) => {
				const first = messages[0];
				if (!first) return;
				if (this.#clientBridge?.deferAgentInitiatedTurns && !this.#allowAcpAgentInitiatedTurns) {
					this.#recordWithoutTurn(messages);
					return;
				}
				// A user interrupt is still in effect: background completions (async job
				// results, launch completions, MCP/LSP/advisor asides) must not restart
				// the run the user stopped. Fold them into context so the next deliberate
				// prompt sees them — same policy as #resumeStrandedIrcAsides — until a later
				// turn has ended on its own.
				if (this.#advisors.autoResumeSuppressed && !this.#turnSettledSinceUserInterrupt) {
					logger.debug("Background delivery folded into context without a turn", {
						count: messages.length,
						customTypes: messages.map(message => (message.role === "custom" ? message.customType : message.role)),
					});
					this.#recordWithoutTurn(messages);
					return;
				}
				let observation: TurnObservation | undefined;
				let turnError: unknown;
				let prepared = false;
				const inFlightEpoch = this.#beginInFlight();
				try {
					// The turn applies the extensions' system prompt, as every run start does. A run that started during
					// the preparation keeps its own and takes the deliveries as asides, as an IRC wake's records go to a
					// running turn, so a delivery with no receipt is not lost; a receipt settles where the aside reaches the
					// transcript, or is discarded with it by a transition or a dispose that clears it first. An abort
					// cancels the flush's `signal`, which ends the preparation's waits and hooks at once, since abort()
					// waits for this flush; it folds the results into context as the interrupt above does, unless the
					// transcript they were sent to was replaced or the session was disposed.
					const sessionGeneration = this.#sessionGeneration;
					const preparation = await this.#prepareAgentStart(
						first,
						"",
						undefined,
						this.#promptGeneration,
						signal,
						"direct",
						"wake",
					);
					// A dispose during the preparation leaves no turn to take them and no transcript to fold them into: a
					// run streaming now is being ended, a deferred extension load the preparation waited for can outlast
					// the dispose's drain, and the dispose's own discard of what its queues held may have run already.
					if (this.#isDisposed) {
						this.#discardIrcRecords(messages, new Error(RECORDS_LEFT_WITH_DISPOSED_SESSION));
						return;
					}
					if (this.#sessionGeneration === sessionGeneration && this.agent.state.isStreaming) {
						this.#irc.queueAside(messages);
						return "deferred";
					}
					if (preparation.commit() === undefined) {
						if (await this.#sessionGenerationChanged(sessionGeneration)) {
							this.#discardIrcRecords(messages, new Error(RECORDS_LEFT_WITH_SESSION));
						} else if (this.#isDisposed) {
							// The generation wait above can span a dispose as well.
							this.#discardIrcRecords(messages, new Error(RECORDS_LEFT_WITH_DISPOSED_SESSION));
						} else {
							this.#recordWithoutTurn(messages);
						}
						return;
					}
					prepared = true;
					observation =
						this.#ircWakeTurnObserver && !this.#openTurnObservation
							? this.#startTurnObservation(messages)
							: undefined;
					await this.agent.prompt(messages.length === 1 ? first : messages);
				} catch (error) {
					turnError = error;
					throw error;
				} finally {
					// The per-turn before_agent_start override lives only for this turn.
					if (prepared) this.#tools.clearTurnSystemPromptOverride();
					this.#usagePreflightReadyForNextModelCall = false;
					this.#usagePreflightReadyModel = undefined;
					this.#endInFlight(inFlightEpoch);
					// The delivery receipt settles when injectIdle returns; waiting for
					// owned deliveries here would wait on this very flush.
					void this.#finishTurnObservation(observation, turnError);
				}
			},
			scheduleIdleFlush: run => {
				this.#schedulePostPromptTask(
					async signal => {
						// Wait for compaction to replace history and reconnect persistence before
						// delivering results. Cancellation releases the task; abort re-requests the flush.
						const contextReplacement = this.#maintenance.waitForContextReplacement();
						if (contextReplacement) {
							try {
								await untilAborted(signal, contextReplacement);
							} catch {
								this.yieldQueue.cancelIdleFlushScheduling();
								return;
							}
						}
						await run(signal);
					},
					{
						delayMs: 1,
						onSkip: () => this.yieldQueue.cancelIdleFlushScheduling(),
					},
				);
			},
		});
		this.yieldQueue.register<LaunchCompletionEntry>(LAUNCH_COMPLETION_MESSAGE_TYPE, {
			isStale: entry =>
				this.#isDisposed || !isLaunchCompletionOwner(entry.owner, this.sessionManager.getSessionId()),
			build: buildLaunchCompletionBatchMessage,
		});
		// Background-job completions / late diagnostics are pulled into the run at
		// each step boundary as non-interrupting asides. Peer IRCs share the aside
		// injection boundary; all but broadcasts and progress notes also expose a
		// non-consuming interrupt peek so `wait` can return early before the boundary drains them.
		this.agent.hasIrcInterrupts = () => this.#irc.hasInterrupts();
		// Completion notices (finished background jobs, exited supervised
		// processes) queue here for the same boundary; peeking them lets a
		// `wait` return early rather than miss a queued completion. Entries
		// consumed elsewhere since they queued (an eval cell awaiting the job)
		// are dropped by the drain, so they must not cut a wait short.
		this.agent.hasBackgroundCompletions = () =>
			this.yieldQueue.hasDeliverable(LAUNCH_COMPLETION_MESSAGE_TYPE) ||
			this.yieldQueue.hasDeliverable(ASYNC_RESULT_MESSAGE_TYPE);
		// Passive asides (`deliverAs: "aside"`) also end an interruptible `wait`
		// instead of sitting behind it. Deferred wakes are not peeked: no
		// boundary injection would drain them. Foreground tools are unaffected.
		this.agent.hasQueuedAsides = () => this.#irc.hasAsides();
		this.agent.setAsideMessageProvider(boundary => {
			// A subagent whose messages get turns of their own (its run holds them,
			// or its wake observer answers them) never extends a finished turn with
			// one: that turn's text is its result.
			const keepPeerMessages =
				boundary === "stop" && (this.#ircWakeHolds > 0 || this.#ircWakeTurnObserver !== undefined);
			const records = this.#irc.drainPending({ keepPeerMessages });
			this.#trackDrainedAsides(records);
			const thunks: AsideMessage[] = records.map(record => () => record);
			thunks.push(...this.yieldQueue.drainLazy());
			// Mid-run todo reconciliation — evaluated at injection time so a turn
			// that flips a todo just before this poll suppresses the nudge.
			thunks.push(() => this.#todo.takeMidRunNudge());
			const contextNotesReminder = this.#experimentalContextNotesReminder;
			if (contextNotesReminder) {
				this.#experimentalContextNotesReminder = undefined;
				if (contextNotesReminder.generation === this.#promptGeneration) {
					thunks.push(() => ({
						role: "custom",
						customType: "experimental-context-notes-reminder",
						content: contextNotesReminder.prompt,
						display: false,
						timestamp: Date.now(),
					}));
				}
			}
			return thunks;
		});
		this.agent.setMissingContextMessageProvider((context, recallOwner, promptOwner) =>
			this.#missingContextMessages(
				context,
				recallOwner && this.#preparedMemoryRecalls.get(recallOwner),
				promptOwner,
			),
		);
		this.agent.prepareInputMessages = this.#prepareInputMessages;
		this.agent.settleInputMessages = this.#settleInputMessages;
		this.agent.prepareInputSettlement = this.#prepareInputSettlement;
		this.agent.onInputMessagesEmitted = this.#onInputMessagesEmitted;
		this.agent.hasPendingDrainedAside = this.#hasPendingDrainedAside;
		this.agent.commitInputThinking = this.#commitInputThinking;
		this.agent.withInputToolChoice = this.#withTaggedInputToolChoice;
		this.#convertToLlm = config.convertToLlm ?? convertToLlm;
		this.getXdevToolEntries = config.getXdevToolEntries ?? (() => []);
		const sessionToolsHost: SessionToolsHost = {
			agent: this.agent,
			sessionManager: this.sessionManager,
			settings: this.settings,
			effectiveExtensionRoots: () => this.effectiveExtensionRoots,
			modelRegistry: this.#modelRegistry,
			extensionRunner: () => this.#extensionRunner,
			clientBridge: () => this.#clientBridge,
			agentKind: () => this.#agentKind,
			isDisposed: () => this.#isDisposed,
			isStreaming: () => this.isStreaming,
			steeringArrivalSignal: () => this.#steeringArrivalSignal(),
			steeringArrivalSeq: () => this.#steeringArrivalSeq(),
			steeringArrivalAdmitted: since => this.#steeringArrivalAdmitted(since),
			steeringArrivalRelease: seq => this.#steeringArrivalRelease(seq),
			queuedMessageCount: () => this.queuedMessageCount,
			planModeEnabled: () => this.#planModeState?.enabled === true,
			sessionSpawns: () => this.#spawns,
			model: () => this.model,
			memoryBackendSession: () => this,
			clearInheritedProviderPromptCacheKey: () => this.#clearInheritedProviderPromptCacheKey(),
			transcriptPromptCacheLive: promptDigest => {
				const entry = this.#inferredPromptCacheEntry(promptDigest);
				return entry?.change === undefined && !promptCacheEntryLapsed(entry, Date.now());
			},
			toolDefinitionsDigest: (tools, model) => this.agent.declaredToolsFingerprint(model ?? this.model, tools),
			clearMemoryPromotionSnapshot: () => this.#memory.clearPromotionSnapshot(),
			captureMemoryPromotionSnapshot: prompt => this.#memory.capturePromotionSnapshot(prompt),
			adoptMemoryRecall: (recall, changes) => this.#memory.adoptRecall(recall, changes),
			memoryRecall: () => this.#memory.recall,
			memoryRecallScope: () => this.#memory.recallScope(),
			emitNotice: (level, message, source) => this.emitNotice(level, message, source),
			notifyCommandMetadataChanged: () => this.#notifyCommandMetadataChanged(),
			localProtocolOptions: () => this.#localProtocolOptions(),
			evalPreludes: () => this.getEvalPreludes(),
			sessionAgents: () => this.getSessionAgents(),
			waitForUser: (dialog, prompt, options) => this.waitForUser(dialog, prompt, options),
		};
		this.#tools = new SessionTools(sessionToolsHost, {
			autoApprove: config.autoApprove,
			toolRegistry: config.toolRegistry,
			createVibeTools: config.createVibeTools,
			createThinkTool: config.createThinkTool,
			builtInToolNames: config.builtInToolNames,
			mcpManagerToolNames: config.mcpManagerToolNames,
			presentationPinnedToolNames: config.presentationPinnedToolNames,
			ensureWriteRegistered: config.ensureWriteRegistered,
			isDeviceOnlyWrite: config.isDeviceOnlyWrite,
			setDeviceOnlyWrite: config.setDeviceOnlyWrite,
			setPendingFullWriteDescription: config.setPendingFullWriteDescription,
			ensureGoalRegistered: config.ensureGoalRegistered,
			reconcileSettingsGatedTools: config.reconcileSettingsGatedTools,
			rebuildSystemPrompt: config.rebuildSystemPrompt,
			getMcpServerInstructions: config.getMcpServerInstructions,
			xdev: config.xdev,
			setActiveToolNames: config.setActiveToolNames,
			baseSystemPrompt: this.agent.state.systemPrompt,
			baseSettingsRead: config.baseSettingsRead,
			operatorPromptDigest: config.operatorPromptDigest,
			operatorFrameDigest: config.operatorFrameDigest,
			// A `/tan` clone's fixed prompt is its parent's build: a prompt its copied transcript stores is restored
			// under the parent's operator inputs, read from the parent itself.
			storedPromptOperatorDigest: config.tanParent ? config.tanParent.#tools.operatorPromptDigest : undefined,
			livePromptBuild: config.livePromptBuild,
			skills: config.skills,
			skillWarnings: config.skillWarnings,
			skillsSettings: config.skillsSettings,
			skillsReloadable: config.skillsReloadable,
			mergeDiscoveredSkillPaths: config.mergeDiscoveredSkillPaths,
		});
		this.#disconnectOwnedMcpManager = config.disconnectOwnedMcpManager;
		const ttsrHost: TtsrCoordinatorHost = {
			agent: this.agent,
			sessionManager: this.sessionManager,
			settings: this.settings,
			emitSessionEvent: event => this.#emitSessionEvent(event),
			schedulePostPromptTask: (task, options) => this.#schedulePostPromptTask(task, options),
			scheduleAgentContinue: options => this.#scheduleAgentContinue(options),
			promptGeneration: () => this.#promptGeneration,
			ruleJudge: () => this.ruleJudge(),
			deliverRuleWarning: (content, ruleNames) => this.#deliverRuleWarning(content, ruleNames),
			sessionGeneration: () => this.#sessionGeneration,
			persistAppendedMessage: message => this.#persistAppendedMessage(message),
			recordDroppedTurn: message => {
				this.#recovery.recordDroppedTurn(message).catch(error => {
					logger.warn("Recording a dropped turn failed", { error: String(error) });
				});
			},
		};
		this.#appendOnlyResponses = new AppendOnlyResponses(
			this.sessionManager,
			() => this.#tools.appendOnlyPrompt.epoch,
			(model, tools) => this.agent.normalizeNativeTools(model, tools),
		);
		this.#ttsr = new TtsrCoordinator(ttsrHost, config.ttsrManager);
		this.#extensionRunner?.setToolCallPreflight?.({
			before: (toolCallId, tool, args) => this.#ttsr.beforeBridgedToolCall(toolCallId, tool, args),
			after: (toolCallId, result, context) => this.#ttsr.afterBridgedToolCall(toolCallId, result, context),
			cancel: toolCallId => this.#ttsr.cancelBridgedToolCall(toolCallId),
		});
		this.agent.setOnBeforeYield(() => this.#ttsr.settleJudgments());
		this.agent.setOnModelCallSystemPrompt(prompt => {
			if (!this.#unsubscribeAgent) return;
			this.#tools.recordPrimaryModelCall(prompt);
			this.#recordModelCallSystemPrompt(this.#tools.baseOfSystemPrompt(prompt));
		});
		this.agent.setCapturePreparedModelCall(draft => {
			const listener = this.#unsubscribeAgent;
			if (!listener) return;
			const generation = this.#sessionGeneration;
			const sessionFile = this.sessionManager.getSessionFile();
			const base = draft.baseSystemPrompt ?? this.#tools.baseOfSystemPrompt(draft.systemPrompt);
			const items = this.#lastPublishedWorkPoolYieldItems;
			const stamp = this.#tools.capturePrimaryModelCall(base, draft);
			return () => {
				if (
					listener !== this.#unsubscribeAgent ||
					generation !== this.#sessionGeneration ||
					sessionFile !== this.sessionManager.getSessionFile()
				) {
					return;
				}
				stamp();
				this.#recordModelCallSystemPrompt(base, undefined, items);
			};
		});
		this.#obfuscator = config.obfuscator;
		const providerBoundaryHost: SessionProviderBoundaryHost = {
			agent: this.agent,
			sessionManager: this.sessionManager,
			settings: this.settings,
			modelRegistry: this.#modelRegistry,
			model: () => this.model,
			sessionId: () => this.sessionId,
			costGate: () => this.#costGate,
			localProtocolOptions: () => this.#localProtocolOptions(),
			transformContext: (messages, signal) => this.#transformContext(messages, signal),
			convertToLlm: (messages, model) => this.#convertToLlm(messages, model),
			onPayload: this.#onPayload,
			onResponse: this.#onResponse,
			onSseEvent: this.#onSseEvent,
			obfuscator: () => this.#obfuscator,
			runToolCallIds: () => this.#runToolCallIds,
		};
		this.#providerBoundary = new SessionProviderBoundary(providerBoundaryHost);
		const streamGuardsHost: StreamGuardsHost = {
			agent: this.agent,
			settings: this.settings,
			sessionManager: this.sessionManager,
			model: () => this.model,
			isDisposed: () => this.#isDisposed,
			promptGeneration: () => this.#promptGeneration,
			promptSequence: () => this.#promptSequence,
			emitNotice: (level, message, source) => this.emitNotice(level, message, source),
			schedulePostPromptTask: task => this.#schedulePostPromptTask(task),
			continueAgent: async () => {
				// A guard's recovery run is a run of the session's own: what a queued batch it takes prepares ends with it.
				const epoch = this.#beginInFlight();
				try {
					await this.#continueAgent();
				} finally {
					this.#endInFlight(epoch);
				}
			},
			discardAssistantTurn: message => this.#recovery.discardAssistantTurn(message),
		};
		this.#streamingEditGuard = new StreamingEditGuard(streamGuardsHost);
		this.#loopGuards = new LoopGuards(streamGuardsHost);
		this.#agentId = config.agentId;
		this.#agentRegistry = config.agentRegistry;
		this.#agentKind = config.agentKind ?? "main";
		// A subagent's streamed text reaches no output sink until the run settles
		// (the parent sees only the yield), so a failed turn's partial prose is
		// replay-safe and transient provider errors after it stay retryable —
		// same buffering contract print mode declares via setTextOutputCommitted.
		this.#textOutputCommitted = this.#agentKind === "main";
		this.#spawns = config.spawns ?? "*";
		this.#ircAwaitingAssignment = config.awaitingAssignment === true;
		this.#providerSessionId = config.providerSessionId;
		this.#accountPoolScope = config.accountPoolScope;
		this.#inheritedProviderPromptCacheKey =
			config.providerPromptCacheKeySource === "fork" ? this.agent.promptCacheKey : undefined;
		// Owner-routed async delivery: completions for jobs this agent owns are
		// injected into THIS session's run as async-result follow-ups. Without a
		// registered sink the manager dead-letters owned deliveries, so this
		// registration is what makes background jobs usable — for the main
		// session and for subagents inheriting the process manager alike.
		if (this.#asyncJobManager && this.#agentId) {
			const manager = this.#asyncJobManager;
			this.#unregisterAsyncDeliverySink = manager.registerDeliverySink(this.#agentId, (jobId, text, job) =>
				this.#inLogContext(() => this.#deliverAsyncJobResult(manager, jobId, text, job)),
			);
			if (this.#agentKind === "main") {
				const checkDeferredEnd = () => this.#inLogContext(() => this.#maybeFinishDeferredAgentEnd());
				this.#unsubscribeAsyncJobSettled = manager.onJobSettled(checkDeferredEnd);
				this.#unsubscribeAsyncDeliverySettled = manager.onDeliverySettled(checkDeferredEnd);
			}
			this.yieldQueue.register<AsyncResultEntry>("async-result", {
				isStale: entry => entry.epoch !== this.#asyncDeliveryEpoch || manager.isDeliverySuppressed(entry.jobId),
				build: buildAsyncResultBatchMessage,
			});
		}
		this.agent.setAssistantMessageEventInterceptor((message, assistantMessageEvent) => {
			this.#loopGuards.onAssistantEvent(message, assistantMessageEvent);
		});
		// Tool-result hook owns synchronous post-tool actions that must affect the current loop.
		this.agent.afterToolCall = (ctx, signal) => this.#afterToolCall(ctx, signal);
		// Pre-scheduling tool_call wiring: extension handlers run at arg-prep
		// time so a block/revision lands before concurrency resolution,
		// tool_execution_start, and the wrapper's approval gate.
		this.agent.beforeToolCall = (ctx, signal) => this.#beforeToolCall(ctx, signal);
		this.agent.providerSessionState = this.#providerSessionState;
		this.#providerFallbacks = new ProviderFallbackRecord({
			sessionManager: this.sessionManager,
			providerSessionState: this.#providerSessionState,
			modelRegistry: this.#modelRegistry,
		});
		onProviderFallback(this.#providerSessionState, () => this.#onProviderFallback());
		// Records this session's work writes name it.
		this.agent.logContext = agentLogContext(this.sessionManager);
		this.#syncAgentSessionId();
		this.#todo.syncFromBranch();
		this.#modelMentions.syncFromBranch();
		this.#goalRuntime = new GoalRuntime({
			getState: () => this.#goalModeState,
			setState: state => {
				this.#goalModeState = state;
			},
			getCurrentUsage: () => this.#goalUsage(),
			emit: event => {
				if (event.type === "goal_updated") {
					return this.#emitSessionEvent({ type: "goal_updated", goal: event.goal, state: event.state });
				}
			},
			persist: (mode, state) => {
				if (mode === "none") {
					this.sessionManager.appendModeChange("none");
				} else if (state) {
					this.sessionManager.appendModeChange(mode, { goal: state.goal });
				}
			},
			sendHiddenMessage: async message => {
				await this.sendCustomMessage(
					{
						customType: message.customType,
						content: message.content,
						display: false,
						attribution: "agent",
					},
					{ deliverAs: message.deliverAs },
				);
			},
		});
		// A signal exit waits, within the cleanup deadline, for the record to reach the store.
		this.#cancelExitRecorder = postmortem.register(`agent-session:${this.sessionManager.getSessionId()}`, reason =>
			this.#recordSessionExit(reason),
		);
		this.#cancelFatalRecoveryHint = postmortem.registerFatalRecoveryHint(() => {
			const sessionId = this.sessionManager.getSessionId();
			// `--resume <id>` fails on a session that never reached disk (issue #8860), or whose
			// first remote write the exit aborts before the store confirms it.
			if (!sessionId || !this.sessionManager.isSessionConfirmedOnDisk()) return undefined;
			return {
				label: this.#agentId ?? (this.#agentKind === "main" ? "Main" : "Agent"),
				command: resumeCommand(sessionId),
			};
		});

		const advisorsHost: SessionAdvisorsHost = {
			agent: this.agent,
			sessionManager: this.sessionManager,
			settings: this.settings,
			modelRegistry: this.#modelRegistry,
			yieldQueue: this.yieldQueue,
			obfuscator: () => this.#obfuscator,
			providerSessionState: this.#providerSessionState,
			preferWebsockets: model => resolveWebsocketPreference(this.settings, model),
			onPayload: this.#onPayload,
			onResponse: this.#onResponse,
			onSseEvent: this.#onSseEvent,
			isDisposed: () => this.#isDisposed,
			abortInProgress: () => this.#abortInProgress,
			allowAgentInitiatedTurns: () => this.#allowAcpAgentInitiatedTurns,
			planModeState: () => this.#planModeState,
			clientBridge: () => this.#clientBridge,
			emitSessionEvent: event => this.#emitSessionEvent(event),
			emitNotice: (level, message, source) => this.emitNotice(level, message, source),
			sendCustomMessage: (message, options) => this.sendCustomMessage(message, options),
			extractQueuedAdvisorCards: () => this.#extractQueuedAdvisorCards(),
			dropPendingAdvisorCards: () => {
				this.#pendingNextTurnMessages = this.#pendingNextTurnMessages.filter(message => !isAdvisorCard(message));
			},
			preserveAdvisorCard: card => this.#preserveAdvisorCard(card),
			hasPendingNextTurnMessages: () => this.#pendingNextTurnMessages.length > 0,
			convertToLlmForSideRequest: messages => this.#convertToLlmForSideRequest(messages),
			effectiveServiceTier: model => this.#models.effectiveServiceTier(model),
			resolveContextPromotionTarget: (model, contextWindow, signal) =>
				this.#maintenance.resolveContextPromotionTarget(model, contextWindow, signal),
			resolveCompactionModelCandidates: (model, availableModels) =>
				this.#maintenance.resolveCompactionModelCandidates(model, availableModels),
			resolveRetryFallbackRole: (selector, model, roleHint) =>
				this.#recovery.resolveRetryFallbackRole(selector, model, roleHint),
			retryFallbackChainKeys: (selector, model, options) =>
				this.#recovery.retryFallbackChainKeys(selector, model, options),
			findRetryFallbackCandidates: (role, selector, model) =>
				this.#recovery.findRetryFallbackCandidates(role, selector, model),
			modelRouter: () => this.#router,
			recordCyberPolicyRefusal: failure => this.#recovery.recordCyberPolicyRefusal(failure),
			cyberPolicyClosure: () => this.#cyberPolicyClosure,
			createCodexCompactionContext: createMaintenanceCodexCompactionContext,
			sessionId: () => this.sessionId,
			restrictOAuthAccounts: providerSessionId => this.#accountPoolScope?.restrict(providerSessionId),
			agentKind: () => this.#agentKind,
		};
		const sharedTransformProviderContext = config.transformProviderContext;
		this.#advisors = new SessionAdvisors(advisorsHost, {
			enabled: cfgAdvisorEnabled.get(this.settings),
			tools: config.advisorTools,
			createGrepTool: config.advisorCreateGrepTool,
			createEditTool: config.advisorCreateEditTool,
			getToolContext: config.advisorGetToolContext,
			mcpResources: config.advisorMcpResources,
			watchdogPrompt: config.advisorWatchdogPrompt,
			sharedInstructions: config.advisorSharedInstructions,
			sharedMaxNotesPerUpdate: config.advisorSharedMaxNotesPerUpdate,
			contextPrompt: config.advisorContextPrompt,
			memoryPrompt: config.advisorMemoryPrompt,
			configs: config.advisorConfigs,
			configWarnings: config.advisorConfigWarnings,
			streamFn: config.advisorStreamFn,
			createTransformProviderContext:
				config.createAdvisorTransformProviderContext ??
				(sharedTransformProviderContext ? () => sharedTransformProviderContext : undefined),
		});

		const maintenanceHost: SessionMaintenanceHost = {
			agent: this.agent,
			sessionManager: this.sessionManager,
			settings: this.settings,
			modelRegistry: this.#modelRegistry,
			extensionRunner: this.#extensionRunner,
			sideStreamFn: this.#sideStreamFn,
			chooseSideRoute: (models, signal, tried) => this.#chooseSideRoute(models, signal, tried),
			sideRouteServes: async (models, signal, tried) =>
				(await this.#router.choose({ ...this.#sideRouteRequest(models, tried), signal })).kind === "model",
			// Every model a run of this session may be served by: the chain-wide compaction reads it.
			routeReaders: () => {
				const requested = this.#requestedModel ?? this.model;
				return requested ? this.#recovery.routeCandidates(requested).map(candidate => candidate.model) : [];
			},
			providerSessionState: this.#providerSessionState,
			preferWebsockets: model => resolveWebsocketPreference(this.settings, model),
			model: () => this.model,
			// The level the main loop sends, the agent's: a compaction request that sends the main request's prefix keeps
			// its effort. Exact for `off` and every effort; no level reads as the compaction's default, as it did.
			thinkingLevel: () => (this.agent.state.disableReasoning ? ThinkingLevel.Off : this.agent.state.thinkingLevel),
			isDisposed: () => this.#isDisposed,
			// A session held to its own chain never promotes to a model outside it.
			modelFallbackDisabled: () => this.#disableModelFallback || config.exclusiveRetryFallbackRole !== undefined,
			isStreaming: () => this.isStreaming,
			isGeneratingHandoff: () => this.isGeneratingHandoff,
			promptGeneration: () => this.#promptGeneration,
			sessionId: () => this.sessionId,
			messages: () => this.messages,
			baseSystemPrompt: () => this.#tools.baseSystemPrompt,
			goalModeState: () => this.#goalModeState,
			planReferencePath: () => this.#planReferencePath,
			nonMessageTokenSource: () => this,
			hasExperimentalContextRolloverTools: () => {
				const enabled = this.#tools.getEnabledToolNames();
				for (const name in EXPERIMENTAL_CONTEXT_REQUIRED_TOOLS) {
					if (!enabled.includes(name) || !this.#tools.getToolByName(name)) return false;
				}
				return true;
			},
			takeExperimentalContextRolloverRequest: context => {
				for (const toolResult of context?.toolResults ?? []) {
					if (toolResult.isError) continue;
					const dispatch = writeDeviceDispatch(toolResult.toolName, toolResult);
					const details =
						toolResult.toolName === "new_context"
							? toolResult.details
							: dispatch?.mode === "execute" && dispatch.tool === "new_context"
								? dispatch.inner
								: undefined;
					if (isRecord(details) && details.requested === true) return true;
				}
				return false;
			},
			queueExperimentalContextNotesReminder: prompt => {
				if (this.#isDisposed) return;
				this.#experimentalContextNotesReminder = { prompt, generation: this.#promptGeneration };
			},
			memoryBackendSession: () => this,
			emitSessionEvent: (event, options) => this.#emitSessionEvent(event, options),
			emitNotice: (level, message, source) => this.emitNotice(level, message, source),
			scheduleAgentContinue: options => this.#scheduleAgentContinue(options),
			scheduleCompactionContinuation: options => this.#scheduleCompactionContinuation(options),
			hasDrainableQueuedMessages: () => this.#hasDrainableQueuedMessages(),
			persistTurnMessagesForMidRunCompaction: context => this.#persistTurnMessagesForMidRunCompaction(context),
			findLastAssistantMessage: () => this.#findLastAssistantMessage(),
			disconnectFromAgent: () => this.#disconnectFromAgent(),
			reconnectToAgent: () => this.#reconnectToAgent(),
			drainStrandedQueuedMessages: () => this.#drainStrandedQueuedMessages(),
			buildDisplaySessionContext: (model, options) => this.buildDisplaySessionContext(model, options),
			replaceMessagesFromSessionContext: messages => this.replaceMessagesFromSessionContext(messages),
			appendEvalStateContext: () => this.#appendLiveEvalStateContext(),
			persistEvalStateContext: () => {
				// The rewritten history carries no snapshot yet, so always build one.
				const message = this.#buildEvalStateContextMessage([]);
				if (message) this.sessionManager.appendMessage(message);
			},
			convertToLlmForSideRequest: messages => this.#convertToLlmForSideRequest(messages),
			missingInstructionSectionNoticeTexts: messages => this.#tools.missingInstructionSectionNoticeTexts(messages),
			buildLiveProviderContext: async (summarized, retained, signal, model) => {
				// compact() rebuilds the previous summary message; send the live
				// agent's own one. Conversion caches key on message identity, so a
				// copy would re-render the bytes the live turns already sent.
				const liveSummary = this.agent.state.messages[0];
				const first = summarized[0];
				const history =
					first?.role === "compactionSummary" &&
					liveSummary?.role === "compactionSummary" &&
					liveSummary.timestamp === first.timestamp
						? [liveSummary, ...summarized.slice(1)]
						: summarized;
				// Transform the whole history as the live turn does, then cut it:
				// provider transforms (inline imaging, image budgets) decide per
				// request, so a separately transformed prefix can differ. The prefix
				// counts as an owned dialect sends it (a run of tool results is one message).
				const prefixLength = this.agent.encodeDialectHistory(
					await this.convertMessagesToLlm(history, signal, model),
					model,
				).length;
				const live = await this.agent.buildSideRequestContext(
					await this.convertMessagesToLlm([...history, ...retained], signal, model),
					{ model },
				);
				// Date/cwd reminder controls are the only messages the transforms
				// insert: count past them, and leave out any at the cut, so the kept
				// turns follow the summarized range directly.
				let cut = 0;
				for (let counted = 0; cut < live.messages.length && counted < prefixLength; cut++) {
					if (!isDateCwdReminderControl(live.messages[cut]!)) counted++;
				}
				return { ...live, messages: live.messages.slice(0, cut) };
			},
			obfuscateTextForProvider: text => this.#obfuscateTextForProvider(text),
			obfuscatePreparationForProvider: preparation => this.#obfuscatePreparationForProvider(preparation),
			getPromptCacheKeyForModel: model => this.getPromptCacheKeyForModel(model),
			closeCodexProviderSessionsForHistoryRewrite: () => this.#closeCodexProviderSessionsForHistoryRewrite(),
			resetCodexProviderAfterCompaction: compaction => this.#resetCodexProviderAfterCompaction(compaction),
			resetPlanReference: () => {
				this.#planReferenceSent = false;
			},
			syncTodoPhasesFromBranch: () => {
				this.#todo.syncFromBranch();
				this.#modelMentions.syncFromBranch();
			},
			resetAdvisorRuntimes: (reason, options) => this.#advisors.resetAllRuntimes(reason, options),
			rebaseAdvisorPrefix: reason => this.#advisors.rebaseDeliveredPrefixes(reason),
			rebaseAfterCompaction: () => this.#stats.rebaseAfterCompaction(),
			releaseBeforeCut: () => {
				this.agent.appendOnlyContext?.resetSyncCursor();
				this.#cacheWarmer?.cancel();
				// The arm copies the array of the messages the last request sent; a compaction
				// moved some of them before its cut, and the next request arms again.
				this.#lastRequestArm = undefined;
				// Built again from the new cut on at its next use.
				this.#persistedMessageKeys = undefined;
				// The turns the next request sends, as the provider context names them.
				this.#dateCwdReminder?.retainTurns(
					convertMessagesForContextView(this.agent.state.messages).map(({ message }) => message),
				);
				// No cached conversation carries the level `auto` resolved any more.
				this.#models.releaseAutoThinkingLevel();
			},
			recordAnchoredHistoryRewrite: tokensRemoved => this.#stats.recordAnchoredHistoryRewrite(tokensRemoved),
			getContextBreakdown: options => this.getContextBreakdown(options),
			getContextUsage: options => this.getContextUsage(options),
			observedPromptCacheEntry: () => this.observedPromptCacheEntry(),
			getContextAnswer: reader => this.#stats.getContextAnswer(reader),
			shake: (mode, options) => this.shake(mode, options),
			dropImages: () => this.dropImages(),
			generateHandoffDocument: (customInstructions, options) =>
				this.#handoff.generateDocument(customInstructions, options),
			removeAssistantMessageFromActiveContext: message =>
				this.#recovery.removeAssistantMessageFromActiveContext(message),
			dropPersistedAssistantTurn: message => this.#recovery.dropPersistedAssistantTurn(message),
			retainTerminalFailure: message => {
				this.#prunedTerminalFailure = message;
			},
			runRecoveryCompactionWithRollback: (reason, message, options) =>
				this.#recovery.runRecoveryCompactionWithRollback(reason, message, options),
			parseRetryAfterMsFromError: (errorMessage, headerRetryAfterMs) =>
				this.#recovery.parseRetryAfterMsFromError(errorMessage, headerRetryAfterMs),
			setModelTemporary: (model, thinkingLevel, options) =>
				this.#models.setModelTemporary(model, thinkingLevel, options, "automatic"),
			continueInNewRun: source => this.#continueInNewRun(source),
			abort: options => this.abort(options),
			abortHandoff: () => this.abortHandoff(),
		};
		this.#maintenance = new SessionMaintenance(maintenanceHost);
		this.addDisposer(
			this.agent.addBeforeModelCallHook((_signal, context) =>
				this.#maintenance.renderArchiveForModel(context.messages),
			),
		);
		// A request waits for a model switch in progress, so the first request on the new model carries its prompt.
		this.addDisposer(
			this.agent.addBeforeModelCallHook(() =>
				this.#prewalkRollbacks.size > 0
					? Promise.all(this.#prewalkRollbacks).then(() => this.#tools.settleModelSwitch())
					: this.#tools.settleModelSwitch(),
			),
		);
		// A held settings rebuild, and a kept restored transcript prompt, give way to this process's live build at the
		// first request after the prompt cache entry lapses or can no longer be read, or five minutes after the change
		// they withhold, whichever comes first ({@link #releaseWithheldPromptChangesIfDue}); so does a base kept in place
		// of that build (a stored prompt a release kept, or a bound prompt a rebuild that changed instruction texts alone
		// kept), at the lapse. The lapse check carries the release at a compaction: the `compaction` entry it writes
		// leaves the entry unreadable.
		this.addDisposer(
			this.agent.addBeforeModelCallHook(() => {
				if (this.#promptSentWithheldChanges) {
					this.#promptSentWithheldChanges = false;
					// What came due by its time since the prompt's notices were written waits a request, as they say;
					// an entry that lapsed meanwhile (or that this request cannot read) is written whole anyway.
					// Nothing kept for the cached prefix, nothing to release: the lapse check is skipped.
					if (!this.#tools.keepsStoredPromptBytes || !this.#maintenance.promptCacheLapsed()) return;
				}
				return this.#releaseWithheldPromptChangesIfDue();
			}),
		);
		// A move off a file another process writes copies the transcript into a sibling under a new id, which the
		// conversation goes on in, as on every other copy.
		this.addDisposer(
			this.sessionManager.onPersistenceNotice(notice => {
				const from = this.sessionManager.movedOffSessionId(notice);
				if (from) this.#followSessionCopy(from);
			}),
		);
		// A request past the cap mid-run stops the run before it is sent: no turn opens, nothing is billed.
		// The gate is registered only while a cap is set: any before-model-call gate also turns a user abort
		// before the next request into a clean stop, which leaves no interrupted turn for `/retry`.
		let removeCostCapGate: (() => void) | undefined;
		const syncCostCapGate = () => {
			if (this.#costGate.capped) {
				removeCostCapGate ??= this.agent.addBeforeModelCall(() => {
					const refusal = this.#refuseOverCostCap();
					return refusal ? { stop: true, reason: refusal.message } : undefined;
				});
			} else if (removeCostCapGate) {
				removeCostCapGate();
				removeCostCapGate = undefined;
			}
		};
		syncCostCapGate();
		this.addDisposer(this.#costGate.onCapChange(syncCostCapGate));
		this.addDisposer(() => removeCostCapGate?.());
		// The tree's cyber-policy closure is enforced at the process's model-call checkpoint
		// (`installCyberPolicyGuard`): every model call of every caller, a run in flight included, is
		// held while the closure closes its route. Each of this session's runs asks the route hook first,
		// which serves the run on a route that is not cooling, so another family can take the turn.
		// The agent's scope is the closure (set above, before the advisors were built).
		this.addDisposer(installCyberPolicyGuard(this.#cyberPolicyClosure));
		// The same checkpoint refuses a route the router cools (`model-cooldown-guard.ts`), for every caller: the
		// session's runs, its side requests, its advisors and the role models' direct calls.
		this.addDisposer(installModelCooldownGuard(this.#modelRegistry, this.#cyberPolicyClosure));
		// Restore provider fallback state before conversion, independently of input preparation and recording.
		this.addDisposer(this.agent.addBeforeModelCallHook(() => this.#providerFallbacks.sync()));
		this.agent.setRouteHook(
			request => this.#chooseRoute(request),
			change => this.#installRoute(change),
		);
		this.addDisposer(() => this.agent.setRouteHook(undefined));
		this.addDisposer(this.#cyberPolicyClosure.onChange(() => this.#recordCyberPolicyHoldEntry()));
		this.#restoreRecordedCooldowns();

		const handoffHost: SessionHandoffHost = {
			agent: this.agent,
			sessionManager: this.sessionManager,
			settings: this.settings,
			modelRegistry: this.#modelRegistry,
			sideStreamFn: this.#sideStreamFn,
			chooseSideRoute: async signal => (await this.#chooseConversationSideRoute(signal)).route,
			obfuscator: () => this.#obfuscator,
			model: () => this.model,
			sessionId: () => this.sessionId,
			getPromptCacheKeyForModel: model => this.getPromptCacheKeyForModel(model),
			setSkipPostTurnMaintenance: timestamp => {
				this.#maintenance.skipPostTurnMaintenanceAssistantTimestamp = timestamp;
				if (timestamp === undefined) this.#postTurnHandoffSpeculation = undefined;
			},
			obfuscateTextForProvider: text => this.#obfuscateTextForProvider(text),
			deobfuscateFromProvider: text => this.#deobfuscateFromProvider(text),
			convertMessagesToLlm: (messages, signal, model) => this.convertMessagesToLlm(messages, signal, model),
			prepareSimpleStreamOptions: (options, provider) => this.prepareSimpleStreamOptions(options, provider),
			effectiveServiceTier: model => this.#models.effectiveServiceTier(model),
			missingInstructionSectionNotices: messages => this.#sideInstructionSectionNotices(messages),
		};
		this.#handoff = new SessionHandoff(handoffHost);

		this.#rehydrateCheckpointRewindState();

		// Always subscribe to agent events for internal handling
		// (session persistence, hooks, auto-compaction, retry logic)
		this.#unsubscribeAgent = this.agent.subscribe(this.#handleAgentEvent);
		this.#unsubscribeQueueChange = this.agent.onQueueChange(() => this.#handleAgentQueueChange());
		this.addDisposer(this.agent.onPauseChange(paused => this.#onAgentPauseChange(paused)));
		this.addDisposer(this.sessionManager.onPersistenceError(() => this.#queuePersistenceFailureMessage()));
		// Re-evaluate append-only context mode when the setting changes at runtime.
		cfgProviderAppendOnlyContext.listen(this, () => this.#syncAppendOnlyContext(this.model));
		cfgModelRoles.listen(this, () => this.#advisors.reconcileModelRoles());
		// Re-derive the active model's effective context window when the
		// extended-context setting flips at runtime, or a per-model compaction
		// point moves past (or back inside) a standard window or is switched on/off: the registry
		// re-clamps (or restores) extended windows, and the live model object must
		// follow so compaction thresholds and context display react immediately.
		cfgExtendedContext.listen(this, () => this.#reapplyContextWindowPolicy());
		cfgCompactionModelThresholds.listen(this, () => this.#reapplyContextWindowPolicy());
		cfgCompactionModelThresholdsEnabled.listen(this, () => this.#reapplyContextWindowPolicy());
		cfgBrowserEnabled.listen(this, enabled => this.#reconcileEvalPreludeSetting("browser.enabled", enabled));
		cfgComputerEnabled.listen(this, enabled => this.#reconcileEvalPreludeSetting("computer.enabled", enabled));
		cfgRatchetEnabled.listen(this, enabled => this.#reconcileEvalPreludeSetting("ratchet.enabled", enabled));
		cfgArchiveEnabled.listen(this, enabled => this.#reconcileEvalPreludeSetting("archive.enabled", enabled));
		cfgBrowserIdleCloseSec.listen(this, seconds => {
			const ownerId = this.sessionManager.getSessionId() ?? "";
			// Any change invalidates the armed deadline: cancel first (its
			// sequence bump stops an in-flight sweep re-arming the old
			// value), then re-arm under the new one. A non-positive value
			// arms nothing, which is the disable path.
			cancelIdleCloseForOwner(ownerId);
			if (seconds > 0) {
				armIdleCloseForOwner(ownerId, seconds * 1000);
			}
		});

		// Config-declared resolution done against the catalog as it stands at
		// construction can be premature: background discovery is started
		// fire-and-forget (before the session in the SDK path, right after it in
		// the CLI path), so discovery-backed providers (e.g. GitHub Copilot, or a
		// models.yml LiteLLM provider with a cold cache) may not be populated yet.
		// Reactivate a `no_model` advisor (#9010), retract stale
		// retry.fallbackChains warnings (#10048), rebind the active model to
		// its refreshed same-selector entry (#10488), and surface registry
		// warnings discovery produced (e.g. an unreachable OLLAMA_BASE_URL)
		// once discovery settles.
		void this.#retryInactiveAdvisorAfterModelDiscovery();
		void this.#revalidateFallbackChainsAfterModelDiscovery();
		if (config.rebindModelAfterDiscovery) void this.#rebindActiveModelAfterModelDiscovery();
		void this.#surfaceModelRegistryWarningsAfterDiscovery();
		this.#watchWorkspaceAndPowerSettings();
		this.#watchSessionSettings();
		this.#watchModelAvailabilitySettings();
		// Last: makes the session addressable by its instance key (and, on a worker, published to main).
		registerLocalSession(this);
	}

	/** Registers teardown to run when this session is disposed (e.g. handle listeners bound to it). */
	addDisposer(dispose: () => void): void {
		this.#disposers.push(dispose);
	}

	/**
	 * Registers a release of memory held for this session outside its transcript, run on every dispose path after the
	 * terminal flush (also when a failed close keeps the transcript) and again once a run that outlived the dispose
	 * drain settles (it may refill what the first pass freed), so it must be repeatable.
	 */
	addRetainedMemoryRelease(release: () => void): void {
		this.#retainedMemoryReleases.push(release);
	}

	/**
	 * Opt this session in to autonomous idle maintenance (the idle recap and idle compaction, both governed by
	 * their settings); recaps reach the owner through `options.onRecap`. One scheduler per session: repeating the
	 * call keeps the first owner's options, so a view that re-asserts itself cannot duplicate work or displace them.
	 * A disposed session cannot start any. Teardown is registered with {@link addDisposer}.
	 */
	enableIdleMaintenance(options: IdleMaintenanceOptions = {}): void {
		if (this.#isDisposed || this.#idleMaintenance) return;
		const maintenance = new IdleMaintenance(this, options);
		this.#idleMaintenance = maintenance;
		this.addDisposer(() => maintenance.dispose());
	}

	/**
	 * The owner's inputs to idle maintenance changed (draft, focus, a scheduled turn that went away): abort work
	 * that is no longer wanted and re-arm whatever the current idle stretch still owes. No-op until enabled.
	 */
	refreshIdleMaintenance(): void {
		this.#idleMaintenance?.refresh();
	}

	/**
	 * `browser.enabled` / `computer.enabled` / `ratchet.enabled` / `archive.enabled` change the live eval preludes; the browser toggle also
	 * re-filters its MCP tools first. An empty transcript rebuilds the system prompt to advertise
	 * them; mid-session the cached prompt stays byte-stable and the next user prompt carries a
	 * hidden prelude notice instead (see {@link SessionTools.takeEvalPreludeNotice}).
	 * A failed browser switch-on reverts to off.
	 */
	async #reconcileEvalPreludeSetting(
		path: "browser.enabled" | "computer.enabled" | "ratchet.enabled" | "archive.enabled",
		enabled: boolean,
	): Promise<void> {
		try {
			if (path === "browser.enabled" && this.#reconcileBrowserMcpFilter) {
				const tools = await this.#reconcileBrowserMcpFilter(enabled);
				await this.refreshMCPTools(tools);
			}
			if (this.agent.state.messages.length === 0) await this.refreshBaseSystemPrompt();
		} catch (error) {
			if (path === "browser.enabled" && enabled && cfgBrowserEnabled.get(this.settings)) {
				cfgBrowserEnabled.override(this.settings, false);
			}
			logger.warn("Failed to reconcile eval prelude setting change", { path, error: String(error) });
		}
	}

	/**
	 * `disabledProviders`: reads filter at use time; the catalog rebuild re-seeds
	 * re-enabled providers (implicit local servers, cached discoveries).
	 * `prewalk.enabled` (top-level sessions): arms the default hand-off or drops a
	 * pending one, effective from the next turn.
	 */
	#watchModelAvailabilitySettings(): void {
		cfgDisabledProviders.listen(this, () => this.#modelRegistry.reapplyModelPolicies());
		if (this.#agentKind !== "main") return;
		cfgPrewalkEnabled.listen(this, enabled => {
			if (!enabled) {
				this.#prewalk.disarm();
				return;
			}
			if (this.#prewalk.state) return;
			const prewalk = this.#resolveDefaultPrewalk();
			if (prewalk) this.#prewalk.arm(prewalk.target, prewalk.thinkingLevel);
		});
	}

	/** Resolves a prewalk target selector like `--prewalk-into`: role aliases, scoped models, match preferences. */
	#resolvePrewalkTarget(selector: string): Prewalk | string {
		const scoped = this.scopedModels.map(entry => entry.model);
		const resolved = resolveCliModel({
			cliModel: selector,
			modelRegistry: this.#modelRegistry,
			availableModels: scoped.length > 0 ? scoped : undefined,
			settings: this.settings,
			preferences: getModelMatchPreferences(this.settings),
		});
		const target = resolved.model;
		if (!target) return resolved.error ?? `model "${selector}" not found`;
		if (cfgDisabledProviders.get(this.settings).includes(target.provider)) {
			return `provider "${target.provider}" is disabled`;
		}
		if (!this.#modelRegistry.hasConfiguredAuth(target)) return `no API key for ${target.provider}/${target.id}`;
		return { target, thinkingLevel: resolved.thinkingLevel };
	}

	/** Resolve the configured startup/new-session handoff using the settings-change selection path. */
	#resolveDefaultPrewalk(): Prewalk | undefined {
		const resolved = this.#resolvePrewalkTarget(cfgPrewalkInto.get(this.settings));
		if (typeof resolved !== "string") return resolved;
		this.emitNotice("warning", `Prewalk not armed: ${resolved}.`, "prewalk");
		return undefined;
	}

	#resolveAutoPrewalkTarget(
		warn = (message: string) => this.emitNotice("warning", message, "prewalk"),
	): Prewalk | undefined {
		const selector = cfgPrewalkAutoTarget.get(this.settings);
		const resolved = this.#resolvePrewalkTarget(selector);
		if (typeof resolved !== "string") return resolved;
		warn(`Auto-prewalk not armed: target "${selector}": ${resolved}.`);
		return undefined;
	}

	/**
	 * Applies session-level settings (queue modes, sampling, service tiers,
	 * advisors, think tool, skillful) to the live session whenever they change.
	 * Setters that persist route back here idempotently. `defaultThinkingLevel`
	 * is deliberately absent: it seeds new sessions, and a later write (config
	 * reload, another process, a parent session) must not override a running
	 * session's selection — the settings panel and `cfg://` apply it explicitly.
	 */
	#watchSessionSettings(): void {
		cfgSteeringMode.listen(this, mode => this.agent.setSteeringMode(mode));
		cfgFollowUpMode.listen(this, mode => this.agent.setFollowUpMode(mode));
		cfgInterruptMode.listen(this, mode => this.agent.setInterruptMode(mode));
		cfgSampling.listen(this, sampling => {
			this.agent.temperature = sampling.temperature;
			this.agent.topP = sampling.topP;
			this.agent.topK = sampling.topK;
			this.agent.minP = sampling.minP;
			this.agent.presencePenalty = sampling.presencePenalty;
			this.agent.repetitionPenalty = sampling.repetitionPenalty;
			this.agent.hideThinkingSummary = sampling.hideThinkingSummary;
		});
		cfgTierOpenai.listen(this, tier => this.setServiceTierFamily("openai", serviceTierSettingToTier(tier)));
		cfgTierAnthropic.listen(this, tier => this.setServiceTierFamily("anthropic", serviceTierSettingToTier(tier)));
		cfgTierGoogle.listen(this, tier => this.setServiceTierFamily("google", serviceTierSettingToTier(tier)));
		cfgAdvisorRuntimeInputs.listen(this, (next, previous) => {
			// A budget/tier edit rebuilds a running advisor (both are part of its
			// runtime signature) without overriding a session-only `/advisor` toggle.
			if (next.enabled !== previous.enabled) this.setAdvisorEnabled(next.enabled);
			else if (this.isAdvisorEnabled()) this.setAdvisorEnabled(true);
		});
		cfgExternalThinking.listen(this, async () => {
			try {
				await this.#tools.reconcileThinkTool();
			} catch (error) {
				this.emitNotice("error", `Failed to apply external thinking: ${error}`);
			}
		});
		this.#skillfulApplied = cfgSkillful.get(this.settings);
		cfgSkillful.listen(this, skillful => this.#applySkillful(skillful));
	}

	/** Keeps workspace roots, the auto-QA prompt note, and the held power assertion in step with live settings. */
	#watchWorkspaceAndPowerSettings(): void {
		this.#settingsWorkspaceDirectories = cfgWorkspaceAdditionalDirectories.get(this.settings);
		this.#autoQaEnabled = isAutoQaEnabled(this.settings);
		cfgPowerSleepPrevention.listen(this, () => {
			// Swap the held assertion for the new mode mid-prompt; idle sessions
			// pick the mode up when the next prompt begins, and a parked one when
			// it resumes (see #onAgentPauseChange).
			if (this.#promptInFlightCount === 0 || this.agent.isPaused) return;
			this.#releasePowerAssertion();
			this.#acquirePowerAssertion();
		});
		cfgWorkspacePromptInputs.listenChanges(this, async settingsChange => {
			const rootsChanged = await this.#syncSettingsWorkspaceDirectories();
			const autoQaEnabled = isAutoQaEnabled(this.settings);
			const autoQaChanged = autoQaEnabled !== this.#autoQaEnabled;
			this.#autoQaEnabled = autoQaEnabled;
			if ((rootsChanged || autoQaChanged) && !this.#isDisposed) {
				await this.refreshBaseSystemPrompt(undefined, { settingsChange });
			}
		});
	}

	/**
	 * Apply a `workspace.additionalDirectories` edit to the live session: roots
	 * dropped from the setting are removed, new ones added. Roots from `--add-dir`,
	 * `/add-dir`, or the resumed session header are left alone. Returns whether
	 * the session's workspace roots changed.
	 */
	async #syncSettingsWorkspaceDirectories(): Promise<boolean> {
		const previous = this.#settingsWorkspaceDirectories;
		const next = cfgWorkspaceAdditionalDirectories.get(this.settings);
		this.#settingsWorkspaceDirectories = next;
		let changed = false;
		for (const directory of previous) {
			if (next.includes(directory)) continue;
			if ((await this.sessionManager.removeWorkspaceDirectory(directory)) !== null) changed = true;
		}
		for (const directory of next) {
			if (previous.includes(directory)) continue;
			try {
				if ((await this.sessionManager.addWorkspaceDirectory(directory)) !== null) changed = true;
			} catch (error) {
				logger.warn("Skipping workspace.additionalDirectories entry", { directory, error: String(error) });
			}
		}
		return changed;
	}

	/** Model registry for API key resolution and model discovery */
	get modelRegistry(): ModelRegistry {
		return this.#modelRegistry;
	}

	get asyncJobManager(): AsyncJobManagerApi | undefined {
		return this.#asyncJobManager;
	}

	getAgentId(): string | undefined {
		return this.#agentId;
	}

	/** Dequeue the next HARD forced tool choice for the upcoming LLM call, dropping
	 *  (and rejecting) one whose named tool is no longer active. */
	#nextHardToolChoice(): ToolChoice | undefined {
		const choice = this.#toolChoiceQueue.nextToolChoice();
		if (isToolChoiceActive(choice, this.agent.state.tools)) {
			return choice;
		}
		this.#toolChoiceQueue.reject("unavailable");
		return undefined;
	}

	/**
	 * The per-turn tool-choice directive for the agent loop's `getToolChoice`. Priority:
	 *   1. a HARD forced choice from the queue (genuine forces: user-force, eager-todo, …) —
	 *      consuming (advances the queue generator);
	 *   2. else, when a non-forcing preview is pending, a {@link SoftToolRequirement} — a
	 *      PEEK (advances/pops nothing), so the agent-loop injects the reminder once per head
	 *      and escalates to a forced `write` only if the model declines to
	 *      resolve via `xd://resolve` or `xd://reject`. A compliant turn
	 *      pays ZERO tool_choice change (no prompt-cache messages-cache invalidation);
	 *   3. else undefined.
	 */
	nextToolChoiceDirective(): ToolChoiceDirective | undefined {
		const hard = this.#nextHardToolChoice();
		if (hard !== undefined) return hard;
		const head = this.#toolChoiceQueue.peekPendingHead();
		if (head !== undefined) {
			return {
				soft: true,
				id: head.id,
				// Preview resolution is a `write` to xd://resolve or xd://reject;
				// only those exact shapes satisfy the requirement — a plain write
				// elsewhere is a detour.
				toolName: "write",
				satisfies: isPreviewResolutionToolCall,
				reminder: [buildResolveReminderMessage(head.sourceToolName)],
			};
		}
		return undefined;
	}

	#withTaggedInputToolChoice = (
		inputs: readonly AgentMessage[],
		select: (preserveDeferred?: (discard: () => void) => void) => ToolChoiceDirective | undefined,
	): ToolChoiceDirective | undefined => {
		if (!inputs.some(input => this.#taggedInputEffects.get(input)?.noteUserTurn)) return select();
		// Leave the reminder in the queue (or deferred at a pre-model stop)
		// until a record actually replaces it.
		const label = "plan-mode-decision";
		return this.#toolChoiceQueue.withoutLabel(label, () => {
			if (!this.#toolChoiceQueue.isInFlightLabel(label)) return select();
			return select(discard => {
				for (const input of inputs) {
					const effects = this.#taggedInputEffects.get(input);
					if (effects?.noteUserTurn) effects.discardDeferredPlanChoice = discard;
				}
			});
		});
	};

	/** Peek the head non-forcing pending preview invoker, for the preview-resolution dispatch. */
	peekPendingInvoker(): ((input: unknown) => Promise<unknown> | unknown) | undefined {
		return this.#toolChoiceQueue.peekPendingInvoker();
	}

	/** Clear stale non-forcing pending preview invokers after a resolve dispatch proves none can run. */
	clearPendingInvokers(): void {
		this.#toolChoiceQueue.clearPendingInvokers();
	}

	/**
	 * Force the next model call to target a specific active tool, then terminate
	 * the agent loop. Pushes a two-step sequence [forced, "none"] so the model
	 * calls exactly the forced tool once and then cannot call another.
	 */
	setForcedToolChoice(toolName: string): void {
		if (!this.getActiveToolNames().includes(toolName)) {
			throw new Error(`Tool "${toolName}" is not currently active.`);
		}

		const forced = buildNamedToolChoice(toolName, this.model);
		if (!forced || typeof forced === "string") {
			throw new Error("Current model does not support forcing a specific tool.");
		}

		this.#toolChoiceQueue.pushSequence([forced, "none"], {
			label: "user-force",
			onRejected: info => (info.reason === "unavailable" ? "drop_sequence" : "requeue"),
		});
	}

	/** The tool-choice queue: forces forthcoming tool invocations and carries handlers. */
	get toolChoiceQueue(): ToolChoiceQueue {
		return this.#toolChoiceQueue;
	}

	/** Peek the in-flight directive's invocation handler for the preview-resolution dispatch. */
	peekQueueInvoker(): ((input: unknown) => Promise<unknown> | unknown) | undefined {
		return this.#toolChoiceQueue.peekInFlightInvoker();
	}

	/** Plan-proposal handler consulted by `xd://propose` while plan mode is active. */
	#planProposalHandler: PlanProposalHandler | undefined;

	peekPlanProposalHandler(): PlanProposalHandler | undefined {
		return this.#planProposalHandler;
	}

	/** The handler can ask the user to approve the plan mid-turn (ACP), so it runs as a {@link waitForUser}. */
	setPlanProposalHandler(handler: PlanProposalHandler | null): void {
		this.#planProposalHandler = handler
			? title => this.waitForUser(() => handler(title), "a plan approval", { kind: "permission" })
			: undefined;
	}

	#sessionBeforeSwitchReconciler: (() => Promise<void>) | undefined;

	setSessionBeforeSwitchReconciler(reconciler: (() => Promise<void>) | null): void {
		this.#sessionBeforeSwitchReconciler = reconciler ?? undefined;
	}

	#sessionSwitchReconciler: (() => Promise<void>) | undefined;

	setSessionSwitchReconciler(reconciler: (() => Promise<void>) | null): void {
		this.#sessionSwitchReconciler = reconciler ?? undefined;
	}

	/**
	 * Re-anchor mode state to the session a branch or `/new` just minted. Both
	 * mint a new session id/file, so without this the interactive-mode reconciler
	 * keeps the previous session's transient mode: a stale vibe owner scope trips
	 * the guard in `VibeRuntime.#persistModeExit` after a branch (issue #10468),
	 * and plan/goal mode keeps running in a new session that records no mode
	 * (issue #14653). Mirrors the reconcile step `switchSession` runs for the same
	 * reason. Best-effort: a reconcile failure must not roll back an
	 * otherwise-successful transition.
	 */
	async #reconcileModeAfterTransition(): Promise<void> {
		try {
			await this.#sessionSwitchReconciler?.();
		} catch (error) {
			logger.warn("Failed to reconcile session mode after session transition", {
				sessionFile: this.sessionFile,
				error: String(error),
			});
		}
	}

	/** Provider-scoped mutable state store for transport/session caches. */
	get providerSessionState(): Map<string, ProviderSessionState> {
		return this.#providerSessionState;
	}

	/** Request preference from the live setting for the current model's API. */
	get preferWebsockets(): boolean | undefined {
		return resolveWebsocketPreference(this.settings, this.model);
	}

	getHindsightSessionState(): HindsightSessionState | undefined {
		return this.#hindsightSessionState;
	}

	/** Whether the hindsight memory backend is active for this session. */
	get hindsightActive(): boolean {
		return this.#hindsightSessionState !== undefined;
	}

	setHindsightSessionState(state: HindsightSessionState | undefined): HindsightSessionState | undefined {
		const previous = this.#hindsightSessionState;
		this.#hindsightSessionState = state;
		return previous;
	}

	getMnemopiSessionState(): MnemopiSessionState | undefined {
		return getMnemopiSessionState(this);
	}

	/** TTSR manager for time-traveling stream rules */
	get ttsrManager(): TtsrManager | undefined {
		return this.#ttsr.manager;
	}

	/** Secret obfuscator, when secrets are configured; /share redaction reuses it. */
	get obfuscator(): SecretObfuscator | undefined {
		return this.#obfuscator;
	}

	/** Install the obfuscator built after a live `secrets.enabled` switch-on. */
	setObfuscator(obfuscator: SecretObfuscator | undefined): void {
		this.#obfuscator = obfuscator;
	}

	/** Whether a TTSR abort is pending (stream was aborted to inject rules) */
	get isTtsrAbortPending(): boolean {
		return this.#ttsr.abortPending;
	}

	/** Whether an expected internal plan-mode abort is pending. Consumed by
	 *  `#handleAgentEvent` to stamp `SILENT_ABORT_MARKER` on the next aborted
	 *  assistant message_end; callers clear it in `finally`. */
	get isPlanInternalAbortPending(): boolean {
		return this.#planInternalAbortPending;
	}

	/** Arm the silent-abort marker for the next aborted assistant message_end.
	 *  Caller MUST clear via `clearPlanInternalAbortPending()` in a `finally`
	 *  to guarantee no leak. */
	markPlanInternalAbortPending(): void {
		this.#planInternalAbortPending = true;
	}

	/** Unconditionally clear the silent-abort flag. Idempotent: safe when the
	 *  flag was never set OR was already consumed by `#handleAgentEvent`. */
	clearPlanInternalAbortPending(): void {
		this.#planInternalAbortPending = false;
	}

	getAsyncJobSnapshot(options?: { recentLimit?: number }): AsyncJobSnapshot | null {
		const manager = this.#asyncJobManager;
		return manager ? asyncJobSnapshot(manager, this.#agentId, options) : null;
	}

	/**
	 * Live widgets of this session's running async jobs (the owner scope of
	 * {@link getAsyncJobSnapshot}), in job order. Reading a widget marks it
	 * shown, which is what lets its spec be written.
	 */
	getRunningJobWidgets(): JobWidgetEntry[] {
		const manager = this.#asyncJobManager;
		return manager ? runningJobWidgets(manager, this.#agentId) : [];
	}

	/**
	 * Async jobs of this agent and every subagent below it: the running ones and
	 * the `recentLimit` (default 10) newest settled ones across the tree, with the subagents
	 * that own them and the ancestors linking those to this agent. Lineage comes
	 * from the agent registry, falling back to the task job that runs a subagent
	 * once its registry entry is gone.
	 */
	getAsyncJobTree(options?: { recentLimit?: number }): AsyncJobTree | null {
		const manager = this.#asyncJobManager;
		return manager ? asyncJobTree(manager, this.#agentId, options) : null;
	}

	/**
	 * Asks for the captions of the running commands in this agent's job tree
	 * (see {@link getAsyncJobTree}), for a listing that prints them (`/jobs full`).
	 */
	requestJobCaptions(): void {
		const manager = this.#asyncJobManager;
		if (manager) requestJobTreeCaptions(manager, this.#agentId);
	}

	/**
	 * Inspect one async job in this agent's tree (see {@link getAsyncJobTree}):
	 * its command, live pids, exit status and output. Undefined when the job is
	 * unknown, owned outside the tree, or evicted.
	 */
	inspectAsyncJob(id: string): AsyncJobInspection | undefined {
		const manager = this.#asyncJobManager;
		return manager ? inspectAsyncJob(manager, this.#agentId, id) : undefined;
	}

	/** Cancel a running async job this session owns; false when there is none by that id. */
	cancelAsyncJob(id: string): boolean {
		const manager = this.#asyncJobManager;
		return manager !== undefined && cancelOwnedAsyncJob(manager, this.#agentId, id);
	}

	/**
	 * Cancel async jobs registered by *this* agent only. Used by lifecycle
	 * transitions (newSession, switchSession, handoff, dispose) so a subagent
	 * cleans up its own background work without touching its parent's jobs.
	 *
	 * Cleanup runs against this session's scoped manager: running jobs are
	 * cancelled, finished rows are evicted with their pending deliveries, and any
	 * async-result follow-up already queued for injection is dropped. Subagents have
	 * unique agent ids and inherit the parent's manager to clean up their own
	 * jobs. A secondary in-process top-level session gets no scoped manager,
	 * because it defaults to `MAIN_AGENT_ID`; reaching through the global
	 * singleton would tear down the owning primary session's bash/task jobs at
	 * dispose time (issue #1923).
	 *
	 * No-op when no manager is reachable or this session has no agent id.
	 *
	 * Each job aborts with `reason`, whose kind a subagent of the job reads
	 * ({@link turnAbortKind}): a lifecycle transition of the session itself (`/new`,
	 * a switch, a branch, a context reset) stops it; a dispose ends it as the dispose
	 * says ({@link AgentSessionDisposeOptions.ownedJobsEnd}).
	 */
	#cancelOwnAsyncJobs(reason: unknown): void {
		if (!this.#agentId) return;
		releaseCompletionHandles(this.#agentId);
		releaseJudgmentBatches(this.#agentId);
		WorkPoolRegistry.global().releaseOwner(this.#agentId);
		const manager = this.#asyncJobManager;
		manager?.cancelAll({ ownerId: this.#agentId }, reason);
		manager?.evictCompletedJobs({ ownerId: this.#agentId });
		// Invalidate this owner's in-flight/drained deliveries against the new
		// generation, then drop any async-result follow-up already queued, so a
		// prior session's background result cannot inject into the next transcript.
		this.#asyncDeliveryEpoch += 1;
		this.yieldQueue.clear("async-result");
	}

	/**
	 * True when a background async job owned by this agent is still running with
	 * an unsuppressed delivery, a finished job's delivery is still queued or in
	 * flight, or a delivered result is still sitting on the yield queue awaiting
	 * injection. In every case the async-result follow-up will re-wake the loop,
	 * so a settle observed now is a scheduling pause rather than a terminal stop:
	 * stop-time passes (todo reminder, session_stop hooks) defer to the settle
	 * reached once the session is fully idle. Suppressed deliveries
	 * (acknowledged, or watched by an in-flight `wait`) never wake the loop,
	 * so they don't count.
	 *
	 * Always false without an agent id: such a session registers no delivery
	 * sink and no async-result yield-queue handler (see the constructor), so no
	 * job's result can reach it and nothing can re-wake its run. Reporting jobs
	 * it does not own would also spin every caller of the documented
	 * `while (hasPendingAsyncWork()) await settleAsyncWork()` loop, since that
	 * settle is owner-scoped and returns at once without an agent id: the
	 * predicate and the settle must read the same owner scope.
	 */
	#hasPendingAsyncWake(): boolean {
		const manager = this.#asyncJobManager;
		if (!manager || !this.#agentId) return false;
		const ownerFilter = { ownerId: this.#agentId };
		return (
			manager.getRunningJobs(ownerFilter).some(job => !manager.isDeliverySuppressed(job.id)) ||
			manager.hasPendingDeliveries(ownerFilter) ||
			// Delivered but not yet injected: the sink has enqueued the
			// async-result follow-up on the yield queue, and the manager no
			// longer reports it. Without this leg a terminal yield in the
			// (idle-flush delay / step-boundary) handoff window would read as
			// quiescent and the run driver would drop the queued result. An
			// entry suppressed after it queued never injects, so it is no wake.
			this.yieldQueue.hasDeliverable(ASYNC_RESULT_MESSAGE_TYPE)
		);
	}

	/**
	 * Public view of the pending-async-wake state for run drivers: true while
	 * owner-scoped async work can still re-wake this session's run (a running
	 * background job with an unsuppressed delivery, or a queued / in-flight
	 * delivery). The task executor's quiescence barrier polls this to
	 * distinguish a scheduling pause from terminal completion.
	 */
	hasPendingAsyncWork(): boolean {
		return this.#hasPendingAsyncWake();
	}

	/** True while a submission has been admitted but has not yet started a turn, queued, or bailed. */
	get hasAdmittedSubmission(): boolean {
		return this.#admittedSubmissionCount > 0;
	}

	/** Whether a different submission can queue behind a running or preparing turn. */
	get hasRunInProgress(): boolean {
		if (this.isStreaming) return true;
		if (this.#pendingRunSetups.size === 0) return false;
		// Canceled setups can still be awaiting work, but no longer compete for a run.
		for (const outcome of this.#pendingRunSetups) {
			if (outcome.setupGeneration === this.#promptGeneration && !outcome.setupAdmission?.withdrawn) return true;
		}
		return false;
	}

	/** The session tree's cost gate; a root session's is replaced on `/new` and on a switch to another saved session. */
	get costGate(): CostGateApi {
		return this.#costGate;
	}

	/** The latest model request the cost gate refused; print and RPC modes report it as the run's stop reason. */
	get costCapRefusal(): CostCapRefusal | undefined {
		return this.#costCapRefusal;
	}

	/** Records and announces a refused request of this session's own agent loop. */
	reportCostCapRefusal(refusal: CostCapRefusal): void {
		this.#costCapRefusal = refusal;
		this.emitNotice("error", refusal.message, COST_GATE_NOTICE_SOURCE);
	}

	/** The session tree's cyber-policy closure; its subagents share it. */
	get cyberPolicyClosure(): CyberPolicyClosureApi {
		return this.#cyberPolicyClosure;
	}

	/** The model the session asked for; the route serving its runs is {@link model}. */
	get requestedModel(): Model | undefined {
		return this.#requestedModel;
	}

	/**
	 * What a child that inherits this session's model asks for: the requested model with its `@upstream` pin,
	 * then the candidates its list gave that model (`ModelCandidates`: the list's later models, then its tail),
	 * so the child can serve where this session can. A requested model no list gave is asked for alone.
	 */
	get requestedModelPatterns(): string[] | undefined {
		const requested = this.#requestedModel ?? this.model;
		if (!requested) return undefined;
		const patterns = [formatModelStringWithRouting(requested)];
		const candidates = this.#recovery.modelCandidates;
		if (candidates && areCandidatesOf(candidates, requested, this.#modelRegistry)) {
			patterns.push(...candidates.chain, ...candidates.tail);
		}
		return patterns;
	}

	/**
	 * The route hook of an agent that replays this session's turn on the route that turn ran on (the auto-learn
	 * capture, `createAutoLearnCaptureRunner`): the router's answer over that one route, its only candidate, since the
	 * replay's prompt, tools and cache key are built for it. The replay waits for the route's cooldown within
	 * `retry.maxDelayMs` and ends with the router's stop past it (no request goes out); it never moves to another route.
	 */
	async chooseReplayRoute({ model, signal }: AgentRouteRequest): Promise<AgentRouteChoice> {
		// The replay's own key resolution reads the key, as the replayed turn's did.
		const answer = await this.#router.choose({ candidates: [{ model, requested: true }], signal, key: false });
		switch (answer.kind) {
			case "wait":
				return { wait: Math.max(0, answer.cooling.untilMs - Date.now()) };
			case "blocked":
				return { blocked: this.#router.stopFor(answer.cooling) };
			default:
				return { model };
		}
	}

	/** The stop the session's last blocked run ended with: its route hook let no request go out. */
	get lastRouteStop(): AgentRouteStop | undefined {
		return this.#lastRouteStop;
	}

	/**
	 * The route a side request goes to, chosen before the request is built for it: one choice of the router over
	 * the candidates of every model of `models` in order (each model, then its chain, with the request a run's hook
	 * makes: {@link #sideRouteRequest}), passing over the routes of `tried`. It waits for the soonest cooldown only
	 * while every one of them cools, within `retry.maxDelayMs` under `signal`; past it, it throws
	 * {@link ModelCooldownError} with the stop that names the soonest. With no route that can serve and none
	 * cooling, the route a `none` answer serves ({@link keylessServing}: a model of `models`, else a candidate of
	 * its chain, the router passed over for its key alone; its own key resolution then fails, and a route of `tried`
	 * it reads no key of); undefined when there is none: a model above the effort cap or one the turn's own tests
	 * pass over (spent usage, a reserve `fail-closed` keeps, a route the turn holds back) is no permission to send.
	 */
	async #chooseSideRoute(
		models: readonly Model[],
		signal?: AbortSignal,
		tried: ReadonlySet<string> = new Set(),
	): Promise<Model | undefined> {
		for (;;) {
			const answer = await this.#router.choose({ ...this.#sideRouteRequest(models, tried), signal });
			switch (answer.kind) {
				case "model":
					return answer.candidate.model;
				case "none":
					return keylessServing(answer.keyless, models)?.model;
				case "blocked":
					throw new ModelCooldownError(this.#router.stopFor(answer.cooling));
				case "aborted":
					throw signal?.reason instanceof Error ? signal.reason : new Error("Side request aborted");
				case "wait":
					await scheduler.wait(Math.max(0, answer.cooling.untilMs - Date.now()), { signal });
			}
		}
	}

	/**
	 * What the router is asked for a side request meant for `models`: the candidates of each model's run request
	 * (`TurnRecovery.routeRequest`) after those of the models before it, a route once, each candidate judged by
	 * the request of the model that listed it; a route of `tried` is passed over.
	 */
	#sideRouteRequest(
		models: readonly Model[],
		tried: ReadonlySet<string>,
	): Omit<RouteRequest<RouteCandidate>, "signal"> {
		const requests = models.map(model => this.#recovery.routeRequest(model));
		const listedBy = new Map<RouteCandidate, (typeof requests)[number]>();
		const routes = new Set<string>();
		for (const request of requests) {
			for (const candidate of request.candidates) {
				const route = formatModelStringWithRouting(candidate.model);
				if (routes.has(route)) continue;
				routes.add(route);
				listedBy.set(candidate, request);
			}
		}
		return {
			candidates: [...listedBy.keys()],
			ceiling: this.#models.thinkingLevelCeiling,
			excludes: candidate =>
				tried.has(formatModelStringWithRouting(candidate.model)) ||
				listedBy.get(candidate)?.excludes?.(candidate) === true,
			admits: requests.some(request => request.admits)
				? (candidate, signal) => listedBy.get(candidate)?.admits?.(candidate, signal) ?? true
				: undefined,
		};
	}

	/**
	 * The route of a side request of the session's own conversation (a handoff, a branch summary, a side turn):
	 * chosen from the requested model, as the next run's hook chooses, not from the route that served the last
	 * run, so a requested model whose cooldown ended serves it again. A requested model written while the router
	 * answered (a person's choice during a key read) is chosen for again, as the run's hook does
	 * ({@link #chooseRoute}), so no route chosen for an earlier requested model serves the request; `requested` is
	 * the requested model `route` was chosen for. With no route that can serve and none cooling, the requested
	 * model, else a model of its chain, that the router passed over for its key alone (its own key resolution then
	 * fails); else it throws and no request goes out.
	 */
	async #chooseConversationSideRoute(signal?: AbortSignal): Promise<{ route: Model; requested: Model }> {
		for (;;) {
			const requested = this.#requestedModel ?? this.model;
			if (!requested) throw new Error("No active model on session");
			const route = await this.#chooseSideRoute([requested], signal);
			if ((this.#requestedModel ?? this.model) !== requested) continue;
			if (route) return { route, requested };
			throw new Error(
				`No model can serve this side request: ${formatModelStringWithRouting(requested)} and the models of its chain are above the effort cap or passed over (spent usage, a usage reserve the policy keeps, a model the turn holds back), and none is cooling, so nothing is sent.`,
			);
		}
	}

	/**
	 * The agent's route hook (`Agent.setRouteHook`): the route that serves the run about to start, from
	 * the requested model's chain and the routes' cooldowns (`ModelRouter.choose`), with the turn's own
	 * tests of a candidate (`TurnRecovery.routeRequest`). Answering the agent's own model object keeps
	 * the route; the run installs any other ({@link #installRoute}). Each route runs at the effort
	 * {@link #candidateLevel} gives it: a route other than the requested model at the effort its chain entry
	 * names, else at the requested effort fitted to it; the requested model at the requested effort. When every
	 * route that could serve is cooling past the wait bound, the run ends with the router's stop (`model_cooldown`,
	 * retryable, naming the route and its deadline) and sends nothing: no request goes to a cooling route. When no
	 * route can serve and none is cooling, the candidate {@link keylessServing} gives serves (the requested model
	 * when the router passed it over for its key alone, else the first candidate it passed over so): its own key
	 * resolution fails the request, and the retry rule decides. When there is none, every candidate is above the
	 * effort cap or held back by the turn's own tests: the run ends with the stop `no_route` (not retryable, naming
	 * the requested model) and sends nothing. A requested model written while the router answered (a person's
	 * choice during a key read) is chosen for again before anything is installed, so no choice made for an earlier
	 * requested model serves the run.
	 */
	async #chooseRoute({ model: serving, signal }: AgentRouteRequest): Promise<AgentRouteChoice> {
		for (;;) {
			const requested = this.#requestedModel ?? serving;
			const answer = await this.#router.choose({ ...this.#recovery.routeRequest(requested), signal });
			if (answer.kind !== "aborted" && (this.#requestedModel ?? serving) !== requested) continue;
			if (answer.kind !== "wait" && answer.kind !== "aborted") this.#requestedRoutePending = false;
			switch (answer.kind) {
				case "model":
					this.#routePassReason = answer.passedOver;
					return this.#routeChoice(answer.candidate, serving);
				case "wait":
					return { wait: Math.max(0, answer.cooling.untilMs - Date.now()) };
				case "blocked": {
					const stop = this.#router.stopFor(answer.cooling);
					this.emitNotice("error", stop.reason, "model-router");
					return { blocked: stop };
				}
				case "none": {
					const keyless = keylessServing(answer.keyless, [requested]);
					if (keyless) return this.#routeChoice(keyless, serving);
					const ceiling = this.#models.thinkingLevelCeiling;
					const stop = noRouteStop(
						requested,
						`No model this turn can use may serve it: ${formatModelStringWithRouting(requested)} and the models of its chain are ${ceiling === undefined ? "" : `above the effort cap (${ceiling}) or `}passed over by the turn (spent usage, a usage reserve the policy keeps, a model the turn holds back), and none is cooling, so the turn ends without a request.`,
					);
					this.emitNotice("error", stop.reason, "model-router");
					return { blocked: stop };
				}
				case "aborted":
					// The run ends at its first boundary, as every aborted run does.
					return { model: serving };
			}
		}
	}

	/**
	 * The effort `candidate` runs at under the session's effort `level`: the level its spelling names (an `:auto`
	 * entry: the level auto thinking starts that model on), else `level`, held to the session's ceiling and fitted
	 * to the model. The requested model, whose spelling names none, runs at `level`.
	 */
	#candidateLevel(candidate: RouteCandidate, level = this.#models.thinkingLevel): ThinkingLevel | undefined {
		const { model } = candidate;
		const named = candidate.autoThinking ? resolveProvisionalAutoLevel(model) : candidate.thinkingLevel;
		return resolveThinkingLevelForModel(
			model,
			clampThinkingLevelToCeiling(model, named ?? level, this.#models.thinkingLevelCeiling),
		);
	}

	/**
	 * The hook's answer for `candidate`, at the effort {@link #candidateLevel} gives it: for the same route, the
	 * agent's own object, with that effort when the agent holds another; else the candidate's model at that effort.
	 * A kept route was installed without this run's hook (a choice between runs, a resume, startup): the run's
	 * fallback attribution follows it here, as {@link #installRoute} has an installed route's follow it.
	 */
	async #routeChoice(candidate: RouteCandidate, serving: Model): Promise<AgentRouteChoice> {
		const level = this.#candidateLevel(candidate);
		const effort = { thinkingLevel: toReasoningEffort(level), disableReasoning: shouldDisableReasoning(level) };
		if (formatModelStringWithRouting(candidate.model) === formatModelStringWithRouting(serving)) {
			const passedOver = this.#routePassReason;
			this.#routePassReason = undefined;
			await this.#recovery.onRouteKept(serving, this.#requestedModel, passedOver);
			const { thinkingLevel, disableReasoning } = this.agent.state;
			const kept = thinkingLevel === effort.thinkingLevel && disableReasoning === effort.disableReasoning;
			return kept ? { model: serving } : { model: serving, ...effort };
		}
		this.#routeFromEditMode = this.#tools.resolveActiveEditMode();
		return { model: candidate.model, ...effort };
	}

	/**
	 * Follows a route the run's hook installed (`AgentRouteChange`; the agent already holds `to` and its
	 * effort): the provider state, the prompt cache key and the system prompt follow the switch (a return to
	 * the requested model renders its own prompt again), the agent's messages become the history `to` reads
	 * (rebuilt when the two models stand on different compaction boundaries), and that history is compacted
	 * to fit `to` when it does not, before the run's first request. When no compaction can fit it, the run
	 * ends before any request with `context_overflow`. The requested model stays as it was.
	 */
	async #installRoute({ from, to }: { from: Model; to: Model }): Promise<AgentRouteStop | undefined> {
		const previousEditMode = this.#routeFromEditMode ?? this.#tools.resolveActiveEditMode();
		this.#routeFromEditMode = undefined;
		const passedOver = this.#routePassReason;
		this.#routePassReason = undefined;
		const toRoute = formatModelStringWithRouting(to);
		const toRequested =
			this.#requestedModel !== undefined && toRoute === formatModelStringWithRouting(this.#requestedModel);
		// The agent wrote `to` just before this call. A hop records the Model line it keeps here, before any await, so a
		// rebuild still in flight in the tool-registry queue renders the line of the route the requests left (`from`)
		// whether it finishes before or after this switch's sync; a hop across the append-only layout keeps no line, and
		// the prompt names `to` (`SessionTools.keepModelLineForHop`).
		if (!toRequested) this.#tools.keepModelLineForHop(from);
		const previousSystemPrompt = [...this.agent.state.systemPrompt];
		const previousTools = [...this.agent.state.tools];
		await this.#followModelSwitch(from, to);
		// A hop rebuilds only for what `to`'s requests must carry; a return to the requested model ends the kept line.
		await this.#tools.syncAfterModelChange(previousEditMode, from, { retryFallback: !toRequested });
		// A refusal credit replays the refused request's frozen `system` and `tools`: it holds only while the switch,
		// and the listeners of its `retry_fallback_applied`, kept both.
		const surfaceKept = (): boolean => {
			const { systemPrompt, tools } = this.agent.state;
			return (
				this.#tools.resolveActiveEditMode() === previousEditMode &&
				Bun.deepEquals(systemPrompt, previousSystemPrompt) &&
				tools.length === previousTools.length &&
				tools.every((tool, index) => tool === previousTools[index])
			);
		};
		await this.#recovery.onRouteInstalled(from, to, this.#requestedModel, surfaceKept, passedOver);
		if (await this.#maintenance.fitContextToRoute(to)) {
			// The hook's choice read `to`'s usage health (`TurnRecovery.routeRequest`): the run's first call reads it
			// no second time.
			if (cfgRetryUsageAwareFallback.get(this.settings)) {
				this.#usagePreflightReadyForNextModelCall = true;
				this.#usagePreflightReadyModel = this.model;
			}
			return undefined;
		}
		const stop: AgentRouteStop = {
			code: "context_overflow",
			reason: `The context does not fit ${toRoute}, compacted or not, so the turn ends without a request.`,
			retryable: false,
			route: toRoute,
		};
		this.emitNotice("error", stop.reason, "model-router");
		return stop;
	}

	/**
	 * Writes the requested model (a person's, an extension's, prewalk's or a plan handoff's choice, or a
	 * resume's) and, between runs, serves the session on the router's answer for it until the next run's hook
	 * chooses again. A run in flight keeps its route: the choice is the next run's requested model. It clears no
	 * cooldown: a cooling requested model is served by the next model of its chain. The session's subscribers (ACP's
	 * model option, RPC, the status line) show the requested model, so a choice of another route emits
	 * `model_changed` once, also when the serving route stays (a run in flight, or a chain that keeps serving). The view
	 * rebuild is skipped once a later selection supersedes this one, or `isCurrent` (a tagged input's) turns false.
	 */
	async #setModelWithProviderSessionReset(
		model: Model,
		onModelSelected?: () => void,
		isCurrent?: () => boolean,
	): Promise<void> {
		const { revision, route } = this.#selectModelWithProviderSessionReset(model, onModelSelected);
		if (!route || revision !== this.#modelSelectionRevision || isCurrent?.() === false) return;
		await this.#reconcileModelDependentState(route, isCurrent);
	}

	/**
	 * The synchronous part of {@link #setModelWithProviderSessionReset}: writes the requested model, runs
	 * `onModelSelected` before any `model_changed` subscriber, and between runs points the agent at the route the next
	 * run will most likely take ({@link #serveRequestedRoute}). Returns the selection's revision, which a later
	 * selection moves, and that route, whose model-dependent view the caller rebuilds before the next request
	 * (undefined while a run is in flight: that run keeps its route).
	 */
	#selectModelWithProviderSessionReset(
		model: Model,
		onModelSelected?: () => void,
	): { revision: number; route: Model | undefined } {
		const previous = this.#requestedModel;
		const revision = ++this.#modelSelectionRevision;
		this.#requestedModel = model;
		this.#requestedRoutePending = true;
		this.#noteStateWrite("model");
		// A chosen model is no fallback: the walk's state and any move it still owed a notice for end here.
		this.#recovery.onRequestedModelChanged();
		this.#noteStateWrite("retryFallback");
		onModelSelected?.();
		const served = this.#serveRequestedRoute(() => revision === this.#modelSelectionRevision);
		if (
			!served?.changed &&
			(!previous || formatModelStringWithRouting(previous) !== formatModelStringWithRouting(model))
		) {
			this.#emit({ type: "model_changed" });
		}
		return { revision, route: served?.model };
	}

	/**
	 * The route the next run will most likely take: the router's answer for the requested model at once
	 * (`ModelRouter.chooseNow`, no key read), else the requested model; undefined while the session requests none.
	 * That run's hook makes the full choice.
	 */
	#likelyRoute(): RouteCandidate | undefined {
		const requested = this.#requestedModel;
		if (!requested) return undefined;
		const answer = this.#router.chooseNow(this.#recovery.routeRequest(requested));
		return answer.kind === "model" ? answer.candidate : { model: requested };
	}

	/**
	 * The serving route between runs: the route the next run will most likely take ({@link #likelyRoute}), at the
	 * effort that route runs at ({@link #candidateLevel}), so the session shows it; that run's hook makes the full
	 * choice. While a run is in flight (`agent.state.isStreaming`: from its route hook through its compaction and tool
	 * calls until the run ends) it writes nothing: that run keeps the route it chose, and the next run's hook chooses
	 * for the requested model. Returns whether the serving route changed (`model_changed` went out).
	 */
	async #serveRequestedModel(): Promise<boolean> {
		const previousModel = this.model;
		const previousEditMode = this.#tools.resolveActiveEditMode();
		const served = this.#serveRequestedRoute();
		if (!served) return false;
		const hop =
			served.changed &&
			(this.#requestedModel === undefined ||
				formatModelStringWithRouting(served.model) !== formatModelStringWithRouting(this.#requestedModel));
		// As at a run's hop ({@link #installRoute}), the kept Model line is recorded with the model write.
		if (hop) this.#tools.keepModelLineForHop(previousModel);
		await this.#reconcileModelDependentState(served.model);
		if (served.changed) {
			await this.#tools.syncAfterModelChange(previousEditMode, previousModel, { retryFallback: hop });
		}
		return served.changed;
	}

	/**
	 * The synchronous part of {@link #serveRequestedModel}: the switch to the likely route and its publication
	 * ({@link #publishModelSwitch}), without the view rebuild; undefined while a run is in flight or the session
	 * requests no model.
	 */
	#serveRequestedRoute(isCurrent?: () => boolean): { model: Model; changed: boolean } | undefined {
		if (this.agent.state.isStreaming) return undefined;
		const candidate = this.#likelyRoute();
		if (!candidate) return undefined;
		const currentModel = this.model;
		this.#requestedRoutePending = false;
		this.agent.setModel(candidate.model);
		this.#applyRouteLevel(this.#candidateLevel(candidate));
		return { model: candidate.model, changed: this.#publishModelSwitch(currentModel, candidate.model, isCurrent) };
	}

	/** The agent runs at `level`: its effort, and reasoning off for an explicit `off`. */
	#applyRouteLevel(level: ThinkingLevel | undefined): void {
		this.agent.setThinkingLevel(toReasoningEffort(level));
		this.agent.setDisableReasoning(shouldDisableReasoning(level));
	}

	/**
	 * Applies the session's effort `level` (its model controls' choice, for the requested model) to the agent at the
	 * effort the serving route runs at under it ({@link #candidateLevel}): on the requested model's route, `level`;
	 * on another route of its chain, the effort that route's entry names, else `level` fitted to it. A run in flight on
	 * another route than the requested model's keeps the effort it was admitted at: the next run's hook applies it.
	 */
	#applyThinkingLevel(level: ThinkingLevel | undefined): void {
		const serving = this.model;
		const requested = this.#requestedModel;
		const servingRoute = serving && formatModelStringWithRouting(serving);
		if (!serving || !requested || servingRoute === formatModelStringWithRouting(requested)) {
			this.#applyRouteLevel(level);
			return;
		}
		if (this.agent.state.isStreaming) return;
		const candidate = this.#recovery
			.routeCandidates(requested)
			.find(entry => formatModelStringWithRouting(entry.model) === servingRoute);
		this.#applyRouteLevel(this.#candidateLevel(candidate ?? { model: serving }, level));
	}

	/** Writes a cooldown the router recorded to the transcript, so a session resumed in a new process keeps it. */
	#recordCooldownEntry(cooldown: RecordedCooldown): void {
		const data: ModelCooldownEntryData = { route: cooldown.route, untilMs: cooldown.untilMs, cause: cooldown.cause };
		if (cooldown.walkOnly) data.walkOnly = true;
		this.sessionManager.appendCustomEntry(MODEL_COOLDOWN_ENTRY_TYPE, data);
	}

	/**
	 * Writes the end of the cyber_policy hold this session owns to the transcript, once for each end it takes: a
	 * refusal during the hold moves it later, and a session resumed from the transcript keeps the latest.
	 */
	#recordCyberPolicyHoldEntry(): void {
		const endsAt = this.#ownedCyberPolicyClosure?.endsAt;
		if (endsAt === undefined || endsAt === this.#recordedCyberPolicyEnd) return;
		this.#recordedCyberPolicyEnd = endsAt;
		const data: ModelCooldownEntryData = { untilMs: endsAt, openAiHold: true };
		this.sessionManager.appendCustomEntry(MODEL_COOLDOWN_ENTRY_TYPE, data);
	}

	/**
	 * Reads the cooldowns the session's transcript records (`model-cooldown` entries) and keeps each that
	 * still runs: a route's in the registry, with its kind, the cyber_policy hold in the closure this session owns.
	 * So a session resumed after a restart sends no request to a route whose cooldown still runs, OpenAI's after a
	 * `cyber_policy` refusal included; a walk-only cooldown holds its walks and not its own model's prompt.
	 */
	#restoreRecordedCooldowns(): void {
		const now = Date.now();
		for (const entry of this.sessionManager.getEntries()) {
			if (entry.type !== "custom" || entry.customType !== MODEL_COOLDOWN_ENTRY_TYPE) continue;
			const data = entry.data as ModelCooldownEntryData | undefined;
			if (!data || typeof data.untilMs !== "number" || data.untilMs <= now) continue;
			if (data.openAiHold) {
				if (!this.#ownedCyberPolicyClosure) continue;
				this.#recordedCyberPolicyEnd = data.untilMs;
				this.#ownedCyberPolicyClosure.restore(data.untilMs);
			} else if (data.route) {
				this.#modelRegistry.suppressSelector(data.route, data.untilMs, data.cause, data.walkOnly);
			}
		}
	}

	/** Records and announces a cost-cap refusal of the next model request; `undefined` lets it through. */
	#refuseOverCostCap(): CostCapRefusal | undefined {
		const refusal = this.#costGate.check();
		if (!refusal) return undefined;
		this.reportCostCapRefusal(refusal);
		return refusal;
	}

	/** A gate seeded with this session file's recorded spend. */
	#createCostGate(): CostGate {
		return new CostGate(this.settings, this.sessionManager.getUsageStatistics().cost, message =>
			this.emitNotice("warning", message, COST_GATE_NOTICE_SOURCE),
		);
	}

	/**
	 * After `/new` or a switch to another saved session, a root session's spend starts
	 * from that file's recorded spend. Fork, branch and `/btw` continue the same
	 * conversation in this process and keep the gate, so they never restore budget.
	 * Requests still in flight finish on the gate they started on; subagents keep
	 * the tree's gate they were given.
	 */
	#reseedCostGate(): void {
		if (this.#ownsCostGate) this.#costGate = this.#createCostGate();
	}

	/**
	 * Resolves once `isStreaming` is false: no agent loop runs and no prompt or continuation is in
	 * flight. Resolves at once when it already is, and on dispose. Unlike {@link waitForIdle}, it
	 * also waits out a prompt or continuation still in flight before (or after) its loop runs.
	 */
	async waitForStreamEnd(): Promise<void> {
		while (this.isStreaming && !this.#isDisposed) {
			// Woken at the latest when the in-flight count drains (`#endInFlight`) or is reset (`#resetInFlight`),
			// or on dispose.
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#dispatchLiveWaiters.add(resolve);
			try {
				// Agent activity outside any in-flight bracket has no drain to wake on,
				// so race agent.waitForIdle() with disposal waking #dispatchLiveWaiters.
				await (this.#promptInFlightCount === 0 ? Promise.race([this.agent.waitForIdle(), promise]) : promise);
			} finally {
				this.#dispatchLiveWaiters.delete(resolve);
			}
		}
	}

	/**
	 * Resolves once `queuedMessageCount` is 0: no displayable steers, follow-ups, or counted
	 * pending next-turn messages remain. Resolves at once when it already is, and on dispose.
	 */
	async waitForQueueDrain(): Promise<void> {
		while (this.queuedMessageCount > 0 && !this.#isDisposed) {
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#queueDrainWaiters.add(resolve);
			await promise;
		}
	}

	/** Resolves once every currently admitted submission has dispatched, queued, or bailed. */
	waitForAdmittedSubmissions(): Promise<void> {
		if (this.#admittedSubmissionCount === 0) return Promise.resolve();
		this.#admittedSubmissionsSettled ??= Promise.withResolvers<void>();
		return this.#admittedSubmissionsSettled.promise;
	}

	/**
	 * Run session work outside an agent run (prompt setup, manual maintenance) under the agent's log
	 * context, in this tree's model-call scope.
	 */
	#inLogContext<T>(work: () => T): T {
		return runInModelCallScope(this.#cyberPolicyClosure, () =>
			this.agent.logContext ? logger.withContext(this.agent.logContext, work) : work(),
		);
	}

	#trackRunSetup(outcome: PromptDispatchOutcome, admission: QueuedInputAdmission | undefined): void {
		outcome.setupGeneration = this.#promptGeneration;
		outcome.setupAdmission = admission;
		this.#pendingRunSetups.add(outcome);
	}

	async #admitSubmission<T>(work: () => Promise<T>, outcome?: PromptDispatchOutcome): Promise<T> {
		this.#admittedSubmissionCount++;
		try {
			if (this.hasPendingDeferredExtensions) await this.loadDeferredExtensions();
			return await this.#inLogContext(work);
		} finally {
			if (outcome !== undefined) this.#pendingRunSetups.delete(outcome);
			if (--this.#admittedSubmissionCount === 0 && this.#admittedSubmissionsSettled) {
				const settled = this.#admittedSubmissionsSettled;
				this.#admittedSubmissionsSettled = undefined;
				settled.resolve();
			}
		}
	}

	/**
	 * Settle one generation of owner-scoped async work: wait for running owner
	 * jobs to finish, deliver their queued results (which enqueue async-result
	 * follow-ups on this session's yield queue), and wait for the injected
	 * follow-up turn(s) to go idle. Callers loop while
	 * {@link hasPendingAsyncWork} still holds — a follow-up turn may start new
	 * jobs.
	 */
	async settleAsyncWork(): Promise<void> {
		const manager = this.#asyncJobManager;
		if (!manager || !this.#agentId) return;
		await manager.waitForOwnerJobs(this.#agentId, { excludeSuppressed: true });
		await manager.drainDeliveries({ filter: { ownerId: this.#agentId } });
		await this.waitForIdle();
	}

	/**
	 * Delivery sink for async jobs owned by this agent: format the result
	 * (spilling oversized output to an artifact), enqueue it as an async-result
	 * follow-up, and settle only after the yield queue injects or discards it.
	 * This keeps the job body recoverable through `proc://` while injection is pending.
	 */
	async #deliverAsyncJobResult(
		manager: AsyncJobManagerApi,
		jobId: string,
		text: string,
		job?: AsyncJob,
	): Promise<void> {
		if (this.#isDisposed) return;
		if (manager.isDeliverySuppressed(jobId)) return;
		// Snapshot the generation before the async format step: a `/new` during it
		// bumps the epoch, so this delivery belongs to the replaced session and
		// must not enqueue — the suppression marker alone is unreliable because
		// job-id reuse clears it.
		const epoch = this.#asyncDeliveryEpoch;
		const formatted = await this.#formatAsyncResultForFollowUp(text, job?.latestDetails?.meta);
		if (this.#isDisposed) return;
		if (epoch !== this.#asyncDeliveryEpoch) return;
		if (manager.isDeliverySuppressed(jobId)) return;
		const durationMs = job ? Math.max(0, (job.endTime ?? Date.now()) - job.startTime) : undefined;
		await this.yieldQueue.enqueueWithReceipt<AsyncResultEntry>("async-result", {
			jobId,
			result: formatted,
			job,
			durationMs,
			epoch,
		});
	}

	/**
	 * Judge for TTSR `question` rules per `ttsr.judge`, used by live judging and
	 * `/omfg` validation. `auto` requires the judge role to resolve to a native
	 * System One model, since every completed output may cost a request. Rebuilt
	 * per call so model, credential, and session switches apply.
	 */
	ruleJudge(): Judge | undefined {
		const mode = cfgTtsrJudge.get(this.settings);
		if (mode === "off" || (mode === "auto" && !hasNativeJudge(this.settings, this.#modelRegistry))) return undefined;
		return resolveJudge({
			settings: this.settings,
			registry: this.#modelRegistry,
			sessionModel: this.model,
			sessionId: this.sessionId,
			metadataResolver: provider => this.agent.metadataForProvider(provider),
			purpose: "ttsr",
			onUsage: journalJudgmentUsage(this.sessionManager),
			telemetry: this.agent.telemetry,
			cache: sharedJudgmentCache(),
		});
	}

	/**
	 * Judge that picks the chart of a multi-series assistant table under
	 * `tui.autoGraph: smart`. Rebuilt per call so model, credential, and session
	 * switches apply.
	 */
	tableChartJudge(): ChainJudge {
		return resolveJudge({
			settings: this.settings,
			registry: this.#modelRegistry,
			sessionModel: this.model,
			sessionId: this.sessionId,
			metadataResolver: provider => this.agent.metadataForProvider(provider),
			purpose: "auto-graph",
			onUsage: journalJudgmentUsage(this.sessionManager),
			telemetry: this.agent.telemetry,
			cache: sharedJudgmentCache(),
		});
	}

	/**
	 * Non-interrupting delivery: mid-run the warning joins the next step; an idle
	 * session starts a turn so the agent can act on it. Persisting the message
	 * records the rules as injected (see #persistMessageEnd).
	 */
	async #deliverRuleWarning(content: string, ruleNames: string[]): Promise<void> {
		if (this.#isDisposed) return;
		await this.sendCustomMessage(
			{ customType: "ttsr-injection", content, display: false, details: { rules: ruleNames }, attribution: "agent" },
			{ deliverAs: "aside" },
		);
	}

	async #formatAsyncResultForFollowUp(result: string, meta?: OutputMeta): Promise<string> {
		if (result.length <= ASYNC_INLINE_RESULT_MAX_CHARS) {
			return result;
		}
		// Strip the already-rendered source notice before taking the smaller preview,
		// then retain its capture warning once even when the original footer is elided.
		const body = meta?.artifactError ? stripOutputNotice(result, meta).trimEnd() : result;
		const preview = `${body.slice(0, ASYNC_PREVIEW_MAX_CHARS)}\n\n[Output truncated. Showing first ${ASYNC_PREVIEW_MAX_CHARS.toLocaleString()} characters.]`;
		if (meta?.artifactError) return `${preview}\n[${formatArtifactErrorNotice(meta.artifactError)}]`;
		// The producing tool's output sink already mirrored the raw stream to an
		// artifact; `result` is its elided inline body, so link the raw capture.
		// The capture lacks notices the tool appended after the stream (exit code,
		// wall time, timeout), so the preview keeps `result`'s tail as well.
		const rawArtifactId = meta?.truncation?.artifactId ?? meta?.limits?.columnTruncated?.artifactId;
		if (rawArtifactId) {
			const headTail = truncateMiddle(result, {
				maxBytes: ASYNC_PREVIEW_MAX_CHARS,
				maxHeadBytes: ASYNC_PREVIEW_MAX_CHARS - ASYNC_PREVIEW_TAIL_CHARS,
			}).content;
			return `${headTail}\nFull output: artifact://${rawArtifactId}`;
		}
		try {
			const { path: artifactPath, id: artifactId } = await this.sessionManager.allocateArtifactPath("async");
			if (artifactPath && artifactId) {
				await writeArtifact(artifactPath, result);
				return `${preview}\nFull output: artifact://${artifactId}`;
			}
		} catch (error) {
			logger.warn("Failed to persist async follow-up artifact", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
		return preview;
	}

	// =========================================================================
	// Event Subscription
	// =========================================================================

	/** Emit an event to all listeners */
	#emit(event: AgentSessionEvent): void {
		// Listener array is copy-on-write (see `subscribe`), so iterating the
		// current array is safe against (un)subscribes made by a listener.
		for (const l of this.#eventListeners) {
			try {
				const result = l(event) as unknown;
				// Listener may be an async function whose returned Promise we don't await;
				// attach a catch so a rejection does not become an unhandled rejection.
				if (isPromise(result)) {
					result.catch(err => {
						logger.warn("AgentSession listener rejected", {
							error: err instanceof Error ? err.message : String(err),
						});
					});
				}
			} catch (err) {
				logger.warn("AgentSession listener threw", {
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
	}

	#emitRunState(state: "running" | "idle"): void {
		if (state === "idle") this.#runStartedAt = undefined;
		else this.#runStartedAt ??= Date.now();
		for (const listener of this.#runStateListeners) {
			try {
				listener(state);
			} catch (error) {
				logger.warn("AgentSession run-state listener threw", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	/**
	 * Emit a UI-only notice to the session. Surfaces in interactive mode as a
	 * `showWarning` / `showError` / `showStatus` line; non-interactive modes
	 * receive the event through the normal subscribe stream.
	 *
	 * Notices are NOT added to agent state and never reach the LLM — use this
	 * for out-of-band conditions the user should see but the model shouldn't
	 * react to (e.g. background queue flush failures).
	 */
	emitNotice(level: "info" | "warning" | "error", message: string, source?: string): void {
		this.#emit({ type: "notice", level, message, source });
	}

	#recordToolExecutionStart(event: Extract<AgentEvent, { type: "tool_execution_start" }>): void {
		const data: ToolExecutionStartData = {
			toolCallId: event.toolCallId,
			toolName: event.toolName,
			startedAt: new Date().toISOString(),
		};
		// The assistant message already persists the full arguments; store only
		// the command/path projection the resume warning renders.
		const args = summarizeToolArguments(event.args);
		if (args) data.args = args;
		if (event.intent) data.intent = event.intent;
		this.sessionManager.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, data);
	}

	/**
	 * Append the exit record and flush it. On a storage that only queues the
	 * publish (SQL), the returned promise settles once the store has the record,
	 * and only then is it logged as recorded.
	 */
	#recordSessionExit(reason: postmortem.Reason | "dispose"): Promise<void> | undefined {
		if (this.#exitRecorded) return;
		this.#exitRecorded = true;
		// A pending call is always in the interrupted tail, after the cut: older bodies stay unread.
		const pendingToolCalls = collectPendingToolCalls(this.sessionManager.getBranchFromCut());
		if (
			pendingToolCalls.length === 0 &&
			!this.sessionManager.getEntries().some(entry => entry.type === "message" && entry.message.role === "assistant")
		) {
			return;
		}
		// A session that stopped under OMP_SESSION_EXCLUSIVE=1 writes nothing more: the marker would be dropped, and a
		// dropped entry makes flushSync() and close() report the stop as entries left unsaved.
		if (this.sessionManager.isExclusiveStopped()) return;
		const kind: SessionExitData["kind"] =
			reason === "dispose" || reason === postmortem.Reason.MANUAL
				? "normal"
				: reason === postmortem.Reason.UNCAUGHT_EXCEPTION || reason === postmortem.Reason.UNHANDLED_REJECTION
					? "fatal"
					: reason === postmortem.Reason.EXIT
						? "process_exit"
						: "signal";
		const data: SessionExitData = {
			reason,
			kind,
			recordedAt: new Date().toISOString(),
		};
		if (pendingToolCalls.length > 0) data.pendingToolCalls = pendingToolCalls;
		const recorded = (): void => {
			// Only pending tool calls or an abnormal teardown are noteworthy; a
			// clean dispose logs at debug so routine exits don't read as problems.
			const exitLog = pendingToolCalls.length > 0 || kind !== "normal" ? logger.warn : logger.debug;
			exitLog("Session exit recorded", {
				sessionId: this.sessionManager.getSessionId(),
				sessionFile: this.sessionManager.getSessionFile(),
				reason,
				kind,
				pendingToolCalls: pendingToolCalls.length,
			});
		};
		const failed = (error: unknown): void => {
			logger.error("Failed to record session exit", {
				sessionId: this.sessionManager.getSessionId(),
				sessionFile: this.sessionManager.getSessionFile(),
				reason,
				error: error instanceof Error ? error.message : String(error),
			});
		};
		try {
			this.sessionManager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, data);
			const stored = this.sessionManager.flushSyncThenConfirm();
			if (stored) return stored.then(recorded, failed);
			recorded();
		} catch (error) {
			failed(error);
		}
	}

	#queuedExtensionEvents: AgentSessionEvent[] = [];
	#drainingExtensionEvents = false;

	#queueExtensionEvent(event: AgentSessionEvent): void {
		this.#queuedExtensionEvents.push(event);
		if (this.#drainingExtensionEvents) return;
		this.#drainingExtensionEvents = true;
		queueMicrotask(() => void this.#drainExtensionEvents());
	}

	async #drainExtensionEvents(): Promise<void> {
		try {
			while (this.#queuedExtensionEvents.length > 0) {
				const batch = this.#queuedExtensionEvents;
				this.#queuedExtensionEvents = [];
				for (const event of batch) {
					try {
						await this.#emitExtensionEvent(event);
					} catch {
						// A failed notification must not hold later updates in the queue.
					}
				}
			}
		} finally {
			this.#drainingExtensionEvents = false;
		}
	}

	async #emitSessionEvent(event: AgentSessionEvent, options: { detachExtensions?: boolean } = {}): Promise<void> {
		if (event.type === "tool_execution_start") {
			// A call that runs again under the same id is a different run, and a
			// record parked against the one before it does not describe this one.
			this.#toolCallRuns.set(event.toolCallId, { sequence: ++this.#toolCallRunSeq, settled: false });
		} else if (event.type === "tool_execution_update") {
			// Returned background calls have no later tool result to persist their
			// terminal frame. Keep the latest update for future focus rebuilds;
			// logical session transitions clear the cache.
			this.#activeToolExecutionUpdates.set(event.toolCallId, keptToolExecutionUpdate(event));
		} else if (event.type === "tool_execution_end") {
			this.#activeToolExecutionUpdates.delete(event.toolCallId);
			// A `tool_execution_end` carries no run identity, so a duplicate of an
			// earlier end is indistinguishable from the current run's own end: a
			// host that replays or reorders these frames can settle a run that is
			// still live, and a record parked against it is then dropped on the way
			// back rather than reported. The loop emits one end per start, in
			// order, so only a replayed or reordered stream can make that shape.
			const run = this.#toolCallRuns.get(event.toolCallId);
			if (run) run.settled = true;
			else this.#toolCallRuns.set(event.toolCallId, { sequence: ++this.#toolCallRunSeq, settled: true });
		}
		if (event.type === "message_update") {
			this.#emit(event);
			// Per-delta hot path: only queue the serialized extension emit when
			// something listens (`#emitExtensionEvent` would return immediately).
			if (this.#extensionRunner?.hasHandlers("message_update")) this.#queueExtensionEvent(event);
			return;
		}
		// Deliver synchronously before awaiting extension notifications. This keeps
		// starts/results in emission order without letting a stalled observer block
		// unrelated events, mid-turn maintenance, or queued steering.
		// RPC/ACP consumers may submit again on agent_end, so defer that frame
		// until the owning prompt unwinds and the session actually becomes idle.
		if (event.type === "agent_end" && this.#promptInFlightCount > 0) {
			this.#pendingAgentEndEmit = event;
		} else {
			this.#emit(event);
		}
		const extensionEmit = this.#emitExtensionEvent(event);
		if (options.detachExtensions) {
			void extensionEmit.catch(error => {
				logger.warn("Detached session event extension emit failed", {
					type: event.type,
					error: error instanceof Error ? error.message : String(error),
				});
			});
		} else {
			await extensionEmit;
		}
	}

	// Track last assistant message for auto-compaction check
	#lastAssistantMessage: AssistantMessage | undefined = undefined;
	/**
	 * Tool calls emitted by assistant turns of the current agent run. A mid-turn
	 * transcript rebuild keeps only these unpaired calls live; calls left unpaired
	 * by earlier runs (interrupted, host restarted) must not be revived as active.
	 */
	#runToolCallIds = new Set<string>();

	/** Tool calls emitted by assistant turns of the current agent run (see `buildTranscriptSessionContext`). */
	get runToolCallIds(): ReadonlySet<string> {
		return this.#runToolCallIds;
	}
	/**
	 * Terminal failure whose turn was pruned from history at settle: a classifier
	 * refusal (#3591) or an abandoned length-stop recovery. Retained until the next
	 * run starts so post-settle readers ({@link getLastAssistantMessage}: print
	 * mode, task executor) still see the terminal error instead of a silently
	 * successful-looking state.
	 */
	#prunedTerminalFailure: AssistantMessage | undefined = undefined;

	/**
	 * In-flight {@link #dispatchAgentEvent} promises. agent-core invokes the
	 * event subscriber fire-and-forget, so a `message_end`/`agent_end` handler
	 * can still be awaiting extension/subscriber/maintenance work — and thus its
	 * `sessionManager`/`agent.state` append — after `agent.waitForIdle()`
	 * resolves. Dispose drains this set so the late append lands *before* the
	 * memory release, never after it.
	 */
	#inFlightEventHandlers = new Set<Promise<void>>();

	/**
	 * In-flight `agent_end` maintenance dispatches — the only event handlers that
	 * can schedule retries/continuations. `abort()` drains just these: other
	 * handlers may sit in extension notification hooks for the full handler
	 * timeout, and their post-notification work is fenced by `#promptGeneration`.
	 */
	#inFlightAgentEndMaintenance = new Set<Promise<void>>();

	/**
	 * Subscriber entry point. Delegates to {@link #dispatchAgentEvent} and
	 * records the dispatch in {@link #inFlightEventHandlers} until it settles so
	 * {@link #drainInFlightEventHandlers} can await the session's async
	 * event/persistence pipeline during teardown.
	 */
	#handleAgentEvent = (event: AgentEvent): Promise<void> => {
		// Taken as the run emits it, before the queued handlers: the call that awaited the run reads it at once.
		if (event.type === "agent_start") {
			this.#runCount++;
			this.#routeStopped = false;
		} else if (event.type === "agent_end") {
			this.#routeStopped = event.stop !== undefined;
			if (event.stop) {
				this.#lastRouteStop = event.stop;
				this.#lastRouteStopRun = this.#runCount;
			}
			if (this.#drainedAsideRun && !this.agent.state.isStreaming) this.#clearDrainedAsideRun(this.#drainedAsideRun);
		}
		const processing = this.#dispatchAgentEvent(event);
		this.#inFlightEventHandlers.add(processing);
		void processing.finally(() => this.#inFlightEventHandlers.delete(processing)).catch(() => {});
		return processing;
	};

	/**
	 * Await only message persistence already in flight at call time.
	 *
	 * Focus attach uses this after subscribing to the target so a tool result
	 * emitted during the focus blackout is present in the transcript rebuild.
	 * This intentionally excludes agent_end maintenance, which may perform
	 * provider-backed compaction and must not block switching sessions.
	 */
	async settleInFlightMessagePersistence(): Promise<void> {
		await Promise.allSettled(this.#pendingMessageEndPersistence.values());
	}

	/**
	 * Await every in-flight event handler (and any it chains into) so a late
	 * message/entry append cannot land after the caller clears session memory.
	 * The agent must already be idle — otherwise new events keep arriving and
	 * this never drains.
	 */
	async #drainInFlightEventHandlers(): Promise<void> {
		while (this.#inFlightEventHandlers.size > 0) {
			await Promise.allSettled(this.#inFlightEventHandlers);
		}
	}

	/** Await every in-flight `agent_end` maintenance pass, including ones started while waiting. */
	async #drainAgentEndMaintenance(): Promise<void> {
		while (this.#inFlightAgentEndMaintenance.size > 0) {
			await Promise.allSettled(this.#inFlightAgentEndMaintenance);
		}
	}

	/** Internal handler for agent events - shared by subscribe and reconnect.
	 *
	 * `agent_end` handling schedules deferred post-prompt recovery work
	 * (retries, compaction continuations, context promotion). It is invoked
	 * fire-and-forget by the agent's synchronous `#emit`, and only reaches
	 * `#checkCompaction` after several internal awaits. `prompt()` runs
	 * `#waitForPostPromptRecovery()` the instant `agent.prompt()` resolves — which
	 * can land BEFORE the handler registers its tasks, so the wait would observe an
	 * empty task set and return early, letting a deferred continuation/promotion race
	 * prompt completion. Tracking the `agent_end` handler as a post-prompt task
	 * that is registered SYNCHRONOUSLY (before the first await) closes that window:
	 * `#postPromptTasksPromise` is set the moment `#emit` invokes this handler, so
	 * the recovery wait always sees the in-flight handler and blocks until it — and
	 * everything it schedules — settles. */
	#dispatchAgentEvent = async (event: AgentEvent): Promise<void> => {
		// Revoke before the first await: delayed end-of-turn maintenance must
		// never revoke a foreground-control grant acquired by a later prompt.
		const computerControlRevocation =
			event.type === "agent_end" ? revokeComputerControlForOwner(this.#eval.getKernelOwnerId()) : undefined;
		// Only the user's own prompt, steer or follow-up lifts the computer-use stop their Escape set;
		// synthetic continues and agent-sent messages (subagent budget steers) never do.
		if (
			event.type === "message_start" &&
			isUserAuthoredMessage(event.message) &&
			!(event.message.role === "user" && (event.message.synthetic || event.message.attribution === "agent"))
		) {
			resumeComputerUseForOwner(this.#eval.getKernelOwnerId());
		}
		if (event.type === "tool_execution_end" && this.#isTerminalYieldToolResult(event)) {
			const alreadyTerminated = this.#synchronouslyTerminatedYieldToolCallIds.delete(event.toolCallId);
			if (!alreadyTerminated) {
				this.#advisors.prepareForTerminalYieldAdvisorDrain();
				this.#markTerminalYieldToolCall(event.toolCallId);
				this.agent.abort(TERMINAL_TOOL_RESULT_ABORT_REASON);
			}
		}
		if (event.type !== "agent_end") {
			const processing = this.#processAgentEvent(event);
			if ((event.type === "message_start" || event.type === "message_end") && isAdvisorCard(event.message)) {
				this.#advisors.trackCardEvent(processing);
			}
			return processing;
		}
		const generation = this.#activeAgentPromptGeneration;
		const promptSequence = this.#promptSequence;
		const stopState = this.#agentRunStopState;
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#trackPostPromptTask(promise);
		this.#inFlightAgentEndMaintenance.add(promise);
		try {
			// Maintenance starts now, not behind the revocation ack: it classifies this run's end
			// against live abort state, and a deferred start lets `abort()` settle first, so a
			// deliberate empty abort reads as a reasonless one and is auto-retried.
			await Promise.all([this.#processAgentEvent(event), computerControlRevocation]);
		} catch (error) {
			// Post-turn maintenance (compaction, pruning rewrites, hooks) threw before
			// publishing the settle. Without it the run never reports idle and every
			// surface keeps showing a working turn that will never finish.
			const message = toError(error).message;
			logger.error("agent_end maintenance failed", { error: message });
			this.emitNotice("warning", `Post-turn maintenance failed: ${message}`, "agent-end");
			if (!this.#settledAgentEnds.has(event)) {
				const messages = [...this.agent.state.messages];
				if (!this.#sessionStopPasses.has(event)) {
					const lastAssistantMessage = event.messages.findLast(
						(message): message is AssistantMessage => message.role === "assistant",
					);
					await this.#settleStoppedAgentEnd(
						stopState,
						{ event, messages, lastAssistantMessage, generation, promptSequence },
						"maintenance-failed",
					);
				} else {
					await this.#settleAgentEnd(event, messages);
				}
			}
		} finally {
			this.#inFlightAgentEndMaintenance.delete(promise);
			resolve();
		}
	};

	/**
	 * Stores a message that was appended to the agent's context without a `message_end` event, as the event would:
	 * in emission order, through the one point that marks the messages a run takes as its input.
	 */
	#persistAppendedMessage(message: AgentMessage): void {
		this.#queueMessageEndPersistence(message, this.#promptGeneration).catch(error => {
			logger.warn("Persisting an appended message failed", { error: String(error) });
		});
	}

	/** Commit messages in emission order without waiting for notification listeners. */
	#queueMessageEndPersistence(message: AgentMessage, promptGeneration: number): Promise<void> {
		// One rule at one point: every custom message a run takes as its input (whether the run's start message
		// or a delivered queued message) carries `startedTurn: true` synchronously for live checks and durably
		// in `#persistMessageEnd`. Non-turn paths (`#recordWithoutTurn`, which also records the IRC records a step boundary
		// missed, and `excludeFromContext`) are excluded.
		if (message.role === "custom" && !isExcludedFromContext(message) && !this.#withoutTurnRecords.has(message)) {
			message.startedTurn = true;
		}
		const key = sessionMessagePersistenceKey(message);
		const pending = this.#messageEndPersistenceTail
			.then(() => this.#persistMessageEnd(message, promptGeneration))
			.finally(() => {
				if (key !== undefined && this.#pendingMessageEndPersistence.get(key) === pending) {
					this.#pendingMessageEndPersistence.delete(key);
				}
			});
		if (key !== undefined) this.#pendingMessageEndPersistence.set(key, pending);
		this.#messageEndPersistenceTail = pending.catch(() => {});
		return pending;
	}

	async #waitForSessionMessagePersistence(message: AgentMessage): Promise<void> {
		const key = sessionMessagePersistenceKey(message);
		if (!key) return;
		await this.#pendingMessageEndPersistence.get(key);
	}

	/**
	 * Index the message entries on the current branch by persistence key, so
	 * persistence and the mid-run-compaction planner can ask "is this message
	 * already on the branch?" in O(1). The index keeps the keys of the entries
	 * from the cut on ({@link PersistedMessageKeys}); with a key for every entry,
	 * a long session would keep one for each message its compactions summarized.
	 * A message stamped after every entry before the cut cannot be one of those,
	 * so the index alone answers for it, and an older one walks them
	 * ({@link #persistedKeyOnBranch}).
	 *
	 * The mid-run ordering check uses key identity alone: same-key content
	 * variants are one logical message at this boundary, because otherwise a
	 * display-side rewrite can make the assistant look missing after its tool
	 * results have already persisted.
	 *
	 * Coherency is anchor-based, not invalidation-based: every branch mutation
	 * (rewind, branch switch, new session, custom-entry append, compaction)
	 * changes the session manager's leaf id or session file, so a stale index is
	 * rebuilt here. No mutation call site has to remember to invalidate
	 * anything; a compaction also drops the index at once, so a session left idle
	 * after it keeps no key of the messages it summarized.
	 *
	 * Pre-#3629 the equivalent was `sessionManager.getBranch()` called twice
	 * per turn message, each call rebuilding the path via O(n²) `unshift` and
	 * structurally JSON-comparing every entry — seconds of synchronous work
	 * per `onTurnEnd` on a long session and the load-bearing source of the
	 * `ui.loop-blocked` warnings in the bug report.
	 */
	#ensurePersistedMessageKeys(): PersistedMessageKeys {
		const anchor = this.#persistedMessageKeysAnchor();
		let cache = this.#persistedMessageKeys;
		if (cache === undefined || cache.anchor !== anchor) {
			cache = this.#buildPersistedMessageKeys(anchor);
			this.#persistedMessageKeys = cache;
		}
		return cache;
	}

	#persistedMessageKeysAnchor(): string {
		return `${this.sessionManager.getSessionFile() ?? ""}\u0000${this.sessionManager.getLeafId() ?? ""}`;
	}

	#buildPersistedMessageKeys(anchor: string): PersistedMessageKeys {
		const branch = this.sessionManager.getBranchView();
		const fromCut = this.sessionManager.getBranchFromCut();
		const cut = branch.length - fromCut.length;
		let newestBeforeCut = Number.NEGATIVE_INFINITY;
		for (let index = 0; index < cut; index++) {
			const entry = branch[index];
			if (entry.type === "message" && entry.message.timestamp > newestBeforeCut) {
				newestBeforeCut = entry.message.timestamp;
			}
		}
		const keys = new Set<string>();
		for (const entry of fromCut) {
			if (entry.type !== "message") continue;
			const key = sessionMessagePersistenceKey(entry.message);
			if (key !== undefined) keys.add(key);
		}
		return { anchor, keys, cut, newestBeforeCut };
	}

	/**
	 * Whether a message entry on the current branch has `key`, the persistence
	 * key of `message`. The index answers, unless `message` is stamped no later
	 * than the newest entry before the cut, whose keys it leaves out: those
	 * entries are walked then. A timestamp that is not a number compares as
	 * not later, so its message walks them too.
	 */
	#persistedKeyOnBranch(index: PersistedMessageKeys, key: string, message: AgentMessage): boolean {
		if (index.keys.has(key)) return true;
		if (message.timestamp > index.newestBeforeCut) return false;
		const branch = this.sessionManager.getBranchView();
		for (let position = 0; position < index.cut; position++) {
			const entry = branch[position];
			if (entry.type === "message" && sessionMessagePersistenceKey(entry.message) === key) return true;
		}
		return false;
	}

	/**
	 * True when {@link message} is structurally identical to a message already
	 * appended to the current branch. Uses the current branch's memoized
	 * persistence-key index for the common missing-key case, and only walks the
	 * branch to verify content when a key hit could be a rare collision.
	 *
	 * Error turns need one extra discriminator. An empty error turn carries no
	 * content at all, so every failed attempt of one retry saga serializes to the
	 * same `[]` — and when two attempts land in the same wall-clock millisecond
	 * (mocked/zero retry delay, or a fast provider failure) they also share a
	 * persistence key of `assistant:<ts>:<provider>:<model>::error`. Content
	 * equality alone then reports the aggregated terminal turn ("Retry budget
	 * exhausted after N retries: …") as a duplicate of the attempt error it
	 * supersedes, and the session journal silently loses the record of why the
	 * run stopped. The failure text is the only thing that distinguishes them.
	 */
	#sessionMessageAlreadyPersisted(message: AgentMessage): boolean {
		const key = sessionMessagePersistenceKey(message);
		if (key === undefined) return false;
		if (!this.#persistedKeyOnBranch(this.#ensurePersistedMessageKeys(), key, message)) return false;
		const branch = this.sessionManager.getBranchView();
		for (let index = branch.length - 1; index >= 0; index--) {
			const entry = branch[index];
			if (entry.type !== "message") continue;
			if (sessionMessagePersistenceKey(entry.message) !== key) continue;
			if (!sameMessageContent(entry.message, message)) continue;
			if (
				entry.message.role === "assistant" &&
				message.role === "assistant" &&
				entry.message.errorMessage !== message.errorMessage
			) {
				continue;
			}
			return true;
		}
		return false;
	}

	#appendSessionMessage(
		message:
			| Message
			| CustomMessage
			| HookMessage
			| BashExecutionMessage
			| PythonExecutionMessage
			| FileMentionMessage,
	): string {
		const cache = this.#persistedMessageKeys;
		const wasFresh = cache !== undefined && cache.anchor === this.#persistedMessageKeysAnchor();
		// A digest entry carries no persistence key, so the memo stays valid across it.
		if (message.role === "assistant") this.#tools.recordReplyPrompt(message);
		const entryId = this.sessionManager.appendMessage(message);
		if (message.role === "assistant") {
			(message as PersistedAssistantMessage)[kPersistedSessionEntryId] = entryId;
		}
		const key = sessionMessagePersistenceKey(message);
		if (wasFresh && cache && key) {
			cache.keys.add(key);
			cache.anchor = this.#persistedMessageKeysAnchor();
		}
		return entryId;
	}

	#persistSessionMessageIfMissing(message: AgentMessage): void {
		if (
			message.role !== "user" &&
			message.role !== "developer" &&
			message.role !== "assistant" &&
			message.role !== "toolResult" &&
			message.role !== "fileMention"
		) {
			return;
		}
		if (this.#sessionMessageAlreadyPersisted(message)) return;
		if (message.role === "assistant") {
			const assistantMsg = message as AssistantMessage & { [kRequestImagePlaceholder]?: string | null };
			if (this.#recovery.isClassifierRefusal(assistantMsg)) return;
			if (isEmptyErrorTurn(assistantMsg)) return;
			if (assistantMsg.stopReason !== "aborted" && assistantMsg.stopReason !== "error" && assistantMsg.usage) {
				const requestImagePlaceholder = assistantMsg[kRequestImagePlaceholder];
				assistantMsg.contextSnapshot = {
					promptTokens: calculatePromptTokens(assistantMsg.usage),
					...this.#stats.nonMessageSnapshot(),
					compactionEpoch: this.#stats.compactionEpoch,
					// The image policy the prompt was charged under, as its request was converted: the status count
					// anchors on it only under the same one. A reply no host stamped falls back to the live policy.
					imagePlaceholder:
						requestImagePlaceholder !== undefined
							? requestImagePlaceholder
							: (this.agent.tokenizer.imagePlaceholder ?? null),
				};
			}
		}
		// A classifier refusal and an empty error turn are dropped above, but the
		// synthetic results that turn's started calls produced arrive afterwards
		// and used to be stored anyway — an orphan every later request replayed
		// as a bare user message. The refused turn itself must stay
		// unstored (storing it would put the refusal and its arguments back into
		// history, which is what the drop exists to prevent), so its result goes
		// with it. `buildSessionContext` applies the same predicate on load,
		// which is what heals a session already carrying one.
		if (isOrphanedSyntheticResult(() => this.sessionManager.getBranchView(), message)) {
			logger.debug("Dropping synthetic tool result whose assistant turn was not stored", {
				toolCallId: message.role === "toolResult" ? message.toolCallId : undefined,
			});
			return;
		}
		const skipPersistedRewindResult =
			message.role === "toolResult" &&
			semanticToolResult(message.toolName, message)?.toolName === "rewind" &&
			this.#rewoundToolResultIds.delete(message.toolCallId);
		if (!skipPersistedRewindResult) {
			this.#appendSessionMessage(message);
		}
	}

	/**
	 * Session transitions (`/compact`, `/new`, session switch) disconnect before
	 * `await abort()`, so the result the abort gives a running tool reaches no
	 * persisting handler. Record it before the transition rewrites or leaves the
	 * session; otherwise its call is left without a result and replay fills in a
	 * synthetic one. Only results of calls the last assistant turn before the
	 * disconnect made qualify: that turn was persisted at its `message_end`. A turn
	 * the abort cut short mid-stream was never persisted, so its synthetic results
	 * would be orphans. A successful `rewind` result is the exception too: the
	 * aborted turn never applies it, so recording "rewind requested" would claim
	 * a branch cut that never happened.
	 */
	#persistToolResultsEndedWhileDisconnected(): void {
		const start = this.#disconnectedMessageCount;
		if (start === undefined) return;
		// Once per disconnect: the transition may replace the agent's messages next (compaction, reset).
		this.#disconnectedMessageCount = undefined;
		const messages = this.agent.state.messages;
		let lastAssistant: AgentMessage | undefined;
		for (let index = Math.min(start, messages.length) - 1; index >= 0 && !lastAssistant; index--) {
			if (messages[index].role === "assistant") lastAssistant = messages[index];
		}
		if (lastAssistant?.role !== "assistant") return;
		const knownCalls = new Set(lastAssistant.content.flatMap(block => (block.type === "toolCall" ? [block.id] : [])));
		for (let index = start; index < messages.length; index++) {
			const message = messages[index];
			if (message.role !== "toolResult" || !knownCalls.has(message.toolCallId)) continue;
			if (!message.isError && semanticToolResult(message.toolName, message)?.toolName === "rewind") continue;
			this.#persistSessionMessageIfMissing(message);
		}
	}

	/**
	 * Builds the transient checkpoint-active reminder for a successful
	 * checkpoint tool result, or undefined otherwise. The reminder is queued as
	 * steering synchronously in the message_end handler (before any await), so
	 * the agent loop folds it into the next provider call and persists it through
	 * its normal custom-message event. Because the entry sits after the checkpoint
	 * entry, the rewind branch cut drops it from the active path.
	 */
	#checkpointActiveReminderFor(
		message: AgentMessage,
	): CustomMessage<{ goal?: string; startedAt?: string }> | undefined {
		if (message.role !== "toolResult" || message.isError) return undefined;
		const semanticResult = semanticToolResult(message.toolName, message);
		if (semanticResult?.toolName !== "checkpoint") return undefined;
		const details = isRecord(semanticResult.details) ? semanticResult.details : undefined;
		const goal = details ? stringProperty(details, "goal") : undefined;
		const startedAt = details ? stringProperty(details, "startedAt") : undefined;
		return {
			role: "custom",
			customType: CHECKPOINT_ACTIVE_REMINDER_TYPE,
			content: prompt.render(checkpointActiveNoticeTemplate),
			display: false,
			details: { goal, startedAt },
			attribution: "agent",
			timestamp: Date.now(),
		};
	}

	#persistMessageEnd(message: AgentMessage, promptGeneration: number): void {
		// Session transitions may replace the transcript before a queued commit
		// runs. Never append the previous conversation to the replacement session.
		if (this.#promptGeneration !== promptGeneration) {
			// The message has already left the agent queue. If it was a deferred TTSR
			// delivery, queue cleanup cannot clear its reservation.
			if (message.role === "custom" && message.customType === "ttsr-injection") {
				this.#ttsr.releaseDeferredReservationFromDetails(message.details);
			}
			return;
		}
		if (message.role === "hookMessage" || message.role === "custom") {
			// One-run instructions must not return from persisted history: prewalk
			// nudges are consumed once, and Vibe context is rebuilt only while active.
			if (message.customType === VIBE_MODE_CONTEXT_MESSAGE_TYPE) {
				if (this.#vibeModeState?.enabled) this.#vibeModeNoteSentAfter = this.sessionManager.getLeafId();
			} else if (!isPrewalkPlanNudge(message)) {
				const startedTurn =
					message.role === "custom"
						? message.startedTurn || (!isExcludedFromContext(message) && !this.#withoutTurnRecords.has(message))
						: undefined;
				this.sessionManager.appendCustomMessageEntry(
					message.customType,
					message.content,
					message.display,
					message.details,
					message.attribution ?? "agent",
					// Preserve the initiating message's own timestamp: the entry
					// otherwise records emission time, which on rebuild excludes
					// provider preparation / hook time from the prompt→yield anchor.
					message.timestamp,
					message.role === "custom" ? message.tag : undefined,
					startedTurn || undefined,
				);
			}
			if (message.role === "custom" && message.customType === "ttsr-injection") {
				this.#ttsr.markInjectedFromDetails(message.details);
			}
			return;
		}
		this.#persistSessionMessageIfMissing(message);
	}

	/**
	 * On a user-interrupted (`Esc`) abort, copy a meaningful trailing thinking
	 * run into hidden continuity context for the next turn. Short fragments are
	 * omitted; `convertToLlm` still strips their incomplete thinking from replay.
	 *
	 * Skipped for readers whose classifier refuses quoted reasoning (the
	 * `classifier-cot-extraction` catalog axis): the continuity quote replays the
	 * model's own reasoning as conversation text, which Anthropic's
	 * `reasoning_extraction` classifier refuses (verified live against Fable 5 —
	 * the quoted fragment trips it even inside a full agentic request on
	 * OAuth/subscription auth). transform-messages already drops the unsigned
	 * trailing run from replay, so nothing else is lost. With no model to resolve
	 * the reader from, the quote is skipped too.
	 *
	 * The original thinking stays on the assistant message so live render, reload,
	 * and display-reset rebuilds keep showing it.
	 */
	#demoteInterruptedThinkingOnUserInterrupt(
		message: AssistantMessage,
	): CustomMessage<InterruptedThinkingDetails> | undefined {
		if (message.stopReason !== "aborted" || !isUserInterruptAbort(message)) return undefined;
		const reader = this.agent.state.model ?? this.#modelRegistry.find(message.provider, message.model);
		if (!reader || !readerIncludesThinking(reader)) return undefined;
		const demoted = demoteInterruptedThinking(message);
		if (!demoted || demoted.reasoning.length < INTERRUPTED_THINKING_MIN_CHARS) return undefined;
		const interruptedAt = Date.now();
		return {
			role: "custom",
			customType: INTERRUPTED_THINKING_MESSAGE_TYPE,
			content: prompt.render(interruptedThinkingTemplate, { reasoning: demoted.reasoning }),
			display: false,
			details: {
				interruptedAt,
				provider: message.provider,
				model: message.model,
				blockCount: demoted.blockCount,
			},
			attribution: "agent",
			timestamp: interruptedAt,
		};
	}

	async #persistTurnMessagesForMidRunCompaction(context: AgentTurnEndContext | undefined): Promise<boolean> {
		if (!context) return true;
		const turnMessages = [context.message, ...context.toolResults, ...(context.additionalMessages ?? [])];
		for (const message of turnMessages) {
			await this.#waitForSessionMessagePersistence(message);
		}
		// One branch snapshot + one persistence-key index drives the entire
		// planning pass. Pre-#3629 this re-walked the branch and structurally
		// JSON-compared every entry per turn message, which on long sessions
		// turned each `onTurnEnd` into a seconds-long sync block (the
		// `ui.loop-blocked` warnings tagged `subagent:*` in the bug report).
		const branchIndex = this.#ensurePersistedMessageKeys();
		const turnKeys = turnMessages.map(sessionMessagePersistenceKey);
		const persistedKeys = new Set<string>();
		for (let index = 0; index < turnMessages.length; index++) {
			const key = turnKeys[index];
			if (key === undefined) continue;
			// Mid-run ordering is keyed by logical identity. A persisted display
			// variant (for example, redacted/deobfuscated content) must still count;
			// otherwise the assistant can look missing while later tool results are
			// present, producing a false out-of-order skip.
			if (this.#persistedKeyOnBranch(branchIndex, key, turnMessages[index])) {
				persistedKeys.add(key);
			}
		}
		const plan = planTurnPersistence(turnKeys, persistedKeys);
		if (plan.kind === "out-of-order") {
			const message = turnMessages[plan.messageIndex];
			logger.debug("Skipping mid-run compaction because turn persistence is out of order", {
				role: message.role,
				timestamp: message.timestamp,
			});
			return false;
		}
		for (const index of plan.toPersist) {
			this.#persistSessionMessageIfMissing(turnMessages[index]);
		}
		return true;
	}

	/** Re-seed the rate meter from the last completed assistant turn after a conversation swap (resume, branch switch). */
	#reseedTokenRate(): void {
		const messages = this.agent.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i];
			if (message?.role !== "assistant") continue;
			const assistant = message as AssistantMessage;
			if (assistant.duration === undefined) continue;
			this.tokenRate.seed(assistant.usage.output, assistant.duration);
			return;
		}
		this.tokenRate.reset();
	}

	#todoCallArguments(toolCallId: string): Record<string, unknown> | undefined {
		const messages = this.agent.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i];
			if (message?.role !== "assistant") continue;
			const call = message.content.find(
				(part): part is ToolCall => part.type === "toolCall" && part.id === toolCallId && part.name === "todo",
			);
			if (call) return call.arguments;
		}
		return undefined;
	}

	/**
	 * Drops queued `todo-error-reminder`s superseded by a successful `todo` call.
	 * Exact retries clear every matching failure. Otherwise the call is treated
	 * as a corrected retry of the oldest outstanding failure with the same op
	 * (placeholder task text, missing items, ...); failures of other ops stay queued.
	 */
	#dropSupersededTodoReminders(retry: Record<string, unknown>, op: string | undefined): void {
		const reminders: Array<{ message: CustomMessage; details: Record<string, unknown> }> = [];
		for (const message of this.#pendingNextTurnMessages) {
			if (message.customType === "todo-error-reminder" && isRecord(message.details)) {
				reminders.push({ message, details: message.details });
			}
		}
		// Both are a todo call's arguments: JSON data, as deep as a transcript line holds.
		const exact = reminders.filter(({ details }) => {
			const failed = details.attemptedArgs;
			return isRecord(failed) && jsonDeepEquals(failed, retry);
		});
		const superseded =
			exact.length > 0
				? exact
				: reminders
						.filter(({ details }) => {
							const failedOp = stringProperty(details, "attemptedOp");
							return failedOp === undefined || failedOp === op;
						})
						.slice(0, 1);
		if (superseded.length === 0) return;
		const dropped = new Set(superseded.map(({ message }) => message));
		this.#pendingNextTurnMessages = this.#pendingNextTurnMessages.filter(message => !dropped.has(message));
	}

	#processAgentEvent = async (event: AgentEvent): Promise<void> => {
		const eventPromptGeneration = this.#promptGeneration;
		const stopState = this.#agentRunStopState;
		const eventPromptSequence = this.#promptSequence;
		if (event.type === "agent_end") {
			stopState.deferredEnd = undefined;
			stopState.droppedContinuation = undefined;
			if (this.#activeAgentContinue) this.#activeAgentContinue.turnEnded = true;
			// What the run's preparation committed ends with it: a batch of agent messages that starts a later run is
			// prepared for that run, with the handlers' answer of that moment.
			this.#preparedRun = undefined;
			this.#activeLoopHistoryModel = undefined;
			this.#activeLoopBaseMessages.clear();
			if (this.#pendingWithdrawnBatchRestore) {
				const pending = this.#pendingWithdrawnBatchRestore;
				this.#pendingWithdrawnBatchRestore = undefined;
				await pending();
			}
		}
		// A fresh run supersedes the previously settled (and pruned) refusal
		// turn: state-based lookups take over again.
		if (event.type === "agent_start") {
			this.#runEpoch++;
			this.#activeLoopHistoryModel = this.model;
			this.#activeLoopBaseMessages = new Set(this.agent.state.messages);
			this.#agentRunStopState.deferredEnd = undefined;
			stopState.hiddenContinuationEnd = undefined;
			this.#agentRunStopState = {};
			this.#activeAgentPromptGeneration = eventPromptGeneration;
			// A run resumed from an unpaired assistant tail (retry of a failed tool
			// batch) executes that turn's calls without a new message_end.
			this.#runToolCallIds = new Set(event.resumedToolCallIds);
			this.#prunedTerminalFailure = undefined;
			this.#advisors.onPrimaryAgentStart();
			this.#emitRunState("running");
			this.#maintenance.noteTurnStarted();
		}
		// This must happen before event fan-out awaits: streamed tool-call deltas
		// can otherwise queue validation that a delayed turn-start reset erases.
		if (event.type === "turn_start") this.#streamingEditGuard.reset();
		// Step the mid-run todo counter synchronously, BEFORE any await in this
		// handler. The agent loop's next-turn `getAsideMessages` poll can run
		// before queued microtasks drain, so `#takeMidRunTodoNudge` MUST see the
		// freshest counter — otherwise a turn that just invoked `todo` could
		// trip a spurious nudge against stale state, and a turn that just hit
		// the threshold could fail to nudge until a later turn (issue #3651).
		// Pure in-memory math — no ordering requirement vs persistence or
		// session-event fan-out. Keyed on toolResult (not the assistant toolCall
		// turn) so planned-but-aborted or permission-denied calls never count,
		// and only successful mutating tools tick — read-only exploration is
		// not progress an agent could mark done.
		if (event.type === "message_end") {
			this.#activeLoopBaseMessages.add(event.message);
		}
		if (event.type === "message_end" && event.message.role === "toolResult") {
			this.#todo.onToolResult(event.message.toolName, event.message.isError);
		}
		// A run took a queued steer into its context: tell its sender, by the
		// message's identity, before any await below can reorder it.
		if (event.type === "message_end" && event.message.role === "user") {
			this.#reportQueuedMessageTaken(event.message);
		}
		// Track the settled assistant turn synchronously as well: agent_end
		// maintenance reads `#lastAssistantMessage`, and when a turn's events all
		// land in one tick its handler can run before this handler's post-emit
		// bookkeeping — leaving maintenance looking at the previous (e.g.
		// toolUse) assistant message and skipping settle-only work.
		if (event.type === "message_end" && event.message.role === "assistant") {
			this.#lastAssistantMessage = event.message;
			for (const block of event.message.content) {
				if (block.type === "toolCall") this.#runToolCallIds.add(block.id);
			}
			this.#cacheWarmer?.onResponse(event.message);
			const deferred = this.#deferredTitle;
			if (deferred && !deferred.replied) {
				deferred.words += titleContextWordCount(event.message);
				if (deferred.words >= DEFERRED_TITLE_MIN_WORDS) this.#advanceDeferredTitle("replied");
			}
		}
		// Spawning tool calls are streaming: boot a subagent worker they will need while their arguments stream. A turn
		// that takes no tool call runs none of its calls, so it boots none.
		// The loop emits a message's first `start` as `message_start`, not as an update: each assistant
		// message's count starts from zero there.
		if (event.type === "message_start" && event.message.role === "assistant") this.#spawnSignal?.reset();
		const expectedSpawns =
			event.type === "message_update" && !this.agent.toolFreeTurn
				? this.#spawnSignal?.observe(event.assistantMessageEvent)
				: undefined;
		if (expectedSpawns) prewarmSubagentWorker(this.settings, this.#modelRegistry, expectedSpawns);
		// Title the session once the reply to the operator's latest message starts
		// a non-thinking block, synchronously: a title fork snapshots the streaming
		// reply before its first await.
		if (event.type === "message_end") {
			this.#noteTitleInput(event.message);
			this.#noteTitleDrift(event.message);
		} else if (event.type === "message_update" && this.#titleInput) {
			const kind = event.assistantMessageEvent.type;
			if (kind === "text_start" || kind === "toolcall_start") {
				this.#titleInput.replied = true;
				this.#maybeStartTitle();
			}
		}
		// Expected internal transitions stamp a structural suppression flag on the
		// persisted message BEFORE the obfuscator's display-side copy below, so the
		// streaming render and every history-replay path (resume, `/tree`, rebuild)
		// branch identically through `shouldRenderAbortReason`.
		// Invariant (must hold across refactors): this branch precedes the
		// `let displayEvent = event; ... displayEvent = { ...event, message: { ...message, content: deobfuscated } }`
		// block. After stamping, both `displayEvent.message` (via the spread)
		// and `event.message` (in-place mutation, used by SessionManager
		// persistence) carry the flag. The one-shot plan flag is consumed here,
		// scoped strictly to this aborted message_end; callers still clear it in
		// `finally` so a leaked flag cannot silence a later unrelated abort. TTSR
		// keys off the coordinator's live `abortPending` state instead of a
		// one-shot flag: the aborted message_end always fires before the deferred
		// retry clears it.
		if (
			event.type === "message_end" &&
			event.message.role === "assistant" &&
			event.message.stopReason === "aborted"
		) {
			const message = event.message as AssistantMessage;
			if (this.#planInternalAbortPending) {
				message.errorMessage = SILENT_ABORT_MARKER;
				message.errorId = AIError.create(AIError.Flag.SilentAbort);
				this.#planInternalAbortPending = false;
			} else if (this.#pendingAbortErrorId) {
				message.errorId = this.#pendingAbortErrorId;
				this.#pendingAbortErrorId = undefined;
			} else if (this.#ttsr.abortPending) {
				// A TTSR rule interruption is control flow, not a failure: the turn
				// re-runs and the injection surfaces via `TtsrNotificationComponent`.
				// Suppress the abort line while keeping the rule reason on the
				// message for transcript/debug (the structural flag drives
				// suppression, not the text).
				message.errorId = AIError.create(AIError.Flag.SilentAbort);
			}
		}

		const interruptedThinkingMessage =
			event.type === "message_end" && event.message.role === "assistant"
				? this.#demoteInterruptedThinkingOnUserInterrupt(event.message as AssistantMessage)
				: undefined;
		// `message_end` handling is fire-and-forget from agent-core. Make the
		// hidden continuity turn visible to the next prompt before any awaited
		// extension delivery or persistence can stall this handler.
		if (interruptedThinkingMessage) {
			this.agent.appendMessage(interruptedThinkingMessage);
		}

		// message_end listeners are fire-and-forget, and the agent loop runs against
		// a context cloned at prompt start. Appending only to agent.state would not
		// reach the next provider call in this tool loop. Queue the reminder as
		// steering before any await so the loop drains it at the next step boundary;
		// its normal custom-message event persists it after the checkpoint entry,
		// allowing the rewind branch cut to drop it from the active path.
		const checkpointReminder =
			event.type === "message_end" && event.message.role === "toolResult"
				? this.#checkpointActiveReminderFor(event.message)
				: undefined;
		if (checkpointReminder) {
			// Set #checkpointState synchronously too: the reminder is now visible to
			// the very next provider call, so a model that immediately calls `rewind`
			// must find an active checkpoint in RewindTool.execute(). The entry id is
			// backfilled post-await (see the toolResult handler) once the checkpoint
			// toolResult entry is persisted; #applyRewind runs on a later rewind turn,
			// never before that backfill.
			this.#checkpointState = {
				checkpointMessageCount: this.agent.state.messages.length,
				checkpointEntryId: null,
				startedAt:
					(checkpointReminder.details && stringProperty(checkpointReminder.details, "startedAt")) ??
					new Date().toISOString(),
			};
			this.#pendingRewindReport = undefined;
			this.#lastCompletedRewind = undefined;
			this.agent.steer(checkpointReminder);
		}

		// Local completion time for prompt→yield timing: stamped here, not by the
		// provider, so the usage row's Δ is exact and provider-independent — some
		// providers never report `duration` (gitlab-duo) or stamp `timestamp` at
		// request start. Persisted with the message and read on rebuild.
		if (event.type === "message_end" && event.message.role === "assistant") {
			event.message.completedAt = Date.now();
			this.#tools.bindReplyToCapturedPrompt(event.message);
		}
		// Turn-boundary maintenance awaits this commit before draining steering;
		// extension notifications must not own or delay the persistence work.
		const messageEndPersistence =
			event.type === "message_end"
				? this.#queueMessageEndPersistence(event.message, eventPromptGeneration)
				: undefined;

		// Deobfuscate assistant message content for display emission — the LLM echoes back
		// obfuscated placeholders, but listeners (TUI, extensions, exporters) must see real
		// values. The original event.message stays obfuscated so the persistence path below
		// writes `$$HASH$$` tokens to the session file; convertToLlm re-obfuscates outbound
		// traffic on the next turn. Walks text, thinking, and toolCall arguments/intent.
		let displayEvent: AgentEvent = event;
		const obfuscator = this.#obfuscator;
		if (obfuscator && event.type === "message_end" && event.message.role === "assistant") {
			const message = event.message;
			const deobfuscatedContent = deobfuscateAssistantContent(obfuscator, message.content);
			if (deobfuscatedContent !== message.content) {
				displayEvent = { ...event, message: { ...message, content: deobfuscatedContent } };
			}
		}

		if (event.type === "turn_start") {
			this.#advisors.onPrimaryTurnStart();
			this.#goalRuntime.onTurnStart(`turn-${++this.#goalTurnCounter}`, this.#goalUsage());
		}

		if (event.type === "tool_execution_start") {
			this.#recordToolExecutionStart(event);
		}

		// Both buffer resets run before the awaited fan-out: event handlers run
		// concurrently and message_update skips the await, so a reset placed after
		// it could land behind the new message's first deltas and clear them.
		if (event.type === "turn_start") this.#ttsr.onTurnStart();
		if (event.type === "message_start" && event.message.role === "assistant") this.#ttsr.onAssistantMessageStart();

		// Meter generation per session: each session tracks its own stream, so a
		// background subagent holds a live reading by the time it is focused and
		// the main session's reading survives focus round-trips.
		if (event.type === "message_start" && event.message.role === "assistant") {
			this.tokenRate.begin(event.message.timestamp);
		} else if (event.type === "message_update" && event.message.role === "assistant") {
			const delta = event.assistantMessageEvent;
			if (delta.type === "text_delta" || delta.type === "thinking_delta" || delta.type === "toolcall_delta") {
				this.tokenRate.push(delta.delta);
			}
		} else if (event.type === "message_end" && event.message.role === "assistant") {
			const assistant = event.message as AssistantMessage;
			this.tokenRate.end(
				assistant.usage.output,
				assistant.duration !== undefined ? assistant.timestamp + assistant.duration : undefined,
			);
		}

		if (event.type !== "agent_end") {
			try {
				await this.#emitSessionEvent(displayEvent);
			} catch (error) {
				if (event.type === "message_end") {
					try {
						await messageEndPersistence;
					} catch (persistenceError) {
						logger.warn("Failed to persist message after session event emission failed", {
							error: String(persistenceError),
						});
					}
				}
				throw error;
			}
		}

		if (event.type === "turn_end") this.#ttsr.onTurnEnd();
		// Finalize the tool-choice queue's in-flight yield after tools have executed.
		// This must happen at turn_end (not message_end) because onInvoked handlers
		// run during tool execution, which happens between message_end and turn_end.
		if (event.type === "turn_end" && this.#toolChoiceQueue.hasInFlight) {
			const msg = event.message as AssistantMessage;
			if (msg.stopReason === "aborted" || msg.stopReason === "error") {
				this.#toolChoiceQueue.reject(msg.stopReason === "error" ? "error" : "aborted");
			} else {
				this.#toolChoiceQueue.resolve();
			}
		}
		// Settle owned headless browser tabs: close tabs idle past the
		// timeout, then freeze the survivors so animated content stops
		// burning CPU/GPU while idle (issue #8246). Detached — tool results
		// for this turn are already paired, and teardown must never block
		// the event flow.
		if (event.type === "turn_end") {
			void this.#settleOwnedBrowserTabs();
		}
		if (event.type === "tool_execution_end") {
			if (event.toolName === "goal") {
				await this.#goalRuntime.onGoalToolCompleted();
			} else {
				await this.#goalRuntime.onToolCompleted(event.toolName);
			}
			this.#planModeReminderAwaitingProgress = false;
			if (
				event.toolName === "ask" ||
				writeDeviceDispatch(event.toolName, event.result)?.tool === PROPOSE_DEVICE_NAME
			) {
				this.#planModeReminderCount = 0;
				this.#planModeReminderAwaitingProgress = false;
			}
		}

		if (event.type === "tool_stream_update") this.#streamingEditGuard.maybeAbort(event);

		if (await this.#ttsr.checkMessageUpdate(event)) return;

		// Handle session persistence
		if (event.type === "message_end") {
			await messageEndPersistence;
			if (this.#promptGeneration !== eventPromptGeneration) return;
			if (interruptedThinkingMessage) this.sessionManager.appendCustomMessage(interruptedThinkingMessage);
			// Other message types (bashExecution, compactionSummary, branchSummary) are persisted elsewhere

			if (event.message.role === "assistant") {
				const assistantMsg = event.message as AssistantMessage;
				// Fold this turn's timing into per-model perf aggregates (drives the
				// /models TPS/TTFT display). Errored turns measure nothing; aborted
				// turns with reported usage are still valid throughput samples.
				if (assistantMsg.stopReason !== "error" && assistantMsg.duration !== undefined) {
					// Attribute the sample to the tier the provider reported serving, so a
					// fast serving path's throughput does not blend into the standard
					// average. Providers that report no tier record against the standard row.
					this.settings.getStorage()?.recordModelPerf(
						`${assistantMsg.provider}/${assistantMsg.model}`,
						{
							outputTokens: assistantMsg.usage.output,
							durationMs: assistantMsg.duration,
							ttftMs: assistantMsg.ttft,
						},
						assistantMsg.serviceTier,
					);
				}
				if (
					assistantMsg.disabledFeatures?.includes("priority") &&
					this.serviceTierByFamily.anthropic === "priority"
				) {
					this.setServiceTierFamily("anthropic", undefined);
					this.emitNotice(
						"warning",
						"Priority/fast mode rejected for this model; retried without it. Fast mode is now off.",
						"priority",
					);
				}
				this.#ttsr.onAssistantMessageEnd(assistantMsg);
				if (this.#handoff.isGeneratingHandoff) {
					const completion = this.#maintenance.runningSpeculationCompletion("handoff");
					if (completion) {
						this.#postTurnHandoffSpeculation = { timestamp: assistantMsg.timestamp, completion };
					} else {
						this.#maintenance.skipPostTurnMaintenanceAssistantTimestamp = assistantMsg.timestamp;
					}
				}
				await this.#recovery.onAssistantSettledSuccessfully(assistantMsg);
				// Broker deployments: report this request's burn so the broker can
				// attribute token usage per install. No-op with a local auth store.
				this.#modelRegistry.authStorage.usage.observe({
					provider: assistantMsg.provider,
					model: assistantMsg.model,
					at: assistantMsg.timestamp,
					usage: {
						input: assistantMsg.usage.input,
						output: assistantMsg.usage.output,
						cacheRead: assistantMsg.usage.cacheRead,
						cacheWrite: assistantMsg.usage.cacheWrite,
					},
					costUsd: assistantMsg.usage.cost.total,
				});
				// Persist which account served this turn so a resumed process can
				// re-pin it and keep the provider's account-scoped prompt cache
				// warm (broker-mode sticky routing is process-local).
				recordCredentialPin(
					this.#modelRegistry.authStorage,
					this.sessionManager,
					this.sessionId,
					assistantMsg.provider,
				);
			}
			if (event.message.role === "toolResult") {
				const { toolName, toolCallId, isError, content } = event.message;
				const details = isRecord(event.message.details) ? event.message.details : undefined;
				const semanticResult = semanticToolResult(toolName, event.message);
				const semanticDetails = isRecord(semanticResult?.details) ? semanticResult.details : undefined;
				if (toolName === "todo" && !isError && details && this.#todo.onTodoResultDetails(details, toolCallId)) {
					this.#scheduleTitleRefresh("replan");
				}
				if (toolName === "todo" && !isError && details?.op !== "view") {
					const retry = this.#todoCallArguments(toolCallId);
					if (retry) this.#dropSupersededTodoReminders(retry, details && stringProperty(details, "op"));
				}
				if (toolName === "todo" && isError) {
					const errorText = content.find(part => part.type === "text")?.text;
					const attemptedArgs = this.#todoCallArguments(toolCallId);
					// The tool result already contains the full snapshot. Only carry the
					// failure reason into a deferred reminder: another mutation can change
					// the list while this specific failed operation remains outstanding.
					const summaryEnd = errorText?.startsWith("Errors: ") ? errorText.indexOf("\n") : -1;
					const failureReason = summaryEnd === -1 ? errorText : errorText?.slice(0, summaryEnd);
					const reminderText = [
						"<system-reminder>",
						"todo failed, so todo progress is not visible to the user.",
						failureReason ? `Failure: ${failureReason}` : "Failure: todo returned an error.",
						"Fix the todo payload and call todo again before continuing.",
						"</system-reminder>",
					].join("\n");
					await this.sendCustomMessage(
						{
							customType: "todo-error-reminder",
							content: reminderText,
							display: false,
							details: {
								toolName,
								errorText: failureReason,
								attemptedArgs,
								attemptedOp:
									(details && stringProperty(details, "op")) ??
									(attemptedArgs && stringProperty(attemptedArgs, "op")),
							},
						},
						{ deliverAs: "nextTurn" },
					);
				}
				if (semanticResult?.toolName === "checkpoint" && !isError) {
					// Backfill the checkpoint entry id now that the toolResult entry is
					// persisted. #checkpointState was set synchronously pre-await (with a
					// null entry id) so an immediate `rewind` still finds an active
					// checkpoint; locate the toolResult's own entry by identity since the
					// transient reminder entry follows it (last-entry would branch-cut the
					// reminder instead of leaving it on the active path).
					const entries = this.sessionManager.getEntries();
					let checkpointEntryId: string | null = null;
					for (let i = entries.length - 1; i >= 0; i--) {
						const entry = entries[i];
						if (entry.type === "message" && entry.message === event.message) {
							checkpointEntryId = entry.id;
							break;
						}
					}
					if (this.#checkpointState) {
						this.#checkpointState.checkpointEntryId = checkpointEntryId;
					}
				}
				if (semanticResult?.toolName === "rewind" && !isError && this.#checkpointState) {
					const detailReport = semanticDetails ? (stringProperty(semanticDetails, "report")?.trim() ?? "") : "";
					const textReport = content?.find(part => part.type === "text")?.text?.trim() ?? "";
					const report = detailReport || textReport;
					if (report.length > 0) {
						this.#pendingRewindReport = report;
					}
				}
			}
		}

		// Check auto-retry and auto-compaction after agent completes
		if (event.type === "agent_end") {
			// The calls a restored turn skips are its first batch's; nothing later can repeat their ids.
			this.#restoreSkippedCalls = undefined;
			this.#restoreSkippedResults.clear();
			const runContinueSource = this.#runContinueSource;
			this.#runContinueSource = undefined;
			// A run the route hook ended before any request: its caller reads the stop ({@link #handleAgentEvent}
			// took it), a retry it continued ends with it, and a fresh persistent session writes its file so
			// closing before any assistant reply does not lose the prompt the run recorded.
			if (event.stop) {
				await this.#recovery.endRetryOnRouteStop(event.stop);
				await this.settleInFlightMessagePersistence();
				if (event.messages.length > 0) await this.sessionManager.ensureOnDisk();
			}
			const settledMessages = event.messages;
			const activeMessages = this.agent.state.messages;
			// TTSR retry work runs concurrently and clears the live flag before
			// maintenance can emit agent_end, so preserve the state at settle entry.
			const ttsrAbortPendingAtAgentEnd = this.#ttsr.abortPending;
			await this.#goalRuntime.onAgentEnd({ currentUsage: () => this.#goalUsage() });
			const fallbackAssistant = settledMessages.findLast(
				(message): message is AssistantMessage => message.role === "assistant",
			);
			const msg = this.#lastAssistantMessage ?? fallbackAssistant;
			this.#lastAssistantMessage = undefined;
			const end: DeferredAgentEnd = {
				event,
				messages: activeMessages,
				lastAssistantMessage: msg,
				generation: eventPromptGeneration,
				promptSequence: eventPromptSequence,
			};
			const stop = (route: StopRoute, messages = activeMessages) =>
				this.#settleStoppedAgentEnd(stopState, { ...end, messages }, route);
			const settleContinuing = (options: { willContinue: true }) =>
				this.#settleContinuingAgentEnd(stopState, end, options);
			if (!msg) {
				this.#lastSuccessfulYieldToolCallId = undefined;
				logger.debug("agent_end maintenance routing", {
					reason: "no-assistant-message",
					goalModeEnabled: this.#goalModeState?.enabled === true,
					goalStatus: this.#goalModeState?.goal.status,
				});
				await stop("no-assistant-message");
				return;
			}
			// A turn that ended on its own (not the interrupt's aborted message) closes the stopped run.
			if (!isUserInterruptAbort(msg)) this.#turnSettledSinceUserInterrupt = true;
			if (msg.stopReason !== "aborted" && msg.stopReason !== "error") this.#maybeRefreshTitleAfterPrompts();

			const yieldOnThisMessage = this.#assistantEndedWithSuccessfulYield(msg);
			const successfulYieldMessage = yieldOnThisMessage
				? msg
				: this.#findSuccessfulYieldAssistantMessage(settledMessages);

			const maintenanceRoute = (route: string, extra?: Record<string, unknown>) => {
				logger.debug("agent_end maintenance routing", {
					route,
					stopReason: msg.stopReason,
					provider: msg.provider,
					model: msg.model,
					contentBlocks: msg.content.length,
					hasToolCalls: msg.content.some(content => content.type === "toolCall"),
					hasText: msg.content.some(content => content.type === "text"),
					goalModeEnabled: this.#goalModeState?.enabled === true,
					goalStatus: this.#goalModeState?.goal.status,
					successfulYield: successfulYieldMessage !== undefined,
					...extra,
				});
			};
			maintenanceRoute("entered");

			// Surface provider stream failures in the main log. The routing trace
			// above is debug-only and drops the error fields, so a session dying
			// repeatedly on provider errors otherwise leaves no actionable trace
			// outside the session transcript (issue #6177).
			logProviderTurnError(msg);

			// Invalidate GitHub Copilot credentials on a hard auth failure (401, or an
			// expired/revoked token) so stale tokens aren't reused on the next request.
			// Account usage caps and concurrency caps leave the credential valid: the
			// former rotates until its reset window, while the latter is retried after
			// a short backoff without touching the credential pool. Model-policy 403s
			// (plan, model policy, org restriction) also preserve the credential: the
			// token is valid, and wiping it hides the provider from `/model` (#11275).
			// A lookup that produced no key sent nothing to reject: the turn retries
			// it, and wiping the stored credential would make that retry fail.
			if (msg.stopReason === "error" && msg.provider === "github-copilot") {
				const errorId = AIError.classifyMessage(msg);
				const isConcurrencyCap =
					AIError.parseRateLimitReason(msg.errorMessage ?? "", msg.errorRetryAfterMs) === "CONCURRENT_LIMIT";
				if (
					AIError.is(errorId, AIError.Flag.AuthFailed) &&
					msg.credentialUnavailable !== true &&
					!AIError.is(errorId, AIError.Flag.UsageLimit) &&
					!isConcurrencyCap &&
					!AIError.isGitHubCopilotPolicyDenial(msg.provider, msg.errorStatus, msg.errorMessage)
				) {
					try {
						await this.#modelRegistry.authStorage.credentials.remove("github-copilot");
					} catch (error) {
						// An auth broker older than this client cannot record the removal on a login a
						// failure disabled: say so, and let the rest of the turn's maintenance run. The
						// error's own text asks the user to remove the login again, but the user removed nothing.
						if (!(error instanceof AuthBrokerRemovalNotRecordedError)) throw error;
						this.emitNotice(
							"warning",
							"The auth broker must be upgraded before it can record that the rejected GitHub Copilot login was removed.",
							CREDENTIAL_DISABLED_NOTICE_SOURCE,
						);
					}
				}
			}

			const skipPostTurnMaintenance = this.#maintenance.skipPostTurnMaintenanceAssistantTimestamp === msg.timestamp;
			const handoffSpeculation = this.#postTurnHandoffSpeculation;
			if (skipPostTurnMaintenance || handoffSpeculation?.timestamp === msg.timestamp) {
				this.#lastSuccessfulYieldToolCallId = undefined;
			}
			if (runContinueSource && !this.#abortInProgress && !this.#isDisposed && eventPromptGeneration === this.#promptGeneration) {
				maintenanceRoute("continue-in-new-run", { source: runContinueSource });
				this.#scheduleAgentContinue({ source: runContinueSource, generation: eventPromptGeneration });
				await settleContinuing({ willContinue: true });
				return;
			}
			if (skipPostTurnMaintenance) {
				this.#maintenance.skipPostTurnMaintenanceAssistantTimestamp = undefined;
				maintenanceRoute("skip-post-turn-maintenance");
				await stop("skip-post-turn-maintenance");
				return;
			}
			if (handoffSpeculation?.timestamp === msg.timestamp) {
				this.#postTurnHandoffSpeculation = undefined;
				const model = this.model;
				const requiresSpeculativeRecovery =
					model !== undefined &&
					msg.provider === model.provider &&
					msg.model === model.id &&
					(msg.stopReason === "length" ||
						(msg.stopReason === "error" && AIError.isContextOverflow(msg, model.contextWindow ?? 0)));
				if (requiresSpeculativeRecovery) {
					const messagesBeforeWait = [...activeMessages];
					maintenanceRoute("await-speculative-compaction");
					await handoffSpeculation.completion;
					if (
						this.#isDisposed ||
						this.#abortInProgress ||
						this.#promptGeneration !== eventPromptGeneration ||
						this.#promptSequence !== eventPromptSequence
					) {
						maintenanceRoute("skip-superseded-speculative-maintenance");
						await stop("skip-superseded-speculative-maintenance", messagesBeforeWait);
						return;
					}
					maintenanceRoute("resume-post-turn-maintenance");
				} else {
					maintenanceRoute("speculative-handoff-running");
					if (
						msg.stopReason === "stop" &&
						!successfulYieldMessage &&
						!this.#yieldTerminationPending &&
						!msg.content.some(block => block.type === "toolCall")
					) {
						// Keep the stop final during a speculative handoff. The hook can
						// still request a continuation, unlike during a blocking handoff.
						maintenanceRoute("skip-post-turn-maintenance");
						await stop("normal");
						return;
					}
				}
			}

			const activeGoal = this.#goalModeState?.enabled === true && this.#goalModeState.goal.status === "active";
			// A successful `yield` in this run is terminal for execution purposes.
			// Suppress empty-stop retry, unexpected-stop retry, queued-message drain,
			// and compaction-driven continuations for the rest of this prompt cycle:
			// the executor consumed the yield as the terminal result, so a trailing
			// empty/aborted assistant stop must NOT revive the agent loop. The
			// `#yieldTerminationPending` sticky flag clears on the next `prompt()`.
			if (successfulYieldMessage || this.#yieldTerminationPending) {
				this.#lastSuccessfulYieldToolCallId = undefined;
				if (successfulYieldMessage && activeGoal) {
					maintenanceRoute(
						yieldOnThisMessage
							? "successful-yield-active-goal-checkCompaction"
							: "post-yield-trailing-stop-active-goal-checkCompaction",
					);
					const compactionTask = this.#maintenance.checkCompaction(successfulYieldMessage);
					this.#trackPostPromptTask(compactionTask);
					await compactionTask;
				} else if (successfulYieldMessage) {
					maintenanceRoute("successful-yield-no-active-goal");
				} else {
					maintenanceRoute("post-yield-trailing-stop-suppressed");
				}
				await stop("successful-yield");
				return;
			}
			this.#lastSuccessfulYieldToolCallId = undefined;

			// Empty-stop cleanup MUST run before any compaction continuation: an
			// empty toolUse stop must be stripped from active context + session
			// history before we schedule another turn, otherwise the next
			// Anthropic turn carries a tool_use block with no matching
			// tool_result and corrupts message history. The handler also
			// schedules its own retry, so a real empty stop never needs the
			// active-goal threshold pre-empt below.
			const emptyOutputRecovery = await this.#recovery.handleEmptyAssistantStop(msg);
			if (emptyOutputRecovery === "continue") {
				maintenanceRoute("empty-stop-handled");
				await settleContinuing({ willContinue: true });
				return;
			}
			if (emptyOutputRecovery === "terminal") {
				// The cap already closed retry state and made provider-empty errors
				// non-retryable. Continue through terminal maintenance so session_stop
				// hooks and queued follow-up handling retain their normal contract.
				maintenanceRoute("empty-stop-retry-cap");
			}

			// Record quota exhaustion before deciding whether this failed turn may be
			// replayed. Visible/side-effecting output then remains terminal while its
			// credential is still blocked or rotated exactly once.
			await this.#recovery.recordUsageLimitOutcome(msg);
			// A cyber-policy refusal cools every OpenAI route for the session tree, before any recovery
			// below can pick one; the turn then goes on in a new run, whose route hook serves it on the
			// next model of the requested model's chain that is not cooling. Only a failed reply is asked:
			// another ending (an Esc's abort) settles at once, before the prompt that awaits it unwinds.
			this.#recovery.recordCyberPolicyRefusal(msg);
			if (msg.stopReason === "error" && (await this.#recovery.continueOnNextRoute(msg))) {
				maintenanceRoute("cyber-policy-next-route");
				await settleContinuing({ willContinue: true });
				return;
			}

			let compactionResult = COMPACTION_CHECK_NONE;
			let checkedCompaction = false;
			if (activeGoal) {
				// Payload rejections get a pre-compaction chain consult; checkCompaction()'s overflow path commits a remedy before returning (#9235).
				if (AIError.isPayloadRejection(msg) && this.#recovery.isHardErrorFallbackEligible(msg)) {
					const didRetry = await this.#recovery.handleRetryableError(msg, { hardErrorFallback: true });
					if (didRetry) {
						await settleContinuing({ willContinue: true });
						return;
					}
				}
				maintenanceRoute("active-goal-pre-empt-checkCompaction");
				const compactionTask = this.#maintenance.checkCompaction(msg);
				this.#trackPostPromptTask(compactionTask);
				compactionResult = await compactionTask;
				checkedCompaction = true;
				if (compactionResult.continuationScheduled || compactionResult.automaticContinuationBlocked) {
					// Early return skips the error tail; persist the terminal 413 so the JSONL records why the goal stopped (#9235).
					if (
						compactionResult.automaticContinuationBlocked &&
						(AIError.isPayloadRejection(msg) || !AIError.isContextOverflow(msg, this.model?.contextWindow ?? 0))
					) {
						await this.#recovery.persistTerminalEmptyErrorTurn(msg);
					}
					// Like the error tail it skips: a dead end that took the stored turn out of the live context
					// records the drop, so a rebuild drops the turn too.
					await this.#recovery.recordDroppedTurn(msg);
					maintenanceRoute("active-goal-pre-empt-compaction-handled", {
						continuationScheduled: compactionResult.continuationScheduled,
						automaticContinuationBlocked: compactionResult.automaticContinuationBlocked === true,
					});
					this.#recovery.resolveRetry();
					if (compactionResult.continuationScheduled) await settleContinuing({ willContinue: true });
					else await stop("active-goal-compaction-blocked");
					return;
				}
			}

			if (await this.#recovery.handleUnexpectedAssistantStop(msg)) {
				maintenanceRoute("unexpected-stop-handled");
				await settleContinuing({ willContinue: true });
				return;
			}

			const resolvedInterruptedToolTurn = this.#recovery.classifyResolvedInterruptedToolTurn(msg);
			if (this.#recovery.isRetryableReasonlessAbort(msg) || resolvedInterruptedToolTurn === "reasonless-abort") {
				const didRetry = await this.#recovery.handleRetryableError(
					msg,
					resolvedInterruptedToolTurn === "reasonless-abort"
						? { allowModelFallback: false, preserveFailedTurn: true }
						: { allowModelFallback: false },
				);
				if (didRetry) {
					await settleContinuing({ willContinue: true });
					return;
				}
			}

			// A deliberate abort should settle the current turn, not trigger queued
			// continuations — except TTSR self-repair, which already scheduled a
			// hidden retry while #ttsrAbortPending is still true.
			if (msg.stopReason === "aborted") {
				// A TTSR self-repair retry goes on; any other abort ends the retry saga it cut short.
				if (ttsrAbortPendingAtAgentEnd) this.#recovery.resolveRetry();
				else await this.#recovery.resolveAbortedRetry(msg);
				this.#resetSessionStopContinuationState();
				if (ttsrAbortPendingAtAgentEnd) await settleContinuing({ willContinue: true });
				else await stop("aborted");
				return;
			}
			const requestBodyTimeoutRecovery = await this.#recovery.handleResponsesRequestBodyReadTimeout(msg);
			if (requestBodyTimeoutRecovery === "handled-retry") {
				maintenanceRoute("responses-request-body-timeout-retry");
				await settleContinuing({ willContinue: true });
				return;
			}
			const requestBodyTimeoutTerminal = requestBodyTimeoutRecovery === "handled-terminal";
			// Fireworks Fast variants degrade to their base model on a failed turn —
			// including hard router errors the generic retry classifier rejects — so
			// run this gate before the standard retryability check.
			if (!requestBodyTimeoutTerminal && this.#recovery.isFireworksFastFallbackEligible(msg)) {
				const didRetry = await this.#recovery.handleRetryableError(msg, { fireworksFastFallback: true });
				if (didRetry) {
					await settleContinuing({ willContinue: true });
					return;
				}
			}
			const resumeResolvedStreamStall = resolvedInterruptedToolTurn === "stream-stall";
			if (!requestBodyTimeoutTerminal && (resumeResolvedStreamStall || this.#recovery.isRetryableError(msg))) {
				const didRetry = await this.#recovery.handleRetryableError(
					msg,
					resumeResolvedStreamStall ? { preserveFailedTurn: true } : undefined,
				);
				if (didRetry) {
					await settleContinuing({ willContinue: true });
					return;
				}
			} else if (!requestBodyTimeoutTerminal && this.#recovery.handleMalformedFunctionCallStop(msg)) {
				// A malformed call with committed text cannot be replayed, but it
				// never executed anything either: keep the turn and continue with a
				// corrective reminder rather than stopping on a pinned error.
				maintenanceRoute("malformed-function-call-handled");
				await settleContinuing({ willContinue: true });
				return;
			} else if (!requestBodyTimeoutTerminal && this.#recovery.isCommittedTextRateLimit(msg)) {
				// A rate limit after text rendered: the turn cannot be sent again, so wait
				// it out on this model and continue the answer from where it stopped.
				const didRetry = await this.#recovery.handleRetryableError(msg, { continueCommittedText: true });
				if (didRetry) {
					await settleContinuing({ willContinue: true });
					return;
				}
			} else if (!requestBodyTimeoutTerminal && this.#recovery.handleCommittedTextStreamStall(msg)) {
				// The stream died after text rendered: replay would duplicate it and
				// a trailing assistant prefill is rejected, so keep the partial turn
				// and continue from where it stopped.
				maintenanceRoute("committed-text-stream-stall-continued");
				await settleContinuing({ willContinue: true });
				return;
			} else if (!requestBodyTimeoutTerminal && this.#recovery.isHardErrorFallbackEligible(msg)) {
				// A non-retryable hard error on a model covered by a configured
				// fallback chain: retrying the SAME model is pointless, but a
				// DIFFERENT model is a fresh chance — consult the chain before
				// surfacing the failure. #handleRetryableError bails out (no
				// backoff-retry of the failing model) when no switch happens.
				const didRetry = await this.#recovery.handleRetryableError(msg, { hardErrorFallback: true });
				if (didRetry) {
					await settleContinuing({ willContinue: true });
					return;
				}
			}
			// Classifier refusals are persisted-skipped above; also prune the trailing
			// stub from active context so the next turn's prompt does not replay it.
			// Keep a reference for post-settle readers (print mode, task executor via
			// getLastAssistantMessage) — pruning made the terminal error invisible to
			// anything inspecting agent state after prompt() resolved.
			// Fall through to the standard error tail so `session_stop` hooks (block,
			// continue, telemetry) still fire — matching the pre-fix flow for
			// `stopReason === "error"`.
			if (this.#recovery.isClassifierRefusal(msg)) {
				this.#prunedTerminalFailure = msg;
				this.#recovery.removeAssistantMessageFromActiveContext(msg);
			} else if (!AIError.isContextOverflow(msg, this.model?.contextWindow ?? 0)) {
				// No retry, fallback, or compaction continuation fired: this errored
				// turn ends the run. #persistSessionMessageIfMissing dropped it as an
				// empty error turn, so record it here — otherwise the JSONL stops at
				// the last tool result and the provider's errorMessage is lost (#6249).
				// Idempotent and a no-op for non-empty turns. Content-less overflow
				// rejections stay live-UI only per the auto-compaction progress guard:
				// persisting one would replay an empty assistant turn on reload.
				await this.#recovery.persistTerminalEmptyErrorTurn(msg);
			}
			this.#recovery.resolveRetry();

			if (!checkedCompaction) {
				maintenanceRoute("bottom-checkCompaction");
				const compactionTask = this.#maintenance.checkCompaction(msg);
				this.#trackPostPromptTask(compactionTask);
				compactionResult = await compactionTask;
			}
			if (compactionResult.automaticContinuationBlocked && AIError.isPayloadRejection(msg)) {
				await this.#recovery.persistTerminalEmptyErrorTurn(msg);
			}
			// A dead end or a terminal timeout that took the stored turn out of the live context leaves no retry to
			// record it: record the drop, so a rebuild drops the turn too.
			await this.#recovery.recordDroppedTurn(msg);
			await this.#recovery.onErrorSettledWithoutRetry(msg, compactionResult);
			if (compactionResult.continuationScheduled) {
				await settleContinuing({ willContinue: true });
				return;
			}
			// Stop-time todo reconciliation only fires at a text-only final stop. A run
			// that ends still mid-tool-use (deadline hit, context full, etc.) skips the
			// reminder so we don't pile a follow-up onto an already in-flight turn.
			// Mid-run sync is handled separately via #takeMidRunTodoNudge so a long
			// tool-use loop still gets prodded to keep the live HUD honest (issue #3651).
			const hasToolCalls = msg.content.some(content => content.type === "toolCall");
			if (hasToolCalls) {
				await stop("trailing-tool-call");
				return;
			}
			// Do not restart the run after a compaction dead end.
			if (compactionResult.automaticContinuationBlocked) {
				await stop("compaction-blocked");
				return;
			}
			// A capped empty stop still has stopReason "stop"; built-in reminders
			// must not restart it after recovery has declared the turn terminal.
			if (msg.stopReason !== "error" && emptyOutputRecovery !== "terminal") {
				if (this.#enforceRewindBeforeYield()) {
					await settleContinuing({ willContinue: true });
					return;
				}
				const planModeContinuationScheduled = await this.#enforcePlanModeDecisionAtSettle();
				if (planModeContinuationScheduled) {
					await settleContinuing({ willContinue: true });
					return;
				}
				const todoContinuationScheduled =
					this.#stopTimeTodoRemindersEnabled && (await this.#todo.checkCompletion(msg));
				if (todoContinuationScheduled) {
					await settleContinuing({ willContinue: true });
					return;
				}
			}
			await stop("normal");
		}
	};

	#ensurePostPromptTasksPromise(): void {
		if (this.#postPromptTasksPromise) return;
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#postPromptTasksPromise = promise;
		this.#postPromptTasksResolve = resolve;
	}

	#resolvePostPromptTasks(): void {
		if (!this.#postPromptTasksResolve) return;
		this.#postPromptTasksResolve();
		this.#postPromptTasksResolve = undefined;
		this.#postPromptTasksPromise = undefined;
	}

	#trackPostPromptTask(task: Promise<unknown>): void {
		this.#postPromptTasks.add(task);
		this.#ensurePostPromptTasksPromise();
		void task
			.catch(() => {})
			.finally(() => {
				this.#postPromptTasks.delete(task);
				if (this.#postPromptTasks.size !== 0) return;
				this.#maybeFinishDeferredAgentEnd();
				// Finishing a deferred end may have registered another task.
				if (this.#postPromptTasks.size === 0) this.#resolvePostPromptTasks();
			});
	}

	#schedulePostPromptTask(
		task: (signal: AbortSignal) => Promise<void>,
		options?: { delayMs?: number; generation?: number; onSkip?: (reason: PostPromptSkipReason) => void },
	): void {
		const delayMs = options?.delayMs ?? 0;
		const signal = this.#postPromptTasksAbortController.signal;
		const scheduled = (async () => {
			if (delayMs > 0) {
				try {
					await scheduler.wait(delayMs, { signal });
				} catch {
					if (signal.aborted) options?.onSkip?.("aborted");
					return;
				}
			}
			if (signal.aborted) {
				options?.onSkip?.("aborted");
				return;
			}
			if (options?.generation !== undefined && this.#promptGeneration !== options.generation) {
				options.onSkip?.("stale-generation");
				return;
			}
			await task(signal);
		})();
		this.#trackPostPromptTask(scheduled);
	}

	#skipAgentContinue(reason: AgentContinueSkipReason, request: ScheduledAgentContinueRequest): void {
		logger.debug("agent.continue skipped after scheduling", {
			reason,
			source: request.options.source,
			schedulerToken: request.schedulerToken,
		});
		// A guard can reject a continuation before maintenance publishes its settle.
		if (
			reason === "should-continue-false" ||
			(reason === "session-unavailable" && this.#maintenance.isRewritingHistory)
		) {
			this.#recordDroppedContinuation(request);
		}
		request.options.onSkip?.(reason);
	}

	#handleAgentContinueOutcome(outcome: AgentContinueOutcome, request: ScheduledAgentContinueRequest): void {
		if (outcome.status === "skipped") {
			this.#skipAgentContinue(outcome.reason, request);
		} else if (outcome.status === "no-queued-input") {
			this.#skipAgentContinue("should-continue-false", request);
		} else if (outcome.status === "failed") {
			this.#recordDroppedContinuation(request);
			request.options.onError?.(outcome.error);
		}
	}

	#recordDroppedContinuation(request: ScheduledAgentContinueRequest): void {
		if (
			request.generation !== this.#promptGeneration ||
			this.#abortInProgress ||
			this.#isDisposed ||
			request.stopState !== this.#agentRunStopState
		) {
			return;
		}
		const continuation = this.#maintenance.isRewritingHistory ? "refused" : "allowed";
		if (request.stopState.droppedContinuation !== "refused") {
			request.stopState.droppedContinuation = continuation;
		}
	}

	/**
	 * Runs `agent.continue()` under the single continuation preparation rule: if the run reaches its first model call
	 * with no governing preparation (neither an open turn's nor a delivered batch's), the before-model-call hook applies
	 * a wake preparation; if the attempt ends without starting a run (`agent_start`), any preparation it committed is
	 * cleared so a later agent-only batch never reuses it.
	 */
	async #continueAgent(signal?: AbortSignal, options?: AgentContinueOptions): Promise<void> {
		if (this.agent.state.isStreaming) {
			throw new AgentBusyError();
		}
		// With usage admission disabled, no preflight refreshes the between-run route before a queued batch
		// prepares its prompt. Apply the previous run's requested-model write before that preparation.
		if (!cfgRetryUsageAwareFallback.get(this.settings) && this.#requestedRoutePending) {
			await this.#serveRequestedModel();
		}
		const epochBefore = this.#runEpoch;
		const preparedBefore = this.#preparedRun;
		this.#continueNeedsWakePreparation = true;
		try {
			await this.agent.continue(signal, options);
		} finally {
			this.#continueNeedsWakePreparation = false;
			if (this.#pendingWithdrawnBatchRestore) {
				const pending = this.#pendingWithdrawnBatchRestore;
				this.#pendingWithdrawnBatchRestore = undefined;
				await pending();
			}
			// An attempt that ended without emitting `agent_start` (e.g. a queued batch whose preparation committed right
			// before cancellation) leaves no run for its preparation to govern; drop it unless another run started.
			if (this.#runEpoch === epochBefore && this.#preparedRun !== preparedBefore) {
				this.#preparedRun = undefined;
				this.#tools.clearTurnSystemPromptOverride();
			}
		}
	}

	/**
	 * Whether nothing registered or set for a run that `agent.continue()` starts can switch its model in the
	 * preparation of its first request, so its usage check can run before dispatch, and before the dequeue of the batch
	 * that request takes. That request takes the next steering batch, and the next follow-up batch only where
	 * `Agent.continue()` starts on queued input: a context that is empty or ends on an assistant message with no
	 * unanswered tool calls, with no steering queued. Only these switch the model there: a withdrawn batch's model undo;
	 * a `before_agent_start` handler that may switch the model (registered without an internal keeps-model mark, or
	 * loaded by a pending deferred load) in a wake's or a taken batch's preparation; and the prewalk in a taken
	 * follow-up task's (the return from an auto handoff).
	 * Later requests are checked at step 4 of {@link #admitModelCall}.
	 */
	#continuationKeepsModel(): boolean {
		if (this.#pendingWithdrawnBatchRestore) return false;
		const messages = this.agent.state.messages;
		const tail = messages.at(-1);
		const startsOnQueued = !tail || (tail.role === "assistant" && !unpairedToolCallTail(messages));
		// Such an attempt with nothing queued starts no run, so no preparation can switch the model.
		if (startsOnQueued && !this.agent.hasQueuedMessages()) return true;
		const steering = this.agent.peekNextQueuedBatch("steering");
		const followUps = startsOnQueued && steering.length === 0 ? this.agent.peekNextQueuedBatch("followUp") : [];
		if (
			followUps.some(message => isUserAuthoredQueuedMessage(message) && this.#isAutoPrewalkTask(message)) &&
			this.#prewalk.mayMoveModelForTask()
		) {
			return false;
		}
		if (
			!this.hasPendingDeferredExtensions &&
			!this.#extensionRunner?.hasHandlersThatMaySwitchModel("before_agent_start")
		) {
			return true;
		}
		// A handler runs in every preparation, so only a run with none keeps its model: the open turn's preparation
		// governs it, and each message its first request takes is the agent's and keeps that preparation.
		const taken = [...steering, ...followUps];
		if (!this.#tools.turnPromptPrepared || taken.some(isUserAuthoredQueuedMessage)) return false;
		if (taken.length === 0) return true;
		const prepared = this.#preparedRun;
		return !prepared || !prepared.systemPrompt || prepared.systemPrompt === this.agent.state.systemPrompt;
	}

	/**
	 * Single request admission point executed right before each model call:
	 * 1. Settle what governs the run (an open turn's preparation, a confirmed delivered batch, or else the wake).
	 * 2. Run wake preparation when no governing preparation is active for a continued run.
	 * 3. Reconcile `context.messages` if preparation switched models across a native-compaction boundary, keeping
	 *    every staged message not yet persisted to the session store.
	 * 4. Run usage admission on the model the request actually goes to (and reconcile again if fallback switches).
	 */
	async #admitModelCall(signal: AbortSignal | undefined, context: AgentContext): Promise<void> {
		if (this.#pendingWithdrawnBatchRestore) {
			const pending = this.#pendingWithdrawnBatchRestore;
			this.#pendingWithdrawnBatchRestore = undefined;
			await pending();
		}
		if (this.#isDisposed) {
			this.agent.abort("Session disposed");
			signal?.throwIfAborted();
			throw new DOMException("Session disposed before model call", "AbortError");
		}
		if (this.#activeLoopHistoryModel === undefined) {
			this.#activeLoopHistoryModel = this.model;
			this.#activeLoopBaseMessages = new Set(this.agent.state.messages);
		}
		const needsWake = this.#continueNeedsWakePreparation;
		this.#continueNeedsWakePreparation = false;
		try {
			// Steps 1 & 2: run wake preparation if this continued run has no confirmed governing preparation
			// (neither an open turn's preparation nor a confirmed delivered batch's).
			if (needsWake && !this.#tools.turnPromptPrepared) {
				const tail = context.messages.at(-1);
				if (tail) {
					const rollback: PreparationRollback = {
						model: this.#requestedModel ?? this.model,
						thinking: this.#models.snapshotThinkingState(),
						retryFallback: this.#recovery.snapshotRetryFallbackState(),
						writes: { start: { ...this.#stateWrites }, own: {} },
					};
					try {
						for (let attempt = 0; attempt < AGENT_START_POLICY_MAX_ATTEMPTS; attempt++) {
							if (this.#isDisposed) {
								this.#preparedRun = undefined;
								this.#tools.clearTurnSystemPromptOverride();
								this.agent.abort("Session disposed");
								signal?.throwIfAborted();
								throw new DOMException("Session disposed during wake preparation", "AbortError");
							}
							if (this.#tools.turnPromptPrepared || signal?.aborted) break;
							const preparation = await preparationWriteScope.run(rollback.writes, () =>
								this.#prepareAgentStart(tail, "", undefined, this.#promptGeneration, signal, "direct", "wake"),
							);
							if (this.#isDisposed) {
								this.#preparedRun = undefined;
								this.#tools.clearTurnSystemPromptOverride();
								this.agent.abort("Session disposed");
								signal?.throwIfAborted();
								throw new DOMException("Session disposed during wake preparation", "AbortError");
							}
							if (this.#tools.turnPromptPrepared) break;
							if (preparationWriteScope.run(rollback.writes, () => preparation.commit()) !== undefined) break;
							if (signal?.aborted) {
								signal.throwIfAborted();
								return;
							}
							if (attempt === AGENT_START_POLICY_MAX_ATTEMPTS - 1) {
								throw new AgentStartPolicyChangedError();
							}
						}
					} catch (error) {
						// A wake that throws or aborts leaves nothing it set itself behind: a handler's model switch,
						// thinking level and retry-fallback change are rolled back, as for a queued batch.
						if (!this.#isDisposed) await this.#rollBackPreparation(rollback);
						throw error;
					}
				}
			}
		} finally {
			// Step 3: reconcile history after any preparation model switch (wake or queued batch), preserving staged input.
			this.#reconcileLiveHistoryForModelSwitch(context);
		}
		if (this.#isDisposed) {
			this.agent.abort("Session disposed");
			signal?.throwIfAborted();
			throw new DOMException("Session disposed before model call", "AbortError");
		}
		// Step 4: run usage admission on the model the request will actually go to, and refuse here.
		if (!cfgRetryUsageAwareFallback.get(this.settings)) return;
		if (this.#usagePreflightReadyForNextModelCall) {
			const checkedModel = this.#usagePreflightReadyModel;
			this.#usagePreflightReadyForNextModelCall = false;
			this.#usagePreflightReadyModel = undefined;
			if (checkedModel === this.model) return;
		}
		const generation = this.#promptGeneration;
		let allowed: boolean;
		try {
			allowed = await this.#runUsageAwarePreflight(signal);
		} catch (error) {
			// A refusal holds the queue, as the check before dispatch does: the idle drain starts none of it.
			if (!signal?.aborted && this.#promptGeneration === generation) {
				this.#queuedMessageDrainBlocked = this.agent.hasQueuedMessages();
			}
			throw error;
		}
		if (!allowed) {
			signal?.throwIfAborted();
			throw new DOMException("Usage preflight cancelled", "AbortError");
		}
		if (this.#isDisposed) {
			this.#preparedRun = undefined;
			this.#tools.clearTurnSystemPromptOverride();
			this.agent.abort("Session disposed");
			signal?.throwIfAborted();
			throw new DOMException("Session disposed during usage preflight", "AbortError");
		}
		this.#reconcileLiveHistoryForModelSwitch(context);
	}

	/**
	 * Reconciles the running loop's `context.messages` after a model switch across a native-compaction boundary,
	 * keeping every message staged for the outgoing request that is not yet persisted in the session store.
	 */
	#reconcileLiveHistoryForModelSwitch(context: AgentContext): void {
		const currentModel = this.model;
		if (
			currentModel !== this.#activeLoopHistoryModel &&
			this.#providerBoundary.readsOtherCompaction(this.#activeLoopHistoryModel, currentModel)
		) {
			const staged = context.messages.filter(message => !this.#activeLoopBaseMessages.has(message));
			replaceLiveMessages(context.messages, [...this.agent.state.messages, ...staged]);
			this.#activeLoopBaseMessages = new Set(this.agent.state.messages);
		}
		this.#activeLoopHistoryModel = currentModel;
	}

	async #runAgentContinue(
		signal: AbortSignal,
		request: ScheduledAgentContinueRequest,
		coalescedSources: ActiveAgentContinue["coalescedSources"],
		onStart?: () => void,
	): Promise<AgentContinueOutcome> {
		const hasQueuedInput = request.options.hasQueuedInput;
		const hasIndependentWork = () => {
			for (const eligible of coalescedSources.values()) {
				if (!eligible) return true;
			}
			return false;
		};
		const hasContinueInput = () => {
			for (const eligible of coalescedSources.values()) {
				if (!eligible || eligible()) return true;
			}
			return false;
		};
		try {
			// No restore here: the continued run's route hook chooses its route, the requested model's
			// first once its cooldown ended, and fits the context to it before the run's first request.
			const isAutomaticRetry = request.options.source === "automatic-retry";
			if (signal.aborted || this.#isDisposed || this.#abortInProgress) {
				return { status: "skipped", reason: "post-restore-unavailable" };
			}
			// Apply a previous run's requested-model choice before probing usage. The probe itself never selects a route.
			if (this.#requestedRoutePending && !this.agent.state.isStreaming) await this.#serveRequestedModel();
			// Where nothing can switch the model of the run's first request, the check before dispatch refuses as it
			// does without the run-start rule, so a refusal leaves no turn. Where the run's preparation can switch it, a
			// queued drain's check still holds before the dequeue (a removal during the hold ends the drain with no run),
			// but its answer neither refuses nor admits: step 4 of `#admitModelCall` checks the first request's route
			// after that preparation, afresh.
			if (cfgRetryUsageAwareFallback.get(this.settings)) {
				const keepsModel = this.#continuationKeepsModel();
				if (keepsModel || hasQueuedInput) {
					const preflight = await this.#runQueuedUsageAwarePreflight(
						signal,
						hasQueuedInput ? hasContinueInput : undefined,
						!keepsModel,
					);
					if (preflight === "no-queued-input") return { status: preflight };
					if (!preflight) return { status: "skipped", reason: "session-unavailable" };
				}
			}
			if (signal.aborted || this.#isDisposed || this.#abortInProgress) {
				return { status: "skipped", reason: "session-unavailable" };
			}
			for (;;) {
				try {
					if (!hasContinueInput()) return { status: "no-queued-input" };
					const taggedFollowUpWake =
						request.options.source === "queued-message-drain" &&
						!hasIndependentWork() &&
						this.#advisors.autoResumeSuppressed &&
						!this.#hasDrainableSteer();
					if (!taggedFollowUpWake && !this.agent.state.isStreaming) onStart?.();
					// An Esc can abort an automatic retry after it passed scheduling checks but before
					// `continue()` claims the agent. Recheck that retry's controller at this final boundary.
					// Only the retry: other sources' predicates read state this run's own in-flight count
					// changes (a queued-message drain reads `isStreaming`), so rechecking them here skips
					// them every time, and the drain reschedules itself without end.
					if (isAutomaticRetry && request.options.shouldContinue && !request.options.shouldContinue()) {
						return { status: "skipped", reason: "should-continue-false" };
					}
					await this.#continueAgent(signal, {
						toolChoice: request.options.toolChoice,
						followUpWake: taggedFollowUpWake
							? { accept: this.#canWakeForTaggedFollowUp, onClaimed: onStart }
							: undefined,
					});
					return { status: "completed" };
				} catch (error) {
					if (!(error instanceof AgentBusyError)) throw error;

					// A local scheduling overlap is not a failed continuation. Let the
					// active run and its async agent_end routing settle, then revalidate
					// this request before claiming the agent again.
					logger.debug("agent.continue waiting for active run", {
						source: request.options.source,
						schedulerToken: request.schedulerToken,
					});
					await this.agent.waitForIdle();
					await this.#drainInFlightEventHandlers();
					if (
						signal.aborted ||
						this.#isDisposed ||
						this.#abortInProgress ||
						this.#maintenance.isRewritingHistory
					) {
						return { status: "skipped", reason: "session-unavailable" };
					}
					if (request.options.generation !== undefined && this.#promptGeneration !== request.options.generation) {
						return { status: "skipped", reason: "stale-generation" };
					}
					if (request.options.shouldContinue && !request.options.shouldContinue()) {
						return { status: "skipped", reason: "should-continue-false" };
					}
				}
			}
		} catch (error) {
			logger.warn("agent.continue failed after scheduling", {
				source: request.options.source,
				schedulerToken: request.schedulerToken,
				coalescedSources: [...coalescedSources.keys()].filter(source => source !== request.options.source),
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			return { status: "failed", error };
		}
	}

	/**
	 * Ends the run in flight at the boundary of its current turn and goes on in a new run, whose route hook serves
	 * the requested model: how a choice the run itself makes (a hand-off, a context promotion) takes effect without
	 * changing the run's route. `source` names the continuation. With no run in flight it does nothing.
	 */
	#continueInNewRun(source: string): void {
		if (this.agent.endRunAfterTurn()) this.#runContinueSource = source;
	}

	#scheduleAgentContinue(options: ScheduledAgentContinueOptions): void {
		const request: ScheduledAgentContinueRequest = {
			schedulerToken: ++this.#agentContinueSchedulerToken,
			options,
			stopState: this.#agentRunStopState,
			generation: options.generation ?? this.#promptGeneration,
		};
		logger.debug("agent.continue scheduled", {
			source: options.source,
			schedulerToken: request.schedulerToken,
		});
		this.#schedulePostPromptTask(
			async signal => {
				const canStart = options.shouldContinue ?? options.hasQueuedInput;
				// Defense in depth: if compaction/handoff slipped onto the post-prompt queue
				// alongside us (e.g. via a scheduler we don't own), refuse to start a fresh
				// streaming turn — agent.continue() here would race the handoff's session
				// reset. The first-class fix is in #checkCompaction/the agent_end handler,
				// but this guard catches anything that bypasses that path.
				if (signal.aborted || this.#isDisposed || this.#abortInProgress || this.#maintenance.isRewritingHistory) {
					this.#skipAgentContinue("session-unavailable", request);
					return;
				}
				if (canStart && !canStart()) {
					this.#skipAgentContinue("should-continue-false", request);
					return;
				}

				for (;;) {
					const active = this.#activeAgentContinue;
					if (!active) break;
					if (!active.turnEnded) {
						active.coalescedSources.set(options.source, options.hasQueuedInput);
						logger.debug("agent.continue coalesced after scheduling", {
							source: options.source,
							schedulerToken: request.schedulerToken,
							activeSource: active.source,
							activeSchedulerToken: active.schedulerToken,
						});
						const outcome = await active.promise;
						if (options.hasQueuedInput || outcome.status !== "no-queued-input") {
							this.#handleAgentContinueOutcome(outcome, request);
							return;
						}
						// This independent request joined after the queue disappeared.
					} else {
						// A request made by the active turn's agent_end is its next step, not a duplicate.
						await active.promise;
					}

					// Revalidate before letting this request start its own continuation.
					if (
						signal.aborted ||
						this.#isDisposed ||
						this.#abortInProgress ||
						this.#maintenance.isRewritingHistory
					) {
						this.#skipAgentContinue("session-unavailable", request);
						return;
					}
					if (options.generation !== undefined && this.#promptGeneration !== options.generation) {
						this.#skipAgentContinue("stale-generation", request);
						return;
					}
					if (canStart && !canStart()) {
						this.#skipAgentContinue("should-continue-false", request);
						return;
					}
				}

				const inFlightEpoch = this.#beginInFlight();
				const coalescedSources = new Map([[options.source, options.hasQueuedInput]]);
				let observation: TurnObservation | undefined;
				const onStart = this.#ircWakeTurnObserver
					? () => {
							observation = this.#startTurnObservation(options.turnRecords ?? []);
						}
					: undefined;
				const promise = this.#runAgentContinue(signal, request, coalescedSources, onStart);
				const attempt: ActiveAgentContinue = {
					schedulerToken: request.schedulerToken,
					turnEnded: false,
					source: options.source,
					coalescedSources,
					promise,
				};
				this.#activeAgentContinue = attempt;
				let outcome: AgentContinueOutcome | undefined;
				try {
					outcome = await promise;
					this.#handleAgentContinueOutcome(outcome, request);
				} finally {
					// Clear the active attempt BEFORE #endInFlight(): the settle drain it
					// triggers (#drainStrandedQueuedMessages -> queued-message-drain) runs
					// synchronously and must start a fresh continue for messages queued
					// after this attempt's final poll, not coalesce onto the finished one.
					if (this.#activeAgentContinue === attempt) {
						this.#activeAgentContinue = undefined;
					}
					this.#usagePreflightReadyForNextModelCall = false;
					this.#endInFlight(inFlightEpoch);
					void this.#finishTurnObservation(observation, outcome?.status === "failed" ? outcome.error : undefined);
				}
			},
			{
				delayMs: options.delayMs,
				generation: options.generation,
				onSkip: reason => this.#skipAgentContinue(reason, request),
			},
		);
	}

	#scheduleCompactionContinuation(options: {
		generation: number;
		autoContinue: boolean;
		terminalTextAnswer: boolean;
		suppressContinuation: boolean;
	}): boolean {
		if (options.suppressContinuation) return false;
		if (this.#hasDrainableQueuedMessages()) {
			this.#scheduleAgentContinue({
				source: "compaction-queued-message",
				delayMs: 100,
				generation: options.generation,
				hasQueuedInput: () => this.#hasDrainableQueuedMessages(),
			});
			return true;
		}
		if (!options.autoContinue) return false;
		const activeGoal = this.#goalModeState?.enabled === true && this.#goalModeState.goal.status === "active";
		if (options.terminalTextAnswer && !activeGoal) return false;
		return this.#scheduleAutoContinuePrompt(options.generation);
	}

	#scheduleAutoContinuePrompt(generation: number): boolean {
		const continuePrompt = async () => {
			// Compaction summarizes away the first-message eager preludes, so re-assert the
			// delegate-via-tasks / phased-todo reminders on this auto-resumed turn. This runs
			// at invocation (past the abort check below), so an aborted continuation queues
			// nothing; scoped to this request via prependMessages, never the shared queue.
			const eagerNudges = this.#todo.buildPostCompactionEagerNudges();
			await this.#promptWithMessage(
				{
					role: "developer",
					content: [{ type: "text", text: autoContinuePrompt }],
					attribution: "agent",
					timestamp: Date.now(),
					// Distinguishes this run-initiating prompt from same-turn
					// continuation reminders (todo/plan) that are also persisted as
					// developer messages; replay uses it for the prompt→yield anchor.
					synthetic: true,
				},
				autoContinuePrompt,
				{
					skipPostPromptRecoveryWait: true,
					prependMessages: eagerNudges.length > 0 ? eagerNudges : undefined,
				},
			);
		};
		this.#schedulePostPromptTask(
			async signal => {
				await Promise.resolve();
				if (signal.aborted) return;
				if (this.#hasDrainableQueuedMessages()) {
					// The rewrite has committed. Let its caller clear the rewrite marker before scheduling.
					if (this.#maintenance.isRewritingHistory) {
						await Bun.sleep(0);
						if (signal.aborted) return;
					}
					this.#scheduleAgentContinue({
						source: "auto-continue-queued-message",
						generation,
						hasQueuedInput: () => this.#hasDrainableQueuedMessages(),
					});
					return;
				}
				await continuePrompt();
			},
			{ generation },
		);
		return true;
	}

	/**
	 * Cancel scheduled continuations. `reason` is the abort reason of a continuation already
	 * running, as `agent.abort(reason)` gives its turn: its text labels the turn's end, and its
	 * kind ({@link turnAbortKind}) stops a sync subagent of that turn or cuts it off. Give the
	 * reason the turn's own abort gives, or the platform's reason marked with its kind.
	 */
	async #cancelPostPromptTasks(reason: string | DOMException): Promise<void> {
		this.#postPromptTasksAbortController.abort(reason);
		this.#postPromptTasksAbortController = new AbortController();
		this.#agentRunStopState.deferredEnd = undefined;
		this.#agentRunStopState.hiddenContinuationEnd = undefined;
		this.#agentRunStopState = {};
		this.#ttsr.resolveResume();

		const pendingTasks = Array.from(this.#postPromptTasks);
		if (pendingTasks.length === 0) {
			this.#resolvePostPromptTasks();
			return;
		}

		await Promise.allSettled(pendingTasks);
		if (this.#postPromptTasks.size === 0) {
			this.#resolvePostPromptTasks();
		}
	}
	/**
	 * Wait for retry, TTSR resume, and any background continuation to settle.
	 * Loops because a TTSR continuation can trigger a retry (or vice-versa),
	 * and fire-and-forget `agent.continue()` may still be streaming after
	 * the TTSR resume gate resolves.
	 */
	async #waitForPostPromptRecovery(generation?: number): Promise<void> {
		while (true) {
			// An abort bumps #promptGeneration. When this wait runs on behalf of a
			// specific prompt turn, stop as soon as that turn has been superseded:
			// its promise must resolve on the abort, not block on a queued
			// steer/follow-up that the post-abort drain starts as a fresh turn.
			if (generation !== undefined && this.#promptGeneration !== generation) return;
			const retryPromise = this.#recovery.retryPromise;
			if (retryPromise) {
				await retryPromise;
				continue;
			}
			const ttsrResumeGate = this.#ttsr.resumeGate;
			if (ttsrResumeGate) {
				await ttsrResumeGate;
				continue;
			}
			if (this.#postPromptTasksPromise) {
				await this.#postPromptTasksPromise;
				continue;
			}
			// Tracked post-prompt tasks cover deferred continuations scheduled from
			// event handlers. Keep the streaming fallback for direct agent activity
			// outside the scheduler.
			if (this.agent.state.isStreaming) {
				await this.agent.waitForIdle();
				continue;
			}
			break;
		}
	}

	#afterToolCall(
		ctx: AfterToolCallContext,
		signal: AbortSignal | undefined,
	): Promise<AfterToolCallResult | undefined> | AfterToolCallResult | undefined {
		if (
			this.#isTerminalYieldToolResult({
				toolName: ctx.toolCall.name,
				isError: ctx.isError,
				result: ctx.result,
			})
		) {
			this.#advisors.prepareForTerminalYieldAdvisorDrain();
			this.#markTerminalYieldToolCall(ctx.toolCall.id);
			this.#synchronouslyTerminatedYieldToolCallIds.add(ctx.toolCall.id);
			this.agent.abort(TERMINAL_TOOL_RESULT_ABORT_REASON);
		}
		let result = this.#ttsr.afterToolCall(ctx);
		if (this.#restoreSkippedResults.delete(ctx.toolCall.id)) {
			// The skip's result is read by its flag, not its text: `omp --restore` keeps a later restore from
			// running the call again only on it (isRestoreSkippedCallResult).
			const details = result?.details ?? ctx.result.details;
			result = {
				...result,
				details: {
					...(typeof details === "object" && details !== null ? details : {}),
					[RESTORE_SKIPPED_CALL_DETAIL]: true,
				},
			};
		}
		// The loop appends the tool result once this returns: hold it until the storage admits more appends. A
		// failed wait, whether its promise rejects or the storage throws before it returns one, must not throw
		// here, where the loop would replace a completed tool's result with the error.
		const admissionFailed = (error: unknown): AfterToolCallResult | undefined => {
			logger.warn("Append admission wait failed", { error: String(error) });
			return result;
		};
		let admission: Promise<void> | undefined;
		try {
			admission = this.sessionManager.waitForAppendAdmission(signal);
		} catch (error) {
			return admissionFailed(error);
		}
		if (!admission) return result;
		return admission.then(() => result, admissionFailed);
	}

	/**
	 * Sends what the prompt withholds to keep the cached prefix once it is due, so the request carries the rebuilt
	 * prompt: a kept restored transcript prompt ({@link SessionTools.replaceRestoredPromptIfDue}) and a held settings
	 * rebuild ({@link SessionTools.absorbHeldSettingsRebuild}), each at the first request after the prompt cache entry
	 * it reads has lapsed or can no longer be read (a compaction's `compaction` entry leaves it unreadable), or five
	 * minutes after the change it withholds, whichever comes first, however warm requests kept the entry meanwhile; and
	 * a base kept in place of this process's own build (a stored prompt a release kept, or a bound prompt a rebuild that
	 * changed instruction texts alone kept), at that lapse. Called before a user prompt takes its hidden notices, and
	 * before every main request; the first of the run that prompt starts carries those notices, so it calls this only
	 * when the entry lapsed since they were written (the request writes the whole prompt anyway), and what came due by
	 * its time goes out at the run's next request.
	 */
	async #releaseWithheldPromptChangesIfDue(): Promise<void> {
		if (!this.#tools.keepsStoredPromptBytes) return;
		const lapsed = this.#maintenance.promptCacheLapsed();
		try {
			await this.#tools.replaceRestoredPromptIfDue(lapsed);
			await this.#tools.absorbHeldSettingsRebuild(lapsed);
		} catch (error) {
			logger.warn("Rebuild of a withheld prompt change failed", { error: String(error) });
		}
	}

	/**
	 * Refuses a call to a tool a held settings rebuild disabled, with the reason
	 * ({@link SessionTools.heldToolRefusal}). Otherwise emits the extension
	 * `tool_call` event for a loop-dispatched call at
	 * arg-prep time — before concurrency scheduling, `tool_execution_start`,
	 * and the wrapper's approval gate. A handler block becomes a blocked tool
	 * result; a handler `input` revision becomes the arguments the loop
	 * schedules, displays, persists, and executes, so approval resolves against
	 * what actually runs; a handler `deadlineMs` bounds the call's execution in
	 * the loop. Marks the dispatch so `ExtensionToolWrapper` does not
	 * emit a second event (nested xd:// device dispatches and direct non-loop
	 * execution still emit there).
	 */
	async #beforeToolCall(ctx: BeforeToolCallContext, signal?: AbortSignal): Promise<BeforeToolCallResult | undefined> {
		const skipped = this.#restoreSkippedCalls?.get(ctx.toolCall.id);
		if (skipped) {
			this.#restoreSkippedCalls?.delete(ctx.toolCall.id);
			this.#restoreSkippedResults.add(ctx.toolCall.id);
			return { block: true, reason: restoreSkippedCallReason(skipped.relaunched, skipped.ran) };
		}
		const heldRefusal = this.#tools.heldToolRefusal(ctx.tool.name);
		if (heldRefusal) return { block: true, reason: heldRefusal };
		const runner = this.#extensionRunner;
		runner?.markLoopToolCall?.(ctx.toolCall.id, ctx.tool.name);
		const ttsrResult = await this.#ttsr.beforeToolCall(ctx);
		if (ttsrResult) {
			runner?.clearLoopToolCall?.(ctx.toolCall.id, ctx.tool.name);
			return ttsrResult;
		}
		if (!runner?.hasHandlers("tool_call")) return undefined;
		const metadata = ctx.toolCall.providerMetadata;
		const computer = metadata?.type === "computer" ? metadata : undefined;
		// Parity with the wrapper's pre-emit short-circuit: an already-denied
		// call never reaches extensions. Deny is mode-independent (tool decision
		// or user policy), so resolving under the most permissive mode is exact;
		// the wrapper still enforces the mode-accurate gate before execution.
		const userPolicies: Record<string, unknown> = cfgToolsApproval.get(this.settings);
		const approvalArgs = computer ? { actions: computer.actions } : ctx.args;
		if (resolveApproval(ctx.tool, approvalArgs, "yolo", userPolicies).policy === "deny") {
			return undefined;
		}
		const eventArgs = computer
			? { actions: computer.actions, pendingSafetyChecks: computer.pendingSafetyChecks }
			: ctx.args;
		runner.markToolCallEmitted(ctx.toolCall.id, ctx.tool.name);
		let callResult: Awaited<ReturnType<ExtensionRunner["emitToolCall"]>>;
		try {
			callResult = await runner.emitToolCall(
				{
					type: "tool_call",
					toolName: ctx.tool.name,
					toolCallId: ctx.toolCall.id,
					input: normalizeToolEventInput(ctx.tool.name, resolveToolEventInput(ctx.tool, eventArgs)),
				},
				signal,
			);
		} catch (error) {
			runner.clearLoopToolCall?.(ctx.toolCall.id, ctx.tool.name);
			throw error;
		}
		if (callResult?.block) {
			runner.clearLoopToolCall?.(ctx.toolCall.id, ctx.tool.name);
			return { block: true, reason: callResult.reason || "Tool execution was blocked by an extension" };
		}
		// A computer call's event input is a synthetic {actions, pendingSafetyChecks}
		// view, not the execution params — a revision cannot map back onto them.
		const args = callResult?.input !== undefined && !computer ? callResult.input : undefined;
		const additionalContext = callResult?.additionalContext;
		// The loop enforces the execution deadline from the call's start, not from here.
		const deadlineMs = callResult?.deadlineMs;
		if (args === undefined && additionalContext === undefined && deadlineMs === undefined) return undefined;
		return { args, additionalContext, deadlineMs };
	}

	/** Find the last assistant message in agent state (including aborted ones) */
	#findLastAssistantMessage(): AssistantMessage | undefined {
		const messages = this.agent.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];
			if (msg.role === "assistant") {
				return msg as AssistantMessage;
			}
		}
		return undefined;
	}

	#localProtocolOptions(): LocalProtocolOptions {
		return {
			getArtifactsDir: () => this.sessionManager.getArtifactsDir(),
			getSessionId: () => this.sessionManager.getSessionId(),
		};
	}

	#resetSessionStopContinuationState(): void {
		this.#sessionStopContinuationCount = 0;
		this.#sessionStopHookActive = false;
	}

	#clearPendingSessionStopContinuations(): void {
		if (!this.#pendingNextTurnMessages.some(message => message.customType === "session-stop-continuation")) {
			return;
		}
		this.#pendingNextTurnMessages = this.#pendingNextTurnMessages.filter(
			message => message.customType !== "session-stop-continuation",
		);
	}

	#sessionStopContinuationContext(result: SessionStopEventResult | undefined): string | undefined {
		if (!result) return undefined;
		const additionalContext =
			typeof result.additionalContext === "string" && result.additionalContext.length > 0
				? result.additionalContext
				: undefined;
		const reason = typeof result.reason === "string" && result.reason.length > 0 ? result.reason : undefined;
		if (result.decision === "block") {
			return reason ?? additionalContext ?? prompt.render(sessionStopBlockedPrompt);
		}
		if (result.continue === true) {
			return additionalContext ?? reason;
		}
		return undefined;
	}

	/**
	 * Publish a run's settle: report idle, emit the public `agent_end` (held out
	 * of the eager display pass until maintenance routing decides whether the
	 * agent continues), then notify extensions. A deferred end can publish again
	 * after the work it was waiting for drains without resuming it.
	 */
	async #settleAgentEnd(
		event: AgentEndEvent,
		activeMessages: AgentMessage[],
		options?: AgentEndSettleOptions,
	): Promise<void> {
		this.#settledAgentEnds.add(event);
		// This run's own end supersedes any end an earlier run left open for a continuation.
		this.#continuationAgentEnd = undefined;
		this.#emitRunState("idle");
		// Tagged isTerminal so subscribers can tell final settles from scheduled
		// continuations, and `yielded` so they can tell the agent's own follow-up
		// work (retries, reminders, compaction) from a finished turn that only
		// background work resumes. `awaitingAsyncWork` singles out that last case:
		// `yielded` alone also covers queued steer/follow-up and IRC continuations,
		// which `#flushPendingAgentEnd` re-tags non-terminal.
		const awaitingAsyncWork = options?.willContinue === true && options.awaitingAsyncWork === true;
		await this.#emitSessionEvent({
			...event,
			isTerminal: !options?.willContinue,
			yielded: !options?.willContinue || awaitingAsyncWork,
			...(awaitingAsyncWork ? { awaitingAsyncWork } : {}),
		});
		void this.#emitAgentEndNotification([...activeMessages], options).catch(err => {
			logger.error("Agent end extension notification failed", { err });
		});
	}

	async #emitAgentEndNotification(messages: AgentMessage[], options?: AgentEndSettleOptions): Promise<void> {
		await this.#extensionRunner?.emit({
			type: "agent_end",
			messages,
			willContinue: options?.willContinue,
			...(options?.willContinue === true && options.awaitingAsyncWork === true ? { awaitingAsyncWork: true } : {}),
		});
	}

	#settleStoppedAgentEnd(stopState: AgentRunStopState, end: DeferredAgentEnd, route: StopRoute): Promise<void> {
		// Abort excludes stop hooks. Publish before the prompt unwinds so its flush
		// can mark this end non-terminal when queued input will resume the run.
		if (this.#abortInProgress) {
			if (STOP_CONTINUATION[route] === "allowed" || this.#promptSequence === end.promptSequence) {
				this.#resetSessionStopContinuationState();
			}
			return this.#settleAgentEnd(end.event, end.messages);
		}
		return this.#stopAgentEndSerial.run(async () => {
			const continuation = STOP_CONTINUATION[route];
			if (
				route !== "skip-superseded-speculative-maintenance" &&
				stopState === this.#agentRunStopState &&
				end.generation === this.#promptGeneration &&
				end.generation === this.#activeAgentPromptGeneration &&
				end.promptSequence === this.#promptSequence &&
				!this.#abortInProgress &&
				!this.#isDisposed &&
				this.#hasPendingAsyncWake()
			) {
				await this.#settleContinuingAgentEnd(
					stopState,
					{ ...end, stopAfterAsyncWork: { route, continuation } },
					{ willContinue: true, awaitingAsyncWork: true },
				);
				return;
			}
			const willContinue = await this.#emitSessionStopEvent(stopState, end, route, continuation);
			await this.#settleAgentEnd(end.event, end.messages, willContinue ? { willContinue: true } : undefined);
		});
	}

	#settleContinuingAgentEnd(
		stopState: AgentRunStopState,
		end: DeferredAgentEnd,
		options: { willContinue: true; awaitingAsyncWork?: true },
	): Promise<void> {
		if (
			stopState === this.#agentRunStopState &&
			end.generation === this.#promptGeneration &&
			end.promptSequence === this.#promptSequence
		) {
			stopState.deferredEnd = { ...end, messages: [...end.messages] };
		}
		return this.#settleAgentEnd(end.event, end.messages, options);
	}

	#hasAgentEndWake(): boolean {
		return (
			this.agent.state.isStreaming ||
			this.#hasPendingAsyncWake() ||
			this.#hasDrainableQueuedMessages() ||
			this.#ircContinuationWillFollow()
		);
	}

	#maybeFinishDeferredAgentEnd(): void {
		if (this.#isDisposed || this.#abortInProgress) return;
		const stopState = this.#agentRunStopState;
		const hiddenEnd = stopState.hiddenContinuationEnd;
		if (hiddenEnd) {
			if (hiddenEnd.generation !== this.#promptGeneration || hiddenEnd.promptSequence !== this.#promptSequence) {
				stopState.hiddenContinuationEnd = undefined;
			} else if (
				hiddenEnd.dropped &&
				this.#promptInFlightCount === 0 &&
				this.#postPromptTasks.size === 0 &&
				!this.#hasAgentEndWake()
			) {
				// The initial end has flushed and the stop hook already ran for it.
				stopState.hiddenContinuationEnd = undefined;
				this.#resetSessionStopContinuationState();
				this.#clearPendingSessionStopContinuations();
				this.#trackPostPromptTask(this.#settleAgentEnd(hiddenEnd.event, hiddenEnd.messages));
				return;
			}
		}
		const end = stopState.deferredEnd;
		if (!end) return;
		if (end.generation !== this.#promptGeneration || end.promptSequence !== this.#promptSequence) {
			stopState.deferredEnd = undefined;
			return;
		}
		const asyncStop = end.stopAfterAsyncWork;
		const continuation = asyncStop?.continuation ?? stopState.droppedContinuation;
		if (!continuation || this.#postPromptTasks.size > 0 || this.#hasAgentEndWake()) return;
		stopState.deferredEnd = undefined;
		const task = async () => {
			const willContinue = await this.#emitSessionStopEvent(
				stopState,
				end,
				asyncStop?.route === "normal" ? "async-wait-ended" : (asyncStop?.route ?? "continuation-dropped"),
				continuation,
			);
			if (
				stopState === this.#agentRunStopState &&
				end.generation === this.#promptGeneration &&
				(willContinue || (end.promptSequence === this.#promptSequence && !this.#hasAgentEndWake()))
			) {
				await this.#settleAgentEnd(end.event, end.messages, willContinue ? { willContinue: true } : undefined);
			}
		};
		this.#trackPostPromptTask(task());
	}

	/** @returns true when a hidden session_stop continuation turn was scheduled. */
	async #emitSessionStopEvent(
		stopState: AgentRunStopState,
		end: DeferredAgentEnd,
		route: StopRoute | "async-wait-ended" | "continuation-dropped",
		continuation: StopContinuation,
	): Promise<boolean> {
		const { event, messages, lastAssistantMessage, generation, promptSequence } = end;
		const refused = continuation === "refused";
		if (
			this.#abortInProgress ||
			this.#isDisposed ||
			this.#activeAgentPromptGeneration !== this.#promptGeneration ||
			generation !== this.#promptGeneration
		) {
			if (!refused || this.#promptSequence === promptSequence) this.#resetSessionStopContinuationState();
			return false;
		}
		if (this.#agentKind === "sub" || !this.#extensionRunner?.hasHandlers("session_stop")) {
			return false;
		}
		if (this.#sessionStopPasses.has(event)) return false;
		this.#sessionStopPasses.add(event);
		// These routes can settle after compaction replaced the transcript.
		const stopMessages =
			route === "compaction-blocked" ||
			route === "active-goal-compaction-blocked" ||
			route === "trailing-tool-call" ||
			route === "continuation-dropped"
				? this.agent.state.messages
				: messages;
		const result = await this.#extensionRunner.emitSessionStop(
			{
				messages: stopMessages,
				turn_id: Math.max(0, this.#turnIndex - 1),
				last_assistant_message: lastAssistantMessage,
				session_id: this.sessionId,
				session_file: this.sessionFile,
				stop_hook_active: (!refused || this.#promptSequence === promptSequence) && this.#sessionStopHookActive,
				signal: this.#postPromptTasksAbortController.signal,
			},
			refused ? { runEveryHandler: true } : undefined,
		);
		if (refused) {
			if (this.#promptSequence === promptSequence) this.#resetSessionStopContinuationState();
			logger.debug("session_stop continuation refused", { route });
			return false;
		}
		if (this.#promptGeneration !== generation || this.#abortInProgress || this.#isDisposed) {
			this.#resetSessionStopContinuationState();
			return false;
		}
		const additionalContext = this.#sessionStopContinuationContext(result);
		if (!additionalContext) {
			this.#resetSessionStopContinuationState();
			return false;
		}
		if (result?.decision !== "block" && this.#sessionStopContinuationCount >= SESSION_STOP_CONTINUATION_CAP) {
			logger.warn("session_stop continuation cap reached", {
				providerSessionId: this.sessionId,
				cap: SESSION_STOP_CONTINUATION_CAP,
			});
			this.#resetSessionStopContinuationState();
			return false;
		}
		if (result?.decision !== "block") this.#sessionStopContinuationCount++;
		this.#sessionStopHookActive = true;
		if (stopState === this.#agentRunStopState && promptSequence === this.#promptSequence) {
			stopState.hiddenContinuationEnd = { event, messages: [...messages], generation, promptSequence };
		}
		this.#queueHiddenNextTurnMessage(
			{
				role: "custom",
				customType: "session-stop-continuation",
				content: additionalContext,
				display: false,
				attribution: "agent",
				timestamp: Date.now(),
			},
			true,
		);
		return true;
	}

	/** Emit extension events based on session events */
	async #emitExtensionEvent(event: AgentSessionEvent): Promise<void> {
		if (!this.#extensionRunner) return;
		if (event.type === "agent_start") {
			this.#turnIndex = 0;
			await this.#extensionRunner.emit({ type: "agent_start" });
			return;
		}

		if (!this.#extensionRunner.hasHandlers(event.type)) return;
		if (event.type === "agent_end") {
			// `agent_end` extension notification is emitted from the settled
			// agent_end maintenance path so `session_stop` control hooks are not
			// blocked by unrelated notification-only work.
			return;
		}
		const mapped = extensionEventFromSessionEvent(event, this.#turnIndex);
		if (!mapped) return;
		if (event.type === "turn_end") this.#turnIndex++;
		await this.#extensionRunner.emit(mapped);
	}

	/**
	 * Subscribe to agent events.
	 * Session persistence is handled internally (saves messages on message_end).
	 * Multiple listeners can be added. Returns unsubscribe function for this listener.
	 */
	subscribe(listener: AgentSessionEventListener): () => void {
		// Copy-on-write: `#emit` iterates the array it read without copying it.
		this.#eventListeners = [...this.#eventListeners, listener];

		// Return unsubscribe function for this specific listener
		return () => {
			const index = this.#eventListeners.indexOf(listener);
			if (index === -1) return;
			const listeners = this.#eventListeners.slice();
			listeners.splice(index, 1);
			this.#eventListeners = listeners;
		};
	}

	/**
	 * Snapshot the latest unpersisted display result for each active tool or
	 * returned background call. Focus rebuilds replay these after reconstructing
	 * persisted transcript state.
	 */
	activeToolExecutionUpdates(): readonly Extract<AgentSessionEvent, { type: "tool_execution_update" }>[] {
		return [...this.#activeToolExecutionUpdates.values()];
	}

	/**
	 * Which run of `toolCallId` this session is on, and whether it is over — a mark a surface
	 * keeps beside anything it records about that call and compares on the way back. The same
	 * mark means the same run, still open, and nothing else does: a run that ended, a later run
	 * of the same id, and a disposed session are all different marks.
	 *
	 * A call this session never ran has no mark at all, disposed or not. Disposal ends what this
	 * session was doing, and nothing more: a record some other host is holding for a call that was
	 * never this session's is still owed an answer, and saying `disposed` about it would retire it
	 * on a claim this session has no standing to make.
	 */
	toolCallRun(toolCallId: string): ToolCallRunMark | undefined {
		const run = this.#toolCallRuns.get(toolCallId);
		if (run === undefined) return undefined;
		if (this.#settledEverything) return { mark: "disposed", live: false };
		return { mark: `${run.settled ? "settled" : "run"}:${run.sequence}`, live: !run.settled };
	}

	/** The mark alone, for a caller that only needs to compare it. */
	toolCallRunMark(toolCallId: string): string | undefined {
		return this.toolCallRun(toolCallId)?.mark;
	}

	/**
	 * Whether the current run of `toolCallId` is over, or the session is disposed and nothing it
	 * was asking will be answered. This is the plain question for a caller deciding whether to
	 * wait on this session, so a disposed session answers it for any id. {@link toolCallRun} is
	 * the narrower one a surface compares across a gap, and it stays silent about a call this
	 * session never ran, disposed or not: that record is not its to retire.
	 */
	hasSettledToolCall(toolCallId: string): boolean {
		return this.#settledEverything || this.#toolCallRuns.get(toolCallId)?.settled === true;
	}

	/**
	 * The `user_wait_start` frame for a dialog still waiting on a person, or
	 * undefined when none is open. `user_wait_start` is published once, when the
	 * dialog opens, so a surface that attaches later (a focus rebuild) replays
	 * this to report the session as blocked instead of working or idle.
	 */
	activeUserWait(): Extract<AgentSessionEvent, { type: "user_wait_start" }> | undefined {
		return this.#openUserWait;
	}

	/**
	 * Observe authoritative run-state transitions before public `agent_end`
	 * deferral, for lifecycle owners that must not remain stale while prompts unwind.
	 */
	subscribeRunState(listener: (state: "running" | "idle") => void): () => void {
		this.#runStateListeners.add(listener);
		return () => this.#runStateListeners.delete(listener);
	}

	/**
	 * Epoch ms the current run started, stable across retries within the run and
	 * across UI focus switches; undefined while idle.
	 */
	get runStartedAt(): number | undefined {
		return this.#runStartedAt;
	}

	/**
	 * Current prompt-cache warming state, for hosts that surface it. Undefined
	 * when the session has no warmer (side-channels, subagents, older hosts).
	 */
	get cacheWarmingStatus(): CacheWarmingStatus | undefined {
		return this.#cacheWarmer?.status;
	}

	/**
	 * Prompt cache entry the latest main-loop request wrote, while the
	 * conversation still matches it. Undefined when the session has no warmer
	 * or the model declares no cache lifetime.
	 */
	get promptCacheEntry(): PromptCacheEntry | undefined {
		return this.#cacheWarmer?.cacheEntry;
	}

	/**
	 * Arms the prompt-cache warmer for a main-loop request. Called from the
	 * session streamFn with its raw request options; retention settings are
	 * resolved here to match the settings-aware stream wrapper.
	 * {@link markPromptCacheDispatched} starts the armed entry's lifetime once the request is sent.
	 * Also records the request's shape for {@link promptCacheExpiresAt}, in a session with no warmer too.
	 * A request with another tool choice than the default (a forced turn) is neither recorded nor armed: the arm and
	 * the entry of the request before it stay, since that entry is the one the next request reads
	 * ({@link CacheWarmer.start}).
	 */
	startCacheWarming(model: Model, context: Context, options: SimpleStreamOptions): void {
		const sessionId = this.sessionManager.getSessionId();
		const arm: PromptCacheArm = {
			sessionId,
			model,
			tools: this.agent.state.tools,
			shape: this.#promptCacheShape(model),
			// A copy: `/clear` truncates the live array in place, which an alias would follow.
			messages: this.messages.slice(),
		};
		if (!sendsNonDefaultToolChoice({ model, context, options })) this.#lastRequestArm = arm;
		const warmer = this.#cacheWarmer;
		if (!warmer) return;
		// The warmer keeps its confirmed entry across requests until a response
		// replaces it; another transcript's entry says nothing about this one.
		if (this.#promptCacheArmSessionId !== sessionId) warmer.cancel();
		this.#promptCacheArmSessionId = sessionId;
		const retentionSetting = cfgProvidersCacheRetention.get(this.settings);
		const warmingOptions = {
			...options,
			cacheRetention: options.cacheRetention ?? (retentionSetting === "auto" ? undefined : retentionSetting),
			// The loop's dispatch hook records what its own request sent (its per-call messages); a refresh is no main
			// request and leaves that record as the main requests left it.
			beforeDispatch: undefined,
		};
		const dispatched = warmer.start({ model, context, options: warmingOptions }, () =>
			this.#promptCacheChange(arm.shape, arm.messages),
		);
		if (!dispatched) return;
		this.#promptCacheDispatch.set(context, dispatched);
	}

	/**
	 * A provider turned a fallback on after the endpoint rejected part of a request: the session records it, and the
	 * primary request in flight, when the provider retries it without strict tools, counts the tool definitions the
	 * retry sends, for its reply's record and for the cache entry it writes, which is the one the next request reads.
	 */
	#onProviderFallback(): void {
		this.#providerFallbacks.sync();
		if (!this.#tools.recountCapturedCallTools()) return;
		const arm = this.#lastRequestArm;
		if (!arm) return;
		const tools = this.agent.declaredToolsFingerprint(arm.model, arm.tools);
		if (tools !== arm.shape.tools) arm.shape = { ...arm.shape, tools };
	}

	/**
	 * Starts the prompt cache entry's lifetime for the request armed with `context` (see
	 * {@link CacheWarmer.start}). The session streamFn calls it when the transport puts the request on the wire,
	 * past any wait for an in-flight slot, payload hook or dispatch hold.
	 */
	markPromptCacheDispatched(context: Context): void {
		this.#promptCacheDispatch.get(context)?.();
	}

	/** Marks the captured primary model call as sent by its transport. */
	markPrimaryCallDispatched(): void {
		this.#tools.markPrimaryCallDispatched();
	}

	/** Keeps the first system prompt dispatched on each append-only model. */
	recordDispatchedSystemPrompt(model: Model, context: Context): void {
		if (isAppendOnlyModel(model)) this.#tools.appendOnlyPrompt.record(model, context.systemPrompt ?? []);
	}

	openAIResponsesPrefix(model: Model, context: Context): OpenAIResponsesPrefixStore | undefined {
		return isAppendOnlyModel(model) ? this.#appendOnlyResponses.store(model, context) : undefined;
	}

	withdrawnResponsesToolRefusal(name: string): string | undefined {
		const model = this.model;
		return model && isAppendOnlyModel(model) ? this.#appendOnlyResponses.refusal(model, name) : undefined;
	}

	/**
	 * What the next request would send differently from the one armed with
	 * `arm` and `armMessages`; undefined while it would read the same prefix.
	 * Replaying the old shape would keep an entry nobody reads.
	 */
	#promptCacheChange(arm: PromptCacheShape, armMessages: readonly AgentMessage[]): PromptCacheChange | undefined {
		const next = this.#promptCacheShape(this.model);
		if (next.model !== arm.model) return modelCacheChange(arm, next);
		if (next.thinkingKey !== arm.thinkingKey) {
			return { kind: "thinking", from: arm.thinkingLevel ?? "off", to: next.thinkingLevel ?? "off" };
		}
		if (next.tools !== arm.tools) return { kind: "tools" };
		if (next.systemPrompt !== arm.systemPrompt) return { kind: "system-prompt" };
		if (next.retention !== arm.retention) return { kind: "retention" };
		// The armed request must still be a prefix of the live messages by
		// entry identity: appends are fine (tool results mid-run), but a
		// rewrite, shallow array copy with new objects, compaction, branch,
		// or session switch invalidates the cache key.
		const current = this.messages;
		if (current.length < armMessages.length) return { kind: "history" };
		for (let index = 0; index < armMessages.length; index++) {
			if (current[index] !== armMessages[index]) return { kind: "history" };
		}
		return undefined;
	}

	/** The request inputs outside the transcript that are part of the cache key; rebuilt only when one of them is replaced. */
	#promptCacheShape(model: Model | undefined): PromptCacheShape {
		const { systemPrompt } = this.agent.state;
		const thinkingLevel = this.thinkingLevel;
		const retention = cfgProvidersCacheRetention.get(this.settings);
		const kimiApiFormat = resolveKimiApiFormat(this.settings);
		// The definitions as the wire declares them: a refreshed MCP tool keeps its name, and a tool taken off the
		// roster that the request keeps declared changes nothing.
		const tools = this.agent.declaredToolsFingerprint(model);
		const memo = this.#promptCacheShapeMemo;
		if (
			memo !== undefined &&
			memo.model === model &&
			memo.systemPrompt === systemPrompt &&
			memo.kimiApiFormat === kimiApiFormat &&
			memo.shape.tools === tools &&
			memo.shape.thinkingLevel === thinkingLevel &&
			memo.shape.retention === retention
		) {
			return memo.shape;
		}
		const shape: PromptCacheShape = {
			model: model ? promptCacheModelKey(model, kimiApiFormat) : "",
			...promptCacheModelLabel(model, kimiApiFormat),
			thinkingLevel,
			thinkingKey: promptCacheThinkingKey(model, thinkingLevel, kimiApiFormat),
			tools,
			systemPrompt: Bun.hash(JSON.stringify(systemPrompt)),
			retention,
		};
		this.#promptCacheShapeMemo = { model, systemPrompt, kimiApiFormat, shape };
		return shape;
	}

	/**
	 * What the next request finds in the prompt cache at `nowMs`. Undefined
	 * without a warmer (side sessions), a reply that used the cache, or a
	 * declared lifetime for the entry's tier on a provider that expires entries.
	 * `nextTokens` is the next request's context size when the caller already
	 * counted it (the status line); otherwise it is counted here.
	 */
	getPromptCacheStatus(nowMs = Date.now(), nextTokens?: number): PromptCacheStatus | undefined {
		if (!this.#cacheWarmer) return undefined;
		const current = this.#currentPromptCacheEntry();
		if (!current) return undefined;
		return promptCacheStatus(current.entry, {
			nowMs,
			warming: current.warming,
			nextTokens: nextTokens ?? this.getContextUsage()?.tokens ?? 0,
		});
	}

	/**
	 * The prompt cache entry the next request would read, the one {@link getPromptCacheStatus}
	 * reports: touched by the newest real or warm request that hit it, with its tier and lifetime.
	 * Unlike {@link promptCacheEntry}, it holds without a warmer, from the branch's newest cached
	 * reply. Undefined with no reply that used the cache.
	 */
	observedPromptCacheEntry(): ObservedPromptCacheEntry | undefined {
		return this.#currentPromptCacheEntry()?.entry;
	}

	/**
	 * The warmer's confirmed entry while it still extends the branch on screen, with its warming
	 * state; otherwise the entry the branch's own newest cached reply left.
	 */
	#currentPromptCacheEntry(): { entry: ObservedPromptCacheEntry; warming?: CacheWarmingStatus } | undefined {
		const view =
			this.#promptCacheArmSessionId === this.sessionManager.getSessionId()
				? this.#cacheWarmer?.confirmedView
				: undefined;
		const confirmed = view?.entry;
		const change = confirmed?.change;
		// A replaced transcript (rewind, branch switch, reload, compaction) no longer extends the
		// armed request; the branch now on screen says what its own replies cached.
		if (confirmed !== undefined && change?.kind !== "history") {
			return { entry: { ...confirmed, change, inferred: false }, warming: view?.warming };
		}
		const inferred = this.#inferredPromptCacheEntry();
		return inferred ? { entry: inferred } : undefined;
	}

	/**
	 * When the prompt cache entry the branch's newest cached reply left stops answering a
	 * request that repeats its prefix. Undefined when the cache cannot answer such a request
	 * at all: no reply read or wrote the cache (a provider that keeps none), the next request
	 * sends something else first (another model or retention tier, a compaction, a new system
	 * prompt; or, since this process's newest request, other tools, another thinking level or
	 * rewritten history), the latest warm refresh missed, or no lifetime is known. The lifetime
	 * is the shorter of the one the model declares for the tier (`promptCache`) and the one the
	 * provider named for the entry it wrote (see {@link observedPromptCacheTtlMs}): the prefix
	 * lives only as long as its shortest part.
	 */
	promptCacheExpiresAt(): number | undefined {
		const entry = this.#inferredPromptCacheEntry();
		if (!entry || entry.change !== undefined || entry.refreshMissed) return undefined;
		const arm = this.#lastRequestArm;
		if (
			arm?.sessionId === this.sessionManager.getSessionId() &&
			this.#promptCacheChange(arm.shape, arm.messages) !== undefined
		) {
			return undefined;
		}
		const reportedTtlMs = this.#branchPromptCacheObservation()?.reportedTtlMs;
		const ttlMs =
			entry.ttlMs === undefined || reportedTtlMs === undefined
				? (entry.ttlMs ?? reportedTtlMs)
				: Math.min(entry.ttlMs, reportedTtlMs);
		return ttlMs === undefined ? undefined : entry.touchedAt + ttlMs;
	}

	/**
	 * The entry the branch's newest cached reply left, for a transcript this
	 * process has not sent yet (a reopened or switched session): touched at the
	 * reply's send time or a later warm refresh that hit, under the lifetime its
	 * model declares for the tier the reply wrote. Thinking level and
	 * credential at the time are unknown; the model its request went out as
	 * (the prompt cache's key the reply records, `promptCacheModelKey`, with
	 * the endpoint among it: another server keeps a cache of its own; a reply
	 * without the record compares by model and the API it went out on, where
	 * a Kimi Code API format switch since moves it to another endpoint and its
	 * cache), compaction and the digests of the tool definitions and
	 * system prompt recorded for that reply are not,
	 * and the next request is taken to send the current tool definitions and
	 * base prompt. `promptDigest` names another base prompt for it, the one a
	 * resumed process may restore while its tools are not all in yet (tools
	 * that register late): the tool definitions are not compared then.
	 */
	#inferredPromptCacheEntry(promptDigest?: string): ObservedPromptCacheEntry | undefined {
		const observed = this.#branchPromptCacheObservation();
		if (!observed) return undefined;
		const { reply } = observed;
		// A server-side fallback retags the reply with the served model; the cache entry is the requested one's.
		const model = this.#modelRegistry.find(reply.provider, requestedModelId(reply));
		if (!model) return undefined;
		const retention = cfgProvidersCacheRetention.get(this.settings);
		const isOAuth = model.api === "anthropic-messages" && this.#modelRegistry.isUsingOAuth(model);
		const requestedTier = resolvePromptCacheTier(
			model,
			{ cacheRetention: retention === "auto" ? undefined : retention },
			isOAuth,
		);
		// A reply that used the cache wrote some tier even when the next request asks for none; a provider
		// that reports no split (Codex) wrote the default one.
		const tier =
			observedPromptCacheTier(reply.usage) ?? requestedTier ?? resolvePromptCacheTier(model, undefined, isOAuth);
		if (tier === undefined) return undefined;
		const seconds = model.promptCache?.[tier];
		const current = this.model;
		// The model the next request goes out as, named as a change names it, with the API its wire model goes out on.
		const kimiApiFormat = resolveKimiApiFormat(this.settings);
		const next = promptCacheModelLabel(current, kimiApiFormat);
		let change: ObservedPromptCacheEntry["change"];
		if (
			current === undefined ||
			(reply.promptCacheModelKey !== undefined
				? reply.promptCacheModelKey !== promptCacheModelKey(current, kimiApiFormat)
				: current.provider !== model.provider ||
					current.id !== model.id ||
					repliedOnOtherWire(current, reply.api, next.api))
		) {
			change = modelCacheChange({ modelName: model.name, api: reply.api }, next);
		} else if (requestedTier !== tier) {
			// The next request asks for another tier, or for no caching at all.
			change = { kind: "retention" };
		} else if (observed.compacted) {
			change = { kind: "compaction" };
		} else if (
			promptDigest === undefined &&
			observed.toolsDigest !== undefined &&
			observed.toolsDigest !== this.#promptCacheShape(current).tools
		) {
			// Tool definitions come before the system prompt in cache order.
			change = { kind: "tools" };
		} else if (
			observed.promptDigest !== undefined &&
			observed.promptDigest !== (promptDigest ?? this.#tools.currentPromptDigest())
		) {
			change = { kind: "system-prompt" };
		}
		return {
			model,
			tier,
			touchedAt: Math.max(reply.timestamp, observed.warmedAt),
			ttlMs: seconds === undefined ? undefined : seconds * 1000,
			change,
			refreshMissed: observed.refreshMissed,
			promptTokens: promptTokensOf(reply.usage),
			inferred: true,
		};
	}

	/**
	 * The branch's newest reply that used the prompt cache, with what followed it
	 * (the latest warm refresh, a compaction) and the system prompt digest
	 * recorded before it. Each entry is folded once per branch view.
	 */
	#branchPromptCacheObservation(): BranchPromptCacheObservation | undefined {
		const branch = this.sessionManager.getBranchView();
		let scan = this.#branchPromptCacheScan;
		if (scan?.branch !== branch) {
			scan = {
				branch,
				scanned: 0,
				digest: undefined,
				toolsDigest: undefined,
				observation: undefined,
				reported: undefined,
			};
			this.#branchPromptCacheScan = scan;
		}
		if (scan.scanned < branch.length) scanBranchPromptCache(scan);
		return scan.observation;
	}

	/** Prompt size (input + cacheRead + cacheWrite) of the most recent real provider response. */
	lastPromptTokens(): number {
		const messages = this.messages;
		for (let index = messages.length - 1; index >= 0; index--) {
			const message = messages[index];
			if (message.role === "assistant")
				return message.usage.input + message.usage.cacheRead + message.usage.cacheWrite;
		}
		return 0;
	}

	/** Persist a completed warm request as off-transcript usage so session totals include its cost. */
	#recordCacheWarmUsage(
		message: AssistantMessage,
		extensionOverride: boolean,
		refresh: CacheRefreshOutcome | undefined,
	): void {
		try {
			this.sessionManager.appendModelUsage(
				{
					purpose: extensionOverride ? "cache-warm:extension-override" : "cache-warm",
					api: message.api,
					provider: message.provider,
					model: message.model,
					usage: message.usage,
					stopReason: message.stopReason,
					...(refresh ? { cacheRefresh: refresh } : {}),
				},
				{ sessionId: this.sessionId, parentId: this.sessionManager.getLeafId() },
			);
		} catch (error) {
			logger.debug("Failed to persist cache-warm usage", { error: String(error) });
		}
	}

	/**
	 * True while a session identity or transcript transition is still applying or rolling back, or is
	 * requested and waiting for an earlier one to finish.
	 */
	get isSessionTransitioning(): boolean {
		return this.#sessionTransitionDepth > 0 || this.#queuedSessionTransitions > 0;
	}

	/**
	 * Wait until all active and requested session/transcript transitions have settled, including
	 * rollback and the transitions they started.
	 */
	async waitForSessionTransition(): Promise<void> {
		while (this.#sessionTransitionSettled || this.#queuedSessionTransitions > 0) {
			await (this.#sessionTransitionSettled ?? this.#sessionTransitionRoot.childTail);
		}
	}

	#beginSessionTransition(): Disposable {
		// Before anything awaits: a reload keeps the session id, so only the transition itself can supersede
		// a pending idle check or an in-flight recap that belong to the transcript being replaced.
		this.#idleMaintenance?.invalidate();
		if (this.#sessionTransitionDepth++ === 0) {
			const settled = Promise.withResolvers<void>();
			this.#sessionTransitionSettled = settled.promise;
			this.#resolveSessionTransition = settled.resolve;
		}
		return this.#sessionTransitionScope;
	}

	/**
	 * Starts a session transition (switch, new session, fork, branch, tree navigation, context reset).
	 * Each entry point calls this first with a call of itself, and runs its own body when this returns
	 * `undefined`. A transition snapshots the session and restores that snapshot when it rolls back,
	 * so one that overlapped another would either restore over the other's result or snapshot a
	 * session the other was still changing. So transitions run one after another at every level:
	 * one requested from outside queues behind every earlier one, and one that a running transition
	 * starts itself (from its hooks or callbacks, through any session) queues only behind the earlier
	 * ones that same transition started, never behind the transition itself, since that would wait for
	 * itself. A transition hands its queue on once those nested in it have settled too, awaited or not.
	 */
	#enterSessionTransition<T>(rerun: () => Promise<T>): Promise<T> | undefined {
		const store = sessionTransitionTurnScope.getStore();
		const body = store?.body;
		if (body && body.session === this && !body.entered) {
			// This call is the re-entry that runs the transition's body.
			body.entered = true;
			return undefined;
		}
		// The innermost transition of this session on the caller's path, if it is still running.
		let parent = store?.turns.get(this);
		while (parent?.released) parent = parent.parent;
		return this.#runSessionTransition(rerun, parent ?? this.#sessionTransitionRoot, store?.turns);
	}

	/**
	 * Runs a session transition once every transition requested before it under the same parent has
	 * finished, nested ones included. A transition still waiting when the session is disposed never
	 * runs: its caller gets an error instead of a change to a session that is gone.
	 */
	async #runSessionTransition<T>(
		rerun: () => Promise<T>,
		parent: SessionTransitionTurn,
		outerTurns: ReadonlyMap<object, SessionTransitionTurn> | undefined,
	): Promise<T> {
		const previous = parent.childTail;
		const done = Promise.withResolvers<void>();
		parent.childTail = done.promise;
		const fromOutside = parent === this.#sessionTransitionRoot;
		if (fromOutside) this.#queuedSessionTransitions++;
		const turn: SessionTransitionTurn = { parent, nested: new Set(), childTail: Promise.resolve(), released: false };
		const turns = new Map(outerTurns);
		turns.set(this, turn);
		const disposedWhenRequested = this.#isDisposed;
		const run = (async () => {
			try {
				await previous;
				if (this.#isDisposed && !disposedWhenRequested) {
					throw new Error("The session was disposed before this session transition could run.");
				}
				return await sessionTransitionTurnScope.run({ turns, body: { session: this, entered: false } }, rerun);
			} finally {
				void this.#releaseSessionTransitionTurn(turn, done, fromOutside);
			}
		})();
		if (!fromOutside) {
			// The parent waits for this transition's whole subtree, not only its body: `done` settles
			// once this transition and every one nested in it, at any depth, have settled.
			parent.nested.add(done.promise);
			void done.promise.then(() => parent.nested.delete(done.promise));
		}
		return run;
	}

	/** Hands a parent's queue on once a transition and every one nested in it have settled. */
	async #releaseSessionTransitionTurn(
		turn: SessionTransitionTurn,
		done: PromiseWithResolvers<void>,
		fromOutside: boolean,
	): Promise<void> {
		while (turn.nested.size > 0) await Promise.allSettled(turn.nested);
		turn.released = true;
		if (fromOutside) this.#queuedSessionTransitions--;
		done.resolve();
	}

	/** Register cleanup that runs when this AgentSession adopts a different session ID. */
	registerSessionChangeCallback(callback: () => void): () => void {
		this.#sessionChangeCallbacks.add(callback);
		return () => this.#sessionChangeCallbacks.delete(callback);
	}

	subscribeCommandMetadataChanged(listener: CommandMetadataChangedListener): () => void {
		this.#commandMetadataChangedListeners.push(listener);
		return () => {
			const index = this.#commandMetadataChangedListeners.indexOf(listener);
			if (index !== -1) {
				this.#commandMetadataChangedListeners.splice(index, 1);
			}
		};
	}

	#notifyCommandMetadataChanged(): void {
		const listeners = [...this.#commandMetadataChangedListeners];
		for (const listener of listeners) {
			try {
				void listener();
			} catch (err) {
				logger.error("Command metadata listener threw", { err });
			}
		}
	}

	/**
	 * Temporarily disconnect from agent events.
	 * User listeners are preserved and will receive events again after resubscribe().
	 * Used internally during operations that need to pause event processing.
	 */
	#disconnectFromAgent(): void {
		if (this.#unsubscribeAgent) {
			this.#unsubscribeAgent();
			this.#unsubscribeAgent = undefined;
			this.#disconnectedMessageCount = this.agent.state.messages.length;
		}
		if (this.#unsubscribeQueueChange) {
			this.#unsubscribeQueueChange();
			this.#unsubscribeQueueChange = undefined;
		}
	}

	/**
	 * Reconnect to agent events after _disconnectFromAgent().
	 * Preserves all existing listeners.
	 */
	#reconnectToAgent(): void {
		if (this.#unsubscribeAgent) return; // Already connected
		this.#disconnectedMessageCount = undefined;
		this.#unsubscribeAgent = this.agent.subscribe(this.#handleAgentEvent);
		this.#unsubscribeQueueChange = this.agent.onQueueChange(() => this.#handleAgentQueueChange());
		this.#wakeQueueDrainWaiters();
	}

	#activeProviderSessionId(sessionId?: string): string {
		return this.#freshProviderSessionId ?? this.#providerSessionId ?? sessionId ?? this.sessionManager.getSessionId();
	}

	#adoptInheritedProviderPromptCacheKey(): void {
		const key = this.sessionManager.getHeader()?.providerPromptCacheKey;
		if (!key) return;
		if (this.#inheritedProviderPromptCacheKey !== undefined || this.agent.promptCacheKey === undefined) {
			this.agent.promptCacheKey = key;
			this.#inheritedProviderPromptCacheKey = key;
		}
	}

	#clearInheritedProviderPromptCacheKey(): void {
		const key = this.#inheritedProviderPromptCacheKey;
		this.#inheritedProviderPromptCacheKey = undefined;
		if (key !== undefined && this.agent.promptCacheKey === key) {
			this.agent.promptCacheKey = undefined;
		}
	}

	/**
	 * Set agent.sessionId from the session manager and install a dynamic
	 * metadata resolver so every Anthropic API request carries
	 * `metadata.user_id` shaped like real Claude Code's `getAPIMetadata` output:
	 * `{ session_id, account_uuid, device_id }`. `account_uuid` is included only
	 * when an Anthropic OAuth credential with a known account UUID is loaded;
	 * `device_id` is derived from both the persistent omp install id and that
	 * account UUID. Resolving live keeps the value in sync with auth-state changes
	 * (login/logout, token refresh that surfaces a new account UUID) without
	 * needing to re-call `#syncAgentSessionId()` on every such event.
	 */
	#syncAgentSessionId(sessionId?: string, notifyChange = true): void {
		const currentSessionId = this.sessionManager.getSessionId();
		if (this.#observedSessionId === undefined) {
			this.#observedSessionId = currentSessionId;
		} else if (this.#observedSessionId !== currentSessionId) {
			this.#observedSessionId = currentSessionId;
			if (notifyChange) this.#notifySessionChangeCallbacks();
		}
		const sid = this.#activeProviderSessionId(sessionId);
		this.agent.sessionId = sid;
		this.agent.setMetadataResolver((provider: string) =>
			buildSessionMetadata(sid, provider, this.#modelRegistry.authStorage),
		);
		// A fresh or reset id becomes the pool scope's primary id, restricted
		// before restored pins are seeded so they cannot leave the pool.
		this.#accountPoolScope?.adopt(sid);
		// Restore the session's recorded provider accounts before the first
		// request routes: sticky rows are process-local under a remote auth
		// broker, and losing them re-ranks onto a different account, cold-missing
		// the account-scoped prompt cache. Skipped for fresh provider sessions —
		// those explicitly want new routing identity.
		if (!this.#freshProviderSessionId) {
			seedCredentialPins(this.#modelRegistry.authStorage, this.sessionManager, sid);
		}
		// Likewise the provider fallbacks the session records: the first request leaves out what the endpoint
		// rejected, as the session's last one did. A `/fresh` or `/clear` that closed the provider state records it has
		// none.
		this.#providerFallbacks.sync();
		// Keep every live advisor's provider identity in lockstep with the primary's
		// across every session-boundary transition — including branch paths that
		// skip conversation restore — so advisors never emit the previous
		// conversation's session id/metadata (issue #6625). Guarded because this
		// runs once during construction before the advisor controller exists.
		if (this.#advisors) this.#advisors.refreshProviderIdentity();
	}

	#notifySessionChangeCallbacks(): void {
		for (const callback of Array.from(this.#sessionChangeCallbacks)) {
			try {
				callback();
			} catch (error) {
				logger.warn("Session change callback failed", { error: String(error) });
			}
		}
	}

	/** Run one abortable auto-learn capture outside the primary agent loop. */
	async runAutolearnCapture(capture: (signal: AbortSignal) => Promise<void>): Promise<void> {
		if (this.#autolearnCaptureTask || this.#isDisposed) return;
		const controller = new AbortController();
		this.#autolearnCaptureAbortController = controller;
		const task = (async () => {
			try {
				await capture(controller.signal);
			} catch (error) {
				if (!controller.signal.aborted) throw error;
			} finally {
				if (this.#autolearnCaptureAbortController === controller) {
					this.#autolearnCaptureAbortController = undefined;
				}
			}
		})();
		this.#autolearnCaptureTask = task;
		try {
			await task;
		} finally {
			if (this.#autolearnCaptureTask === task) this.#autolearnCaptureTask = undefined;
		}
	}

	#abortAutolearnCapture(): void {
		this.#autolearnCaptureAbortController?.abort();
	}

	async #drainAutolearnCapture(): Promise<void> {
		const task = this.#autolearnCaptureTask;
		if (!task) return;
		try {
			await withTimeout(task, 3_000, "Timed out draining auto-learn capture during dispose");
		} catch (error) {
			logger.warn("Auto-learn capture did not settle during dispose", { error: String(error) });
		}
	}

	/** True once dispose() has begun; deferred background work (e.g. the deferred
	 *  MCP discovery task in sdk.ts) must not touch the session past this point. */
	get isDisposed(): boolean {
		return this.#isDisposed;
	}

	markMovedFromEmptySessionFile(sessionFile: string): void {
		this.#movedFromEmptySessionFile = path.resolve(sessionFile);
	}

	/**
	 * Synchronously mark the session as disposing so new work is rejected
	 * immediately: eval starts throw, queued asides are dropped, the aside
	 * provider is detached, and settings listeners bound to the session stop
	 * (a config reload mid-teardown must not reconnect or re-steer anything).
	 * Idempotent; `dispose()` runs it first.
	 *
	 * Wrappers that await other teardown before delegating to `dispose()` MUST
	 * call this before their first await — otherwise work started in that async
	 * gap slips past the disposal guards.
	 */
	beginDispose(): void {
		this.#isDisposed = true;
		// Disposal is the one cancellation no resume follows: the records below are flushed into
		// the transcript with no turn, and #resumeStrandedIrcAsides refuses from here on. Decide
		// the end an earlier run left open for that turn now, while listeners are still attached,
		// rather than leaving a subscriber waiting for a settle that can no longer come.
		this.#settleCancelledContinuation();
		this.#disposeAbortController.abort(new Error("Session disposed"));
		// Its runs are over from here, not from whenever the teardown that follows
		// finishes: a wrapper that awaits other cleanup between the two leaves a
		// window in which this session still claims to be running a call, and a
		// surface reconciling what it parked would restore an approval nobody can
		// answer. Ids this session never ran stay unmarked, disposed or not.
		this.#settledEverything = true;
		this.#wakeDispatchLiveWaiters();
		this.#wakeQueueDrainWaiters();
		for (const dispose of this.#disposers.splice(0)) dispose();
		this.#modelDiscoveryAbortController.abort();
		this.#queuedMessageDrainBlocked = false;
		this.#usagePreflightReadyForNextModelCall = false;
		this.#detachUsageBeforeQueueDequeue?.();
		this.#detachUsageBeforeQueueDequeue = undefined;
		this.#detachUsageBeforeModelCall?.();
		this.#detachUsageBeforeModelCall = undefined;
		if (this.agent.prepareQueuedMessages === this.#prepareQueuedUserMessages) {
			this.agent.prepareQueuedMessages = undefined;
		}
		this.agent.onEmptyQueuedMessageDequeue = undefined;
		this.#memory.cancelLocalMemoryStartup();
		this.#titleGenerationAbortController.abort();
		this.#abortAutolearnCapture();
		this.#recordWithoutTurn(this.#irc.drainPending());
		this.yieldQueue.clear();
		this.agent.setAsideMessageProvider(undefined);
		this.agent.hasIrcInterrupts = undefined;
		this.agent.hasBackgroundCompletions = undefined;
		this.agent.hasQueuedAsides = undefined;
		this.#advisors.stopRuntime();
		this.#eval.beginDispose();
	}

	/**
	 * Remove all listeners, flush pending writes, and disconnect from agent.
	 * Call this when completely done with the session.
	 *
	 * Idempotent: concurrent or repeated calls share one settled promise. The
	 * keypress `InteractiveMode.shutdown()` path and the postmortem
	 * `SIGTERM`/`SIGHUP`/`uncaughtException` callback can both target this
	 * method, so a second invocation must never re-emit `session_shutdown` or
	 * double-drain the owned `AsyncJobManager` (issue #4080).
	 */
	#disposeCall?: Promise<void>;
	dispose(options: AgentSessionDisposeOptions = {}): Promise<void> {
		// A disposed session finishes nothing: whatever it was asking about will
		// never be answered, so no surface may report it as still owed. Said here
		// too for a caller that disposes without the wrapper's `beginDispose`.
		this.#settledEverything = true;
		if (!this.#disposeCall) this.#disposeCall = this.#doDispose(options);
		return this.#disposeCall;
	}

	/** Ends the jobs this session owns as it is disposed, the way `ownedJobsEnd` says ({@link OwnedJobsEnd}). */
	async #disposeOwnedAsyncJobs(ownedJobsEnd: OwnedJobsEnd | undefined): Promise<void> {
		// Unregister before cancelling: a job completing during teardown must
		// dead-letter rather than enqueue a follow-up into a disposing session.
		this.#unregisterAsyncDeliverySink?.();
		this.#unregisterAsyncDeliverySink = undefined;
		this.#unsubscribeAsyncJobSettled?.();
		this.#unsubscribeAsyncJobSettled = undefined;
		this.#unsubscribeAsyncDeliverySettled?.();
		this.#unsubscribeAsyncDeliverySettled = undefined;
		const manager = this.#ownedAsyncJobManager;
		// The kind of the session's end reaches the subagents of its jobs (eval `agent()`
		// handles, workpool batches; {@link turnAbortKind}): the dispose says it
		// ({@link AgentSessionDisposeOptions.ownedJobsEnd}).
		const reason = ownedJobsAbortReason(ownedJobsEnd);
		this.#cancelOwnAsyncJobs(reason);
		if (!manager) return;
		// A stop ends every job still running on the manager this session owns, its subagents'
		// own jobs too: the manager's dispose would cut them off with its shutdown reason before
		// each subagent's own stop reaches them.
		if (ownedJobsEnd === "stop") manager.cancelAll(undefined, reason);

		try {
			const drained = await manager.dispose({ timeoutMs: 3_000 });
			const deliveryState = manager.getDeliveryState();
			if (drained === false && deliveryState) {
				logger.warn("Async job completion deliveries still pending during dispose", { ...deliveryState });
			}
		} finally {
			if (AsyncJobManager.instance() === manager) {
				AsyncJobManager.setInstance(undefined);
			}
		}
	}

	async #releaseOwnedBrowserTabs(ownerId: string | undefined): Promise<void> {
		if (!ownerId) return;
		try {
			const released = await withTimeout(
				releaseTabsForOwner(ownerId, { kill: true }),
				3_000,
				"Timed out releasing owned browser tabs during dispose",
			);
			if (released > 0) {
				logger.debug("Released owned browser tabs during dispose", { ownerId, released });
			}
		} catch (error) {
			logger.warn("Failed to release owned browser tabs during dispose", { error: String(error) });
		}
	}

	/**
	 * Turn-settle checkpoint for owned headless browser tabs (issue #8246).
	 * Close tabs idle past `browser.idleCloseSec` as the memory backstop,
	 * then freeze the survivors so idle animated pages stop burning CPU/GPU
	 * while keeping their state for millisecond resume. Scoped to OMP-owned
	 * headless tabs of this session only — relay/CDP/spawned tabs, other
	 * sessions' tabs, and `persist` tabs are never touched. Best-effort:
	 * never throws, so teardown cannot break the event flow.
	 */
	async #settleOwnedBrowserTabs(): Promise<void> {
		const ownerId = this.#eval.getKernelOwnerId();
		if (!ownerId) return;
		try {
			const idleSec = cfgBrowserIdleCloseSec.get(this.settings);
			if (idleSec > 0) {
				const closed = await withTimeout(
					releaseIdleTabsForOwner(ownerId, { idleMs: idleSec * 1000 }),
					3_000,
					"Timed out closing idle browser tabs at turn settle",
				);
				if (closed > 0) {
					logger.debug("Closed idle owned browser tabs at turn settle", { ownerId, closed });
				}
			} else {
				// Idle close disabled at runtime: drop any deadline armed
				// under a previous positive value so it cannot fire stale.
				cancelIdleCloseForOwner(ownerId);
			}
			if (cfgBrowserFreezeOnTurnEnd.get(this.settings)) {
				const frozen = await withTimeout(
					freezeTabsForOwner(ownerId),
					3_000,
					"Timed out freezing owned browser tabs at turn settle",
				);
				if (frozen > 0) {
					logger.debug("Froze owned browser tabs at turn settle", { ownerId, frozen });
				}
			}
		} catch (error) {
			logger.warn("Failed to settle owned browser tabs at turn end", { error: String(error) });
		}
	}

	async #releaseOwnedComputerSessions(ownerId: string | undefined): Promise<void> {
		if (!ownerId) return;
		try {
			await withTimeout(
				releaseComputerSessionsForOwner(ownerId),
				3_000,
				"Timed out releasing native computer session during dispose",
			);
		} catch (error) {
			logger.warn("Failed to release native computer session during dispose", { error: String(error) });
		}
	}

	async #disconnectOwnedMcp(): Promise<void> {
		if (!this.#disconnectOwnedMcpManager) return;
		try {
			await withTimeout(
				this.#disconnectOwnedMcpManager(),
				3_000,
				"Timed out disconnecting owned MCP manager during dispose",
			);
		} catch (error) {
			logger.warn("Failed to disconnect owned MCP manager during dispose", { error: String(error) });
		}
	}

	async #doDispose(options: AgentSessionDisposeOptions = {}): Promise<void> {
		this.beginDispose();
		// Stop cache warming before the drain windows below: an armed tick firing
		// mid-dispose would issue a paid warm request and persist usage into the
		// closing session writer.
		if (this.#cacheWarmer) {
			this.#cacheWarmer.onWarmed = undefined;
			this.#cacheWarmer.onRefreshStart = undefined;
			this.#cacheWarmer.onRefreshEnd = undefined;
			this.#cacheWarmer.cancel();
		}
		// The store confirms it by the time the close below has drained the writes.
		void this.#recordSessionExit(options.reason ?? "dispose");
		this.#cancelExitRecorder?.();
		this.#cancelExitRecorder = undefined;
		this.#cancelFatalRecoveryHint?.();
		this.#cancelFatalRecoveryHint = undefined;
		try {
			await emitSessionShutdownEvent(this.#extensionRunner);
		} catch (error) {
			logger.warn("Failed to emit session_shutdown event", { error: String(error) });
		}

		// Stop fallback extension timers before aborting deferred work they could enqueue.
		this.#fallbackExtensionTimers?.clearAll();
		// A dispose that says `"stop"` stops the turn, also one waiting to retry, so `omp --restore`
		// leaves it ({@link AgentSessionDisposeOptions.ownedJobsEnd}); so does a SIGINT, the user's
		// Ctrl+C in print and JSON mode (or `kill -INT` there and in interactive mode and ACP), a stop
		// as Esc is. RPC mode disposes on no signal: a `kill -INT` there only records the process exit,
		// so `omp --restore` goes on with that turn. Any other dispose cuts it off, so `omp --restore`
		// goes on with it: a turn waiting to retry keeps its failed attempt.
		// When the process is going away for any other postmortem reason but a manual cleanup (its
		// exit, a SIGTERM such as a pod release, a fatal error), a turn still in flight is labeled as
		// interrupted, which `omp --restore` continues: nobody chose that end. A dispose the process
		// lives on after (no reason, or a manual one) gives the platform's own reason, marked as a
		// cut-off. The reason says the kind to a sync subagent of the turn or of a continuation
		// already running.
		const stop = options.ownedJobsEnd === "stop" || options.reason === postmortem.Reason.SIGINT;
		this.#recovery.abortRetry({ cutOff: !stop });
		this.abortCompaction();
		const processEnds = options.reason !== undefined && options.reason !== postmortem.Reason.MANUAL;
		const abortReason = stop
			? plainTurnAbortReason("stop")
			: processEnds
				? INTERRUPTED_TURN_ERROR
				: plainTurnAbortReason("cutOff");
		const postPromptDrain = this.#cancelPostPromptTasks(abortReason);
		this.agent.abort(abortReason);
		try {
			await withTimeout(
				postPromptDrain,
				POST_PROMPT_DRAIN_TIMEOUT_MS,
				"Timed out draining post-prompt tasks during dispose",
			);
		} catch (error) {
			logger.warn("Post-prompt tasks still draining at dispose deadline", { error: String(error) });
		}
		await this.#drainAutolearnCapture();
		await this.#memory.transition;

		const hindsightState = this.getHindsightSessionState();
		const mnemopiState = setMnemopiSessionState(this, undefined);
		// Bound the wait for a just-fired sharpshooter extraction before dropping
		// its subscriptions, so print-mode exits don't cut queued-delta writes.
		const sharpshooterFlushed = flushSharpshooterExtraction(this, options.mnemopiConsolidateTimeoutMs);
		try {
			releaseSharpshooterSession(this);
		} catch (error) {
			logger.warn("Session dispose: Sharpshooter release failed", { error: String(error) });
		}
		const advisorRecorderClosed = this.#advisors.recorderClosed();
		releaseShellSessions(this.sessionManager.getSessionId());
		const results = await Promise.allSettled([
			this.#disposeOwnedAsyncJobs(options.ownedJobsEnd),
			this.#eval.disposeKernels(),
			this.#releaseOwnedBrowserTabs(this.#eval.getKernelOwnerId()),
			this.#releaseOwnedComputerSessions(this.#eval.getKernelOwnerId()),
			this.#disconnectOwnedMcp(),
			advisorRecorderClosed,
			hindsightState?.flushRetainQueue() ?? Promise.resolve(),
			mnemopiState?.dispose({ timeoutMs: options.mnemopiConsolidateTimeoutMs }) ?? Promise.resolve(),
			sharpshooterFlushed,
		]);
		for (const result of results) {
			if (result.status === "rejected") {
				logger.warn("Session dispose subsystem failed during parallel teardown", {
					error: String(result.reason),
				});
			}
		}

		this.#releasePowerAssertion();
		await cleanupEmptyMoveSession(this.sessionManager, this.#movedFromEmptySessionFile);
		this.#movedFromEmptySessionFile = undefined;
		onProviderFallback(this.#providerSessionState, undefined);
		this.#closeAllProviderSessions("dispose");
		this.#maintenance.cancelSpeculation();
		this.setHindsightSessionState(undefined);
		hindsightState?.dispose();

		// A dispose triggered mid-turn (Ctrl-C / timeout / hard-killed subagent)
		// only *signals* the agent loop via the earlier abort(); the loop and the
		// session's fire-and-forget event handlers still unwind asynchronously.
		// Detach the response/SSE interceptors so a late frame cannot re-record
		// into rawSseDebugBuffer, then wait (bounded) for both the core run AND
		// the in-flight event/persistence handlers to settle — the latter can
		// still append the finished message/entries after agent.waitForIdle()
		// alone. Without this the release races the unwind and a disposed session
		// is repopulated with exactly the state we are trying to drop.
		this.agent.setProviderResponseInterceptor(undefined);
		this.agent.setRawSseEventInterceptor(undefined);
		let drained = false;
		try {
			await withTimeout(
				(async () => {
					await this.agent.waitForIdle();
					await this.#drainInFlightEventHandlers();
				})(),
				options.drainTimeoutMs ?? POST_PROMPT_DRAIN_TIMEOUT_MS,
				"Timed out waiting for the active agent run to settle during dispose",
			);
			drained = true;
		} catch (error) {
			logger.warn("Active agent run still settling at dispose deadline", { error: String(error) });
		}
		// The agent turn can finish before the native shell's delayed KILL wave.
		// Keep that wave alive through this session's process teardown, including
		// commands that started under a session id this one has since replaced.
		await Promise.all([drainAbortedShells(this.sessionManager.getSessionId()), this.#bash.drainCancelled()]);
		// Forwarding stays connected through the drain above so a tool that
		// settles inside it still reaches subscribers (issue #18450); detach now
		// so events past the deadline are neither forwarded nor persisted.
		this.#disconnectFromAgent();
		this.#providerBoundary.discardAllImageDescriptionFiles();
		if (this.agent.prepareInputMessages === this.#prepareInputMessages) {
			this.agent.prepareInputMessages = undefined;
		}
		if (this.agent.settleInputMessages === this.#settleInputMessages) {
			this.agent.settleInputMessages = undefined;
		}
		if (this.agent.prepareInputSettlement === this.#prepareInputSettlement) {
			this.agent.prepareInputSettlement = undefined;
		}
		if (this.agent.onInputMessagesEmitted === this.#onInputMessagesEmitted) {
			this.agent.onInputMessagesEmitted = undefined;
		}
		if (this.agent.hasPendingDrainedAside === this.#hasPendingDrainedAside) {
			this.agent.hasPendingDrainedAside = undefined;
		}
		if (this.agent.commitInputThinking === this.#commitInputThinking) {
			this.agent.commitInputThinking = undefined;
		}
		if (this.agent.withInputToolChoice === this.#withTaggedInputToolChoice) {
			this.agent.withInputToolChoice = undefined;
		}
		// beginDispose() drained the rest; this catches registrations made during teardown.
		for (const dispose of this.#disposers.splice(0)) dispose();
		this.#eventListeners = [];
		this.#runStateListeners.clear();
		this.#ircWakeHoldListeners.clear();
		this.#sessionChangeCallbacks.clear();
		// A cold revive sends the newest `session_init` prompt as a fixed prompt and holds nothing, so a session that
		// parks or ends while its base withholds a change stores the prompt that goes out with it: the revive sends
		// what the change's notices said the requests would follow, not the held prompt for good. Beside it goes the
		// base with the settings the change holds, which the revive sends instead should a sync set the change back;
		// and, where the base keeps other bytes in place of the session's live build (a kept restored transcript
		// prompt, one a release kept, a `/tan` clone's copy of its parent's), that build, which the revive's
		// instruction-section notices read the live texts from, as a `/tan` clone's do.
		const withheldPromptBuild = this.#tools.withheldPromptBuild;
		const livePromptBuild = this.#tools.livePromptBuild;
		if (withheldPromptBuild || livePromptBuild) {
			this.#recordModelCallSystemPrompt(withheldPromptBuild ?? this.#tools.baseSystemPrompt, {
				heldChangeBase: this.#tools.withheldSettingsBase,
				livePromptBuild,
			});
		}

		// Event handlers can reopen the append writer while they persist their
		// terminal message; that pipeline has drained (or hit the deadline).
		// Raise the write barrier BEFORE the final close: a handler that
		// outlived the deadline could otherwise enqueue disk work behind the
		// closing tail while we await it, and that work would run against the
		// file after a revival reopens it. The seal also bumps the disk epoch,
		// superseding queued tail work and fencing already-running atomic
		// rewrites at their commit guard; hot-path appends drained above are
		// already durable, and close() (scheduled post-seal) still flushes and
		// closes the writer. A caller that stays open after a failed close seals
		// with keepEntries, so the end of a held close's send leaves the manager's
		// entries too (see SessionManager.seal); after a close that lands, the
		// release below still drops them.
		this.sessionManager.seal({ keepEntries: options.keepTranscriptAfterFailedClose === true });
		let closeError: { error: unknown } | undefined;
		try {
			await this.sessionManager.close();
		} catch (error) {
			closeError = { error };
		}

		// Release retained conversation memory. dispose() is terminal, and every
		// revival path reopens the transcript from disk (AgentLifecycleManager
		// reviver / persisted-revive / `history://`), so the in-memory copy is
		// dead weight from here on. Dropping it lets a parked subagent's session
		// graph shed its heavy payloads even while something else still references
		// the session object. Fixes #8003.
		// A close that failed releases the same: nothing writes a sealed manager's
		// entries, except the send of a transcript a close the store refused for
		// an outage holds (SessionManager.holdsTranscript), which keeps the
		// manager's entries until it lands or ends. A caller that stays open
		// after a failed close (the interactive mode, whose user may still
		// `/export` or `/dump` the session) keeps both copies instead, the
		// manager's also after a held send ends (the keepEntries seal above).
		const keepAll = closeError !== undefined && options.keepTranscriptAfterFailedClose === true;
		if (!keepAll) this.#releaseRetainedSessionMemory({ keepTranscript: this.sessionManager.holdsTranscript() });
		// The edit snapshots go whatever happens to the transcript: `/export` and `/dump` read the transcript, never them.
		this.#releaseEditSnapshots();
		// A run past the deadline may still resolve keys, so the account pools
		// are lifted only once the run has settled: here when it drained,
		// otherwise in the deferred pass below. Each lease lifts only the
		// restriction it installed, never one a revival has installed on the
		// same provider session id since.
		if (drained) this.#accountPoolScope?.release();

		// The deadline does not cancel the drain: a handler parked in a slow
		// extension hook resumes afterwards and would repopulate exactly the
		// state released above. Its disk writes are already dead — the release
		// SEALED the session manager (a revival may reopen the same JSONL
		// through a new manager the moment dispose returns, and this manager
		// must never race that writer) — so re-run only the in-memory reset,
		// and lift the account pools, once the pipeline genuinely settles. The
		// extension runner bounds hook runtime, so this deferred pass is not
		// unbounded.
		if (!drained) {
			void (async () => {
				await this.agent.waitForIdle();
				await this.#drainInFlightEventHandlers();
				if (!keepAll) {
					this.#releaseRetainedSessionMemory({ keepTranscript: this.sessionManager.holdsTranscript() });
				}
				this.#releaseEditSnapshots();
				this.#accountPoolScope?.release();
			})().catch(error => logger.warn("Deferred dispose finalization failed", { error: String(error) }));
		}
		// beginDispose() wrote the queued interrupts and asides to the transcript, but not the deferred wakes, which
		// `flushPending` does not take, and work still unwinding then can queue records after it (an extension aside
		// whose send was still normalizing its images, say). No turn takes them from here, so they are discarded with
		// their receipts, as `/new` discards what the outgoing session leaves.
		this.#settleDiscardedIrcRecords(this.#irc.clearPending(), RECORDS_LEFT_WITH_DISPOSED_SESSION);
		if (closeError) throw closeError.error;
	}

	/**
	 * Drop the in-memory conversation state after the terminal dispose flush. With `keepTranscript`, the
	 * session manager keeps its entries: a close the store refused holds them for a later send.
	 */
	#releaseRetainedSessionMemory(options: { keepTranscript?: boolean } = {}): void {
		this.#releaseQueuedInputReservations();
		this.agent.reset();
		this.#tools.releaseRestoredTranscript();
		this.agent.setAppendOnlyContext(undefined);
		this.rawSseDebugBuffer.clear();
		if (!options.keepTranscript) this.sessionManager.releaseRetainedEntries();
		this.#maintenance.clearPrefixToolCalls();
		// The newest request's arm holds a copy of the messages; the warmer let go of its own at dispose's cancel.
		this.#lastRequestArm = undefined;
	}

	/** Close this session's edit stores after the terminal dispose flush, on every dispose path. */
	#releaseEditSnapshots(): void {
		// Native snapshots (up to 64 MiB per store) behind a small JS wrapper that
		// never pressures a collection into freeing them; nothing reads them after dispose.
		// Closed, and created closed when no call made one yet, so a call still in
		// flight records nothing.
		getEditStore(this).close();
		for (const release of this.#retainedMemoryReleases) release();
	}

	/** Release reservations for queued records the session is about to discard. */
	#releaseQueuedInputReservations(): void {
		const records = [...this.agent.peekSteeringQueue(), ...this.agent.peekFollowUpQueue()];
		this.#releaseTtsrReservations(records);
		this.#discardInputReservations(records);
	}

	#releaseTtsrReservations(messages: AgentMessage[]): void {
		for (const message of messages) {
			if (message.role === "custom" && message.customType === "ttsr-injection") {
				this.#ttsr.releaseDeferredReservationFromDetails(message.details);
			}
		}
	}

	#closeAllProviderSessions(reason: string): void {
		for (const [providerKey, state] of this.#providerSessionState) {
			try {
				state.close();
			} catch (error) {
				logger.warn("Failed to close provider session state", {
					providerKey,
					reason,
					error: String(error),
				});
			}
		}

		this.#providerSessionState.clear();
		this.#sideConversationNotices.clear();
	}

	freshSession(): FreshSessionResult | undefined {
		if (this.isStreaming) return undefined;
		const previousSessionId = this.sessionId;
		const closedProviderSessions = this.#providerSessionState.size;
		this.#closeAllProviderSessions("fresh session");
		this.#freshProviderSessionId = Bun.randomUUIDv7();
		this.#syncAgentSessionId();
		this.#memory.rekeyForCurrentSessionId();
		this.agent.appendOnlyContext?.invalidateForModelChange();
		return {
			previousSessionId,
			sessionId: this.sessionId,
			closedProviderSessions,
		};
	}

	/**
	 * Reset the current conversation in place: drop every message, queued turn,
	 * and pending tool call from the model's context while keeping the session
	 * itself — its id, title, cwd, model, settings, and on-disk transcript all
	 * survive. The next turn is sent with only the base system prompt plus the
	 * project rules/AGENTS.md.
	 *
	 * This is the in-place sibling of {@link newSession}: it reuses the same
	 * conversation-boundary teardown (drop the conversation, rotate provider-side
	 * session state so providers that keep history server-side resume nothing,
	 * re-prime the advisors, and undo any memory promotion) but skips minting a
	 * new session id and opening a fresh transcript file. Unlike
	 * {@link freshSession} (which only rotates provider stream state) it also
	 * clears the conversation.
	 *
	 * Returns `undefined` without mutating anything while a response is
	 * streaming or a foreground bash/python execution is in flight.
	 */
	async resetSessionContext(): Promise<ResetSessionContextResult | undefined> {
		const queued = this.#enterSessionTransition(() => this.resetSessionContext());
		if (queued) return queued;
		using _transition = this.#beginSessionTransition();
		// Refuse while a response streams OR a foreground user bash/python
		// execution is in flight: those complete via recordBashResult()/
		// recordPythonResult(), which append directly to agent.state when not
		// streaming, so a command finishing after the reset would land its output
		// after the boundary and re-enter the supposedly empty context. The
		// sibling boundary op (branchFromBtw) guards on the same predicates.
		if (this.isStreaming || this.isBashRunning || this.isEvalRunning) return undefined;
		const droppedCount = this.agent.state.messages.length;

		// Tear down the same per-turn runtime state that newSession() resets across
		// a conversation boundary, so work scheduled from the pre-reset turn cannot
		// re-enter the cleared context:
		//   - bump #promptGeneration + drain post-prompt tasks so an already-queued
		//     post-prompt continuation (recovery can be scheduled after agent_end
		//     while isStreaming is false) sees a stale generation and skips
		//     (mirrors abort()).
		//   - cancel this agent's async bash/task jobs so their completions can't
		//     re-deliver stale tool output into the cleared conversation
		//     (mirrors newSession()).
		this.#promptGeneration++;
		await this.#cancelPostPromptTasks(plainTurnAbortReason("stop"));
		this.#cancelOwnAsyncJobs(plainTurnAbortReason("stop"));

		// Drop the conversation: messages, queued steers/follow-ups, pending tool
		// calls, and error state. agent.reset() keeps the model and system prompt.
		this.#releaseQueuedInputReservations();
		this.agent.reset();
		// The cached conversation went with it: the next user turn on `auto` classifies its level again.
		this.#models.releaseAutoThinkingLevel();
		// The cleared context is a new transcript: an aside or held message captured for the old one drops
		// its record instead of landing here (mirrors newSession()). The reset has no rollback, so the
		// queued records go with the bump and any end held open for a turn one of them promised settles now.
		this.#sessionGeneration++;
		this.#discardOutgoingIrcRecords(true);
		// Nothing a run prepared for the old transcript carries over into the cleared one.
		this.#preparedRun = undefined;
		this.#pendingNextTurnMessages = [];
		this.#experimentalContextNotesReminder = undefined;
		this.#scheduledHiddenNextTurnGeneration = undefined;
		// Reset the session_stop continuation chain: the queued continuation
		// message is gone with the conversation, but the counters would otherwise
		// carry over, so the next post-reset turn is reported to hooks as part of
		// the old chain and can hit SESSION_STOP_CONTINUATION_CAP early (mirrors
		// abort()/newSession()).
		this.#resetSessionStopContinuationState();

		// Drop checkpoint/rewind runtime state and deferred tool directives
		// alongside the messages that carried them: the checkpoint tool result is
		// gone from agent.state, so an intact #checkpointState would otherwise
		// force a rewind onto the pre-reset transcript on the next turn (mirrors
		// newSession()).
		this.#clearCheckpointRuntimeState();
		this.#clearSessionScopedToolState();
		this.#maintenance.clearPrefixToolCalls();

		// Rotate provider-side session state so a provider that keeps conversation
		// history server-side starts a brand-new exchange rather than resuming the
		// context we just dropped (mirrors freshSession()).
		this.#closeAllProviderSessions("reset context");
		this.#freshProviderSessionId = Bun.randomUUIDv7();
		this.#syncAgentSessionId();
		this.#memory.rekeyForCurrentSessionId();
		this.agent.appendOnlyContext?.invalidateForModelChange();

		// Re-arm the approved-plan reference: the reset dropped the plan-approved
		// prompt/reference from agent.state, so mark it unsent (preserving the
		// path — the plan file on disk is still the active plan) to let
		// #buildPlanReferenceMessage re-read and re-inject it on the next turn.
		// Mirrors the sent-flag reset newSession() and compaction perform after a
		// history rewrite (issue #1246).
		this.#planReferenceSent = false;

		// Re-prime the advisors across the conversation boundary and undo any
		// memory promotion so the next turn rebuilds from the base system prompt.
		this.#advisors.resetSessionState();
		await this.#memory.resetContextForNewTranscript();

		// Record a durable boundary on the persisted branch. The collapsed live
		// transcript and the model-context rebuild start emission after the latest
		// boundary, so a rebuild across a `/clear` (theme change, focus attach,
		// on-disk record and the plain `transcript:true` export path keep the full
		// pre-reset history.
		this.sessionManager.appendResetBoundary();
		// The manager reports a latched persistence failure once. A clear removes
		// its previous hidden warning with the old context. Check only after the
		// boundary append, whose full rewrite may already have recovered.
		if (this.sessionManager.getPersistenceFailure()) this.#queuePersistenceFailureMessage();

		resetCapabilities();
		// The cleared transcript reads no cache entry a restored prompt was kept for: this process's own build goes out.
		this.#tools.leaveRestoredTranscript();
		await this.refreshBaseSystemPrompt();

		return { droppedCount };
	}

	// =========================================================================
	// Read-only State Access
	// =========================================================================

	/** Full agent state */
	get state(): AgentState {
		return this.agent.state;
	}

	/** Current model (may be undefined if not yet selected) */
	get model(): Model | undefined {
		return this.agent.state.model;
	}

	/**
	 * On the first successful response from a lazy-load local model, re-probe its
	 * runtime context window and fold the result into the live session model.
	 *
	 * Discovery snapshots a not-yet-loaded LM Studio model with its architectural
	 * `max_context_length`; the runtime `loaded_context_length` only exists once
	 * the model JIT-loads on the first inference (llama.cpp has the same cold-start
	 * gap for `meta.n_ctx`). A 2xx here means the load completed, so the probe now
	 * returns the window the backend actually serves. Compaction and the context
	 * bar read `agent.state.model` every turn, so `agent.setModel` propagates it
	 * immediately without a provider-session reset (#9001).
	 *
	 * Returns `void` synchronously when nothing is due — the common case — so the
	 * no-callback `#onResponse` fast path stays allocation-free.
	 */
	#maybeRefreshLazyLocalContext(response: ProviderResponseMetadata, model: Model | undefined): void | Promise<void> {
		if (!model || response.status < 200 || response.status >= 300) return;
		const key = `${model.provider}/${model.id}`;
		if (this.#lazyContextRefreshed.has(key)) return;
		if (!this.#modelRegistry.hasLazyRuntimeMetadata(model.provider)) return;
		this.#lazyContextRefreshed.add(key);
		return this.#refreshLazyLocalContext(model);
	}

	async #refreshLazyLocalContext(model: Model): Promise<void> {
		try {
			const refreshed = this.#modelRegistry.fitContextWindow(
				await this.#modelRegistry.refreshSelectedModelMetadata(model),
				this.settings,
			);
			const refreshedRoute = formatModelStringWithRouting(refreshed);
			if (
				this.#requestedModel &&
				formatModelStringWithRouting(this.#requestedModel) === refreshedRoute &&
				refreshed.contextWindow !== this.#requestedModel.contextWindow
			) {
				this.#requestedModel = refreshed;
			}
			const current = this.model;
			// Skip if the route moved mid-stream, or the runtime window matches what the session already holds.
			if (
				!current ||
				formatModelStringWithRouting(current) !== refreshedRoute ||
				refreshed.contextWindow === current.contextWindow
			) {
				return;
			}
			this.agent.refitModel(refreshed);
		} catch (error) {
			logger.debug("Lazy local model context refresh failed", {
				provider: model.provider,
				model: model.id,
				error,
			});
		}
	}

	/**
	 * Model this session's produced work is attributed to. Holds the last model
	 * that actually served while a fallback is armed but unproven, so observers
	 * never credit a run to a candidate that produced nothing.
	 */
	get servingModel(): ServingModel | undefined {
		return this.#recovery.servingModel;
	}

	/**
	 * Install the interactive decision surface for reserve-triggered model changes; it waits for the user mid-turn.
	 *
	 * The wait ends when `signal` aborts even if the dialog itself never settles
	 * — a wedged or signal-deaf UI must not leave the session reported as
	 * blocked after the turn has stopped waiting for it.
	 */
	setUsageFallbackConfirmer(confirmer: UsageFallbackConfirmer | undefined): void {
		this.#usageFallbackConfirmer = confirmer
			? (confirmation, signal) => {
					const abandoned = Promise.withResolvers<boolean>();
					signal.addEventListener("abort", () => abandoned.resolve(false), { once: true });
					return this.waitForUser(
						() => Promise.race([confirmer(confirmation, signal), abandoned.promise]),
						`whether to leave ${confirmation.from} at its coding-plan reserve`,
					);
				}
			: undefined;
	}

	#allowQueuedMessageDrainRetry(): void {
		this.#queuedMessageDrainBlocked = false;
	}

	#reconcileQueuedMessageDrain(): void {
		if (!this.agent.hasQueuedMessages()) {
			this.#queuedMessageDrainBlocked = false;
		}
	}

	/**
	 * The usage check before a continuation's dispatch, ended as `no-queued-input` once `hasInput` reports no queued
	 * input left. With `holdOnly`, it only holds: its answer (a refusal included) neither refuses the run nor marks
	 * the model checked, and no flag of an earlier check survives it, so step 4 of `#admitModelCall` checks afresh.
	 * Its probe's side effects are those of every usage check (`#runUsageAwarePreflight`): a spent route cooled for
	 * its fallback, a reserve approval kept or ended, an unhealthy account's session lease released.
	 */
	async #runQueuedUsageAwarePreflight(
		signal?: AbortSignal,
		hasInput?: () => boolean,
		holdOnly = false,
	): Promise<boolean | "no-queued-input"> {
		const generation = this.#promptGeneration;
		let queue: QueuedUsagePreflight | undefined;
		if (hasInput) {
			const controller = new AbortController();
			const recheck = () => {
				// Pending views include preparation claims. A successful preparation
				// moves its input to delivery custody before notifying listeners.
				if (!controller.signal.aborted && !hasInput() && !this.agent.hasUndeliveredQueuedMessages()) {
					controller.abort();
				}
			};
			queue = { signal: controller.signal, detach: this.agent.onQueueChange(recheck) };
		}
		if (holdOnly) {
			this.#usagePreflightReadyForNextModelCall = false;
			this.#usagePreflightReadyModel = undefined;
		}
		try {
			if (hasInput?.() === false) return "no-queued-input";
			const allowed = await this.#runUsageAwarePreflight(signal, queue?.signal);
			// An interrupted preflight is not a usage denial. Its queue is still
			// owned by the next turn, so it must not block the post-abort drain.
			if (signal?.aborted || this.#promptGeneration !== generation) return false;
			if (queue?.signal.aborted) return "no-queued-input";
			if (holdOnly) return true;
			this.#usagePreflightReadyForNextModelCall = allowed;
			this.#usagePreflightReadyModel = allowed ? this.model : undefined;
			this.#queuedMessageDrainBlocked = !allowed && this.agent.hasQueuedMessages();
			return allowed;
		} catch (error) {
			if (queue?.signal.aborted && !signal?.aborted && this.#promptGeneration === generation) {
				return "no-queued-input";
			}
			if (!signal?.aborted && this.#promptGeneration === generation) {
				if (holdOnly) {
					if (error instanceof ModelCooldownError) return true;
				} else {
					this.#queuedMessageDrainBlocked = this.agent.hasQueuedMessages();
				}
			}
			throw error;
		} finally {
			queue?.detach();
		}
	}

	async #runUsageAwarePreflightForNextModelCall(signal?: AbortSignal): Promise<boolean> {
		// Apply a previous run's requested-model choice before usage admission and prompt preparation. Otherwise a
		// healthy next route could be refused on the old route's reserve, or inherit its model-dependent prompt.
		if (this.#requestedRoutePending && !this.agent.state.isStreaming) await this.#serveRequestedModel();
		const allowed = await this.#runUsageAwarePreflight(signal);
		this.#usagePreflightReadyForNextModelCall = allowed;
		this.#usagePreflightReadyModel = allowed ? this.model : undefined;
		return allowed;
	}

	async #runUsageAwarePreflight(signal?: AbortSignal, queueSignal?: AbortSignal): Promise<boolean> {
		if (signal?.aborted) return false;
		const generation = this.#promptGeneration;

		const controller = new AbortController();
		const onAbort = () => controller.abort(signal?.reason);
		signal?.addEventListener("abort", onAbort, { once: true });
		this.#usagePreflightAbortControllers.add(controller);
		const preflightSignal = queueSignal ? AbortSignal.any([controller.signal, queueSignal]) : controller.signal;
		try {
			while (true) {
				const model = this.model;
				const revision = this.#modelSelectionRevision;
				try {
					// A spent route is cooled, not left: the next run's route hook serves the turn on its fallback.
					const fallbackCommitted = await this.#recovery.maybeApplyUsageAwareFallback(
						preflightSignal,
						this.#usageFallbackConfirmer,
					);
					if (fallbackCommitted) return true;
					if (preflightSignal.aborted || this.#promptGeneration !== generation) return false;
					if (queueSignal && revision !== this.#modelSelectionRevision) continue;
					if (this.model === model || modelsAreEqual(this.model, model)) return true;
				} catch (error) {
					if (preflightSignal.aborted || this.#promptGeneration !== generation) return false;
					if (this.model !== model && !modelsAreEqual(this.model, model)) continue;
					throw error;
				}
			}
		} finally {
			signal?.removeEventListener("abort", onAbort);
			this.#usagePreflightAbortControllers.delete(controller);
		}
	}

	/** Effective thinking level applied to the agent (the resolved level when `auto`). */
	get thinkingLevel(): ThinkingLevel | undefined {
		return this.#models.thinkingLevel;
	}

	/** The selector the user configured: `auto` when auto mode is active, else the effective level. */
	configuredThinkingLevel(): ConfiguredThinkingLevel | undefined {
		return this.#models.configuredThinkingLevel();
	}

	/** True when `auto` thinking mode is active. */
	get isAutoThinking(): boolean {
		return this.#models.isAutoThinking;
	}

	/** The level `auto` resolved to for the current turn (undefined until classified). */
	autoResolvedThinkingLevel(): Effort | undefined {
		return this.#models.autoResolvedThinkingLevel;
	}

	/** Live per-family service tiers (OpenAI / Anthropic / Google). */
	get serviceTierByFamily(): ServiceTierByFamily {
		return this.#models.serviceTierByFamily;
	}

	/** Whether agent is currently streaming a response */
	get isStreaming(): boolean {
		return this.agent.state.isStreaming || this.#promptInFlightCount > 0;
	}

	/**
	 * Fold background results into context until the next deliberate prompt instead of
	 * waking on them. Used when the user ends a background-job wait; a plain `abort` stops
	 * a run, not a wait, so unattended sessions still wake on their own jobs.
	 */
	suppressAutoResumeUntilPrompt(): void {
		this.#advisors.autoResumeSuppressed = true;
		this.#turnSettledSinceUserInterrupt = false;
	}

	/**
	 * Warms the active model's API connection while idle, so the next turn
	 * skips connection setup. Throttled and best effort; no-op mid-turn, where
	 * the pooled socket is busy and a warm-up would open a redundant one, and
	 * while `/pause` holds (see `./connection-prewarm`).
	 */
	prewarmModelConnection(): void {
		const model = this.model;
		if (!model || this.#isDisposed || this.isStreaming) return;
		prewarmUnlessPaused(model);
	}

	get isAborting(): boolean {
		return this.agent.isAborting;
	}

	/**
	 * Wait until streaming, event persistence, and deferred recovery work are fully settled.
	 * Call outside callbacks whose completion the session awaits to avoid waiting on yourself.
	 */
	async waitForIdle(): Promise<void> {
		while (true) {
			await this.agent.waitForIdle();
			// The agent loop stops before abort() finishes unwinding; only its last
			// step schedules the turn that delivers a queued steer (interrupt-and-send).
			await Promise.all(this.#abortUnwinds);
			await this.#advisors.waitForPendingCardEvents();
			// Core subscribers run asynchronously. Retry recovery can still be
			// rewriting entries before it publishes auto_retry_end.
			await this.#drainInFlightEventHandlers();
			await this.#waitForPostPromptRecovery();
			// An abort can finish (and schedule its drain) after the waits above returned.
			if (
				!this.agent.state.isStreaming &&
				this.#inFlightEventHandlers.size === 0 &&
				this.#abortUnwinds.size === 0 &&
				this.#postPromptTasks.size === 0
			) {
				return;
			}
		}
	}
	/** Stop todo reminders from starting extra turns in a single-shot print run. */
	disableStopTimeTodoReminders(): void {
		this.#stopTimeTodoRemindersEnabled = false;
	}

	/**
	 * Prevent advisor notes from starting hidden primary turns while a headless
	 * caller prints and drains the final primary response.
	 */
	prepareForHeadlessAdvisorDrain(): void {
		this.#advisors.prepareForHeadlessAdvisorDrain();
	}

	/**
	 * Wait for active advisor reviews and their emitted card events before a
	 * headless caller disposes the session. Returns `false` and logs work disposal
	 * will abandon when the shared deadline expires or an advisor fails;
	 * `waitThroughRecovery` waits through a failing advisor's fallback recovery and
	 * `strictWithoutDeadline` waits on `strict` advisors past the deadline.
	 */
	waitForAdvisorCatchup(timeoutMs: number, options?: AdvisorCatchupOptions): Promise<boolean> {
		return this.#advisors.waitForAdvisorCatchup(timeoutMs, options);
	}

	async drainAsyncJobDeliveriesForAcp(options?: { timeoutMs?: number }): Promise<boolean> {
		const manager = this.#asyncJobManager;
		if (!manager) return false;
		const ownerFilter = this.#agentId ? { ownerId: this.#agentId } : undefined;
		const before = manager.getDeliveryState(ownerFilter);
		if (before.queued === 0 && !before.delivering) return false;
		const previousAllowAcpAgentInitiatedTurns = this.#allowAcpAgentInitiatedTurns;
		this.#allowAcpAgentInitiatedTurns = true;
		try {
			const drained = await manager.drainDeliveries({ timeoutMs: options?.timeoutMs, filter: ownerFilter });
			const after = manager.getDeliveryState(ownerFilter);
			return drained && (before.queued !== after.queued || before.delivering !== after.delivering);
		} finally {
			this.#allowAcpAgentInitiatedTurns = previousAllowAcpAgentInitiatedTurns;
		}
	}

	/**
	 * Most recent settled assistant message. A classifier-refusal turn pruned
	 * from active context at settle is still reported until the next run
	 * starts, so terminal-outcome consumers (print mode, task executor) see
	 * the refusal error rather than the previous turn — or nothing.
	 */
	getLastAssistantMessage(): AssistantMessage | undefined {
		return this.#prunedTerminalFailure ?? this.#findLastAssistantMessage();
	}
	/** Current effective system prompt blocks (includes any per-turn extension modifications) */
	get systemPrompt(): string[] {
		return this.agent.state.systemPrompt;
	}

	/** Base system prompt blocks the next turn builds on, before any `before_agent_start` override. */
	get baseSystemPrompt(): string[] {
		return this.#tools.baseSystemPrompt;
	}

	/**
	 * The tool session this session was built with. A subagent this session spawns takes its live
	 * inputs from it (`subagentLiveInputs`), and so does the cold revive of such a subagent while this
	 * session is its live parent.
	 */
	get evalToolSession(): ToolSession | undefined {
		return this.#evalToolSession;
	}

	/**
	 * While the base prompt withholds a change (a held settings change, a kept restored transcript prompt), the base
	 * prompt that goes out with it; undefined otherwise. A copy: nothing a caller does to it reaches the session
	 * ({@link SessionTools.withheldPromptBuild}). A `/tan` clone sends it once that change goes out.
	 */
	get withheldPromptBuild(): string[] | undefined {
		return this.#tools.withheldPromptBuild;
	}

	/**
	 * Where the base prompt keeps other bytes in place of this session's live build (a kept restored transcript prompt,
	 * or one a release kept), that build with the base's digest; undefined otherwise. A copy
	 * ({@link SessionTools.livePromptBuild}). A `/tan` clone gets it beside its fixed prompt.
	 */
	get livePromptBuild(): LivePromptBuild | undefined {
		return this.#tools.livePromptBuild;
	}

	/**
	 * The tools the session has once the change its base withholds goes out, at the top level (`active`) or under
	 * `xd://` (`mounted`); its own while it withholds none ({@link SessionTools.toolSetAfterHold}). A `/tan` clone starts
	 * with them, the tools the build it sends lists.
	 */
	toolSetAfterHold(): { enabled: string[]; active: string[]; mounted: string[] } {
		return this.#tools.toolSetAfterHold();
	}

	/**
	 * Keeps a subagent transcript's latest `session_init` on the base prompt and work-pool yield items
	 * its model calls are built from, appending a newer one when either changes: signed thinking is
	 * bound to the system prompt and tools, so cold revival must replay them. A per-turn override is
	 * stored as the base its hook was given, since the revived turn re-runs the hook. `parked` is given
	 * only as the session parks: its `heldChangeBase` while it holds a settings change, its
	 * `livePromptBuild` while its base keeps other bytes in place of its live build (the entry's fields
	 * of those names); a newer entry a model call appends has neither. Transcripts without a
	 * `session_init` are left alone.
	 */
	#recordModelCallSystemPrompt(
		base: string[],
		parked?: { heldChangeBase?: HeldChangeBase; livePromptBuild?: LivePromptBuild },
		items = this.#workPoolYieldItems,
	): void {
		const sessionFile = this.sessionManager.getSessionFile();
		let cached = this.#sessionInit;
		if (!cached || cached.sessionFile !== sessionFile) {
			cached = { sessionFile, init: extractSessionInit(this.sessionManager.getEntries()) };
			this.#sessionInit = cached;
		}
		const { init } = cached;
		if (!init) return;
		const persistedItems = init.workPoolYieldItems ?? [];
		const heldChangeBase = parked?.heldChangeBase;
		const livePromptBuild = parked?.livePromptBuild;
		if (
			base.length === init.systemPrompt.length &&
			base.every((block, index) => block === init.systemPrompt[index]) &&
			items.length === persistedItems.length &&
			items.every(
				(item, index) => item.id === persistedItems[index]?.id && item.index === persistedItems[index]?.index,
			) &&
			(heldChangeBase === undefined || Bun.deepEquals(heldChangeBase, init.heldChangeBase)) &&
			(livePromptBuild === undefined || Bun.deepEquals(livePromptBuild, init.livePromptBuild))
		) {
			return;
		}
		const { heldChangeBase: _earlierBase, livePromptBuild: _earlierBuild, ...kept } = init;
		cached.init = {
			...kept,
			systemPrompt: base,
			workPoolYieldItems: items.length > 0 ? [...items] : undefined,
			...(heldChangeBase ? { heldChangeBase } : undefined),
			...(livePromptBuild ? { livePromptBuild } : undefined),
		};
		this.sessionManager.appendSessionInit(cached.init);
	}

	/** Marks streamed text as committed or buffered for turn-recovery replay decisions. */
	setTextOutputCommitted(committed: boolean): void {
		this.#textOutputCommitted = committed;
	}

	/** Current retry attempt (0 if not retrying) */
	get retryAttempt(): number {
		return this.#recovery.attempt;
	}

	/** Names of tools currently exposed at the top level. */
	getActiveToolNames(): string[] {
		return this.#tools.getActiveToolNames();
	}

	/** Enabled top-level and discoverable tool names. */
	getEnabledToolNames(): string[] {
		return this.#tools.getEnabledToolNames();
	}

	/** Names of dynamic tools mounted under `xd://`. */
	getMountedXdevToolNames(): string[] {
		return this.#tools.getMountedXdevToolNames();
	}

	/** Whether the edit tool is registered in this session. */
	get hasEditTool(): boolean {
		return this.#tools.hasEditTool;
	}

	/** Looks up a registered tool by name. */
	getToolByName(name: string): AgentTool | undefined {
		return this.#tools.getToolByName(name);
	}

	/** Looks up an enabled eval-bridge tool with the session's permission gate applied. */
	getToolForEvalBridge(name: string): AgentTool | undefined {
		return this.#tools.getToolForEvalBridge(name);
	}

	/**
	 * Why a call to the tool or `xd://` device `name` is refused while a held settings change keeps it listed
	 * ({@link SessionTools.heldToolRefusal}); undefined when calls to it run.
	 */
	heldToolRefusal(name: string): string | undefined {
		return this.#tools.heldToolRefusal(name);
	}

	/** Names currently authorized through the eval bridge. */
	getEvalBridgeToolNames(): string[] {
		return this.#tools.getEvalBridgeToolNames();
	}

	/** Eval tool names frozen into the provider-visible eval description (see {@link SessionTools.advertisedEvalToolNames}). */
	getAdvertisedEvalToolNames(): readonly string[] {
		return this.#tools.advertisedEvalToolNames;
	}

	/** Whether a registry entry came from a built-in factory. */
	hasBuiltInTool(name: string): boolean {
		return this.#tools.hasBuiltInTool(name);
	}

	/**
	 * Re-resolves settings-gated tools (built-in `*.enabled` toggles, eval backends,
	 * image/speech generation, `tools.xdev`) against live settings and refreshes the
	 * prompt once (`refreshPrompt: false` refreshes only if the tool set changed). The
	 * SDK runs it whenever a gating setting changes, passing the change, which holds
	 * the reapply on a bound prompt (see {@link SessionTools.reconcileBuiltinTools});
	 * other runtime owners may call it after changing an input the gate reads.
	 */
	reconcileBuiltinTools(options?: { refreshPrompt?: boolean } & SettingsChangeOptions): Promise<void> {
		return this.#tools.reconcileBuiltinTools(options);
	}

	/** Updates source provenance when a live registry entry is replaced or restored. */
	setToolBuiltIn(name: string, builtIn: boolean): void {
		this.#tools.setToolBuiltIn(name, builtIn);
	}

	/** Whether the live registry entry is owned by the RPC host. */
	hasRpcHostTool(name: string): boolean {
		return this.#tools.hasRpcHostTool(name);
	}

	/** Whether the current MCP entry came from the manager snapshot. */
	hasMCPManagerTool(name: string): boolean {
		return this.#tools.hasMCPManagerTool(name);
	}

	/** Restores manager ownership after a lifecycle registration rollback. */
	setMCPManagerTool(name: string, managerOwned: boolean): void {
		this.#tools.setMCPManagerTool(name, managerOwned);
	}

	/** Current extension-owned MCP entry retained across manager refreshes. */
	getExtensionMCPTool(name: string): AgentTool | undefined {
		return this.#tools.getExtensionMCPTool(name);
	}

	/** Updates extension MCP ownership after a lifecycle registration commit or rollback. */
	setExtensionMCPTool(name: string, tool: AgentTool | undefined): void {
		this.#tools.setExtensionMCPTool(name, tool);
	}

	/** Runs a registry/presentation mutation in this session's shared queue. */
	runToolRegistryMutation<T>(mutation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
		return this.#tools.runToolRegistryMutation(mutation, signal);
	}

	/** Names of every registered tool. */
	getAllToolNames(): string[] {
		return this.#tools.getAllToolNames();
	}

	/** Full metadata for every registered tool, including source provenance (backs `getAllTools()`). */
	getAllToolInfos(): ToolInfo[] {
		return this.#tools.getAllToolInfos();
	}

	/** Installs and activates the ephemeral vibe tool set. */
	activateVibeTools(baseToolNames: string[]): Promise<void> {
		return this.#tools.activateVibeTools(baseToolNames);
	}

	/** Uninstalls vibe tools and activates the replacement set. */
	deactivateVibeTools(nextToolNames: string[]): Promise<void> {
		return this.#tools.deactivateVibeTools(nextToolNames);
	}

	/** Removes vibe tools without restoring a source-session snapshot. */
	removeVibeToolsPreservingActive(): Promise<void> {
		return this.#tools.removeVibeToolsPreservingActive();
	}

	#resolveActiveEditMode(): EditModeSetting {
		return this.#tools.resolveActiveEditMode();
	}

	/** Enabled MCP tools in their current presentation partition. */
	getSelectedMCPToolNames(): string[] {
		return this.#tools.getSelectedMCPToolNames();
	}

	/** Rediscovers reloadable skills and refreshes prompt metadata; `rediscover` re-emits `resources_discover`. */
	refreshSkills(options?: RefreshSkillsOptions): Promise<void> {
		return this.#tools.refreshSkills(options);
	}

	/** Rediscovers skills without rebuilding the system prompt's skill list. */
	reloadSkills(): Promise<void> {
		return this.#tools.reloadSkills();
	}

	/**
	 * This session as the holder `skill://`, `/skill:` and autoload rediscover through when a skill
	 * goes stale: a reloadable session refreshes its skills (also when the plugin registries replaced
	 * a skill's install), a fixed list (a subagent's) re-points the entries whose files are gone and
	 * stores the result, and concurrent misses share one pass. A reloadable session also
	 * rediscovers, at most once per interval, for a name it has no skill for.
	 */
	skillRediscoveryHost(): SkillRediscoveryHost {
		const reloadable = this.#tools.skillsReloadable;
		return {
			skills: this.skills,
			refreshSkills: reloadable
				? async () => {
						await this.refreshSkills();
						return this.skills;
					}
				: undefined,
			replaceSkills: reloadable ? undefined : skills => this.#tools.replaceSkills(skills),
			shareRediscovery: rediscover => this.#tools.shareSkillRediscovery(rediscover),
			rediscoverForUnknownName: reloadable ? () => this.#tools.rediscoverSkillsForUnknownName() : undefined,
			settings: this.settings,
			cwd: this.sessionManager.getCwd(),
			extensionRoots: this.effectiveExtensionRoots,
		};
	}

	/**
	 * Rediscovers skills and file-based slash commands for the current cwd, rebuilds the
	 * system prompt, and notifies command-metadata listeners (TUI autocomplete, RPC/ACP
	 * command lists). Serialized so overlapping reloads apply in call order. Always
	 * re-emits `resources_discover`: its callers (cwd change, `/reload-plugins`, extension-source
	 * edits) all change which directories extensions contribute. A refresh a settings change
	 * started passes `settingsChange`, which holds the prompt rebuild on a bound prompt (see
	 * {@link SessionTools.refreshSkills}).
	 */
	refreshSkillsAndCommands(options?: SettingsChangeOptions): Promise<void> {
		const refresh = this.#skillsAndCommandsRefresh
			.catch(() => {})
			.then(async () => {
				resetCapabilities();
				this.#slashCommands = await loadSlashCommands({
					cwd: this.sessionManager.getCwd(),
					extensionRoots: this.effectiveExtensionRoots,
				});
				// Resets the capability cache again, rediscovers skills, rebuilds the prompt,
				// and fires the command-metadata notification after both lists are current.
				await this.#tools.refreshSkills({ ...options, rediscover: true });
			});
		this.#skillsAndCommandsRefresh = refresh;
		return refresh;
	}

	/**
	 * One-time post-`session_start` `resources_discover` emission. Called by
	 * every mode's extension-lifecycle init right after `session_start` fires.
	 */
	discoverStartupSkillPaths(): Promise<void> {
		return this.#tools.discoverStartupSkillPaths();
	}

	/** Selects enabled tools, ignoring names absent from the registry. */
	setActiveToolsByName(toolNames: string[]): Promise<void> {
		return this.#tools.setActiveToolsByName(toolNames);
	}

	/**
	 * Restores an exact top-level versus `xd://` tool partition. With `settingsChange` on a bound prompt the reapply is
	 * held (see {@link SessionTools.setActiveToolPresentation}).
	 */
	setActiveToolPresentation(
		toolNames: string[],
		mountedToolNames: string[],
		forcePromptRefresh = false,
		signal?: AbortSignal,
		options?: SettingsChangeOptions,
	): Promise<void> {
		return this.#tools.setActiveToolPresentation(toolNames, mountedToolNames, forcePromptRefresh, signal, options);
	}

	/** Restores a non-MCP presentation snapshot plus the MCP selection and non-built-in tools registered after it. */
	restoreNonMCPToolPresentation(
		nonMCPToolNames: string[],
		nonMCPMountedToolNames: string[],
		registeredToolNames: readonly string[],
	): Promise<void> {
		return this.#tools.restoreNonMCPToolPresentation(nonMCPToolNames, nonMCPMountedToolNames, registeredToolNames);
	}

	/** Current enabled eval prelude definitions. */
	getEvalPreludes(): readonly EvalPreludeDefinition[] {
		return this.#getEvalPreludes?.() ?? [];
	}

	/** Eval preludes frozen into the provider-visible prompt (see {@link SessionTools.advertisedEvalPreludes}). */
	getAdvertisedEvalPreludes(): readonly EvalPreludeDefinition[] {
		return this.#tools.advertisedEvalPreludes;
	}

	/**
	 * User-tagged model agents frozen into the task description (see
	 * {@link SessionTools.advertisedSessionAgents}). Later tags ride a hidden
	 * notice so the provider cache prefix stays intact.
	 */
	getAdvertisedSessionAgents(): readonly AgentDefinition[] {
		return this.#tools.advertisedSessionAgents;
	}

	/**
	 * Discovered agents frozen into the task description (see
	 * {@link SessionTools.advertisedDiscoveredAgents}). A later rescan rides a
	 * hidden notice so the provider cache prefix stays intact.
	 */
	getAdvertisedDiscoveredAgents(): readonly AgentDefinition[] | undefined {
		return this.#tools.advertisedDiscoveredAgents;
	}

	/**
	 * Per-call model approvals frozen into the task and eval descriptions (see
	 * {@link SessionTools.advertisedPerCallModels}). A later change rides a
	 * hidden notice so the provider cache prefix stays intact.
	 */
	getAdvertisedPerCallModels(): PerCallModelAdvertisement | undefined {
		return this.#tools.advertisedPerCallModels;
	}

	/** Cancels the local rollout-memory startup owned by this session. */
	cancelLocalMemoryStartup(): void {
		this.#memory.cancelLocalMemoryStartup();
	}

	/** Starts a new local rollout-memory generation and cancels its predecessor. */
	beginLocalMemoryStartup(): AbortSignal {
		return this.#memory.beginLocalMemoryStartup();
	}

	/** Releases the local startup slot if `signal` still owns it. */
	endLocalMemoryStartup(signal: AbortSignal): void {
		this.#memory.endLocalMemoryStartup(signal);
	}

	/** Apply the backend; cwd rebinding can skip Mnemopi auto-retention while still draining writes. */
	applyMemoryBackend(options: { retainMnemopi?: boolean } = {}): Promise<void> {
		if (!this.memoryEnabled) return Promise.resolve();
		return this.#memory.applyMemoryBackend(options);
	}

	/** Resolves once every memory-setting edit so far, and the backend transitions it started, has settled. */
	settleMemoryBackend(): Promise<void> {
		return this.#memory.settle();
	}

	/**
	 * The recall the memory backend adopted that the conversation carries itself: as a hidden `memory-recall` message
	 * (each request sends it where its context lacks it), or as the system prompt's own last block (each prompt build
	 * appends it). A prompt build leaves it out of the memory instructions.
	 */
	get memoryRecall(): ConversationRecall | undefined {
		return this.#memory.recall;
	}

	/**
	 * Withdraws the recall the conversation carries and the reports of what changed in a reused
	 * recall's memories, after the backend's recall was reset (`/memory clear`, a rebuilt Hindsight state), then
	 * rebuilds the base prompt: no later request sends them again, and the rebuild asks the backend for its whole
	 * memory instructions. A rebuild for the memory settings a rebuilt state took in is held on a bound prompt
	 * ({@link SessionMemory.withdrawRecall}).
	 */
	withdrawMemoryRecall(): Promise<void> {
		return this.#memory.withdrawRecall();
	}

	/**
	 * The hidden messages a model call must carry that its context lacks, decided from the call's own context:
	 * - served-model switch notices ready for the next request. They never enter the queues that start a turn;
	 * - the conversation's hidden recall ({@link memoryRecall}) where neither the system prompt nor a
	 *   `memory-recall` message holds it: a branch the delivered message is not on (`/tree` to before it), a
	 *   compaction that summarized it (before the turn or between its tool calls) and an older recall the context
	 *   holds in its place each leave it out;
	 * - each report of what changed in a reused recall's memories that no `memory-recall-changes` message in the
	 *   context holds;
	 * - the approved-plan reference a compaction re-armed after the turn was prepared (the turn's own pre-prompt
	 *   compaction, one between its tool calls), which would otherwise wait for the next prompt;
	 * - the plan, goal and vibe mode instructions of an active mode where no message of their kind is in the context
	 *   but the current branch carried one since its last `/clear` (a compaction summarized it): a turn whose history
	 *   never carried one, such as one an extension started before any prompt, gets none, as the prompt path adds
	 *   them at each prompt ({@link #branchCarriesCustomMessage}, {@link #branchCarriesVibeModeNote});
	 * - the notices of what changed since the prompt the model holds that the context no longer tells it, the top-level
	 *   tools and `xd://` devices included ({@link SessionTools.missingContextNotices}).
	 * The call sends them after its newest content, and later calls replay them from there.
	 */
	async #missingContextMessages(
		context: AgentContext,
		preview?: PreparedMemoryRecall,
		promptOwner?: PreparedInputContext,
	): Promise<AgentMessage[]> {
		const missing: AgentMessage[] = [];
		// The request rebuilds provisional notices from their surviving owners.
		// The queued previews are not history and must not trigger a removal.
		const byType = customMessagesByType(context.messages);
		const carriedFallbackNotices = byType.get(MODEL_FALLBACK_NOTICE_TYPE);
		for (const notice of this.#pendingNextTurnMessages) {
			if (notice.customType === MODEL_FALLBACK_NOTICE_TYPE && !carriedFallbackNotices?.includes(notice)) {
				missing.push(notice);
			}
		}
		const agentNotices = byType.get(SESSION_AGENT_NOTICE_TYPE);
		if (agentNotices?.some(message => this.#previewModelNotices.has(message))) {
			byType.set(
				SESSION_AGENT_NOTICE_TYPE,
				agentNotices.filter(message => !this.#previewModelNotices.has(message)),
			);
		}
		const recall = preview ? preview.hiddenRecall : this.#memory.hiddenRecall;
		if (
			recall &&
			!customMessagesOf(byType, MEMORY_RECALL_MESSAGE_TYPE).some(message => message.content === recall) &&
			!context.systemPrompt.some(block => block.includes(recall))
		) {
			missing.push({
				role: "custom",
				customType: MEMORY_RECALL_MESSAGE_TYPE,
				content: recall,
				display: false,
				attribution: "agent",
				timestamp: Date.now(),
			});
		}
		const recallChanges = preview ? preview.recallChanges : this.#memory.recallChanges;
		const newestChanges = recallChanges.at(-1);
		if (newestChanges) {
			const carried = new Set<unknown>(
				customMessagesOf(byType, MEMORY_RECALL_CHANGES_MESSAGE_TYPE).map(message => message.content),
			);
			for (const report of recallChanges) {
				if (carried.has(report.content)) continue;
				missing.push({
					role: "custom",
					customType: MEMORY_RECALL_CHANGES_MESSAGE_TYPE,
					content: report.content,
					// With every report in the context again, the memories still current are the newest report's.
					details: newestChanges.details,
					display: false,
					attribution: "agent",
					timestamp: Date.now(),
				});
			}
		}
		const approval = this.#pendingPlanApproval();
		if (
			approval &&
			!byType
				.get(PLAN_MODE_REFERENCE_MESSAGE_TYPE)
				?.some(message => this.#unrecordedPlanReferences.get(message) === approval)
		) {
			const planReference = await this.#buildPlanReferenceMessage(approval);
			if (planReference) missing.push(planReference);
		}
		const enabledToolNames = this.getEnabledToolNames();
		if (!byType.has(PLAN_MODE_CONTEXT_MESSAGE_TYPE)) {
			const planMode = await this.#buildPlanModeMessage(enabledToolNames);
			if (planMode && this.#branchCarriesCustomMessage(PLAN_MODE_CONTEXT_MESSAGE_TYPE)) missing.push(planMode);
		}
		if (!byType.has(GOAL_MODE_CONTEXT_MESSAGE_TYPE)) {
			const goalMode = this.#buildGoalModeMessage();
			if (goalMode && this.#branchCarriesCustomMessage(GOAL_MODE_CONTEXT_MESSAGE_TYPE)) missing.push(goalMode);
		}
		if (!byType.has(VIBE_MODE_CONTEXT_MESSAGE_TYPE)) {
			const vibeMode = this.#buildVibeModeMessage();
			if (vibeMode && this.#branchCarriesVibeModeNote()) missing.push(vibeMode);
		}
		const overrideBase =
			promptOwner && promptOwner.systemPrompt !== promptOwner.baseSystemPrompt
				? promptOwner.baseSystemPrompt
				: undefined;
		missing.push(...this.#tools.missingContextNotices(byType, context.systemPrompt, enabledToolNames, overrideBase));
		const model = this.model;
		if (model && isAppendOnlyModel(model)) {
			const { appendOnlyPrompt } = this.#tools;
			const change = appendOnlyPrompt.change(model, context.systemPrompt, context.messages);
			if (change) missing.push(change);
			const addition = this.#appendOnlyResponses.addition(model, context.tools ?? [], context.messages);
			if (addition) missing.push(addition);
			context.systemPrompt = appendOnlyPrompt.leading(model) ?? context.systemPrompt;
		}
		return missing;
	}

	/**
	 * Whether the current branch since its newest context reset (`/clear`) holds a `custom_message` entry of
	 * `customType`: a mode note its history carried, which a context without one lost to a compaction. Scans from the
	 * newest entry; a note goes out at each prompt, so a hit is near the end.
	 */
	#branchCarriesCustomMessage(customType: string): boolean {
		const branch = this.sessionManager.getBranchView();
		for (let index = branch.length - 1; index >= 0; index--) {
			const entry = branch[index];
			if (entry.type === "reset_boundary") return false;
			if (entry.type === "custom_message" && entry.customType === customType) return true;
		}
		return false;
	}

	/**
	 * Whether the current branch since its newest context reset (`/clear`) carried a vibe mode note. The note is never
	 * persisted, so the record is the entry the newest one went out after ({@link #vibeModeNoteSentAfter}): the branch
	 * holds it and grows past it.
	 */
	#branchCarriesVibeModeNote(): boolean {
		const after = this.#vibeModeNoteSentAfter;
		if (after === undefined) return false;
		const branch = this.sessionManager.getBranchView();
		for (let index = branch.length - 1; index >= 0; index--) {
			const entry = branch[index];
			if (entry.id === after) return index < branch.length - 1;
			if (entry.type === "reset_boundary") return false;
		}
		return after === null && branch.length > 0;
	}

	/**
	 * Rebuilds the stable base prompt, optionally discarding a stale asynchronous rebuild. A rebuild a settings
	 * change started passes `settingsChange`, which holds it on a bound prompt, and one that finishes such a change,
	 * or this process's startup, in the background passes `joinsHeldChange`, which joins a held one or the kept
	 * restored transcript prompt (see {@link SessionTools.refreshBaseSystemPrompt}).
	 */
	refreshBaseSystemPrompt(commitIf?: () => boolean, options?: BasePromptRebuildOptions): Promise<void> {
		return this.#tools.refreshBaseSystemPrompt(commitIf, options);
	}

	/**
	 * Holds a settings change on a bound prompt that alters what an active tool declares, whatever setting it is
	 * (see {@link SessionTools.holdToolDeclarationChange}).
	 */
	holdToolDeclarationChange(settingsChange: readonly SettingChange[]): Promise<void> {
		return this.#tools.holdToolDeclarationChange(settingsChange);
	}

	/** Replaces connected MCP tools and enables them immediately. */
	refreshMCPTools(mcpTools: CustomTool[]): Promise<void> {
		return this.#tools.refreshMCPTools(mcpTools);
	}

	/**
	 * Feeds instructions from MCP servers the host connects outside the session's
	 * own manager (ACP `session/new.mcpServers`) into the "## MCP Server
	 * Instructions" prompt section. Takes effect on the next prompt rebuild, which
	 * {@link refreshMCPTools} triggers when the instructions changed.
	 */
	setMcpServerInstructionsSource(source: (() => Map<string, string> | undefined) | undefined): void {
		this.#setMcpServerInstructionsSource?.(source);
	}

	/** Makes turns wait, bounded, for in-flight MCP discovery before building their system prompt. */
	setPendingMCPDiscovery(discovery: Promise<void>): void {
		const settled = () => {
			if (this.#pendingMCPDiscovery === pending) this.#pendingMCPDiscovery = undefined;
		};
		const pending = discovery.then(settled, settled);
		this.#pendingMCPDiscovery = pending;
	}

	/** Bind startup-deferred extensions on the first {@link loadDeferredExtensions} call. */
	setDeferredExtensionLoader(load: () => Promise<void>): void {
		this.#deferredExtensionLoader = load;
	}

	/** Whether startup-deferred extensions are still unbound (loading or not yet started). */
	get hasPendingDeferredExtensions(): boolean {
		return this.#deferredExtensionLoader !== undefined || this.#deferredExtensionLoad !== undefined;
	}

	/**
	 * Start binding the startup-deferred extensions (once) and resolve when they
	 * are live; never rejects. Resolves at once when none are pending, and inside
	 * the load itself so a deferred extension's `session_start` handler that sends
	 * a message cannot wait on its own load.
	 */
	loadDeferredExtensions(): Promise<void> {
		if (deferredExtensionLoadScope.getStore()) return Promise.resolve();
		const load = this.#deferredExtensionLoader;
		if (load) {
			this.#deferredExtensionLoader = undefined;
			const pending = deferredExtensionLoadScope
				.run(true, load)
				.then(
					() => this.#notifyCommandMetadataChanged(),
					(error: unknown) => {
						logger.error("Deferred extension load failed", {
							error: error instanceof Error ? error.message : String(error),
						});
					},
				)
				.finally(() => {
					if (this.#deferredExtensionLoad === pending) this.#deferredExtensionLoad = undefined;
				});
			this.#deferredExtensionLoad = pending;
		}
		return this.#deferredExtensionLoad ?? Promise.resolve();
	}

	/** Replaces host-owned RPC tools before the next model call. */
	refreshRpcHostTools(rpcTools: AgentTool[]): Promise<void> {
		return this.#tools.refreshRpcHostTools(rpcTools);
	}

	/** Whether compaction or manual handoff is active, for prompt admission and UI queuing. */
	get isCompacting(): boolean {
		return this.#maintenance.isCompacting;
	}

	/** Background speculative-compaction state, for UI indicators. */
	get compactionSpeculation(): "idle" | "running" | "armed" {
		return this.#maintenance.speculationState;
	}
	/** Strip image content from the current branch and persist the rewrite. */
	dropImages(): Promise<{ removed: number; tokensFreed: number }> {
		return this.#maintenance.dropImages();
	}

	/** Reduce stored context with the selected shake strategy. */
	shake(mode: ShakeMode, opts: { config?: ShakeConfig; signal?: AbortSignal } = {}): Promise<ShakeResult> {
		return this.#inLogContext(() => this.#maintenance.shake(mode, opts));
	}

	/** Compact the active session history. */
	compact(customInstructions?: string, options?: CompactOptions): Promise<CompactionResult> {
		return this.#inLogContext(() => this.#maintenance.compact(customInstructions, options));
	}

	/** Cancel active manual, automatic, and handoff maintenance, preserving an optional source reason. */
	abortCompaction(reason?: unknown): void {
		void this.#maintenance.abortCompaction(reason);
	}

	/** Trigger idle compaction through the automatic maintenance flow. */
	async runIdleCompaction(): Promise<void> {
		// A pending async wake means the session is waiting, not idle: a
		// background job (bash/task) owned by this agent re-wakes the loop when it
		// completes, and the async-result delivery continues the run. Idle
		// compaction is a stop-time pass like the todo reminder and session_stop
		// hook — defer it until the session is fully idle so the resumed turn
		// keeps its context (the async settle, or the threshold path, compacts if
		// still needed).
		if (this.#hasPendingAsyncWake()) return;
		// The compaction request reads the warm prefix itself and then rewrites
		// history; a warm replay racing a slow summary would be paid for nothing.
		// A streaming session owns a live run whose warming must survive.
		if (!this.isStreaming && !this.isCompacting) this.#cacheWarmer?.cancel();
		await this.#inLogContext(() => this.#maintenance.runIdleCompaction());
	}

	/** Override cache warming for this session only, never writing config.yml; returns the effective mode. */
	setCacheWarmingMode(mode: CacheWarmingMode): CacheWarmingMode {
		cfgProvidersCacheWarming.override(this.settings, mode);
		return cfgProvidersCacheWarming.get(this.settings);
	}

	/** Toggle automatic compaction. `persist` saves it to global config; the default applies a session-scoped override. */
	setAutoCompactionEnabled(enabled: boolean, persist = false): void {
		this.#maintenance.setAutoCompactionEnabled(enabled, persist);
	}

	/** Whether automatic compaction is enabled. */
	get autoCompactionEnabled(): boolean {
		return this.#maintenance.autoCompactionEnabled;
	}

	/**
	 * Whether idle-flush tasks, auto-continuations, or other short-lived
	 * post-prompt work are pending.  True in the brief window after
	 * `session.prompt()` returns but before a scheduled background delivery
	 * (e.g. an async-job result) has finished its own streaming turn.
	 * Loop-mode and similar auto-submit paths should treat this as a block
	 * to avoid racing against the delivery turn.
	 */
	get hasPostPromptWork(): boolean {
		return this.#postPromptTasks.size > 0;
	}

	/** Register post-prompt work in tests without driving a full agent turn. */
	trackPostPromptTaskForTests(task: Promise<unknown>): void {
		if (!isBunTestRuntime()) throw new Error("trackPostPromptTaskForTests is test-only");
		this.#trackPostPromptTask(task);
	}

	/** All messages including custom types like BashExecutionMessage */
	get messages(): AgentMessage[] {
		return this.agent.state.messages;
	}

	/** Latest image attachments addressable by tools as `Image #N` or `attachment://N`. */
	getImageAttachments(): ImageAttachmentEntry[] {
		return this.#providerBoundary.getImageAttachments();
	}

	/** The stored context as `model` reads it; `measureOnly` for a build that does not become the agent's context. */
	buildDisplaySessionContext(
		model = this.model,
		options?: Pick<SessionContextBuildOptions, "measureOnly">,
	): SessionContext {
		return this.#withEvalStateContext(this.#providerBoundary.buildDisplaySessionContext(model, options));
	}

	/** Snapshots a rebuild appended that no session entry records yet. */
	readonly #unpersistedEvalStateContexts = new WeakSet<AgentMessage>();

	#withEvalStateContext(context: SessionContext): SessionContext {
		const evalStateContext = this.#buildEvalStateContextMessage(context.messages);
		if (!evalStateContext) return context;
		this.#unpersistedEvalStateContexts.add(evalStateContext);
		return { ...context, messages: [...context.messages, evalStateContext] };
	}

	/**
	 * Make a rebuilt display context the live history. A snapshot the rebuild
	 * appended is persisted first, at the slot this process sends it from, so a
	 * resumed process rebuilds the same request prefix. Revisiting a tree node
	 * finds the snapshot an earlier visit persisted under it and moves onto
	 * that entry instead, so browsing the tree adds no duplicates.
	 */
	replaceMessagesFromSessionContext(messages: AgentMessage[]): void {
		this.#persistRebuiltEvalStateContext(messages);
		this.agent.replaceMessages(messages);
	}

	/** Persist the snapshot a rebuild appended to `messages`, if any; see {@link replaceMessagesFromSessionContext}. */
	#persistRebuiltEvalStateContext(messages: AgentMessage[]): void {
		const tail = messages.at(-1);
		if (!tail || !isEvalStateContext(tail) || !this.#unpersistedEvalStateContexts.delete(tail)) return;
		const leafId = this.sessionManager.getLeafId();
		const persisted = leafId
			? this.sessionManager
					.getChildren(leafId)
					.find(
						entry =>
							entry.type === "custom_message" &&
							entry.customType === tail.customType &&
							entry.content === tail.content,
					)
			: undefined;
		if (persisted) this.sessionManager.branch(persisted.id);
		else this.#appendEvalStateContextEntry(tail);
	}

	/** Persist the snapshot at the tail where this process sends it, without rebuilding the prefix. */
	#appendLiveEvalStateContext(): void {
		const message = this.#buildEvalStateContextMessage(this.agent.state.messages);
		if (!message) return;
		this.#appendEvalStateContextEntry(message);
		this.agent.appendMessage(message);
	}

	#appendEvalStateContextEntry(message: CustomMessage): void {
		this.sessionManager.appendCustomMessageEntry(
			message.customType,
			message.content,
			message.display,
			undefined,
			message.attribution,
			message.timestamp,
		);
	}

	/**
	 * Eval runtime snapshot to append after `messages`, or `undefined` when there
	 * is nothing to report or `messages` already ends its eval activity with this
	 * exact snapshot (a persisted one from an earlier process stays at its slot).
	 */
	#buildEvalStateContextMessage(messages: AgentMessage[]): CustomMessage | undefined {
		const session = this.#evalToolSession;
		if (!session) return undefined;
		const historyHasEval = this.sessionManager
			.getBranch()
			.some(entry => entry.type === "message" && isEvalActivity(entry.message));
		const content = formatEvalStateContext(session, { historyHasEval });
		if (!content) return undefined;
		for (let index = messages.length - 1; index >= 0; index--) {
			const message = messages[index];
			if (isEvalStateContext(message)) {
				if (message.content === content) return undefined;
				break;
			}
			if (isEvalActivity(message)) break;
		}
		return {
			role: "custom",
			customType: EVAL_STATE_CONTEXT_TYPE,
			content,
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		};
	}

	/**
	 * Transcript for TUI display. Full history is kept for export/resume-style
	 * callers; live chat can collapse compacted history to keep the hot render
	 * surface bounded. Display-only — NEVER feed the result to
	 * `agent.replaceMessages` or a provider.
	 */
	buildTranscriptSessionContext(options?: TranscriptSessionContextOptions): SessionContext {
		return this.#providerBoundary.buildTranscriptSessionContext(options);
	}

	#obfuscateTextForProvider(text: string | undefined): string | undefined {
		return this.#providerBoundary.obfuscateText(text);
	}

	#obfuscatePreparationForProvider(preparation: CompactionPreparation): CompactionPreparation {
		return this.#providerBoundary.obfuscateCompactionPreparation(preparation);
	}

	#deobfuscateFromProvider(text: string): string {
		return this.#providerBoundary.deobfuscateText(text);
	}

	#deobfuscatedProviderTextReadyForDelta(text: string): string {
		return this.#providerBoundary.deobfuscateDelta(text);
	}

	#convertToLlmForSideRequest(messages: AgentMessage[]): Message[] {
		return this.#providerBoundary.convertToLlmForSideRequest(messages);
	}

	/**
	 * Convert session messages using the same pre-LLM pipeline as the active
	 * session, for a request to `model` (the active model by default): each
	 * snapcompact archive is the view that model may read, swapped in a copy,
	 * and the images go out as that model reads them.
	 */
	async convertMessagesToLlm(messages: AgentMessage[], signal?: AbortSignal, model = this.model): Promise<Message[]> {
		const readable = model ? await this.#maintenance.messagesForModel(messages, model) : messages;
		return filterAppendOnlyMessages(await this.#providerBoundary.convertMessagesToLlm(readable, signal, model), model);
	}

	/**
	 * `messages` as a request's context sends them, before the extensions' `context` hooks read it: without the
	 * instruction-section notices of a restored transcript prompt the session released
	 * ({@link SessionTools.withoutReleasedSectionNotices}).
	 */
	withoutReleasedSectionNotices(messages: AgentMessage[]): AgentMessage[] {
		const filtered = this.#tools.withoutReleasedSectionNotices(messages);
		const model = this.model;
		return model && isAppendOnlyModel(model) ? this.#appendOnlyResponses.filter(filtered, model) : filtered;
	}

	/** Apply session-level stream hooks to a direct side request. */
	prepareSimpleStreamOptions(options: SimpleStreamOptions, provider = "anthropic"): SimpleStreamOptions {
		return this.#providerBoundary.prepareSimpleStreamOptions(options, provider);
	}

	/**
	 * Cache identity for the main loop and side requests that reuse its context:
	 * the agent's explicit key, else the Task family key (persisted header copy,
	 * then the session stash) when `model` opts into shared prompt caching.
	 */
	getPromptCacheKeyForModel(model: CatalogPolicyInputs | undefined): string | undefined {
		if (this.agent.promptCacheKey !== undefined) return this.agent.promptCacheKey;
		if (model === undefined || resolveCatalogPolicy(model).sharedPromptCache !== true) return undefined;
		return this.sessionManager.getHeader()?.taskPromptCacheKey ?? this.sessionManager.getTaskSiblingCandidate();
	}

	/**
	 * Persist the stashed Task family candidate once a primary request on an
	 * opted-in model consumes it, so fork and reopen — which read only the
	 * header — keep the key. No-op under an explicit key, which wins on the wire.
	 */
	promoteTaskSiblingCandidate(model: CatalogPolicyInputs): void {
		if (this.agent.promptCacheKey !== undefined) return;
		if (this.sessionManager.getHeader()?.taskPromptCacheKey !== undefined) return;
		const candidate = this.sessionManager.getTaskSiblingCandidate();
		if (candidate === undefined || resolveCatalogPolicy(model).sharedPromptCache !== true) return;
		void this.sessionManager
			.setTaskPromptCacheKey(candidate)
			.catch(error => logger.warn("Failed to persist task prompt cache key", { error: String(error) }));
	}

	/** Current steering mode */
	get steeringMode(): "all" | "one-at-a-time" {
		return this.agent.getSteeringMode();
	}

	/** Current follow-up mode */
	get followUpMode(): "all" | "one-at-a-time" {
		return this.agent.getFollowUpMode();
	}

	/** Current interrupt mode */
	get interruptMode(): "immediate" | "wait" {
		return this.agent.getInterruptMode();
	}

	/** Current session file path, or undefined if sessions are disabled */
	get sessionFile(): string | undefined {
		return this.sessionManager.getSessionFile();
	}

	/** Current session ID */
	get sessionId(): string {
		return this.#activeProviderSessionId();
	}
	getEvalSessionId(): string {
		return this.#eval.getSessionId();
	}
	getEvalKernelOwnerId(): string {
		return this.#eval.getKernelOwnerId();
	}

	/** Current session display name, if set */
	get sessionName(): string | undefined {
		return this.sessionManager.getSessionName();
	}

	/** Scoped models for cycling (from --models flag) */
	get scopedModels(): ReadonlyArray<{ model: Model; thinkingLevel?: ThinkingLevel }> {
		return this.#models.scopedModels;
	}

	/** Replace the Ctrl+P/`/models` cycle scope (post-discovery rebuild; see {@link ModelControls.setScopedModels}). */
	setScopedModels(scopedModels: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>): void {
		this.#models.setScopedModels(scopedModels);
	}

	setScopedModelsRefresher(refresher: (() => Promise<void>) | undefined): void {
		this.#scopedModelsRefresher = refresher;
	}

	/** Logs a failure instead of throwing, so it cannot fail the sign-in or sign-out that triggered it. */
	async refreshScopedModels(): Promise<void> {
		try {
			await this.#scopedModelsRefresher?.();
		} catch (error) {
			logger.warn("Scoped model refresh failed", { error: String(error) });
		}
	}

	/** Prompt templates */
	getPlanModeState(): PlanModeState | undefined {
		return this.#planModeState;
	}

	/** Prewalk state, if armed and active */
	getPrewalkState(): Prewalk | undefined {
		return this.#prewalk.state;
	}

	setPlanModeState(state: PlanModeState | undefined): void {
		this.#planModeState = state;
		if (state?.enabled) {
			this.#planReferenceSent = false;
			this.#planReferencePath = state.planFilePath;
			this.#planReferenceApproval = undefined;
		} else {
			this.#planModeReminderCount = 0;
			this.#planModeReminderAwaitingProgress = false;
			// Drop any unconsumed forced decision so a post-plan execution turn
			// does not inherit a stale `required` tool choice.
			this.#toolChoiceQueue.removeByLabel("plan-mode-decision");
		}
	}

	getGoalModeState(): GoalModeState | undefined {
		return this.#goalModeState;
	}

	setGoalModeState(state: GoalModeState | undefined): void {
		this.#goalModeState = state;
	}

	getVibeModeState(): VibeModeState | undefined {
		return this.#vibeModeState;
	}

	setVibeModeState(state: VibeModeState | undefined): void {
		this.#vibeModeState = state;
		if (state?.enabled) return;
		this.#vibeModeNoteSentAfter = undefined;

		const isVibeContext = (message: AgentMessage): boolean =>
			message.role === "custom" && message.customType === VIBE_MODE_CONTEXT_MESSAGE_TYPE;
		const messages = this.agent.state.messages;
		const filtered = messages.filter(message => !isVibeContext(message));
		const historyChanged = filtered.length !== messages.length;
		if (historyChanged) this.agent.replaceMessages(filtered);

		const steering = this.agent.peekSteeringQueue();
		const followUp = this.agent.peekFollowUpQueue();
		const filteredSteering = steering.filter(message => !isVibeContext(message));
		const filteredFollowUp = followUp.filter(message => !isVibeContext(message));
		if (filteredSteering.length !== steering.length || filteredFollowUp.length !== followUp.length) {
			this.agent.replaceQueues(filteredSteering, filteredFollowUp);
			this.#reconcileQueuedMessageDrain();
		}
		this.#pendingNextTurnMessages = this.#pendingNextTurnMessages.filter(message => !isVibeContext(message));

		if (!historyChanged) return;
		this.#advisors.resetAllRuntimes("vibe-mode-exit");
		this.#closeCodexProviderSessionsForHistoryRewrite();
	}

	#assertVibeSessionTransitionAllowed(action: string): void {
		if (this.#vibeModeState?.enabled) {
			throw new Error(`Cannot ${action} while vibe mode is active. Exit vibe mode first.`);
		}
	}

	/**
	 * True while a turn, user bash/eval, compaction, handoff, or retry could still write
	 * into the transcript, so a snapshot of it would miss or split that work.
	 */
	get isBusyForSnapshot(): boolean {
		return (
			this.isStreaming ||
			this.isBashRunning ||
			this.isEvalRunning ||
			this.isCompacting ||
			this.isGeneratingHandoff ||
			this.isRetrying
		);
	}

	#assertIdleForSnapshot(action: string): void {
		if (this.isBusyForSnapshot) throw new SessionBusyError(action);
	}

	get goalRuntime(): GoalRuntime {
		return this.#goalRuntime;
	}

	/**
	 * Records that the prompt the caller sends next carries the approved plan in its own text (the plan-approved
	 * prompt), so no reference goes out with it or after it. The record is kept on the branch
	 * ({@link PLAN_REFERENCE_PROMPT_ENTRY_TYPE}), so a process that resumes the session, a switch back to it and a
	 * `/tree` move read it as the reference it stands for.
	 */
	markPlanReferenceSent(): void {
		this.sessionManager.appendCustomEntry(PLAN_REFERENCE_PROMPT_ENTRY_TYPE);
		this.#planReferenceSent = true;
	}

	/** Marks a reviewed plan as approved so later prompts may reference it. */
	setPlanReferencePath(path: string): void {
		this.#planReferencePath = path;
		this.#planReferenceApproval = Symbol();
		this.#planReferenceSent = false;
	}

	getPlanReferencePath(): string {
		return this.#planReferencePath;
	}

	get clientBridge(): ClientBridge | undefined {
		return this.#clientBridge;
	}

	setClientBridge(bridge: ClientBridge | undefined): void {
		this.#clientBridge = bridge;
		this.#tools.refreshAcpPermissionGates();
	}

	#clearCheckpointRuntimeState(): void {
		this.#checkpointState = undefined;
		this.#pendingRewindReport = undefined;
		this.#lastCompletedRewind = undefined;
		this.#rewoundToolResultIds.clear();
	}

	/** Drop mutable tool decisions and directives owned by the previous logical session. */
	#clearSessionScopedToolState(): void {
		this.agent.clearDeferredToolDirectives();
		this.#toolChoiceQueue.clear();
		this.#tools.clearAcpPermissionDecisions();
		// A `/new`, session switch, or tree navigation reuses tool-call ids, so a
		// still-cached background-task snapshot from the old conversation must not
		// survive to be replayed by a focus rebuild in the reset session (#10447).
		this.#activeToolExecutionUpdates.clear();
		this.#toolCallRuns.clear();
	}

	/**
	 * Rebuild checkpoint/rewind runtime state from the current branch. Handles two
	 * cases surfaced by session resume, `switchSession()` reloading the same file,
	 * and tree navigation:
	 *   - The branch's most recent checkpoint has already been rewound → restore
	 *     `#lastCompletedRewind` so a repeat `rewind` call receives the
	 *     "checkpoint already completed" recovery guidance.
	 *   - The branch's most recent checkpoint has NOT been rewound (e.g. the run
	 *     was aborted between `checkpoint` and `rewind`) → restore
	 *     `#checkpointState` so the next `rewind` call can complete the
	 *     checkpoint instead of failing with "No active checkpoint".
	 */
	#rehydrateCheckpointRewindState(): void {
		this.#clearCheckpointRuntimeState();
		let completed: CompletedRewindState | undefined;
		let pending: { entryId: string; startedAt: string; messageCount: number } | undefined;
		let messageCount = 0;
		for (const entry of this.sessionManager.getBranch()) {
			if (entry.type === "message") messageCount++;
			if (isSuccessfulCheckpointEntry(entry)) {
				completed = undefined;
				pending = {
					entryId: entry.id,
					startedAt: checkpointStartedAtFromEntry(entry) ?? entry.timestamp,
					messageCount,
				};
				continue;
			}
			const completedFromEntry = completedRewindFromEntry(entry);
			if (completedFromEntry) {
				completed = completedFromEntry;
				pending = undefined;
			}
		}
		if (pending) {
			this.#checkpointState = {
				checkpointEntryId: pending.entryId,
				startedAt: pending.startedAt,
				checkpointMessageCount: pending.messageCount,
			};
			return;
		}
		this.#lastCompletedRewind = completed;
	}

	getCheckpointState(): CheckpointState | undefined {
		return this.#checkpointState;
	}

	getLastCompletedRewind(): CompletedRewindState | undefined {
		return this.#lastCompletedRewind;
	}

	setCheckpointState(state: CheckpointState | undefined): void {
		this.#checkpointState = state;
		if (state) {
			this.#lastCompletedRewind = undefined;
		} else {
			this.#pendingRewindReport = undefined;
		}
	}

	/**
	 * Inject the plan mode context message into the conversation history.
	 */
	async sendPlanModeContext(options?: { deliverAs?: "steer" | "followUp" | "nextTurn" | "aside" }): Promise<void> {
		const message = await this.#buildPlanModeMessage();
		if (!message) return;
		await this.sendCustomMessage(
			{
				customType: message.customType,
				content: message.content,
				display: message.display,
				details: message.details,
			},
			options ? { deliverAs: options.deliverAs } : undefined,
		);
	}

	async sendGoalModeContext(options?: { deliverAs?: "steer" | "followUp" | "nextTurn" | "aside" }): Promise<void> {
		const message = this.#buildGoalModeMessage();
		if (!message) return;
		await this.sendCustomMessage(
			{
				customType: message.customType,
				content: message.content,
				display: message.display,
				details: message.details,
				attribution: message.attribution,
			},
			options ? { deliverAs: options.deliverAs } : undefined,
		);
	}

	async sendVibeModeContext(options?: { deliverAs?: "steer" | "followUp" | "nextTurn" | "aside" }): Promise<void> {
		const message = this.#buildVibeModeMessage();
		if (!message) return;
		await this.sendCustomMessage(
			{
				customType: message.customType,
				content: message.content,
				display: message.display,
				details: message.details,
				attribution: message.attribution,
			},
			options ? { deliverAs: options.deliverAs } : undefined,
		);
	}

	resolveRoleModel(role: string): Model | undefined {
		return this.#models.resolveRoleModel(role);
	}

	/**
	 * Resolve a role to its model AND thinking level.
	 * Unlike resolveRoleModel(), this preserves the thinking level suffix
	 * from role configuration (e.g., "anthropic/claude-sonnet-4-5:xhigh").
	 */
	resolveRoleModelWithThinking(role: string): ResolvedModelRoleValue {
		return this.#models.resolveRoleModelWithThinking(role);
	}

	/**
	 * Resolve the explicit thinking suffix that should apply when a temporary
	 * picker selects a model already assigned to a configured role.
	 */
	resolveTemporaryModelThinkingLevel(model: Model): ConfiguredThinkingLevel | undefined {
		return this.#models.resolveTemporaryModelThinkingLevel(model);
	}

	get promptTemplates(): ReadonlyArray<PromptTemplate> {
		return this.#promptTemplates;
	}

	/** Replace file-based slash commands used for prompt expansion. */
	setSlashCommands(slashCommands: FileSlashCommand[]): void {
		this.#slashCommands = [...slashCommands];
	}
	/** File-based slash commands discovered at session construction (or last set). */
	get slashCommands(): ReadonlyArray<FileSlashCommand> {
		return this.#slashCommands;
	}

	/** Custom commands (TypeScript slash commands and MCP prompts) */
	get customCommands(): ReadonlyArray<LoadedCustomCommand> {
		if (this.#mcpPromptCommands.length === 0) return this.#customCommands;
		return [...this.#customCommands, ...this.#mcpPromptCommands];
	}

	/** MCP prompt commands only, for command-list metadata. */
	get mcpPromptCommands(): ReadonlyArray<LoadedCustomCommand> {
		return this.#mcpPromptCommands;
	}

	/** Update the MCP prompt commands list. Called when server prompts are (re)loaded. */
	setMCPPromptCommands(commands: LoadedCustomCommand[]): void {
		this.#mcpPromptCommands = commands;
		this.#notifyCommandMetadataChanged();
	}

	// =========================================================================
	// Prompting
	// =========================================================================

	#pendingPlanApproval(): symbol | undefined {
		if (!this.#planModeState?.enabled && !this.#planReferenceSent) return this.#planReferenceApproval;
	}

	/**
	 * Build the approved-plan reference message re-injected after a history
	 * rewrite (new session, compaction, edit). Inlines the plan body so the
	 * executor need not re-read it; the durable `local://` path stays in the
	 * prompt as the recovery route when a compressor expires the inline copy.
	 * Returns null during plan mode, while the current branch carries it, or when
	 * no plan exists.
	 */
	async #buildPlanReferenceMessage(approval = this.#pendingPlanApproval()): Promise<CustomMessage | null> {
		// A draft exists before approval; its file path alone is not execution consent.
		if (approval === undefined) return null;

		const plan = await loadOverallPlanReference(this.#planReferencePath, this.#localProtocolOptions());
		if (!plan || this.#pendingPlanApproval() !== approval) return null;

		const content = prompt.render(planModeReferencePrompt, {
			planFilePath: plan.path,
			planContent: plan.content,
		});

		const reference: CustomMessage = {
			role: "custom",
			customType: PLAN_MODE_REFERENCE_MESSAGE_TYPE,
			content,
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		};
		this.#unrecordedPlanReferences.set(reference, approval);
		return reference;
	}

	/**
	 * Whether the current branch carries the approved-plan reference: since its newest approval, compaction and context
	 * reset (`/clear`), it holds a reference message, or a record that the prompt after it carried the plan
	 * ({@link markPlanReferenceSent}) and that prompt. A reference before an approval was for the plan approved before,
	 * and one before a compaction or reset is not in the context the requests send.
	 */
	#branchCarriesPlanReference(): boolean {
		const branch = this.sessionManager.getBranchView();
		for (let index = branch.length - 1; index >= 0; index--) {
			const entry = branch[index];
			switch (entry.type) {
				case "custom_message":
					if (entry.customType === PLAN_MODE_REFERENCE_MESSAGE_TYPE) return true;
					break;
				case "custom":
					if (entry.customType === PLAN_REFERENCE_PROMPT_ENTRY_TYPE) return index < branch.length - 1;
					break;
				case "mode_change":
					// From the record's mark while it is cold, so no older record is read back (approvedPlanFileOf).
					if (approvedPlanFileOf(entry) !== null) return false;
					break;
				case "compaction":
				case "reset_boundary":
					return false;
			}
		}
		return false;
	}

	/**
	 * Adopts the plan approval the current branch records: the approved plan of its newest mode change, unless plan
	 * mode was entered after it. A branch that records none has no approved plan.
	 */
	#adoptPlanApprovalFromBranch(): void {
		this.#planReferenceApproval = undefined;
		const branch = this.sessionManager.getBranchView();
		for (let index = branch.length - 1; index >= 0; index--) {
			const entry = branch[index];
			if (entry.type !== "mode_change") continue;
			if (entry.mode === "plan" || entry.mode === "plan_paused") return;
			// An older mode change names its approved plan file from memory, as goal mode records one every turn.
			const approvedPlanFile = approvedPlanFileOf(entry);
			if (approvedPlanFile !== null) {
				this.setPlanReferencePath(approvedPlanFile);
				return;
			}
		}
	}

	/**
	 * Reads the plan state of the branch the session loaded (at startup, after a switch, a `/tree` move or a rewind):
	 * the approval it records ({@link #adoptPlanApprovalFromBranch}), and whether it carries the reference
	 * ({@link #branchCarriesPlanReference}), whichever process sent it. One that lacks it gets it with its next request.
	 */
	#syncPlanReferenceToBranch(): void {
		this.#adoptPlanApprovalFromBranch();
		this.#planReferenceSent = this.#branchCarriesPlanReference();
	}

	#isScoutAvailable(): boolean {
		return isScoutSpawnable(cfgTaskDisabledAgents.get(this.settings), this.#spawns);
	}

	/** The plan mode instructions while plan mode is on; `capableToolNames`, when given, are the enabled tool names. */
	async #buildPlanModeMessage(capableToolNames?: readonly string[]): Promise<CustomMessage | null> {
		const state = this.#planModeState;
		if (!state?.enabled) return null;
		const sessionPlanUrl = "local://PLAN.md";
		const planPathOptions = { localProtocolOptions: this.#localProtocolOptions(), cwd: this.sessionManager.getCwd() };
		const resolvedPlanPath = resolvePlanFilePath(state.planFilePath, planPathOptions);
		const resolvedSessionPlan = resolvePlanFilePath(sessionPlanUrl, planPathOptions);
		const displayPlanPath =
			InternalUrlRouter.instance().canHandle(state.planFilePath) || resolvedPlanPath !== resolvedSessionPlan
				? state.planFilePath
				: sessionPlanUrl;

		const planExists = fs.existsSync(resolvedPlanPath);
		// Capability gates, not the visible surface: `xd://`-mounted tools stay callable.
		const toolNames = capableToolNames ?? this.getEnabledToolNames();
		const content = prompt.render(planModeActivePrompt, {
			planFilePath: displayPlanPath,
			planExists,
			askToolName: "ask",
			writeToolName: "write",
			editToolName: "edit",
			askAvailable: toolNames.includes("ask"),
			taskAvailable: toolNames.includes("task"),
			isHashlineEditMode: this.#resolveActiveEditMode() === "hashline",
			reentry: state.reentry ?? false,
			iterative: state.workflow === "iterative",
			scoutAvailable: this.#isScoutAvailable(),
		});

		return {
			role: "custom",
			customType: PLAN_MODE_CONTEXT_MESSAGE_TYPE,
			content,
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		};
	}

	#buildGoalModeMessage(): CustomMessage | null {
		const content = this.#goalRuntime.buildActivePrompt();
		if (!content) return null;
		const todoContext = this.#buildGoalTodoContext();
		return {
			role: "custom",
			customType: GOAL_MODE_CONTEXT_MESSAGE_TYPE,
			content: prompt.render(goalModeContextPrompt, { goalContext: content, todoContext }),
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		};
	}

	#buildVibeModeMessage(): CustomMessage | null {
		if (!this.#vibeModeState?.enabled) return null;
		return {
			role: "custom",
			customType: VIBE_MODE_CONTEXT_MESSAGE_TYPE,
			content: prompt.render(vibeModeActivePrompt, {
				todoAvailable: this.getActiveToolNames().includes("todo"),
			}),
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		};
	}

	#sanitizeGoalTodoText(text: string): string {
		return escapeXmlText(text)
			.replace(/\r\n/g, "\\n")
			.replace(/\r/g, "\\r")
			.replace(/\n/g, "\\n")
			.replace(/\t/g, "\\t")
			.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]/g, " ");
	}

	#buildGoalTodoContext(): string | undefined {
		if (!cfgTodoEnabled.get(this.settings)) return undefined;
		const canCallTodoTool = this.getActiveToolNames().includes("todo");
		if (!canCallTodoTool) return undefined;
		const phases = this.getTodoPhases().filter(phase => phase.tasks.length > 0);
		if (phases.length === 0) return undefined;

		let total = 0;
		let closed = 0;
		let open = 0;
		const promptPhases = phases.map(phase => ({
			name: this.#sanitizeGoalTodoText(phase.name),
			tasks: phase.tasks.map(task => {
				total++;
				if (task.status === "completed" || task.status === "abandoned") {
					closed++;
				} else {
					open++;
				}
				return { content: this.#sanitizeGoalTodoText(task.content), status: task.status };
			}),
		}));

		return prompt.render(goalTodoContextPrompt, {
			canCallTodoTool,
			closed: String(closed),
			open: String(open),
			phases: promptPhases,
			total: String(total),
		});
	}

	/** Normalizes image payloads for `model`, the route they go to: by default the serving route. */
	#normalizeImagesForModel(
		images: ImageContent[] | undefined,
		model = this.model,
	): Promise<ImageContent[] | undefined> {
		return normalizeModelContextImages(images, { model });
	}

	/**
	 * Emit source paths for file-backed attachments (path-pasted/drag-and-dropped
	 * images, clipboard images committed to the session artifact directory, video
	 * contact-sheet previews) as hidden user context. The visible message
	 * deliberately contains only its `[Image #N]`/`[Video #N]` marker and the
	 * attachment itself, while the agent gets the path required to act on the file
	 * (e.g. `read`, uploads, or video frame subselectors) without exposing the
	 * user's filesystem layout in the TUI. Attachments without a file on disk are
	 * skipped — no path is invented for them.
	 */
	#createAttachmentSourceNotices(images: readonly ImageContent[] | undefined, timestamp: number): CustomMessage[] {
		if (!images?.length) return [];
		const notices: CustomMessage[] = [];
		for (let index = 0; index < images.length; index++) {
			const notice = renderAttachmentSourceNotice(images[index]!, index + 1);
			if (!notice) continue;
			notices.push({
				role: "custom",
				customType: notice.customType,
				content: notice.content,
				details: notice.details,
				display: false,
				attribution: "user",
				timestamp,
			});
		}
		return notices;
	}

	/**
	 * Every caller runs this before its message is admitted (queued or dispatched), and
	 * RPC acknowledges `prompt` only after admission. Bound the vision call so a slow
	 * provider cannot hold admission past the bundled clients' 30 s request timeout, and
	 * let abort() cancel it. A tagged input keeps its files private until its run owns them. `model` is the route the
	 * images go to: by default the serving route.
	 */
	async #buildImageDescriptionNotice(
		normalizedImages: ImageContent[],
		signal?: AbortSignal,
		model?: Model,
		deferSave = false,
	): Promise<CustomMessage | undefined> {
		const controller = new AbortController();
		this.#imageDescriptionAbortControllers.add(controller);
		try {
			// The vision call is this tree's own model call (`steer`/`followUp` reach here from any host):
			// in its scope.
			return await runInModelCallScope(this.#cyberPolicyClosure, () =>
				this.#providerBoundary.buildImageDescriptionNotice(
					normalizedImages,
					AbortSignal.any([
						controller.signal,
						AbortSignal.timeout(IMAGE_DESCRIPTION_ADMISSION_TIMEOUT_MS),
						...(signal ? [signal] : []),
					]),
					model,
					deferSave,
					signal
						? AbortSignal.any([this.#disposeAbortController.signal, signal])
						: this.#disposeAbortController.signal,
				),
			);
		} finally {
			this.#imageDescriptionAbortControllers.delete(controller);
		}
	}

	/** Normalizes every image of `message` for `model`, the route it goes to: by default the serving route. */
	#normalizeAgentMessageImages<T extends AgentMessage>(message: T, model?: Model): Promise<T> {
		return this.#providerBoundary.normalizeAgentMessageImages(message, model);
	}

	#magicKeywordEnabled(keyword: MagicKeywordId): boolean {
		return cfgMagicKeywordsEnabled.get(this.settings) && cfgMagicKeyword[keyword].get(this.settings);
	}

	#createMagicKeywordNotices(text: string): CustomMessage[] {
		const timestamp = Date.now();
		const keywordNotices: CustomMessage[] = [];
		let context: MagicKeywordContext | undefined;
		for (const keyword of MAGIC_KEYWORDS) {
			if (!this.#magicKeywordEnabled(keyword.id) || !containsMagicKeyword(text, keyword.word)) continue;
			context ??= {
				tools: this.getEnabledToolNames(),
				taskBatch: cfgTaskBatch.get(this.settings),
				scoutAvailable: this.#isScoutAvailable(),
				evalTools: cfgEvalToolsEnabled.get(this.settings),
				py: cfgEvalPy.get(this.settings),
				js: cfgEvalJs.get(this.settings),
				freshAgents: cfgEvalWorkpoolFreshAgents.get(this.settings),
				perCallModel: perCallModelEnabled(this.settings, "eval"),
			};
			// A notice whose contract needs an inactive tool would demand an
			// unavailable capability; skip it rather than mislead the model.
			const tools = context.tools;
			if (!keyword.requires.every(tool => tools.includes(tool))) continue;
			keywordNotices.push({
				role: "custom",
				customType: `${keyword.id}-notice`,
				content: keyword.notice(context),
				display: false,
				attribution: "user",
				timestamp,
			});
		}
		return keywordNotices;
	}

	/**
	 * Send a prompt to the agent.
	 * - Handles extension commands (registered via pi.registerCommand) immediately, even during streaming
	 * - Expands file-based prompt templates by default
	 * - During streaming, queues via steer() or followUp() based on streamingBehavior option
	 * - Validates model and API key before sending (when not streaming)
	 * @throws Error if streaming and no streamingBehavior specified
	 * @throws Error if no model selected or no API key available (when not streaming)
	 *
	 * Returns `false` when the command was fully handled locally (extension or
	 * custom-TS command consumed without calling the LLM). Returns `true` when
	 * the prompt was forwarded to the agent — either directly or queued as a
	 * steer/follow-up. Callers that render a UI or manage turn lifecycle (e.g.
	 * the ACP agent) use this to know whether to expect an `agent_end` event.
	 *
	 * A prompt dropped before dispatch also resolves `true` unless `throwOnDrop`
	 * is set. RPC sets it and reports the drop from the {@link PromptDroppedError}
	 * rejection.
	 *
	 * A steer with {@link PromptOptions.idleSteer} that finds the session idle
	 * starts no turn: it is held for the next run, as {@link steer} with
	 * `holdUntilNextRun` holds it, and resolves `true`.
	 */
	async prompt(text: string, options?: PromptOptions): Promise<boolean> {
		const idleSteer = options?.streamingBehavior === "steer" && !this.isStreaming ? options.idleSteer : undefined;
		if (idleSteer) {
			await this.steer(text, options?.images, {
				attribution: options?.attribution,
				holdUntilNextRun: true,
				queueId: idleSteer.queueId,
				onTaken: idleSteer.onTaken,
				onPromptQueued: queued => {
					options?.onPromptQueued?.(queued);
					options?.onPromptAdmitted?.();
					callSteerSender(idleSteer.onHeld, "Held steer callback");
				},
			});
			return true;
		}
		const outcome: PromptDispatchOutcome = { sessionClaimed: false };
		const mayRunLocalCommand =
			options?.expandPromptTemplates !== false && options?.runCommands !== false && text.startsWith("/");
		if (!mayRunLocalCommand && !this.isStreaming && !options?.inputAdmission?.withdrawn) {
			this.#trackRunSetup(outcome, options?.inputAdmission);
		}
		return this.#admitSubmission(() => this.#prompt(text, options, outcome), outcome);
	}

	/**
	 * Resume the agent for the operator's `.`/`c` continue shortcut. A running turn
	 * is interrupted first, as Esc would, so the continuation starts from the
	 * current state (e.g. a model picked mid-turn); input queued behind that turn
	 * continues the run in place of the directive. A prompt the model has not
	 * answered yet (an interrupt before any output) runs again as is: a continue
	 * directive would add nothing. Otherwise the hidden manual-continue directive
	 * asks the model to pick its work back up. A conversation with neither a user
	 * turn nor a compaction/branch summary of earlier ones cannot be continued.
	 * Resolves when the continuation it started ends (an interrupt-and-send returns once the interrupt landed).
	 *
	 * @throws {AgentBusyError} when another turn claims the session between the interrupt and the continuation.
	 * @throws {Error} when there is no conversation to resume.
	 * @throws {ModelCooldownError} when every route the continuation may take is cooling past `retry.maxDelayMs`:
	 *   its `stop` has the code `model_cooldown` (retryable), the route whose cooldown ends soonest and that
	 *   deadline. The input stays in the session for the next turn.
	 */
	async resume(_options?: { origin?: InputOrigin }): Promise<void> {
		if (!this.isStreaming) return this.#resumeIdle();
		// waitForIdle() reads a pending unwind as busy. Hold one from the interrupt
		// until the continuation is live, so a host driving this session to a result
		// (the subagent executor) never mistakes the gap for the end of the run.
		const handoff = Promise.withResolvers<void>();
		this.#abortUnwinds.add(handoff.promise);
		const release = (): void => {
			if (this.#abortUnwinds.delete(handoff.promise)) handoff.resolve();
		};
		try {
			const queued = this.hasInterruptibleInput;
			await this.abort({ reason: USER_INTERRUPT_LABEL, deliverQueuedMessages: queued });
			// Interrupt-and-send: the abort's own drain resumes the run with the queued input.
			if (queued) return;
			await this.#resumeIdle(() => void this.#waitForPromptDispatchLive().then(release), release);
		} finally {
			release();
		}
	}

	/**
	 * {@link resume} on an idle session. `onAdmitted` fires once the directive
	 * prompt claims the session; `onScheduled` once the bare resume scheduled its
	 * continuation. Both then wait for the continuation's end and report its route stop.
	 */
	async #resumeIdle(onAdmitted?: () => void, onScheduled?: () => void): Promise<void> {
		// The resume's runs start after this point.
		const firstRun = this.#runCount + 1;
		const prompt = this.#recovery.prepareResume();
		if (!prompt) {
			// A handoff or full compaction can leave only the summary: it carries the
			// summarized requests, so it is a conversation the directive can resume.
			const resumable = this.agent.state.messages.some(
				message =>
					isUserAuthoredMessage(message) ||
					message.role === "compactionSummary" ||
					message.role === "branchSummary",
			);
			if (!resumable) {
				throw new Error("Nothing to resume");
			}
			await this.prompt(manualContinuePrompt, {
				synthetic: true,
				userInitiated: true,
				expandPromptTemplates: false,
				onPromptAdmitted: onAdmitted,
			});
		} else {
			this.#noteUserTurn();
			this.#todo.resetCycle();
			this.#resetPromptMaintenanceState();
			this.#scheduleAgentContinue({ source: "manual-continue", turnRecords: [prompt] });
			onScheduled?.();
			await this.#waitForPostPromptRecovery();
		}
		const stop = this.#routeStopOfRunsFrom(firstRun);
		if (stop) throw new ModelCooldownError(stop);
	}

	/**
	 * The stop that ended run `firstRun` or a later run ({@link #runCount}): no route could serve the turn a caller
	 * started as run `firstRun`, or a run continuing that turn before the caller returned (a retry), and the turn's
	 * input stays in the session. A stop an earlier run ended with while the caller awaited is not the caller's.
	 */
	#routeStopOfRunsFrom(firstRun: number): AgentRouteStop | undefined {
		return this.#lastRouteStopRun >= firstRun ? this.#lastRouteStop : undefined;
	}

	/**
	 * A user turn (typed prompt or `.`/`c` continue) re-enables advisor auto-resume
	 * that a prior user interrupt suppressed and resets plan-mode reminder state.
	 */
	#noteUserTurn(resumeAdvisors = true): void {
		if (resumeAdvisors) this.#advisors.autoResumeSuppressed = false;
		this.#planModeReminderCount = 0;
		this.#planModeReminderAwaitingProgress = false;
		// A user turn owns the next decision; drop a queued forced choice from
		// a reminder continuation this prompt just preempted.
		this.#toolChoiceQueue.removeByLabel("plan-mode-decision");
	}

	#beginInputBudget(budget: TurnBudget | null, order: number): void {
		// Delivery may record older tagged input after a newer budget was already set.
		if (order <= this.#appliedInputBudgetOrder) return;
		this.#appliedInputBudgetOrder = order;
		this.sessionManager.beginTurnBudget(budget?.total ?? null, budget?.hard ?? false);
	}

	#onQueuedPromptAdmitted(
		followUps: PromptFollowUps | undefined,
		onAdmitted: (() => void) | undefined,
	): (() => void) | undefined {
		if (!followUps) return onAdmitted;
		return () => {
			followUps.release();
			onAdmitted?.();
		};
	}

	async #prompt(text: string, options: PromptOptions | undefined, outcome: PromptDispatchOutcome): Promise<boolean> {
		if (options?.inputAdmission?.withdrawn) return false;
		// Stamp the operator's submission instant before ANY async preprocessing —
		// command execution, image normalization, vision-model description — so the
		// prompt→yield delta includes the whole wait, whatever path the prompt takes.
		const submittedAt = Date.now();
		// Client-ownership reservation: claimed before the first await so a
		// steer landing anywhere in dispatch preprocessing (maintenance wait,
		// command expansion, image normalization) parks instead of being
		// declined — before this, the claim first appeared in
		// #promptWithMessage, past those awaits. Released when the dispatched
		// turn settles (this bracket spans dispatch + run, matching
		// #promptWithMessage's awaited lifetime) or on every path that never
		// starts a turn. The epoch guard keeps an aborted prompt's finally
		// from eating a later prompt's claim after #resetInFlight zeroed the
		// count.
		const claimEpoch = this.#inFlightEpoch;
		this.#clientPromptInFlightCount++;
		const followUps = this.#createPromptFollowUps(options?.followUps);
		try {
			this.#rejectQueuedExtensionCommands(options?.followUps);
			// Idle compaction rewrites history without owning a prompt. Manual `/compact`
			// reconnects the agent after preserving queues; `/handoff` commits a new
			// history. Prompt setup waits for all three, and a prompt parked by a manual
			// pass supersedes its interrupted-turn resume only if it claims the session.
			// Locally handled commands and failed dispatches release that claim.
			const release = await this.#maintenance.waitForMaintenanceCleanup();
			if (!release) return await this.#dispatchPrompt(text, options, submittedAt, outcome, followUps);
			try {
				return await this.#dispatchPrompt(text, options, submittedAt, outcome, followUps);
			} finally {
				release(outcome.sessionClaimed);
			}
		} catch (error) {
			// Setup threw before the prompt went live: its follow-ups go back with it.
			if (followUps?.held) this.#reportDroppedPrompt(text, options, followUps);
			throw error;
		} finally {
			if (claimEpoch === this.#inFlightEpoch) {
				this.#clientPromptInFlightCount = Math.max(0, this.#clientPromptInFlightCount - 1);
				// Dropped after the settle wake inside #endInFlight (this
				// frame settles after #promptWithMessage returns): wake the
				// parked steers again so they re-check against zero and
				// refuse (keeping their content) instead of admitting after
				// settle, mirroring #resetInFlight's wake.
				if (this.#clientPromptInFlightCount === 0) {
					this.#wakeDispatchLiveWaiters();
				}
			}
		}
	}

	async #dispatchPrompt(
		text: string,
		options: PromptOptions | undefined,
		submittedAt: number,
		outcome: PromptDispatchOutcome,
		followUps: PromptFollowUps | undefined,
	): Promise<boolean> {
		let admission = options?.inputAdmission;
		if (admission?.withdrawn) return false;
		if (!admission && this.isStreaming) admission = options?.prepareInput?.(true);
		const expandPromptTemplates = options?.expandPromptTemplates ?? true;
		// Slash/custom-command handling below rewrites `text`; keep the original
		// so a dropped prompt is handed back exactly as the user typed it.
		const typedText = text;
		// A prompt that lands on a queue reaches the agent there: its follow-ups queue right behind it. No input ends a
		// cooldown (the cyber_policy hold included): the hold ends at its deadline.
		const onPromptQueuedAdmitted = this.#onQueuedPromptAdmitted(followUps, options?.onPromptAdmitted);
		// Handle extension commands first (execute immediately, even during streaming)
		if (expandPromptTemplates && text.startsWith("/")) {
			if (options?.runCommands !== false) {
				const onRouted = admission
					? () => {
							admission?.finish();
							options?.onPromptAdmitted?.();
						}
					: options?.onPromptAdmitted;
				const command = await this.#tryExecuteExtensionCommand(text, onRouted);
				if (command) {
					// Queued only now, so whatever the command sent runs before them. A failed
					// command hands them back with itself instead of letting them run without it.
					if (command === "ran") followUps?.release();
					else if (followUps) this.#reportDroppedPrompt(typedText, options, followUps);
					return false;
				}

				// Try custom commands (TypeScript slash commands)
				if (admission?.withdrawn) return false;
				const customResult = await this.#tryExecuteCustomCommand(text, admission);
				if (admission?.withdrawn) return false;
				if (customResult !== null) {
					if (customResult === "") {
						followUps?.release();
						return false;
					}
					// The local command finished its admission. Route its returned prompt separately.
					admission = undefined;
					text = customResult;
				}
			}

			// Try file-based slash commands (markdown files from commands/ directories)
			// Only if text still starts with "/" (wasn't transformed by custom command)
			if (text.startsWith("/")) {
				text = expandSlashCommand(text, this.#slashCommands);
			}
		}

		// An idle submission may still lose the run during image preparation. Keep
		// its model mentions provisional until it opens a run or joins a queue.
		admission ??= options?.prepareInput?.(false);
		// A slash command that returns prompt text starts preparing a run only now, after its handler.
		if (!this.isStreaming) this.#trackRunSetup(outcome, admission);

		// Expand file-based prompt templates if requested
		const templated = expandPromptTemplates ? expandPromptTemplate(text, [...this.#promptTemplates]) : text;
		const expandedText = options?.synthetic ? templated : this.#expandInputModelMentions(templated, admission);

		// Magic keywords (see modes/magic-keywords.ts): append hidden system notices after the
		// user's message that steer this turn. User-authored prompts only — synthetic /
		// agent-initiated turns never trigger them.
		const budget = options?.synthetic ? undefined : parseTurnBudget(expandedText);
		const tagged = !options?.synthetic && (admission !== undefined || options?.tag !== undefined);
		const budgetOrder = budget !== undefined ? ++this.#inputBudgetOrder : 0;
		if (!tagged && budget !== undefined) this.#beginInputBudget(budget, budgetOrder);
		const keywordNotices = options?.synthetic ? [] : this.#createMagicKeywordNotices(expandedText);

		// Agent-initiated synthetic prompts (auto-continue, plan, reminders) are not user turns.
		const noteUserTurn = options?.userInitiated ?? !options?.synthetic;
		const inputEffects: TaggedInputEffects | undefined = tagged
			? {
					budget: budget === undefined ? undefined : { value: budget, order: budgetOrder },
					noteUserTurn,
					resumeAtInterrupt: noteUserTurn ? this.#userInterruptCount : undefined,
				}
			: undefined;
		if (!tagged && noteUserTurn) this.#noteUserTurn();

		const promptAttribution = options?.attribution ?? (options?.synthetic ? "agent" : "user");

		// If streaming, queue via steer()/followUp()/aside based on option; an idle
		// session holds a steer for its next run when asked to (PromptOptions.idleSteer).
		const heldSteer = options?.streamingBehavior === "steer" && !this.isStreaming ? options.idleSteer : undefined;
		if (this.isStreaming || heldSteer) {
			this.#pendingRunSetups.delete(outcome);
			const streamingBehavior = options?.streamingBehavior;
			if (!streamingBehavior) {
				// Busy because the agent owns a turn: that turn supersedes the interrupted
				// one (after compaction it is the queued-message drain). Busy only from
				// another prompt's setup claims nothing yet.
				outcome.sessionClaimed = this.agent.state.isStreaming;
				throw new AgentBusyError();
			}
			admission?.track();

			// abort() can land while the images are prepared; the message is then
			// dropped instead of queued (same contract as the idle drop below).
			const queueGeneration = this.#promptGeneration;
			const queued = await this.#queueUserMessage(expandedText, options?.images, streamingBehavior, {
				timestamp: submittedAt,
				attribution: promptAttribution,
				prependMessages: options?.synthetic ? keywordNotices : this.#queuedPromptNotices(keywordNotices, admission),
				rawText: typedText,
				onPromptQueued: options?.onPromptQueued,
				onPromptAdmitted: heldSteer
					? () => {
							onPromptQueuedAdmitted?.();
							callSteerSender(heldSteer.onHeld, "Held steer callback");
						}
					: onPromptQueuedAdmitted,
				promptGeneration: queueGeneration,
				tag: options?.tag,
				inputAdmission: admission,
				inputEffects,
				nextRun: heldSteer !== undefined,
				queueId: heldSteer?.queueId,
				onTaken: heldSteer?.onTaken,
			});
			if (admission?.withdrawn) return false;
			// A held steer starts no turn, so it claims nothing.
			outcome.sessionClaimed = queued && !heldSteer;
			if (!queued) this.#reportDroppedPrompt(typedText, options, followUps);
			if (!queued && options?.throwOnDrop) throw new PromptDroppedError();
			return true;
		}

		// Captured before the normalization/vision-description awaits below so an
		// abort() landing during either can be told apart from a fresh submission —
		// see the drop check right after those awaits.
		const preflightGeneration = this.#promptGeneration;
		// Skip eager preludes when the user has already queued a directive
		const hasPendingUserDirective = this.#toolChoiceQueue.inspect().includes("user-force");
		const activeModel = this.agent.state.model;
		const externalThinkingToolChoice =
			!options?.synthetic &&
			!hasPendingUserDirective &&
			cfgExternalThinking.get(this.settings) &&
			this.getEnabledToolNames().includes("think") &&
			supportsExternalThinking(activeModel)
				? buildNamedToolChoice("think", activeModel)
				: undefined;
		const eagerTodoPrelude =
			!options?.synthetic && !hasPendingUserDirective ? this.#todo.createEagerTodoPrelude(expandedText) : undefined;
		const eagerTaskPrelude =
			!options?.synthetic && !hasPendingUserDirective ? this.#todo.createEagerTaskPrelude(expandedText) : undefined;
		const attachmentSourceNotices = this.#createAttachmentSourceNotices(options?.images, submittedAt);
		// The images go to the run this prompt starts, whose hook chooses for the requested model: they are fitted, and
		// described when that route reads no images, for the route that run will most likely take, not the last run's.
		const imageRoute = options?.images?.length ? this.#likelyRoute()?.model : undefined;
		const normalizedImages = await this.#normalizeImagesForModel(options?.images, imageRoute);
		if (admission?.withdrawn) return false;
		// Normalization can outlast idle routing. Register before a second
		// preparation request if this input now belongs to another run.
		if (this.isStreaming && this.#promptGeneration === preflightGeneration) admission?.track();

		const userContent: (TextContent | ImageContent)[] = [{ type: "text", text: expandedText }];
		if (normalizedImages?.length) {
			userContent.push(...normalizedImages);
		}
		// Text-only model + image attachment: describe via a vision model and inject the
		// description as a hidden companion (the image stays in the visible user message).
		const imageDescriptionNotice = normalizedImages?.length
			? await this.#buildImageDescriptionNotice(normalizedImages, admission?.signal, imageRoute, tagged)
			: undefined;

		// abort() bumps #promptGeneration and can land while normalization and the
		// vision-description call above are still in flight. #promptWithMessage below
		// captures its own generation fresh at entry, so it cannot see this race and
		// would dispatch a brand-new turn as if the abort never happened. Drop the
		// prompt here instead — same contract as #promptWithMessage's own
		// generation-race checks further down.
		if (admission?.withdrawn) {
			this.#providerBoundary.discardImageDescriptionFiles(imageDescriptionNotice);
			return false;
		}
		const dropForDisposal = tagged && this.#isDisposed;
		if (this.#promptGeneration !== preflightGeneration || dropForDisposal) {
			// Native abort keeps a file whose preparation reached the save step.
			admission?.finish();
			if (dropForDisposal) this.#providerBoundary.discardImageDescriptionFiles(imageDescriptionNotice);
			else this.#providerBoundary.publishImageDescriptionFiles(imageDescriptionNotice);
			outcome.sessionClaimed = false;
			this.#reportDroppedPrompt(typedText, options, followUps);
			if (options?.throwOnDrop) throw new PromptDroppedError();
			return true;
		}

		// A concurrent prompt() can start a turn during the awaits above: image
		// normalization and the vision-description call suspend after the
		// isStreaming check at the top, so two callers — the CLI initial message
		// and a freshly typed submission — can both observe an idle session.
		// Re-check before dispatch so the loser queues exactly like the early
		// branch instead of racing #promptWithMessage into AgentBusyError. No
		// await sits between this check and #beginInFlight, so the winner's
		// in-flight increment is visible to every later re-check. (A steer with
		// `idleSteer` never gets here: the early branch queued or held it.)
		if (this.isStreaming) {
			this.#pendingRunSetups.delete(outcome);
			const streamingBehavior = options?.streamingBehavior;
			if (!streamingBehavior) {
				this.#providerBoundary.discardImageDescriptionFiles(imageDescriptionNotice);
				outcome.sessionClaimed = this.agent.state.isStreaming;
				throw new AgentBusyError();
			}
			admission?.track();
			const queued = await this.#queueUserMessage(expandedText, options?.images, streamingBehavior, {
				timestamp: submittedAt,
				attribution: promptAttribution,
				prependMessages: options?.synthetic ? keywordNotices : this.#queuedPromptNotices(keywordNotices, admission),
				rawText: typedText,
				tag: options?.tag,
				inputAdmission: admission,
				inputEffects,
				preprocessed: {
					images: normalizedImages,
					descriptionNotice: imageDescriptionNotice,
				},
				onPromptAdmitted: onPromptQueuedAdmitted,
				onPromptQueued: options?.onPromptQueued,
			});
			if (admission?.withdrawn) return false;
			outcome.sessionClaimed = queued;
			if (!queued) this.#reportDroppedPrompt(typedText, options, followUps);
			if (!queued && options?.throwOnDrop) throw new PromptDroppedError();
			return true;
		}

		if (tagged && budget !== undefined) this.#beginInputBudget(budget, budgetOrder);
		if (tagged && noteUserTurn) this.#noteUserTurn();
		const openingModelNotice = this.#finishOpeningAdmission(admission);
		const openingImageNotice = this.#providerBoundary.publishImageDescriptionFiles(imageDescriptionNotice);
		if (externalThinkingToolChoice) {
			this.#toolChoiceQueue.pushOnce(externalThinkingToolChoice, {
				label: "external-thinking",
				now: true,
			});
		}
		const message = options?.synthetic
			? {
					role: "developer" as const,
					content: userContent,
					attribution: promptAttribution,
					timestamp: submittedAt,
					synthetic: true,
					userInitiated: options?.userInitiated === true ? true : undefined,
				}
			: {
					role: "user" as const,
					content: userContent,
					attribution: promptAttribution,
					timestamp: submittedAt,
					...(options?.tag !== undefined && { tag: options.tag }),
				};

		const preludeMessages: AgentMessage[] = [];
		if (eagerTodoPrelude) {
			if (eagerTodoPrelude.toolChoice) {
				this.#toolChoiceQueue.pushOnce(eagerTodoPrelude.toolChoice, {
					label: "eager-todo",
				});
			}
			preludeMessages.push(eagerTodoPrelude.message);
		}
		if (eagerTaskPrelude) {
			preludeMessages.push(eagerTaskPrelude);
		}

		// A user prompt on a kept-alive subagent (focused-session steering) starts a
		// turn no task executor drives: observe it like an IRC wake so an accepted
		// yield rewrites the artifact and reaches the parent (#14428). Executor
		// prompts are agent-attributed and run under their own monitor; a pooled
		// turn owns the worker's yield contract.
		const observe =
			(options?.userInitiated === true || promptAttribution === "user") && this.#workPoolYieldItems.length === 0;
		const observation = observe ? this.#startTurnObservation([message]) : undefined;
		let turnError: unknown;
		let dispatchResult: boolean | CostCapRefusal;
		try {
			this.#pendingRunSetups.delete(outcome);
			dispatchResult = await this.#promptWithMessage(message, expandedText, {
				...options,
				followUpBatch: followUps,
				images: normalizedImages,
				prependMessages:
					preludeMessages.length > 0 ||
					keywordNotices.length > 0 ||
					openingModelNotice ||
					attachmentSourceNotices.length > 0 ||
					openingImageNotice
						? [
								...preludeMessages,
								...keywordNotices,
								...(openingModelNotice ? [openingModelNotice] : []),
								...attachmentSourceNotices,
								...(openingImageNotice ? [openingImageNotice] : []),
							]
						: undefined,
			});
		} catch (error) {
			turnError = error;
			// A refusal before dispatch hands the prompt back; a pool's refusal is its own error.
			if (
				error instanceof AgentStartPolicyChangedError ||
				error instanceof PromptPreflightError ||
				error instanceof AIError.AccountPoolUnavailableError
			) {
				this.#reportDroppedPrompt(typedText, options, followUps);
			}
			throw error;
		} finally {
			// Clean up residual eager-todo directive if the prompt never consumed it
			// (e.g., compaction aborted, validation failed).
			this.#toolChoiceQueue.removeByLabel("eager-todo");
			this.#toolChoiceQueue.removeByLabel("external-thinking");
			// Detached: settling owned async work may outlast this prompt call.
			void this.#finishTurnObservation(observation, turnError);
		}
		outcome.sessionClaimed = dispatchResult === true;
		if (dispatchResult !== true) {
			const refusal = dispatchResult === false ? undefined : dispatchResult;
			// An abort (Esc), preflight denial or the cost cap raced turn setup: the
			// prompt never reached the agent or the session file. Hand it back to the
			// host so the user can edit/resubmit instead of losing it (tree/branch
			// can't offer a message that was never persisted).
			this.#reportDroppedPrompt(typedText, options, followUps, refusal?.message);
			if (options?.throwOnDrop) throw new PromptDroppedError(refusal);
		}
		return true;
	}

	/**
	 * @returns true when the message is (or will be) picked up by an agent turn
	 * — queued into a running turn, or a new turn started synchronously. A drop
	 * rejects with {@link PromptDroppedError} under `throwOnDrop`; without it,
	 * a drop during image preparation or aside queueing resolves `true`, and a
	 * drop during turn setup resolves `false`.
	 */
	async promptCustomMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details" | "attribution" | "tag">,
		options?: CustomPromptOptions,
	): Promise<boolean> {
		if (options?.inputAdmission?.withdrawn) return false;
		const outcome: PromptDispatchOutcome = { sessionClaimed: false };
		if (!options?.queueOnly && !this.isStreaming) this.#trackRunSetup(outcome, options?.inputAdmission);
		return this.#admitSubmission(() => this.#promptCustomMessage(message, options, outcome), outcome);
	}

	async #promptCustomMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details" | "attribution" | "tag">,
		options: CustomPromptOptions | undefined,
		outcome: PromptDispatchOutcome,
	): Promise<boolean> {
		if (options?.inputAdmission?.withdrawn) return false;
		const followUps = this.#createPromptFollowUps(options?.followUps);
		try {
			this.#rejectQueuedExtensionCommands(options?.followUps);
			// Same barrier/claim protocol as prompt(): skill invocations, collab peer
			// prompts and the CLI initial message must not start during idle/manual
			// compaction or before a handoff commits its history.
			const release = await this.#maintenance.waitForMaintenanceCleanup();
			if (!release) return await this.#dispatchCustomPrompt(message, options, outcome, followUps);
			try {
				return await this.#dispatchCustomPrompt(message, options, outcome, followUps);
			} finally {
				release(outcome.sessionClaimed);
			}
		} catch (error) {
			// Setup threw before the prompt went live: its follow-ups go back with it.
			this.#reportDroppedCustomPrompt(message, options, followUps);
			throw error;
		}
	}

	/**
	 * Hand a custom prompt that never reached the agent back with its unsent follow-ups.
	 * Without follow-ups a dropped custom prompt is not reported.
	 */
	#reportDroppedCustomPrompt(
		message: Pick<CustomMessage, "content">,
		options: Pick<CustomPromptOptions, "inputAdmission" | "queueChipText"> | undefined,
		followUps: PromptFollowUps | undefined,
	): void {
		if (!followUps?.held) return;
		const images =
			typeof message.content === "string"
				? []
				: message.content.filter((part): part is ImageContent => part.type === "image");
		this.#reportDroppedPrompt(
			options?.queueChipText ?? this.#getCustomMessageTextContent(message),
			{ images: images.length > 0 ? images : undefined, inputAdmission: options?.inputAdmission },
			followUps,
		);
	}

	async #dispatchCustomPrompt<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details" | "attribution" | "tag">,
		options: CustomPromptOptions | undefined,
		outcome: PromptDispatchOutcome,
		followUps: PromptFollowUps | undefined,
	): Promise<boolean> {
		const admission = options?.inputAdmission;
		if (admission?.withdrawn) return false;
		const onPromptQueuedAdmitted = this.#onQueuedPromptAdmitted(followUps, options?.onPromptAdmitted);
		const textContent =
			typeof message.content === "string"
				? message.content
				: message.content
						.filter((content): content is TextContent => content.type === "text")
						.map(content => content.text)
						.join("");

		let keywordNotices: CustomMessage[] = [];
		let inputEffects: TaggedInputEffects | undefined;
		const userSkill = message.customType === SKILL_PROMPT_MESSAGE_TYPE && message.attribution === "user";
		if (userSkill) {
			const details = message.details;
			let skillArgs = "";
			if (details && typeof details === "object" && "args" in details && typeof details.args === "string") {
				skillArgs = details.args;
			}
			const budget = parseTurnBudget(skillArgs);
			const order = ++this.#inputBudgetOrder;
			if (admission || message.tag !== undefined) inputEffects = { budget: { value: budget, order } };
			else this.#beginInputBudget(budget, order);
			keywordNotices = this.#createMagicKeywordNotices(skillArgs);
		}

		if (options?.queueOnly || this.isStreaming) {
			this.#pendingRunSetups.delete(outcome);
			const streamingBehavior = options?.streamingBehavior;
			if (!streamingBehavior) {
				// Mirrors #dispatchPrompt: busy because the agent owns a turn claims the
				// session; busy only from queueOnly or another prompt's setup claims
				// nothing.
				if (this.isStreaming) outcome.sessionClaimed = this.agent.state.isStreaming;
				throw new AgentBusyError();
			}
			admission?.track();

			const queued = await this.#queueCustomMessage(message, streamingBehavior, {
				queueChipText: options?.queueChipText,
				prependMessages: userSkill ? this.#queuedPromptNotices(keywordNotices, admission) : undefined,
				onPromptAdmitted: onPromptQueuedAdmitted,
				onPromptQueued: options?.onPromptQueued,
				inputAdmission: admission,
				inputEffects,
			});
			if (admission?.withdrawn) return false;
			// Still held only if the message was not queued (an aside whose session changed while it was prepared).
			this.#reportDroppedCustomPrompt(message, options, followUps);
			if (!queued && options?.throwOnDrop) {
				outcome.sessionClaimed = false;
				throw new PromptDroppedError();
			}
			outcome.sessionClaimed = true;
			return true;
		}
		this.#trackRunSetup(outcome, admission);

		const customMessage: CustomMessage<T> = {
			role: "custom",
			customType: message.customType,
			content: message.content,
			display: message.display,
			details: message.details,
			attribution: message.attribution ?? "agent",
			...(message.tag !== undefined && { tag: message.tag }),
			timestamp: Date.now(),
		};
		const hasSkillImages =
			isUserInvokedSkillPrompt(customMessage) &&
			Array.isArray(customMessage.content) &&
			customMessage.content.some(part => part.type === "image");
		const preparationGeneration = this.#promptGeneration;
		const preparedMessage = hasSkillImages ? await this.#normalizeAgentMessageImages(customMessage) : customMessage;
		if (admission?.withdrawn) return false;
		if (this.isStreaming && this.#promptGeneration === preparationGeneration) admission?.track();
		const descriptionNotice = hasSkillImages
			? await this.#buildSkillImageDescriptionNotice(preparedMessage, admission?.signal)
			: undefined;
		// Same drop as #dispatchPrompt: abort() during normalization or the vision
		// description must not publish the skill or start a turn afterwards.
		if (admission?.withdrawn) {
			this.#providerBoundary.discardImageDescriptionFiles(descriptionNotice);
			return false;
		}
		const dropForDisposal = this.#isDisposed && queuedInputTag(preparedMessage) !== undefined;
		if (hasSkillImages && (this.#promptGeneration !== preparationGeneration || dropForDisposal)) {
			admission?.finish();
			if (dropForDisposal) this.#providerBoundary.discardImageDescriptionFiles(descriptionNotice);
			else this.#providerBoundary.publishImageDescriptionFiles(descriptionNotice);
			outcome.sessionClaimed = false;
			this.#reportDroppedCustomPrompt(message, options, followUps);
			if (options?.throwOnDrop) throw new PromptDroppedError();
			return true;
		}

		// Image normalization and the vision-description call suspend after the
		// isStreaming check above, so a concurrent submission can start a turn in
		// between. Re-check before dispatch and queue with the already-prepared
		// content, mirroring #dispatchPrompt; no await sits between this check and
		// #promptWithMessage's in-flight increment.
		if (this.isStreaming) {
			this.#pendingRunSetups.delete(outcome);
			const streamingBehavior = options?.streamingBehavior;
			if (!streamingBehavior) {
				this.#providerBoundary.discardImageDescriptionFiles(descriptionNotice);
				outcome.sessionClaimed = this.agent.state.isStreaming;
				throw new AgentBusyError();
			}
			admission?.track();
			const queued = await this.#queueCustomMessage(message, streamingBehavior, {
				queueChipText: options?.queueChipText,
				preprocessed: { content: preparedMessage.content, descriptionNotice },
				prependMessages: userSkill ? this.#queuedPromptNotices(keywordNotices, admission) : undefined,
				onPromptAdmitted: onPromptQueuedAdmitted,
				onPromptQueued: options?.onPromptQueued,
				inputAdmission: admission,
				inputEffects,
			});
			if (admission?.withdrawn) return false;
			// Still held only if the message was not queued (an aside whose session changed while it was prepared).
			this.#reportDroppedCustomPrompt(message, options, followUps);
			if (!queued && options?.throwOnDrop) {
				outcome.sessionClaimed = false;
				throw new PromptDroppedError();
			}
			outcome.sessionClaimed = true;
			return true;
		}
		if (inputEffects?.budget) this.#beginInputBudget(inputEffects.budget.value, inputEffects.budget.order);
		const openingModelNotice = this.#finishOpeningAdmission(admission);
		const openingImageNotice = this.#providerBoundary.publishImageDescriptionFiles(descriptionNotice);
		this.#pendingRunSetups.delete(outcome);
		const dispatchResult = await this.#promptWithMessage(preparedMessage, textContent, {
			...options,
			followUpBatch: followUps,
			prependMessages:
				keywordNotices.length > 0 || openingModelNotice || openingImageNotice
					? [
							...keywordNotices,
							...(openingModelNotice ? [openingModelNotice] : []),
							...(openingImageNotice ? [openingImageNotice] : []),
						]
					: undefined,
		});
		outcome.sessionClaimed = dispatchResult === true;
		if (dispatchResult !== true) {
			const refusal = dispatchResult === false ? undefined : dispatchResult;
			this.#reportDroppedCustomPrompt(message, options, followUps);
			if (options?.throwOnDrop) throw new PromptDroppedError(refusal);
		}
		return outcome.sessionClaimed;
	}

	/** Describe normalized images in a user-invoked skill prompt before delivery. */
	async #buildSkillImageDescriptionNotice(
		message: CustomMessage,
		signal?: AbortSignal,
	): Promise<CustomMessage | undefined> {
		if (!isUserInvokedSkillPrompt(message) || !Array.isArray(message.content)) return undefined;
		const images = message.content.filter((part): part is ImageContent => part.type === "image");
		return images.length > 0
			? this.#buildImageDescriptionNotice(images, signal, undefined, queuedInputTag(message) !== undefined)
			: undefined;
	}

	/**
	 * Queue ownership belongs to Agent; only actual user deliveries refresh submission policy. Agent messages alone
	 * continue an open turn or run under what its preparation committed ({@link SessionTools.turnPromptPrepared}).
	 * A batch of them is prepared as a wake (with the same withdrawal rollback as a user batch) when no turn or run
	 * preparation governs it, or when a base prompt replaced that run's override since.
	 */
	#prepareQueuedUserMessages = (
		messages: readonly AgentMessage[],
		signal: AbortSignal,
		queue: QueuedMessageQueue,
	): Promise<QueuedMessagePreparation> | undefined => {
		const userMessages = messages.filter(isUserAuthoredQueuedMessage);
		const first = userMessages[0];
		if (!first) {
			if (
				!this.#pendingWithdrawnBatchRestore &&
				this.#tools.turnPromptPrepared &&
				(!this.#preparedRun ||
					!this.#preparedRun.systemPrompt ||
					this.#preparedRun.systemPrompt === this.agent.state.systemPrompt)
			) {
				// Nothing to prepare: a pending fallback notice reaches the model with the request's missing context.
				return undefined;
			}
			return this.#prepareAndCommitQueuedBatch(
				() => this.#prepareAgentStart(messages[0], "", undefined, this.#promptGeneration, signal, "queued", "wake"),
				"",
				signal,
				true,
			);
		}
		const staging = userMessages.some(message => queuedInputTag(message) !== undefined)
			? { owners: userMessages }
			: undefined;
		const taggedText = staging ? new Map<AgentMessage, string>() : undefined;
		const text: string[] = [];
		const nativeText: string[] = taggedText ? [] : text;
		const images: ImageContent[] = [];
		for (const message of userMessages) {
			if (!("content" in message)) continue;
			let prompt: string;
			if (typeof message.content === "string") {
				prompt = message.content;
			} else {
				const parts: string[] = [];
				for (const part of message.content) {
					if (part.type === "text") parts.push(part.text);
					else if (part.type === "image") images.push(part);
				}
				prompt = parts.join("");
			}
			text.push(prompt);
			if (taggedText) {
				if (queuedInputTag(message) === undefined) nativeText.push(prompt);
				else taggedText.set(message, prompt);
			}
		}
		const promptText = text.join("\n\n");
		const preparationImages = images.length > 0 ? images : undefined;
		// Steering amends the running task; only a follow-up starts a new one worth routing.
		const startPreparation = () =>
			queue === "followUp" && userMessages.some(message => this.#isAutoPrewalkTask(message))
				? this.#prepareQueuedAutoPrewalkTask(first, promptText, preparationImages, signal, staging)
				: this.#prepareAgentStart(
						first,
						promptText,
						preparationImages,
						this.#promptGeneration,
						signal,
						"queued",
						"prompt",
						staging,
					);
		return this.#prepareAndCommitQueuedBatch(
			startPreparation,
			taggedText ? nativeText.join("\n\n") : promptText,
			signal,
			false,
			taggedText,
		);
	};

	/**
	 * Drain any withdrawn batch's deferred model undo before starting the next batch's preparation, then run
	 * preparation and finish it on delivery: apply `chillax` (untagged chillax applies on dequeue; for tagged input,
	 * only its own provider request can apply it), and roll back what the preparation changed itself (model,
	 * retry-fallback state, thinking level) if the batch is withdrawn or throws.
	 */
	async #prepareAndCommitQueuedBatch(
		startPreparation: () => Promise<QueuedMessagePreparation>,
		promptText: string,
		signal: AbortSignal,
		agentOnly: boolean,
		taggedText?: ReadonlyMap<AgentMessage, string>,
	): Promise<QueuedMessagePreparation> {
		if (this.#pendingWithdrawnBatchRestore) {
			const pending = this.#pendingWithdrawnBatchRestore;
			this.#pendingWithdrawnBatchRestore = undefined;
			await pending();
		}
		if (signal.aborted) return { commit: () => undefined };
		if (
			agentOnly &&
			this.#tools.turnPromptPrepared &&
			(!this.#preparedRun ||
				!this.#preparedRun.systemPrompt ||
				this.#preparedRun.systemPrompt === this.agent.state.systemPrompt)
		) {
			return { commit: () => [] };
		}
		const rollback: PreparationRollback = {
			model: this.#requestedModel ?? this.model,
			thinking: this.#models.snapshotThinkingState(),
			retryFallback: this.#recovery.snapshotRetryFallbackState(),
			writes: { start: { ...this.#stateWrites }, own: {} },
		};
		let preparation: QueuedMessagePreparation;
		try {
			preparation = await preparationWriteScope.run(rollback.writes, startPreparation);
		} catch (error) {
			this.#usagePreflightReadyForNextModelCall = false;
			this.#usagePreflightReadyModel = undefined;
			await this.#rollBackPreparation(rollback);
			throw error;
		}
		if (signal.aborted) {
			this.#usagePreflightReadyForNextModelCall = false;
			this.#usagePreflightReadyModel = undefined;
			await this.#rollBackPreparation(rollback);
			return { commit: () => undefined };
		}
		return {
			inputContext: preparation.inputContext,
			publishedSystemPrompt: preparation.publishedSystemPrompt,
			commit: () => {
				const promptSnapshot = this.#tools.snapshotTurnSystemPrompt();
				const preparedRunSnapshot = this.#preparedRun;
				// What the commit writes here (`chillax`'s thinking level) is the batch's own, as its handlers' writes are;
				// the prewalk's own switches run outside this scope (see #prepareQueuedAutoPrewalkTask).
				const prepared = preparationWriteScope.run(rollback.writes, () => {
					const committed = preparation.commit();
					if (committed === undefined) return undefined;
					const relaxed = this.#models.applyChillax(promptText);
					if (taggedText && !relaxed) {
						for (const [message, text] of taggedText) {
							const owner = inputThinkingOwner(message);
							const previous = owner && this.#pendingInputThinking?.get(owner);
							if (owner && !previous) continue; // This exact input's candidate was already settled.
							this.#models.applyChillax(text, thinking => this.#stageInputThinking(message, thinking), previous);
						}
					}
					return committed;
				});
				if (prepared === undefined) {
					this.#usagePreflightReadyForNextModelCall = false;
					this.#usagePreflightReadyModel = undefined;
					this.#undoWithdrawnBatchState(rollback);
					return undefined;
				}
				// A synchronous subscriber (e.g. on `thinking_level_changed` from `chillax`) can withdraw the claimed
				// batch before core confirms delivery; core then drops the batch. Roll back every mutation the
				// withdrawn batch's preparation made (turn prompt, `#preparedRun`, and the thinking level, retry-fallback
				// state and model switch whose every write since the preparation began was its own) so a continuing run
				// or later batch sees the pre-batch state, and a no-run attempt leaves no stale state.
				if (signal.aborted) {
					this.#tools.restoreTurnSystemPrompt(promptSnapshot);
					this.#preparedRun = preparedRunSnapshot;
					this.#usagePreflightReadyForNextModelCall = false;
					this.#usagePreflightReadyModel = undefined;
					this.#undoWithdrawnBatchState(rollback);
					return undefined;
				}
				return prepared;
			},
		};
	}

	/** Counts a write of `value`; inside a preparation's chain ({@link preparationWriteScope}) it is that preparation's own. */
	#noteStateWrite(value: PreparationValue): void {
		const previous = this.#stateWrites[value];
		const count = ++this.#stateWrites[value];
		const writes = preparationWriteScope.getStore();
		if (!writes) return;
		// The value stays the preparation's only while no write since the preparation began was another's.
		const last = writes.own[value] ?? writes.start[value];
		writes.own[value] = last === previous ? count : false;
	}

	/** Whether the preparation wrote `value` and every write to it since the preparation began was its own. */
	#preparationOwns(rollback: PreparationRollback, value: PreparationValue): boolean {
		return rollback.writes.own[value] === this.#stateWrites[value];
	}

	/**
	 * Undoes what a withdrawn or failed preparation changed itself. It writes a value back only if every write to that
	 * value since the preparation began was the preparation's own (its handlers, its commit and its undo), checked with
	 * no await between the check and the write.
	 */
	async #rollBackPreparation(rollback: PreparationRollback): Promise<void> {
		const model = rollback.model;
		if (
			model &&
			(this.#requestedModel ?? this.model) !== model &&
			this.#preparationOwns(rollback, "model") &&
			!this.#isDisposed
		) {
			// The undo's writes are the preparation's own. Its model write follows an await of the model's metadata:
			// `isCurrent` checks the model again after that await, with no await before the write.
			await preparationWriteScope.run(rollback.writes, () =>
				this.#models.setModel(model, "default", {
					persist: false,
					isCurrent: () => !this.#isDisposed && this.#preparationOwns(rollback, "model"),
				}),
			);
		}
		// Checked after the undo, with no await before the write.
		if (this.#preparationOwns(rollback, "retryFallback")) {
			this.#recovery.restoreRetryFallbackState(rollback.retryFallback);
		}
		if (this.#preparationOwns(rollback, "thinking")) this.#models.restoreThinkingState(rollback.thinking);
	}

	/**
	 * After a batch was withdrawn at its commit: what its preparation changed itself comes back at once when it kept
	 * the model, and with the model's undo, before the next model call, when it switched it.
	 */
	#undoWithdrawnBatchState(rollback: PreparationRollback): void {
		if (
			rollback.model &&
			(this.#requestedModel ?? this.model) !== rollback.model &&
			this.#preparationOwns(rollback, "model")
		) {
			this.#pendingWithdrawnBatchRestore ??= () => this.#rollBackPreparation(rollback);
			return;
		}
		if (this.#preparationOwns(rollback, "retryFallback")) {
			this.#recovery.restoreRetryFallbackState(rollback.retryFallback);
		}
		if (this.#preparationOwns(rollback, "thinking")) this.#models.restoreThinkingState(rollback.thinking);
	}

	/** Runs the model undo a withdrawn batch scheduled, if one is pending. */
	async #drainPendingWithdrawnBatchRestore(): Promise<void> {
		const pending = this.#pendingWithdrawnBatchRestore;
		if (!pending) return;
		this.#pendingWithdrawnBatchRestore = undefined;
		await pending();
	}
	/**
	 * A queued follow-up starts a new task. A tagged batch can still lose after dequeue;
	 * only its provider request may retire the old task and arm the new one.
	 *
	 * The prewalk's own work (the return from the previous task's handoff, the judgment) runs outside the preparation's
	 * write scope: the return has its own way back (the handoff the next task returns from), which a withdrawn and
	 * retried preparation of this task keeps, so the batch's rollback leaves it.
	 */
	async #prepareQueuedAutoPrewalkTask(
		message: AgentMessage,
		prompt: string,
		images: ImageContent[] | undefined,
		signal: AbortSignal,
		staging: { owners: readonly AgentMessage[] } | undefined,
	): Promise<QueuedMessagePreparation> {
		const generation = this.#promptGeneration;
		const start = staging && this.#prewalk.captureAutoTask();
		const switching = start && preparationWriteScope.exit(() => this.#startTaggedPrewalkSwitch(start, signal));
		if (switching && staging) {
			for (const owner of staging.owners) this.#queuedPrewalkSwitches.set(owner, switching);
			await switching.ready;
		} else if (!start) await preparationWriteScope.exit(() => this.#prewalk.beginAutoTask());
		signal.throwIfAborted();
		const autoPrewalk = preparationWriteScope.exit(() => this.#prewalk.classifyAuto(prompt, signal, start));
		const preparation = await this.#prepareAgentStart(
			message,
			prompt,
			images,
			generation,
			signal,
			"queued",
			"prompt",
			staging,
		);
		const decision = await autoPrewalk;
		const inputContext = preparation.inputContext;
		if (start && inputContext && (decision || start.retiresPrevious)) {
			return {
				...preparation,
				inputContext: {
					...inputContext,
					prepare: (recallBase, runSignal, forProvider) => {
						const prepared = inputContext.prepare(recallBase, runSignal);
						if (!forProvider) return prepared;
						const attachDecision = (preview: PreparedInputContext | undefined) => {
							if (!preview || runSignal?.aborted || !inputContext.isOwned()) return undefined;
							const ownsPrevious = start.ownsPrewalk();
							const selection = this.#prewalk.captureAutoTask();
							const arm = this.#prewalk.prepareAuto(decision, ownsPrevious ? start : undefined);
							const candidate: PreparedInputContext = {
								...preview,
								isCurrent: recordAborted => selection.isCurrent() && preview.isCurrent(recordAborted),
								delivery: {
									history:
										switching &&
										this.#providerBoundary.readsOtherCompaction(switching.previousRoute, this.model)
											? this.messages.slice()
											: undefined,
									modelState: switching && {
										appendOnlyContext: this.agent.appendOnlyContext,
										thinking: {
											reasoning: this.agent.state.thinkingLevel,
											disableReasoning: this.agent.state.disableReasoning ?? false,
											promptCacheKey: this.agent.promptCacheKey,
										},
									},
									messages: arm?.nudge ? [arm.nudge] : undefined,
									removeHistory: ownsPrevious && start.retiresArm ? isPrewalkPlanNudge : undefined,
									commit: () => {
										if (!selection.isCurrent()) return;
										if (ownsPrevious) start.retire();
										arm?.commit();
									},
								},
							};
							const recall = this.#preparedMemoryRecalls.get(preview);
							if (recall) this.#preparedMemoryRecalls.set(candidate, recall);
							return candidate;
						};
						return prepared instanceof Promise ? prepared.then(attachDecision) : attachDecision(prepared);
					},
				},
			};
		}
		return {
			inputContext: preparation.inputContext,
			publishedSystemPrompt: preparation.publishedSystemPrompt,
			commit: () => {
				const additional = preparation.commit();
				if (additional === undefined) return undefined;
				const planMessage = this.#prewalk.applyAuto(decision);
				return planMessage ? [...additional, planMessage] : additional;
			},
		};
	}

	/**
	 * The ordinary prewalk selection (a write of the requested model, which the serving route follows between runs),
	 * with an inverse that belongs only to the tagged input.
	 */
	#startTaggedPrewalkSwitch(start: AutoPrewalkStart, signal: AbortSignal): TaggedPrewalkSwitch | undefined {
		const restore = start.restore;
		const previousModel = this.#requestedModel ?? this.model;
		const previousRoute = this.model;
		if (!restore || !previousModel) return undefined;
		const generation = this.#sessionGeneration;
		// The whole thinking state, the auto baseline included, for the withdrawal to restore.
		const thinking = this.#models.captureThinkingSnapshot();
		const level = thinking.level;
		const configured = this.configuredThinkingLevel();
		let revision: number | undefined;
		let selected: Model | undefined;
		let journaled = false;
		let withdrawn = false;
		let rollback: Promise<void> | undefined;
		let inheritedCacheKey: string | undefined;
		const ownsSelection = () =>
			revision === this.#modelSelectionRevision &&
			this.#requestedModel === selected &&
			generation === this.#sessionGeneration &&
			start.selectionIsCurrent();
		const ready = (async () => {
			try {
				const planningModel = await this.#models.prepareTemporaryModel(restore.model);
				if (withdrawn || signal.aborted || generation !== this.#sessionGeneration || !start.isCurrent()) return;
				if (this.agent.promptCacheKey === this.#inheritedProviderPromptCacheKey) {
					inheritedCacheKey = this.#inheritedProviderPromptCacheKey;
				}
				await this.#models.setPreparedTemporaryModel(
					planningModel,
					restore.thinkingLevel,
					{
						prewalk: true,
						restore: true,
						selectionIsCurrent: () => !withdrawn && ownsSelection(),
						onModelSelected: () => {
							revision = this.#modelSelectionRevision;
							selected = this.#requestedModel;
						},
						onModelRecorded: () => {
							journaled = true;
						},
					},
					"automatic",
				);
			} catch (error) {
				if (!withdrawn && !signal.aborted && start.selectionIsCurrent()) {
					this.emitNotice(
						"warning",
						`Prewalk: could not restore ${restore.model.provider}/${restore.model.id}: ${error instanceof Error ? error.message : String(error)}`,
						"prewalk",
					);
				}
			}
		})();
		return {
			previousRoute,
			ready,
			withdraw: () => {
				if (withdrawn) return rollback;
				withdrawn = true;
				if (!ownsSelection()) return undefined;
				const result = this.#tools
					.trackModelSwitch(async () => {
						const editMode = this.#tools.resolveActiveEditMode();
						const routeBeforeRestore = this.model;
						const effortChanged = this.thinkingLevel !== level || this.configuredThinkingLevel() !== configured;
						const { revision: restoredRevision, route: restoredRoute } =
							this.#selectModelWithProviderSessionReset(previousModel, () => {
								// Restore effort before synchronous model_changed subscribers see the model.
								this.#models.restoreThinkingSnapshot(thinking);
							});
						const stillRestoring = () =>
							this.#modelSelectionRevision === restoredRevision &&
							this.#sessionGeneration === generation &&
							start.selectionIsCurrent();
						if (!stillRestoring()) return;
						if (journaled) {
							this.sessionManager.appendModelChange(
								`${previousModel.provider}/${previousModel.id}`,
								PREWALK_MODEL_CHANGE_ROLE,
							);
							if (effortChanged) {
								this.sessionManager.appendThinkingLevelChange(level, configured);
								this.#emit({ type: "thinking_level_changed", thinkingLevel: level, configured });
							}
						}
						// Finish any outgoing view rebuild before rebuilding the restored one.
						await ready;
						if (!stillRestoring()) return;
						if (restoredRoute) await this.#reconcileModelDependentState(restoredRoute, stillRestoring);
						if (!stillRestoring()) return;
						await this.#tools.syncAfterModelChange(editMode, routeBeforeRestore, { isCurrent: stillRestoring });
						// A change to the base prompt clears inherited affinity. Restore it only
						// after the rebuild, and only if no newer selection or key took over.
						if (
							stillRestoring() &&
							this.#requestedModel === previousModel &&
							inheritedCacheKey !== undefined &&
							this.agent.promptCacheKey === undefined
						) {
							this.agent.promptCacheKey = this.#inheritedProviderPromptCacheKey = inheritedCacheKey;
						}
					})
					.catch(error => {
						logger.warn("Prewalk withdrawal could not refresh the restored model view", { error: String(error) });
					});
				rollback = result;
				this.#prewalkRollbacks.add(result);
				void result.then(() => this.#prewalkRollbacks.delete(result));
				return result;
			},
		};
	}

	/** A new top-level task the user authored: a typed prompt or a user-invoked skill, never injected or delegated. */
	#isAutoPrewalkTask(message: AgentMessage): boolean {
		if (this.#agentKind !== "main") return false;
		if (message.role === "user") return !message.synthetic && message.attribution !== "agent";
		return message.role === "custom" && isUserInvokedSkillPrompt(message);
	}

	/**
	 * Stage extension results; committing them must remain synchronous with delivery validation.
	 *
	 * `signal` cancels awaited setup (the MCP discovery wait, memory auto-recall and the handlers) for both direct and
	 * queued turns.
	 * `origin` decides the disposal contract: a direct prompt admitted before {@link beginDispose}
	 * still runs to a settled turn, while a queued turn never starts on a disposed session.
	 * `reason: "wake"` prepares a run that a message starts, not a prompt, or that `agent.continue()` starts with no
	 * governing preparation ({@link #continueAgent}): it builds no memory recall, gives the handlers an empty `prompt`
	 * on the base system prompt, and applies their system prompt without their messages.
	 */
	async #prepareAgentStart(
		message: AgentMessage,
		prompt: string,
		images: ImageContent[] | undefined,
		generation: number,
		signal: AbortSignal | undefined,
		origin: "direct" | "queued",
		reason: "prompt" | "wake" = "prompt",
		staging?: {
			owners: readonly AgentMessage[];
			recallBase?: string[];
			cache?: {
				rerenderRecall?: SystemPromptPreparation["rerender"];
				rendered?: {
					base: string[];
					override: string[] | undefined;
					companions: AgentMessage[];
				};
			};
		},
	): Promise<QueuedMessagePreparation> {
		const sessionGeneration = this.#sessionGeneration;
		const alreadyDisposing = this.#isDisposed && origin === "direct";
		const listener = this.#unsubscribeAgent;
		let handedOff = false;
		const isAttached = () =>
			listener !== undefined &&
			listener === this.#unsubscribeAgent &&
			this.#sessionGeneration === sessionGeneration &&
			(!this.#isDisposed || alreadyDisposing);
		const isCurrent = () =>
			this.#promptGeneration === generation &&
			this.#sessionGeneration === sessionGeneration &&
			(!this.#isDisposed || alreadyDisposing) &&
			(!signal?.aborted || (staging !== undefined && handedOff));
		const isOwned = (recordAborted = false) => isAttached() && !recordAborted && isCurrent();
		const cancelled = { commit: () => undefined };
		if (this.hasPendingDeferredExtensions) await this.loadDeferredExtensions();
		const pendingMCPDiscovery = this.#pendingMCPDiscovery;
		if (pendingMCPDiscovery) {
			const timedOut = new Error("MCP discovery still pending");
			// Abort ends the wait at once.
			await withTimeout(pendingMCPDiscovery, MCP_DISCOVERY_TURN_WAIT_MS, timedOut, signal).catch(error => {
				// Only the first turn pays the wait; later turns take whatever discovery has applied.
				if (error === timedOut && this.#pendingMCPDiscovery === pendingMCPDiscovery) {
					this.#pendingMCPDiscovery = undefined;
				}
				logger.debug("Turn started before MCP discovery finished", { error: String(error) });
			});
		}
		const cache: NonNullable<typeof staging>["cache"] = staging && (staging.cache ?? {});
		const ownsMemory = staging ? () => (handedOff ? isAttached() : isCurrent()) : isCurrent;
		for (let attempt = 0; attempt < AGENT_START_POLICY_MAX_ATTEMPTS; attempt++) {
			await this.#memory.transition;
			if (!isCurrent()) return cancelled;
			const baseBeforeRecall = this.#tools.baseSystemPrompt;
			const basePreparation =
				reason === "prompt" && !staging?.recallBase
					? (cache?.rerenderRecall?.() ??
						(await this.#tools.buildSystemPromptForAgentStart(prompt, ownsMemory, signal, staging !== undefined)))
					: undefined;
			if (!isCurrent()) return cancelled;
			if (cache && !staging?.recallBase) cache.rerenderRecall = basePreparation?.rerender;
			const sourceBase = basePreparation?.sourceBase ?? baseBeforeRecall;
			const base = basePreparation?.systemPrompt ?? staging?.recallBase ?? sourceBase;
			const rendered = cache?.rendered;
			let override: string[] | undefined;
			let companions: AgentMessage[];
			if (rendered && sameItems(rendered.base, base)) {
				({ override, companions } = rendered);
			} else {
				const result = await this.#extensionRunner?.emitBeforeAgentStart(prompt, images, base, reason, signal);
				if (!isCurrent()) return cancelled;
				override = result?.systemPrompt;
				companions = [];
				const attribution = "attribution" in message ? message.attribution : undefined;
				for (const payload of reason === "prompt" ? (result?.messages ?? []) : []) {
					const normalized = normalizeCustomMessagePayload(payload);
					const explicitAttribution =
						payload !== null &&
						typeof payload === "object" &&
						!Array.isArray(payload) &&
						(payload.attribution === "user" || payload.attribution === "agent");
					companions.push(
						await this.#normalizeAgentMessageImages({
							role: "custom",
							customType: normalized.customType,
							content: normalized.content,
							display: normalized.display,
							details: normalized.details,
							attribution: explicitAttribution
								? normalized.attribution
								: (attribution ?? (message.role === "user" ? "user" : "agent")),
							timestamp: Date.now(),
						}),
					);
					if (!isCurrent()) return cancelled;
				}
				if (cache) cache.rendered = { base, override, companions };
			}
			// Overrides are opaque replacements, not string patches. Re-run only policy preparation
			// against the winning base; discard this attempt's returned context and staged memory.
			const overrideIsCurrent = () => {
				return (!staging && override === undefined) || sameItems(sourceBase, this.#tools.baseSystemPrompt);
			};
			if (!overrideIsCurrent()) continue;
			let messages = companions;
			if (basePreparation?.memoryNotice) {
				messages = [
					{
						role: "custom",
						customType: MEMORY_RECALL_CHANGES_MESSAGE_TYPE,
						content: basePreparation.memoryNotice.content,
						details: basePreparation.memoryNotice.details,
						display: false,
						attribution: "agent",
						timestamp: Date.now(),
					},
					...companions,
				];
			}
			const publish = (publishSystemPrompt: boolean): boolean => {
				if (basePreparation?.commit?.() === false) return false;
				if (!publishSystemPrompt) return true;
				if (override !== undefined) {
					this.#tools.setTurnSystemPromptOverride(override, base);
				} else {
					this.#tools.setTurnBasePrompt();
				}
				this.#preparedRun = { systemPrompt: override };
				return true;
			};
			if (staging) {
				const preview: PreparedInputContext = {
					systemPrompt: override ?? base,
					baseSystemPrompt: base,
					claimsRecall: basePreparation?.recall !== undefined,
					messages,
					isCurrent: recordAborted =>
						isOwned(recordAborted) && overrideIsCurrent() && basePreparation?.canCommit?.() !== false,
					commit: publish,
				};
				if (basePreparation?.recall) this.#preparedMemoryRecalls.set(preview, basePreparation.recall);
				let latest = preview;
				let selectedRecallBase = staging.recallBase;
				return {
					commit: () => {
						if (!isCurrent()) return undefined;
						handedOff = true;
						return [];
					},
					inputContext: {
						owners: staging.owners,
						initial: preview,
						isOwned,
						prepare: (recallBase, runSignal) => {
							if (!isOwned() || runSignal?.aborted) return undefined;
							if (
								latest.isCurrent() &&
								(recallBase === selectedRecallBase ||
									(recallBase !== undefined &&
										!latest.claimsRecall &&
										sameItems(recallBase, latest.baseSystemPrompt)))
							) {
								return latest;
							}
							return this.#prepareAgentStart(message, prompt, images, generation, runSignal, origin, reason, {
								owners: staging.owners,
								recallBase,
								cache,
							}).then(next => {
								if (!isOwned() || runSignal?.aborted || !next.commit()) return undefined;
								const candidate = next.inputContext?.initial;
								if (!candidate) return undefined;
								selectedRecallBase = recallBase;
								latest = candidate;
								return candidate;
							});
						},
					},
				};
			}
			return {
				publishedSystemPrompt: true,
				commit: () => {
					// No await may separate ownership validation from publishing memory and policy.
					if (!isCurrent() || !overrideIsCurrent()) return undefined;
					if (!publish(true)) return undefined;
					return messages;
				},
			};
		}
		if (origin === "queued") {
			// Block the queued settle drain before Agent converts this error into an
			// assistant message and resolves the running turn.
			this.#queuedMessageDrainBlocked = true;
		}
		throw new AgentStartPolicyChangedError();
	}

	async #promptWithMessage(
		message: AgentMessage,
		expandedText: string,
		options?: Pick<
			PromptOptions,
			"toolChoice" | "images" | "skipCompactionCheck" | "solutionSpace" | "onPromptAdmitted"
		> & {
			prependMessages?: AgentMessage[];
			skipPostPromptRecoveryWait?: boolean;
			acceptTerminalEmptyStop?: boolean;
			/** Follow-ups held until this run goes live; queued behind it then. */
			followUpBatch?: PromptFollowUps;
		},
	): Promise<boolean | CostCapRefusal> {
		// Returns true when dispatched, the prompt's own cost refusal when capped,
		// or false for another pre-dispatch drop. The caller can hand back the unsent prompt.
		if (queuedInputTag(message) !== undefined) this.#runOpeners.add(message);
		const inFlightEpoch = this.#beginInFlight();
		// Client ownership is reserved by #prompt before dispatch preprocessing
		// and released when its bracket settles; callers that reach this
		// directly (auto-continue, queued-hidden drain) are autonomous and
		// deliberately do not claim it.
		const generation = this.#promptGeneration;
		this.#promptSequence++;
		const setupAbort = new AbortController();
		this.#turnSetupAbortControllers.add(setupAbort);
		// What this prompt's preparation committed, until the prompt's run goes live.
		let unstartedRun: { systemPrompt: string[] | undefined } | undefined;
		try {
			options?.onPromptAdmitted?.();
			if (this.#prewalkRollbacks.size > 0) await Promise.all(this.#prewalkRollbacks);
			// Auto-prewalk: return from the previous task's handoff before the usage preflight checks the model,
			// then judge this task alongside the rest of setup; the decision is applied right before dispatch.
			const autoPrewalkTask = this.#isAutoPrewalkTask(message);
			if (autoPrewalkTask) await this.#prewalk.beginAutoTask();
			const autoPrewalk = autoPrewalkTask ? this.#prewalk.classifyAuto(expandedText, setupAbort.signal) : undefined;
			if (!(await logger.time("prompt:usagePreflight", () => this.#runUsageAwarePreflightForNextModelCall()))) {
				return false;
			}
			// A capped session hands the prompt back rather than start a run whose first request it refuses.
			const refusal = this.#refuseOverCostCap();
			if (refusal) return refusal;
			// Flush any pending bash messages before the new prompt
			await this.#bash.flushPending();
			this.#eval.flushPending();
			// This turn carries the assignment: IRC asides parked for it fold in ahead of the message.
			this.#ircAwaitingAssignment = false;
			this.#recordWithoutTurn(this.#irc.drainPending());

			this.#todo.resetCycle();
			this.#resetPromptMaintenanceState();
			this.#recovery.setAcceptTerminalEmptyStop(options?.acceptTerminalEmptyStop === true);

			// Validate model
			const model = this.model;
			if (!model) {
				throw new PromptPreflightError(
					"No model selected.\n\n" +
						`Use /login, set an API key environment variable, or create ${getAgentDbPath()}\n\n` +
						"Then use /model to select a model.",
				);
			}

			// Validate API key. A key that may come back without the user configuring
			// one (a `!command` apiKey that produced nothing, stored credentials that
			// cannot serve now, including an OAuth account pool none of whose accounts
			// can) is left to the turn, whose resolver fails retryably so auto-retry
			// covers it. For any other provider without a key, or whose key lookup
			// refuses (an OAuth account pool the session is restricted to), the run's
			// route hook serves the turn on another route that has one: the requested
			// model, when a fallback whose key went missing serves it, else the next
			// model of its chain (or waits for one that cools); only when none can is
			// the missing key reported. A lookup that refused then reports its own refusal.
			let apiKey: string | undefined;
			let keyRefusal: AIError.MissingApiKeyError | undefined;
			try {
				apiKey = await logger.time("prompt:apiKey", () =>
					this.#modelRegistry.getApiKey(model, this.sessionId, { signal: setupAbort.signal }),
				);
			} catch (error) {
				if (setupAbort.signal.aborted) return false;
				if (!(error instanceof AIError.MissingApiKeyError)) throw error;
				keyRefusal = error;
			}
			if (setupAbort.signal.aborted) return false;
			if (
				!apiKey &&
				!(await this.#modelRegistry.missingKeyMayRecover(model.provider, this.sessionId, setupAbort.signal)) &&
				!(await this.#recovery.hasRouteWithoutKeyOf(model, setupAbort.signal))
			) {
				if (setupAbort.signal.aborted) return false;
				if (keyRefusal) throw keyRefusal;
				throw new PromptPreflightError(
					`No API key found for ${model.provider}.\n\n` +
						`Use /login, set an API key environment variable, or create ${getAgentDbPath()}`,
				);
			}

			// Recover a previously failed/incomplete assistant turn before sending.
			// Successful historical turns take the cheaper pre-prompt threshold path
			// below; re-running the full post-turn check on resume can synchronously
			// rewrite/re-render old context before the new prompt starts.
			const lastAssistant = this.#findLastAssistantMessage();
			if (
				lastAssistant &&
				!options?.skipCompactionCheck &&
				(lastAssistant.stopReason === "error" || lastAssistant.stopReason === "length")
			) {
				await this.#maintenance.checkCompaction(lastAssistant, false, false);
			}

			await this.#prewalk.armPlanYoloIfNeeded();

			// Build messages array (session context, eager todo prelude, then active prompt message)
			const messages: AgentMessage[] = [];
			const planReferenceMessage = await this.#buildPlanReferenceMessage();
			if (planReferenceMessage) messages.push(planReferenceMessage);
			const planModeMessage = await this.#buildPlanModeMessage();
			if (planModeMessage) {
				messages.push(planModeMessage);
			}
			const goalModeMessage = this.#buildGoalModeMessage();
			if (goalModeMessage) {
				messages.push(goalModeMessage);
			}
			const vibeModeMessage = this.#buildVibeModeMessage();
			if (vibeModeMessage) {
				messages.push(vibeModeMessage);
			}
			if (options?.prependMessages) {
				messages.push(...options.prependMessages);
			}

			// Early bail-out: if a newer abort/prompt cycle started during setup,
			// return before mutating shared state (nextTurn messages, system prompt).
			if (this.#promptGeneration !== generation) {
				return false;
			}

			// Reserve the position before the prompt's message for the hidden
			// notices built after pre-prompt maintenance (see below).
			const hiddenNoticeIndex = messages.length;
			messages.push(message);
			// Fallback notices stay pending until a request actually records them.
			const nextTurnMessages = this.#takePromptNextTurnMessages();
			for (const msg of nextTurnMessages) {
				if (msg.customType === "session-persistence-error" && !this.sessionManager.getPersistenceFailure())
					continue;
				messages.push(msg);
			}

			// Auto-read @filepath mentions
			const fileMentions = extractFileMentions(expandedText);
			if (fileMentions.length > 0) {
				const fileMentionMessages = await generateFileMentionMessages(fileMentions, this.sessionManager.getCwd(), {
					autoResizeImages: cfgImagesAutoResize.get(this.settings),
					useHashLines: resolveFileDisplayMode(this).hashLines,
					snapshotStore: getEditStore(this),
					signal: setupAbort.signal,
				});
				for (const fileMentionMessage of fileMentionMessages) {
					messages.push(await this.#normalizeAgentMessageImages(fileMentionMessage));
					// `@image.png` mentions are attachments too: a text-only model gets the
					// same vision-description companion as `options.images`, decided for the
					// route the run this prompt starts will most likely take.
					const mentionImages = fileMentionMessage.files.flatMap(file => (file.image ? [file.image] : []));
					const descriptionNotice =
						mentionImages.length > 0
							? await this.#buildImageDescriptionNotice(mentionImages, undefined, this.#likelyRoute()?.model)
							: undefined;
					if (descriptionNotice) messages.push(descriptionNotice);
				}
			}

			const preparation = await logger.time("prompt:prepareAgentStart", () =>
				this.#prepareAgentStart(message, expandedText, options?.images, generation, setupAbort.signal, "direct"),
			);
			const preparedMessages = preparation.commit();
			if (!preparedMessages) return false;
			unstartedRun = this.#preparedRun;
			messages.push(...preparedMessages);

			// Only the xd:// mount notice can carry substantial inline docs (up to
			// XDEV_DOCS_TOTAL_BUDGET), so preview it in a copy and let context
			// maintenance see the request's true size. The tool-roster notice is a
			// tiny name list with no budget impact, so it is not previewed here — it
			// must always ship alongside the schema change it describes (see below).
			const previewXdevMountNotice = this.#tools.peekXdevMountNotice();
			const maintenanceMessages = previewXdevMountNotice.notice ? [...messages] : messages;
			if (previewXdevMountNotice.notice) {
				maintenanceMessages.splice(hiddenNoticeIndex, 0, previewXdevMountNotice.notice);
			}
			await logger.time("prompt:prePromptCompaction", () =>
				this.#maintenance.runPrePromptCompactionIfNeeded(maintenanceMessages),
			);
			if (this.#promptGeneration !== generation) {
				return false;
			}
			// Auto thinking: classify this real user turn and set the effective level
			// before the model request. A user-invoked `/skill:<name>` arrives as a
			// user-attributed skill custom message whose expanded body is the task
			// prompt, so it counts as a user turn. Synthetic/tool-continuation turns
			// (developer roles), agent-originated or autoloaded skill injections, and
			// non-auto sessions are skipped. Never blocks the turn — failures fall
			// back to a concrete level inside the helper. After the pre-prompt
			// compaction: its request keeps the level the cached conversation was sent
			// with, and the level it releases is classified for this turn's request over
			// the rewritten history rather than the next turn's.
			const isUserTurn = message.role === "user" || (message.role === "custom" && isUserInvokedSkillPrompt(message));
			// `chillax` settles the turn's effort itself, so classification is skipped.
			const relaxed = isUserTurn && this.#models.applyChillax(expandedText);
			if (this.isAutoThinking && isUserTurn && !relaxed) {
				await this.#models.applyAutoThinkingLevel(expandedText, generation, options?.solutionSpace);
				if (this.#promptGeneration !== generation) {
					return false;
				}
			}
			// A withheld prompt change that is due (a held settings rebuild, a kept restored transcript prompt) goes
			// into this request's prompt, a held one instead of its notice.
			await this.#releaseWithheldPromptChangesIfDue();
			if (this.#promptGeneration !== generation) {
				return false;
			}
			if (autoPrewalk) {
				const decision = await autoPrewalk;
				if (this.#promptGeneration !== generation) return false;
				const planMessage = this.#prewalk.applyAuto(decision);
				if (planMessage) {
					messages.push(planMessage);
					// The plan nudge owns todo creation if this task has armed prewalk.
					this.#toolChoiceQueue.removeByLabel("eager-todo");
					const eager = messages.findIndex(
						candidate => candidate.role === "custom" && candidate.customType === EAGER_TODO_PRELUDE_MESSAGE_TYPE,
					);
					if (eager >= 0) messages.splice(eager, 1);
				}
			}
			// Each hidden notice is derived from the context after maintenance: a
			// rebuild it ran (promotion, a summary) absorbs what the rebuilt prompt
			// lists, so the request never carries both a rebuilt roster or catalog and
			// contradicting notice. The xd:// notice goes out as its preview
			// budgeted it, including when only a subset of previewed removals
			// remains. Other changes wait for the next prompt's estimate. The
			// roster notice always ships, keeping the model's
			// stated availability in lockstep with the wire tool list even when a
			// roster change landed during maintenance. Each later request gets the
			// ones its context lacks from #missingContextMessages.
			const hiddenNotices = [
				this.model && isAppendOnlyModel(this.model)
					? this.#tools.appendOnlyPrompt.change(this.model, this.agent.state.systemPrompt, this.messages)
					: undefined,
				this.model && isAppendOnlyModel(this.model)
					? this.#appendOnlyResponses.addition(this.model, this.agent.state.tools, this.messages)
					: undefined,
				this.#tools.takeXdevMountNotice(previewXdevMountNotice),
				this.#tools.takeToolRosterNotice(),
				// A continuation gets the history notices from the per-request hook.
				...(isUserQueuedMessage(message) ? this.#tools.historyNotices() : []),
			].filter(notice => notice !== undefined);
			if (hiddenNotices.length > 0) messages.splice(hiddenNoticeIndex, 0, ...hiddenNotices);

			const agentPromptOptions = options?.toolChoice ? { toolChoice: options.toolChoice } : undefined;
			const nonMessageTokens = computeNonMessageTokens(this, this.agent.tokenizer, this.settings.revision);
			const contextWindow = this.model?.contextWindow ?? 0;
			const breakdown = this.getContextBreakdown({ contextWindow, pendingMessages: messages });
			const promptTokens =
				breakdown?.usedTokens ??
				nonMessageTokens +
					this.agent.tokenizer.countMessages(this.messages) +
					this.agent.tokenizer.countMessages(messages);
			this.#stats.setPendingSnapshot({
				promptTokens,
				nonMessageTokens,
				cutoffCount: this.messages.length + messages.length,
			});
			try {
				await this.#recovery.promptAgentWithIdleRetry(messages, agentPromptOptions, () => {
					// Only this prompt's successful claim wakes steers parked on its dispatch.
					this.#wakeDispatchLiveWaiters();
					unstartedRun = undefined;
					options?.followUpBatch?.release();
					this.#promptSentWithheldChanges = true;
					// The level this turn's classification resolved is kept now: a turn canceled before its run went
					// live keeps none.
					this.#models.commitAutoThinkingLevel();
				});
			} finally {
				this.#stats.setPendingSnapshot(undefined);
			}
			if (!options?.skipPostPromptRecoveryWait) {
				await this.#waitForPostPromptRecovery(generation);
			}
			return true;
		} finally {
			this.#runOpeners.delete(message);
			this.#tools.clearTurnSystemPromptOverride();
			// A prompt that committed its preparation and ended before its run went live (a bail after an abort, a
			// setup step that failed) leaves no run for that preparation to govern. One committed since is a later run's.
			if (unstartedRun !== undefined && this.#preparedRun === unstartedRun) this.#preparedRun = undefined;
			this.#usagePreflightReadyForNextModelCall = false;
			this.#promptSentWithheldChanges = false;
			// Client ownership is released by #prompt's bracket, which settles
			// after this frame returns; its wake re-checks parked steers
			// against zero.
			this.#endInFlight(inFlightEpoch);
			this.#turnSetupAbortControllers.delete(setupAbort);
		}
	}

	/**
	 * Try to execute an extension command: undefined when no command matches, else whether its handler ran or threw.
	 * `onRouted` fires once the command is found, before its handler runs.
	 */
	async #tryExecuteExtensionCommand(text: string, onRouted?: () => void): Promise<"ran" | "failed" | undefined> {
		if (!this.#extensionRunner) return undefined;

		// Parse command name and args
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);

		const command = this.#extensionRunner.getCommand(commandName);
		if (!command) return undefined;
		onRouted?.();

		// Get command context from extension runner (includes session control methods)
		const ctx = this.#extensionRunner.createCommandContext();

		try {
			await this.#extensionRunner.runScoped(() => command.handler(args, ctx));
			return "ran";
		} catch (err) {
			// Emit error via extension runner
			this.#extensionRunner.emitError({
				extensionPath: `command:${commandName}`,
				event: "command",
				error: err instanceof Error ? err.message : String(err),
			});
			return "failed";
		}
	}

	#createCommandContext(): ExtensionCommandContext {
		if (this.#extensionRunner) {
			return this.#extensionRunner.createCommandContext();
		}

		return {
			ui: noOpUIContext,
			mode: "print",
			hasUI: false,
			cwd: this.sessionManager.getCwd(),
			sessionManager: this.sessionManager,
			modelRegistry: this.#modelRegistry,
			isProjectTrusted: () => true,
			// Used only when the session has no extension runner. `createAgentSession` always builds
			// one (carrying the real identity), so only hand-constructed sessions land here.
			agent: TOP_LEVEL_AGENT,

			model: this.model ?? undefined,
			models: createExtensionModelQuery(this.#modelRegistry, this.settings, () => this.model ?? undefined, {
				recordFailure: (model, failure) =>
					this.#router.recordFailure(model, {
						cause: "extension",
						untilMs: failure.untilMs,
						errorMessage: failure.reason,
					}),
				cooldownUntil: model => this.#router.cooldownUntil(model),
			}),
			isIdle: () => !this.isStreaming,
			abort: () => {
				void this.abort();
			},
			hasPendingMessages: () => this.queuedMessageCount > 0,
			withdrawQueued: (tags, options) => this.withdrawQueued(tags, options),
			shutdown: () => {
				// Await the idempotent dispose() before exiting so the browser
				// reaper and other bounded teardown complete — a fire-and-forget
				// `void this.dispose()` raced process.exit() and could leave an
				// OMP-owned Chromium alive (#5643). The exit then runs postmortem's
				// cleanup, which gives back any session lease the dispose left.
				void this.dispose().finally(() => postmortem.exitAfterCleanup(0));
			},
			resolvePlanReview: () => false,
			getPendingPlanReview: () => undefined,
			openPlanReview: async () => false,
			getContextUsage: () => this.getContextUsage(),
			getAsyncJobSnapshot: () => this.getAsyncJobSnapshot(),
			waitForIdle: () => this.waitForIdle(),
			newSession: async options => {
				const success = await this.newSession({ parentSession: options?.parentSession });
				if (!success) {
					return { cancelled: true };
				}
				if (options?.setup) {
					await options.setup(this.sessionManager);
				}
				return { cancelled: false };
			},
			branch: async entryId => {
				const result = await this.branch(entryId);
				return { cancelled: result.cancelled };
			},
			navigateTree: async (targetId, options) => {
				const result = await this.navigateTree(targetId, { summarize: options?.summarize });
				return { cancelled: result.cancelled };
			},
			compact: async instructionsOrOptions => {
				const instructions = typeof instructionsOrOptions === "string" ? instructionsOrOptions : undefined;
				const options =
					instructionsOrOptions && typeof instructionsOrOptions === "object" ? instructionsOrOptions : undefined;
				await this.compact(instructions, options);
			},
			switchSession: async sessionPath => {
				const success = await this.switchSession(sessionPath);
				return { cancelled: !success };
			},
			reload: async () => {
				await this.reload();
			},
			getSystemPrompt: () => this.systemPrompt,
			runEphemeralTurn: args => this.runEphemeralTurn(args),
			// The SDK always builds a runner (which receives the annotations factory); this runner-less
			// context only exists for directly constructed sessions, which have no `/annotate` wiring.
			annotations: UNAVAILABLE_ANNOTATIONS,
			setInterval: (callback, ms, ...args) => this.#fallbackTimers().setInterval(callback, ms, ...args),
			setTimeout: (callback, ms, ...args) => this.#fallbackTimers().setTimeout(callback, ms, ...args),
			clearTimer: timer => this.#fallbackTimers().clear(timer),
		};
	}

	/** Lazily create the runner-less command-context timer registry (#5664). */
	#fallbackTimers(): ManagedTimers {
		this.#fallbackExtensionTimers ??= new ManagedTimers((event, error) =>
			logger.warn("Extension timer callback threw", { event, error }),
		);
		return this.#fallbackExtensionTimers;
	}

	/**
	 * Try to execute a custom command. Returns the prompt string if found, null otherwise.
	 * If the command returns void, returns empty string to indicate it was handled.
	 */
	async #tryExecuteCustomCommand(text: string, admission?: QueuedInputAdmission): Promise<string | null> {
		if (this.#customCommands.length === 0 && this.#mcpPromptCommands.length === 0) return null;

		// Parse command name and args
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const argsString = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);

		// Find matching command
		const loaded =
			this.#customCommands.find(c => c.command.name === commandName) ??
			this.#mcpPromptCommands.find(c => c.command.name === commandName);
		if (!loaded) return null;
		admission?.finish();

		// Get command context from extension runner (includes session control methods)
		const baseCtx = this.#createCommandContext();
		const ctx = {
			...baseCtx,
			get withdrawQueued() {
				return baseCtx.withdrawQueued;
			},
			hasQueuedMessages: baseCtx.hasPendingMessages,
		} as unknown as CustomCommandContext;

		try {
			const args = parseCommandArgs(argsString);
			// Commands that consult findScopedSettings, including /review, must see this
			// session's cache kill switch instead of the default enabled cache.
			const result = await withActiveSettings(this.settings, () => loaded.command.execute(args, ctx, argsString));
			// If result is a string, it's a prompt to send to LLM
			// If void/undefined, command handled everything
			return result ?? "";
		} catch (err) {
			// Emit error via extension runner
			if (this.#extensionRunner) {
				this.#extensionRunner.emitError({
					extensionPath: `custom-command:${commandName}`,
					event: "command",
					error: err instanceof Error ? err.message : String(err),
				});
			} else {
				const message = err instanceof Error ? err.message : String(err);
				logger.error("Custom command failed", { commandName, error: message });
			}
			return ""; // Command was handled (with error)
		}
	}

	/**
	 * Queue a steering message to interrupt the agent mid-run. With
	 * `holdUntilNextRun` it is a next-run steer: an idle session keeps it for its
	 * next run instead of starting one (see {@link SteerOptions.holdUntilNextRun}).
	 */
	async steer(text: string, images?: ImageContent[], options?: SteerOptions): Promise<void> {
		if (text.startsWith("/")) {
			this.#throwIfExtensionCommand(text);
		}

		const expandedText = expandPromptTemplate(text, [...this.#promptTemplates]);
		// Stamp before image preprocessing so a queued image steer measures from
		// the operator's submission, not after the vision-model description.
		const submittedAt = Date.now();
		await this.#queueUserMessage(expandedText, images, "steer", {
			timestamp: submittedAt,
			attribution: options?.attribution,
			rawText: text,
			onPromptQueued: options?.onPromptQueued,
			nextRun: options?.holdUntilNextRun,
			queueId: options?.queueId,
			onTaken: options?.onTaken,
		});
	}

	/**
	 * Queue a follow-up message to process after the agent would otherwise stop.
	 * Set `options.synthetic` to enqueue a hidden developer message (agent-attributed
	 * by default) instead of a user-attributed follow-up; the plan-approval flow
	 * uses this to land its execution directive behind a queued user turn without
	 * flipping advisor auto-resume.
	 */
	async followUp(text: string, images?: ImageContent[], options?: FollowUpOptions): Promise<void> {
		if (text.startsWith("/")) {
			this.#throwIfExtensionCommand(text);
		}

		const expandedText =
			options?.expandPromptTemplates === false ? text : expandPromptTemplate(text, [...this.#promptTemplates]);
		// Stamp before image preprocessing so a queued image follow-up measures
		// from the operator's submission, not after the vision-model description.
		const submittedAt = Date.now();
		if (!options?.synthetic) {
			await this.#queueUserMessage(expandedText, images, "followUp", {
				timestamp: submittedAt,
				attribution: options?.attribution,
				rawText: text,
				onPromptQueued: options?.onPromptQueued,
			});
			return;
		}
		// Synthetic branch: agent-initiated hidden developer message. Bypass
		// #queueUserMessage (which clears advisor auto-resume suppression and
		// enqueues as a user-role message) and place the developer message
		// directly on the follow-up queue.
		const normalizedImages = await this.#normalizeImagesForModel(images);
		const content: (TextContent | ImageContent)[] = [{ type: "text", text: expandedText }];
		if (normalizedImages?.length) {
			content.push(...normalizedImages);
		}
		const imageDescriptionNotice = normalizedImages?.length
			? await this.#buildImageDescriptionNotice(normalizedImages)
			: undefined;
		this.#allowQueuedMessageDrainRetry();
		if (imageDescriptionNotice) this.agent.followUp(imageDescriptionNotice);
		const directive: AgentMessage = {
			role: "developer",
			content,
			attribution: options.attribution ?? "agent",
			timestamp: Date.now(),
			// Run-initiating synthetic prompt (e.g. approved-plan execution queued
			// behind a busy turn): replay uses the marker to clear the preceding
			// user's prompt anchor, matching the live agent_start clear.
			synthetic: true,
		};
		this.agent.followUp(directive);
		options.onPromptQueued?.(imageDescriptionNotice ? [imageDescriptionNotice, directive] : [directive]);
		this.#scheduleIdleQueueDrain();
	}

	/**
	 * Atomically enqueue a user-authored message onto the steering or follow-up
	 * queue of the currently running turn. The primitive behind the ACP
	 * `_session/steering` extension method (`packages/coding-agent/src/modes/acp/acp-agent.ts`).
	 *
	 * The busy-check is not a TOCTOU snapshot: the message is admitted through
	 * `#queueUserMessage`, which — for this admission — re-checks liveness after
	 * its awaits (image normalization / vision description) and never schedules
	 * the idle queue drain, so:
	 *
	 * - a run that settled mid-admission classifies as `false` (not admitted)
	 *   and the caller keeps its content — no invisible autonomous continuation
	 *   can claim it;
	 * - a run that stays live owns delivery: its agent loop polls the steering
	 *   queue at tool-batch and model-call boundaries.
	 *
	 * Everything else that enqueues user input (`prompt()`, `steer()`,
	 * `followUp()`, the idle paths) schedules the idle drain as before; only
	 * this admission does not, because it only ever targets a live run.
	 *
	 * @returns `true` when the message was admitted onto the live run's queue;
	 *   `false` when no run was live at (or survived) admission.
	 */
	async joinActiveTurn(
		text: string,
		images?: ImageContent[],
		options?: { queue?: "steering" | "followUp" },
	): Promise<boolean> {
		// Liveness first: an idle session hands the content back
		// (`promptRequired` at the ACP bridge) without validating it — the
		// host resubmits through session/prompt, the only path that can
		// execute an extension slash command anyway. `#abortInProgress` is
		// set synchronously at abort() entry, before its first await, so this
		// read is race-free against a concurrent cancel; a steer admitted
		// during the abort window would land in the post-abort
		// stranded-message drain, whose continuation has no owner on the
		// client side (the ACP promptTurn has already settled and
		// unsubscribed) — refuse instead so the caller keeps its content.
		if (this.#abortInProgress) return false;
		// A client-owned prompt must own the run: `#clientPromptInFlightCount`
		// is raised by `#prompt` (the session.prompt — ACP session/prompt —
		// path) synchronously at submission, before any dispatch
		// preprocessing (commands, normalization, vision description), and
		// held across setup and the live run. Autonomous in-flight brackets
		// (IRC wakes, idle yield injections, scheduler continuations,
		// agent-initiated turns, auto-continues, queued-hidden drains) raise
		// the general `#promptInFlightCount` but never this one: their output
		// has no client forwarder (`#handlePromptEvent` drops events with no
		// promptTurn), so a steer admitted into one would answer invisibly
		// and be reported `injected`. Refuse instead — the host keeps its
		// content and resubmits through session/prompt.
		if (this.#clientPromptInFlightCount === 0) return false;
		if (text.startsWith("/")) {
			this.#throwIfExtensionCommand(text);
		}
		// Park-until-live: a steer that lands while the owning prompt is
		// still dispatching (setup awaits; `agent.state.isStreaming` not
		// yet raised) cannot inject mid-dispatch, and refusing it back to
		// the host loses it — agent-shell answers `promptRequired` while
		// busy by interrupting the very turn the steer targeted. Hold it
		// until the owning prompt goes live, then admit: the steer injects
		// at the first batch boundary of the run it was meant for, and the
		// ACP bridge answers `injected`.
		if (!this.agent.state.isStreaming) {
			for (;;) {
				await this.#waitForPromptDispatchLive();
				// The owning prompt settled without going live (setup
				// failure, abort, disposal) or an abort took the window:
				// keep the caller's content instead of injecting into a
				// dead run.
				if (this.#abortInProgress || this.#clientPromptInFlightCount === 0) return false;
				if (this.agent.state.isStreaming) break;
				// The client prompt is still dispatching behind an
				// autonomous run (e.g. an IRC wake its busy-retry is
				// waiting out) that has since ended: keep parking — only
				// the client run's own claim (the dispatch-live wake)
				// admits, never an autonomous run's streaming.
			}
		}
		const mode = options?.queue === "followUp" ? "followUp" : "steer";
		const expandedText = expandPromptTemplate(text, [...this.#promptTemplates]);
		return await this.#queueUserMessage(expandedText, images, mode, {
			timestamp: Date.now(),
			rawText: text,
			requireActiveRun: true,
			skipIdleDrain: true,
		});
	}

	/**
	 * Run a mode-exit `teardown` (abort the active turn, swap the toolset, clear
	 * mode state) with queued-message auto-resume suppressed, then re-arm the
	 * drain so a queued user turn resumes cleanly once the previous toolset is
	 * back.
	 *
	 * `abort()`'s stranded-queue drain runs from its own `finally`; without this
	 * guard a queued steer/follow-up behind the aborted turn would start a fresh
	 * `agent.continue()` during the teardown's `await`s — while the exiting mode's
	 * tools/context are still live — and then have those tools removed underneath
	 * it, reintroducing the mode's stale-tool failure on the restarted turn
	 * (issue #8326). Suppressing the drain across teardown guarantees the queued
	 * turn resumes only after teardown, so it runs as a clean non-mode turn.
	 */
	async runModeExitTeardown(teardown: () => Promise<void>): Promise<void> {
		this.#modeExitDrainSuppressionDepth++;
		try {
			await teardown();
		} finally {
			this.#modeExitDrainSuppressionDepth--;
			if (this.#modeExitDrainSuppressionDepth === 0) {
				this.#scheduleIdleQueueDrain();
				this.#resumeStrandedIrcAsides();
			}
		}
	}

	async #queueUserMessage(
		text: string,
		images: ImageContent[] | undefined,
		mode: "steer" | "followUp" | "aside",
		options?: {
			timestamp?: number;
			attribution?: MessageAttribution;
			prependMessages?: readonly CustomMessage[];
			/** Text the caller originally submitted, before slash/custom-command
			 *  rewriting, prompt-template expansion, or `^model` mention substitution.
			 *  Recorded via `#queuedMessageRawText` so `removeQueuedMessage` can match
			 *  it later. Defaults to `text` (the common case: no transformation ran,
			 *  so raw and queued content are identical). */
			rawText?: string;
			/** Caller correlation id recorded as `tag` on the queued user message. */
			tag?: string;
			inputAdmission?: QueuedInputAdmission;
			inputEffects?: TaggedInputEffects;
			/**
			 * Set only when image normalization and the vision description already
			 * ran for this prompt; its presence suppresses both here. Companions
			 * travel in `prependMessages` so a notice-only caller cannot claim
			 * attachments were prepared (they would be silently dropped).
			 */
			preprocessed?: {
				images?: ImageContent[];
				descriptionNotice?: CustomMessage;
			};
			/** Called synchronously once the message is pushed onto its queue. See {@link PromptOptions.onPromptAdmitted}. */
			onPromptAdmitted?: () => void;
			/** Called synchronously with the messages pushed onto the queue. See {@link PromptOptions.onPromptQueued}. */
			onPromptQueued?: (queued: readonly AgentMessage[]) => void;
			/**
			 * `joinActiveTurn` admission: the caller treats "not admitted" as "keep
			 * your content". A run that settled while normalization/vision
			 * description was in flight must not strand a late message on an idle
			 * queue (the idle drain is skipped via `skipIdleDrain`), so classify
			 * as not-admitted instead. Synchronous from this check to the enqueue —
			 * no interleaving drain can race it.
			 */
			requireActiveRun?: boolean;
			/**
			 * `joinActiveTurn` admission: never schedule the idle queue drain —
			 * the live run owns delivery (its loop polls the steering queue at
			 * batch/model-call boundaries), and a message admitted while no run
			 * streams must not auto-continue as an autonomous turn.
			 */
			skipIdleDrain?: boolean;
			/** Queue next-run steers: no drain starts a turn for them alone. */
			nextRun?: boolean;
			/** {@link SteerOptions.queueId}: names the queued user message for a take-back. */
			queueId?: string;
			/** {@link SteerOptions.onTaken}: called when a run takes the queued user message. */
			onTaken?: () => void;
			/**
			 * `#promptGeneration` captured when prompt() took this submission. abort() (or a
			 * history rewrite) bumps it; if that lands while images are being prepared, the
			 * message is not queued, matching prompt()'s idle drop.
			 */
			promptGeneration?: number;
		},
	): Promise<boolean> {
		const attribution = options?.attribution ?? "user";
		const timestamp = options?.timestamp;
		const rawText = options?.rawText ?? text;
		const preprocessed = options?.preprocessed;
		const prependMessages = options?.prependMessages ?? [];
		const tagField = options?.tag !== undefined ? { tag: options.tag } : undefined;
		// Captured before any await below so the aside branch can detect a
		// newSession()/switchSession() that completed while normalization/vision
		// description was in flight and drop a record that would otherwise land in a
		// different session's queue.
		const sessionGeneration = this.#sessionGeneration;
		// A queued user message (RPC/SDK/collab steer or follow-up, or a typed message
		// while streaming) is a deliberate resume; re-enable advisor auto-resume that
		// a user interrupt suppressed. An aside is non-interrupting by design — it must
		// not re-enable auto-resume a user interrupt deliberately suppressed, so it stays
		// user-driven (#resumeStrandedIrcAsides folds it into context, see #strandedRecordWakes)
		// until the next deliberate steer/follow-up/prompt, matching the
		// sendCustomMessage aside path (queueAside), which never touches this flag.
		const inputEffects = options?.inputEffects;
		const resumeAtInterrupt = this.#userInterruptCount;
		if (!inputEffects && mode !== "aside") this.#advisors.autoResumeSuppressed = false;
		// The pre-dispatch re-check in prompt() arrives with normalization and the
		// vision description already done — reuse them instead of paying a second
		// vision-model request for the same attachment.
		const attachmentSourceNotices = this.#createAttachmentSourceNotices(images, timestamp ?? Date.now());
		const normalizedImages = preprocessed ? preprocessed.images : await this.#normalizeImagesForModel(images);
		if (options?.inputAdmission?.withdrawn) {
			this.#providerBoundary.discardImageDescriptionFiles(preprocessed?.descriptionNotice);
			return false;
		}
		const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
		if (normalizedImages?.length) {
			content.push(...normalizedImages);
		}
		// Text-only model + image attachment: describe via a vision model and enqueue the
		// description as a hidden companion immediately before the user message.
		const imageDescriptionNotice = preprocessed
			? preprocessed.descriptionNotice
			: normalizedImages?.length
				? await this.#buildImageDescriptionNotice(
						normalizedImages,
						options?.inputAdmission?.signal,
						undefined,
						tagField !== undefined,
					)
				: undefined;
		if (options?.inputAdmission?.withdrawn || (this.#isDisposed && tagField !== undefined)) {
			this.#providerBoundary.discardImageDescriptionFiles(imageDescriptionNotice);
			return false;
		}
		if (options?.promptGeneration !== undefined && this.#promptGeneration !== options.promptGeneration) {
			options.inputAdmission?.finish();
			this.#providerBoundary.publishImageDescriptionFiles(imageDescriptionNotice);
			return false;
		}
		// `joinActiveTurn` admission: after every await above, the run that was
		// live at call time may have settled — or `abort()` may have started
		// (its `#abortInProgress` flag is raised synchronously at entry, while
		// `isStreaming` can stay true until cleanup drains) — or, with
		// `requireActiveRun`, the CLIENT turn that admitted this steer may
		// have settled during the preprocessing awaits while an autonomous
		// wake (IRC, scheduler) took over `isStreaming`. Classify either as
		// not-admitted so the caller (the ACP bridge) keeps its content for the
		// host; the enqueue below is synchronous, so nothing interleaves
		// between this check and the message landing on the queue.
		if (
			options?.requireActiveRun &&
			(this.#abortInProgress || !this.isStreaming || this.#clientPromptInFlightCount === 0)
		) {
			this.#providerBoundary.discardImageDescriptionFiles(imageDescriptionNotice);
			return false;
		}
		if (mode === "aside") {
			if (
				(await this.#sessionGenerationChanged(sessionGeneration)) ||
				options?.inputAdmission?.withdrawn ||
				(this.#isDisposed && tagField !== undefined)
			) {
				this.#providerBoundary.discardImageDescriptionFiles(imageDescriptionNotice);
				return false;
			}
			const records: AgentMessage[] = [...prependMessages, ...attachmentSourceNotices];
			if (imageDescriptionNotice) records.push(imageDescriptionNotice);
			const userMessage: AgentMessage = {
				role: "user",
				content,
				attribution,
				timestamp: timestamp ?? Date.now(),
				...tagField,
			};
			this.#bindInputModelMentions(options?.inputAdmission, userMessage);
			if (inputEffects) this.#taggedInputEffects.set(userMessage, inputEffects);
			this.#queuedMessageRawText.set(userMessage, rawText);
			records.push(userMessage);
			options?.inputAdmission?.finish(true);
			this.#irc.queueAside(records);
			options?.onPromptAdmitted?.();
			// The awaits above (image normalization / vision description) can span the run's
			// settle, so the run may already be idle by the time the record lands in the aside
			// queue with no loop left to drain it. Resuming here is a no-op while streaming and
			// wakes/folds correctly once idle (see #resumeStrandedIrcAsides).
			this.#resumeStrandedIrcAsides();
			return true;
		}
		// The session-agent notice rides via prependMessages (from prompt()),
		// so it arrives alongside the user message in the same turn (#14093).
		const queued = this.#pushQueuedUserMessage(
			mode,
			[...prependMessages, ...attachmentSourceNotices, ...(imageDescriptionNotice ? [imageDescriptionNotice] : [])],
			content,
			attribution,
			timestamp ?? Date.now(),
			rawText,
			tagField,
			options?.inputAdmission,
			inputEffects ? { ...inputEffects, resumeAtInterrupt } : undefined,
		);
		if (!queued) return false;
		if (options?.nextRun) {
			for (const message of queued) this.#nextRunSteers.add(message);
		}
		// The group ends in the user message.
		const queuedUser = queued.at(-1)!;
		if (options?.queueId !== undefined) this.#queuedMessageIds.set(queuedUser, options.queueId);
		if (options?.onTaken) this.#queuedMessageTaken.set(queuedUser, options.onTaken);
		options?.onPromptQueued?.(queued);
		options?.onPromptAdmitted?.();
		// joinActiveTurn admission must never start an autonomous turn: the
		// live run owns delivery, and an idle queue stays put until the host
		// decides what to do with its content.
		if (!options?.skipIdleDrain) {
			this.#scheduleIdleQueueDrain();
		}
		return true;
	}

	/**
	 * Publish a user message after its hidden companions on the steering or follow-up queue,
	 * without yielding: removal owns contiguous companions. Returns the published group.
	 */
	#pushQueuedUserMessage(
		mode: "steer" | "followUp",
		companions: readonly AgentMessage[],
		content: (TextContent | ImageContent)[],
		attribution: MessageAttribution,
		timestamp: number,
		rawText: string,
		/** The caller's `tag`, already shaped for spreading, or undefined when it sent none. */
		tagField?: { tag: string },
		inputAdmission?: QueuedInputAdmission,
		inputEffects?: TaggedInputEffects,
	): AgentMessage[] | undefined {
		this.#allowQueuedMessageDrainRetry();
		// Explicit user input lifts the route-stop latch so an idle steer or follow-up starts a run and lets
		// the router choose again.
		this.#routeStopped = false;
		const userMessage: AgentMessage =
			mode === "followUp"
				? { role: "user", content, attribution, timestamp, ...tagField }
				: { role: "user", content, steering: true, attribution, timestamp, ...tagField };
		this.#bindInputModelMentions(inputAdmission, userMessage);
		if (inputEffects) this.#taggedInputEffects.set(userMessage, inputEffects);
		this.#queuedMessageRawText.set(userMessage, rawText);
		const group = [...companions, userMessage];
		if (!this.#publishQueuedInputGroup(mode, group, inputAdmission)) return undefined;
		if (mode === "followUp") return group;
		// Wake any listener parked on steering arrival (the ACP permission
		// gate): the message is on the queue now, so its wait ends even
		// though the streaming boundary poll has not run yet. The whole
		// admitted group rides along so the gate promotes exactly these
		// messages — never an agent-authored steer that happened to be
		// enqueued in the same window without firing the signal.
		this.#fireSteeringArrival(group);
		return group;
	}

	#publishQueuedInputGroup(
		mode: "steer" | "followUp",
		group: readonly AgentMessage[],
		admission: QueuedInputAdmission | undefined,
	): boolean {
		const message = group.at(-1)!;
		const publication =
			queuedInputTag(message) === undefined
				? undefined
				: { withdrawn: false, admission: admission as ActiveQueuedInputAdmission | undefined };
		admission?.finish(true);
		if (publication) this.#publishingQueuedInputs.set(message, publication);
		try {
			if (mode === "steer") this.agent.steer(group);
			else this.agent.followUp(group);
		} finally {
			if (publication) this.#publishingQueuedInputs.delete(message);
		}
		return !publication?.withdrawn;
	}

	/** Queue text follow-ups without yielding, as {@link followUp} queues them without images. */
	#queueFollowUpTexts(texts: readonly string[]): void {
		this.#advisors.autoResumeSuppressed = false;
		for (const text of texts) {
			const expandedText = expandPromptTemplate(text, [...this.#promptTemplates]);
			this.#pushQueuedUserMessage("followUp", [], [{ type: "text", text: expandedText }], "user", Date.now(), text);
		}
		this.#scheduleIdleQueueDrain();
	}

	/** The {@link PromptOptions.followUps} batch for one prompt, or undefined without follow-ups. */
	#createPromptFollowUps(texts: readonly string[] | undefined): PromptFollowUps | undefined {
		if (!texts?.length) return undefined;
		return new PromptFollowUps(texts, released => this.#queueFollowUpTexts(released));
	}

	/** The follow-up queue cannot hold extension commands: refuse the batch before any of it is sent. */
	#rejectQueuedExtensionCommands(texts: readonly string[] | undefined): void {
		for (const text of texts ?? []) {
			if (text.startsWith("/")) this.#throwIfExtensionCommand(text);
		}
	}

	/**
	 * Hand a prompt that never reached the agent back to the host, with the follow-ups
	 * that rode on it. Synthetic and explicitly withdrawn prompts are not handed
	 * back to the host.
	 */
	#reportDroppedPrompt(
		text: string,
		options: Pick<PromptOptions, "images" | "synthetic" | "inputAdmission"> | undefined,
		followUps: PromptFollowUps | undefined,
		reason?: string,
	): void {
		const unsent = followUps?.handBack() ?? [];
		if (options?.synthetic || options?.inputAdmission?.withdrawn) return;
		this.#promptDropped?.({
			text,
			images: options?.images,
			reason,
			followUps: unsent.length > 0 ? unsent : undefined,
		});
	}

	/**
	 * Resolvers parked on reserved-but-dispatching client prompts going live
	 * (or settling without streaming): `joinActiveTurn` parks a mid-dispatch
	 * steer here instead of refusing it, so the steer injects at the owning
	 * run's first batch boundary. Fired from the client prompt's own
	 * `agent.prompt` claim (the `onClaimed` hook in
	 * `#promptAgentWithIdleRetry` — an autonomous run's streaming never
	 * fires it), and from `#endInFlight`/`#resetInFlight` when the count
	 * drains without the client run ever going live (setup failure, abort,
	 * disposal). {@link waitForStreamEnd} parks here too, re-checking `isStreaming` on each wake, and
	 * `beginDispose()` wakes it (a parked steer re-checks and parks again).
	 */
	#dispatchLiveWaiters = new Set<() => void>();

	/**
	 * Park until the dispatching CLIENT prompt goes live or settles. No-op
	 * when no client prompt is in flight — an autonomous run streaming in
	 * the meantime is not a go-live for a parked steer and must not un-park
	 * it (`joinActiveTurn`'s loop decides admission from the client claim
	 * wake alone).
	 */
	async #waitForPromptDispatchLive(): Promise<void> {
		if (this.#clientPromptInFlightCount === 0) return;
		const gate = Promise.withResolvers<void>();
		const wake = (): void => {
			this.#dispatchLiveWaiters.delete(wake);
			gate.resolve();
		};
		this.#dispatchLiveWaiters.add(wake);
		// Double-checked after registration: the client prompt may have
		// settled between the caller's reads and this registration.
		if (this.#clientPromptInFlightCount === 0) wake();
		else await gate.promise;
	}

	/** Resolve every parked dispatch-live waiter (streaming rose, or drained). */
	#wakeDispatchLiveWaiters(): void {
		for (const wake of this.#dispatchLiveWaiters) wake();
		this.#dispatchLiveWaiters.clear();
	}

	/**
	 * Aborted (and replaced) once per user steering-message arrival. The ACP
	 * permission gate (`SessionTools.#wrapToolForAcpPermission`) races a wait
	 * on this signal against its elicit, so a steer sent while a permission
	 * dialog is open ends the wait: the elicit is superseded, its tool call
	 * throws, and the queued message is injected at the next batch boundary
	 * instead of sitting behind the dialog until the user answers. A fire while
	 * no listener is parked is a no-op (the fresh controller replaces the old).
	 */
	#steeringArrivalController = new AbortController();

	/**
	 * User-message groups admitted by steering arrivals, in admission order,
	 * each tagged with its arrival's sequence number, not yet consumed by a
	 * permission gate. A single latest-slot would let a second concurrent
	 * admission (both landing while one dialog is open, before the gate's
	 * abort wake runs) shadow the first group: the gate would promote only
	 * the second and reorder the two steers. The sequence tags let the gate
	 * drain exactly the arrivals fired after it parked (its park snapshot
	 * from `#steeringArrivalSeq`), first post-dialog admission first, while
	 * a steer that fired before the dialog opened keeps its natural queue
	 * position instead of riding the promotion.
	 */
	#steeringArrivalPendingGroups: { seq: number; group: readonly AgentMessage[] }[] = [];
	/** Monotonic count of steering arrivals fired so far; see the field above. */
	#steeringArrivalFireCount = 0;
	/**
	 * Park snapshots taken by live permission gates (via `#steeringArrivalSeq`)
	 * that have not read yet. Only a gate whose snapshot precedes an arrival
	 * can promote it, so an entry is inert once every live snapshot is at or
	 * above it — `#fireSteeringArrival` prunes those instead of retaining one
	 * group per steer for sessions that steer often but rarely supersede a
	 * dialog. Released by the gate's read (`#steeringArrivalAdmitted`) or its
	 * dialog-end release hook.
	 */
	#steeringArrivalParkSnapshots = new Set<number>();

	/** Current {@link #steeringArrivalController} signal; see that field. */
	#steeringArrivalSignal(): AbortSignal {
		return this.#steeringArrivalController.signal;
	}

	/** Snapshot of {@link #steeringArrivalFireCount} for a parking listener's window. */
	#steeringArrivalSeq(): number {
		const seq = this.#steeringArrivalFireCount;
		this.#steeringArrivalParkSnapshots.add(seq);
		return seq;
	}

	/** Release a gate's park snapshot: its dialog ended without a read. */
	#steeringArrivalRelease(seq: number): void {
		this.#steeringArrivalParkSnapshots.delete(seq);
	}

	/**
	 * Drain the steering-arrival groups fired after `since` (a park
	 * snapshot; `undefined` drains everything pending), flattened in
	 * admission order — first post-park arrival first — or `undefined` when
	 * none are in the window. Everything at or before `since` is dropped:
	 * consumed by this read, or stale (fired before any parked listener's
	 * window — a future gate snapshots a count at least this high). The ACP
	 * permission gate promotes exactly these messages; entries whose
	 * messages the queue no longer holds are filtered out by the gate's
	 * intersection, so drained-but-stale groups are inert.
	 */
	#steeringArrivalAdmitted(since?: number): readonly AgentMessage[] | undefined {
		const boundary = since ?? 0;
		if (since !== undefined) {
			this.#steeringArrivalParkSnapshots.delete(since);
		}
		const pending = this.#steeringArrivalPendingGroups;
		this.#steeringArrivalPendingGroups = [];
		// Entries at or below the boundary are consumed-or-stale for every
		// future reader (a later gate snapshots a count at least this
		// high); entries above it are this window's, in admission order.
		const inWindow = pending.filter(entry => entry.seq > boundary).map(entry => entry.group);
		return inWindow.length > 0 ? inWindow.flat() : undefined;
	}

	/** Record an admitted steering group and arm the next arrival signal. */
	#fireSteeringArrival(admitted: readonly AgentMessage[]): void {
		const previous = this.#steeringArrivalController;
		// Prune inert history before recording: only a gate whose snapshot
		// precedes an arrival can promote it, so with no live gate every
		// prior entry is inert, and with live gates everything at or below
		// the oldest live snapshot is inert for all of them. Without this,
		// a session that steers often but rarely opens a dialog retains one
		// group per steer for its lifetime.
		if (this.#steeringArrivalParkSnapshots.size === 0) {
			this.#steeringArrivalPendingGroups.length = 0;
		} else {
			let oldest = Infinity;
			for (const snapshot of this.#steeringArrivalParkSnapshots) {
				if (snapshot < oldest) oldest = snapshot;
			}
			this.#steeringArrivalPendingGroups = this.#steeringArrivalPendingGroups.filter(entry => entry.seq > oldest);
		}
		this.#steeringArrivalPendingGroups.push({ seq: ++this.#steeringArrivalFireCount, group: admitted });
		this.#steeringArrivalController = new AbortController();
		previous.abort();
	}

	#scheduleIdleQueueDrain(): void {
		this.#scheduleQueuedMessageDrain();
	}

	#scheduleQueuedMessageDrain(): void {
		if (
			this.#queuedMessageDrainScheduled ||
			this.#modeExitDrainSuppressionDepth > 0 ||
			this.#queuedMessageDrainBlocked ||
			!this.#canAutoContinueForFollowUp()
		) {
			return;
		}
		this.#queuedMessageDrainScheduled = true;
		this.#scheduleAgentContinue({
			source: "queued-message-drain",
			hasQueuedInput: () => this.#hasEligibleQueueDrainInput(),
			shouldContinue: () => {
				this.#queuedMessageDrainScheduled = false;
				return this.#modeExitDrainSuppressionDepth === 0 && this.#canAutoContinueForFollowUp();
			},
			onSkip: () => {
				this.#queuedMessageDrainScheduled = false;
			},
			onError: () => {
				this.#queuedMessageDrainScheduled = false;
				this.#queuedMessageDrainBlocked = this.agent.hasQueuedMessages();
			},
		});
	}

	/**
	 * Whether an ACP client that defers agent-initiated turns holds turn ownership right now.
	 *
	 * `#clientPromptInFlightCount` covers exactly `#promptWithMessage` brackets, so work inside
	 * that bracket runs under the owning prompt — the client sees and can cancel it. Autonomous
	 * brackets (IRC wakes, idle injections, scheduler continuations) do not count: a run there is
	 * one the client can neither see nor cancel, and ACP v1 cannot represent it after the client
	 * turn completed. Explicit agent-initiated deliveries lift this via #allowAcpAgentInitiatedTurns.
	 */
	#acpDefersAgentInitiatedTurns(): boolean {
		return (
			this.#clientBridge?.deferAgentInitiatedTurns === true &&
			!this.#allowAcpAgentInitiatedTurns &&
			this.#clientPromptInFlightCount === 0
		);
	}

	/**
	 * Gate for idle-path queued-message auto-continue (see `#scheduleQueuedMessageDrain`).
	 */
	#canAutoContinueForFollowUp(): boolean {
		if (this.isRetrying || this.#routeStopped) return false;
		// Inside a client bracket the ordinary gates below still apply (not streaming,
		// user-interrupt suppression, provider-valid tail for follow-up-only resumes).
		if (this.#acpDefersAgentInitiatedTurns()) return false;
		if (this.isStreaming) return false;
		return this.#hasEligibleQueueDrainInput();
	}

	#hasEligibleQueueDrainInput(): boolean {
		// A queued steer resumes from ANY tail: Agent.continue() runs #runLoop(undefined),
		// whose initial steering poll injects the steer before the first provider call, so the
		// request tail becomes the steer (valid) regardless of any injected custom / bashExecution
		// / pythonExecution record a user interrupt left as the literal transcript tail. This is
		// why a queued user steer stranded behind a preserved advisor card (or a flushed IRC aside
		// / eval execution record) still resumes — no tail-role enumeration needed.
		if (this.#hasDrainableSteer()) return true;
		// A prior interrupt leaves ordinary follow-ups dormant. Only a fresh tagged
		// input in the actual delivery batch may provisionally authorize this wake.
		if (this.#advisors.autoResumeSuppressed) {
			return this.#canWakeForTaggedFollowUp(this.agent.peekNextFollowUpBatch());
		}
		if (this.agent.peekFollowUpQueue().length === 0) return false;
		// Follow-up-only resume has no steer to inject, so Agent.continue() continues from the
		// existing context tail — which must itself be a valid provider tail. An injected
		// non-conversational tail (advisor card → `developer`, bash/python execution) would make
		// the first model call invalid, so leave the follow-up queued for the next explicit resume.
		const messages = this.agent.state.messages;
		const last = messages[messages.length - 1];
		return last?.role === "assistant" || last?.role === "toolResult";
	}

	#canWakeForTaggedFollowUp = (batch: readonly AgentMessage[]): boolean => {
		if (
			this.#queuedMessageDrainBlocked ||
			this.#modeExitDrainSuppressionDepth > 0 ||
			this.#acpDefersAgentInitiatedTurns() ||
			this.isRetrying ||
			!batch.some(message => this.#taggedInputEffects.get(message)?.resumeAtInterrupt === this.#userInterruptCount)
		) {
			return false;
		}
		const messages = this.agent.state.messages;
		const last = messages.at(-1);
		return last?.role === "toolResult" || (last?.role === "assistant" && !unpairedToolCallTail(messages));
	};

	/** Whether the steering queue holds a message other than a next-run steer. */
	#hasDrainableSteer(): boolean {
		for (const message of this.agent.peekSteeringQueue()) {
			if (!this.#nextRunSteers.has(message)) return true;
		}
		return false;
	}

	/**
	 * Queued input that may start a turn of its own: a follow-up, or a steer that
	 * is not a next-run steer. A next-run steer waits for the next run instead, so
	 * neither the idle drain, the settle and abort drains, nor a post-compaction
	 * or frame-rescue continuation starts a turn for it alone.
	 */
	#hasDrainableQueuedMessages(): boolean {
		return this.agent.peekFollowUpQueue().length > 0 || this.#hasDrainableSteer();
	}

	queueDeferredMessage(message: CustomMessage): void {
		this.#queueHiddenNextTurnMessage(message, true);
	}

	#queuePersistenceFailureMessage(): void {
		// The failure observer and the post-/clear check can both report one
		// failure (a reset boundary whose own append is the first to fail).
		if (this.#pendingNextTurnMessages.some(message => message.customType === "session-persistence-error")) return;
		this.#queueHiddenNextTurnMessage(
			{
				role: "custom",
				customType: "session-persistence-error",
				content: prompt.render(sessionPersistenceErrorPrompt),
				display: false,
				attribution: "agent",
				timestamp: Date.now(),
			},
			false,
		);
	}
	queueLaunchCompletion(notification: DaemonCompletionNotification): Promise<void> {
		if (this.#isDisposed) return Promise.reject(new Error("Session disposed before launch completion delivery"));
		const delivered = this.yieldQueue.enqueueWithReceipt<LaunchCompletionEntry>(
			LAUNCH_COMPLETION_MESSAGE_TYPE,
			notification,
		);
		this.yieldQueue.requestIdleFlush();
		return delivered;
	}

	#queueHiddenNextTurnMessage(message: CustomMessage, triggerTurn: boolean): void {
		this.#pushPendingNextTurnMessage(message);
		if (!triggerTurn) return;
		const generation = this.#promptGeneration;
		if (this.#scheduledHiddenNextTurnGeneration === generation) {
			return;
		}
		this.#scheduledHiddenNextTurnGeneration = generation;
		this.#schedulePostPromptTask(
			async () => {
				if (this.#scheduledHiddenNextTurnGeneration === generation) {
					this.#scheduledHiddenNextTurnGeneration = undefined;
				}
				const stopState = this.#agentRunStopState;
				const pendingEnd = stopState.hiddenContinuationEnd;
				const end = pendingEnd?.promptSequence === this.#promptSequence ? pendingEnd : undefined;
				const prompt = this.#promptQueuedHiddenNextTurnMessages();
				// The attempt advances the sequence before awaiting setup. It owns that
				// sequence, but a later prompt supersedes the end it would have continued.
				if (end) end.promptSequence = this.#promptSequence;
				let started = false;
				try {
					started = await prompt;
				} catch {
					// The failed setup put the messages back; no run took the announced end.
				}
				if (end && stopState.hiddenContinuationEnd === end) {
					if (started) stopState.hiddenContinuationEnd = undefined;
					else end.dropped = true;
				}
			},
			{
				generation,
				onSkip: () => {
					if (this.#scheduledHiddenNextTurnGeneration === generation) {
						this.#scheduledHiddenNextTurnGeneration = undefined;
					}
				},
			},
		);
	}

	/** Take the messages a prompt can own, leaving served-model notices for per-request context. */
	#takePromptNextTurnMessages(): CustomMessage[] {
		const pending = this.#pendingNextTurnMessagesValue;
		if (!pending.some(message => message.customType === MODEL_FALLBACK_NOTICE_TYPE)) {
			this.#pendingNextTurnMessages = [];
			return pending;
		}
		const messages: CustomMessage[] = [];
		let retained = 0;
		for (const message of pending) {
			if (message.customType === MODEL_FALLBACK_NOTICE_TYPE) pending[retained++] = message;
			else messages.push(message);
		}
		pending.length = retained;
		// Compacted in place, so wake what waits on the pending next-turn list.
		this.#wakeQueueDrainWaiters();
		return messages;
	}

	async #promptQueuedHiddenNextTurnMessages(): Promise<boolean> {
		const queuedMessages = this.#takePromptNextTurnMessages();
		const message = queuedMessages[queuedMessages.length - 1];
		if (!message) return false;

		const prependMessages = queuedMessages.slice(0, -1);
		const textContent = this.#getCustomMessageTextContent(message);
		try {
			return (
				(await this.#promptWithMessage(message, textContent, {
					prependMessages,
					skipPostPromptRecoveryWait: true,
				})) === true
			);
		} catch (error) {
			// Leave the hidden next-turn messages queued for the next explicit prompt.
			this.#pendingNextTurnMessages = [...queuedMessages, ...this.#pendingNextTurnMessages];
			throw error;
		}
	}

	#getCustomMessageTextContent(message: Pick<CustomMessage, "content">): string {
		if (typeof message.content === "string") {
			return message.content;
		}
		return message.content
			.filter((content): content is TextContent => content.type === "text")
			.map(content => content.text)
			.join("");
	}

	/**
	 * Throw an error if the text is an extension command.
	 */
	#throwIfExtensionCommand(text: string): void {
		if (!this.#extensionRunner) return;

		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const command = this.#extensionRunner.getCommand(commandName);

		if (command) {
			throw new Error(
				`Extension command "/${commandName}" cannot be queued. Use prompt() or execute the command when not streaming.`,
			);
		}
	}

	/** @returns true iff `agent.prompt` was actually invoked. An abort or session-generation
	 *  change racing the usage-aware preflight can return before dispatch — callers that treat
	 *  this as proof of agent work (e.g. suppressing a local prompt_result because agent events
	 *  are expected) must not assume dispatch happened just because this was awaited. A message
	 *  whose preparation an abort cancels stays in the transcript without a turn, and one whose
	 *  preparation a run outlasts goes to that run as an aside; with `callerKeepsMessage` the
	 *  caller keeps it in both cases instead. The stop the dispatched turn ended with goes to
	 *  `outcome.routeStop`, and so does the `no_route` stop of a fail-closed usage refusal before
	 *  dispatch (no turn runs; the message stays in the session, kept by the caller with
	 *  `callerKeepsMessage`). */
	async #promptAgentInitiatedMessage(
		message: CustomMessage,
		outcome: PromptDispatchOutcome,
		options?: { acceptTerminalEmptyStop?: boolean; callerKeepsMessage?: boolean },
	): Promise<boolean> {
		const inFlightEpoch = this.#beginInFlight();
		// The send that started this may go unawaited (an extension's `sendMessage`), so hold waitForIdle() as an IRC
		// wake does, until the turn is dispatched or the message gets none.
		const dispatch = Promise.withResolvers<void>();
		this.#abortUnwinds.add(dispatch.promise);
		const dispatched = (): void => {
			if (this.#abortUnwinds.delete(dispatch.promise)) dispatch.resolve();
		};
		// The record is out of every queue for the whole of this call, so it is invisible to
		// #ircContinuationWillFollow, and a resume that runs meanwhile would otherwise publish the
		// end this turn is the continuation of. Hand the custody straight over: the turn below
		// publishes its own end, so these records are not a continuation of a *new* one.
		const custody = this.#takeRecordCustody();
		custody.handOff();
		const sessionGeneration = this.#sessionGeneration;
		const setupAbort = new AbortController();
		this.#turnSetupAbortControllers.add(setupAbort);
		let runStartedMeanwhile = false;
		try {
			// No route may take the turn now (the preflight refused, or its fail-closed policy refused with the stop
			// `no_route`): the message stays in the session for the next turn, and a refusal still reaches the sender.
			const keepWithoutTurn = async (): Promise<void> => {
				if (!options?.callerKeepsMessage && !(await this.#sessionGenerationChanged(sessionGeneration))) {
					this.#recordWithoutTurn([message]);
				}
			};
			let allowed: boolean;
			try {
				allowed = await this.#runUsageAwarePreflightForNextModelCall();
			} catch (error) {
				await keepWithoutTurn();
				if (setupAbort.signal.aborted) throw error;
				// A fail-closed usage policy refused every route: the sender reads its stop, as it reads the stop the
				// run's route hook ends a run with (`sendCustomMessage` rejects with it).
				if (error instanceof ModelCooldownError) {
					outcome.routeStop = error.stop;
					return false;
				}
				logger.warn("Usage preflight refused an agent-initiated turn", {
					error: error instanceof Error ? error.message : String(error),
				});
				return false;
			}
			if (!allowed) {
				await keepWithoutTurn();
				return false;
			}
			const acceptTerminalEmptyStop = options?.acceptTerminalEmptyStop === true;
			if (acceptTerminalEmptyStop) {
				this.#resetPromptMaintenanceState();
			}
			this.#recovery.setAcceptTerminalEmptyStop(acceptTerminalEmptyStop);
			const preparation = await this.#prepareTriggeredTurn(message, setupAbort.signal, sessionGeneration);
			// No await may separate these checks from the dispatch. A run that started during the preparation keeps
			// its own system prompt: the message goes to it as an aside, as an IRC wake's records do, and has a turn of
			// its own if that run ends before taking it.
			if (this.#sessionGeneration === sessionGeneration && this.agent.state.isStreaming) {
				runStartedMeanwhile = true;
				if (!options?.callerKeepsMessage) {
					this.#turnRequestingAsides.set(message, this.#userInterruptCount);
					this.#irc.queueAside([message]);
				}
				return false;
			}
			const preparedMessages = preparation.commit();
			if (!preparedMessages) {
				// Kept in the transcript without a turn, dropped only when the session it belonged to is gone.
				if (!options?.callerKeepsMessage && !(await this.#sessionGenerationChanged(sessionGeneration))) {
					this.#recordWithoutTurn([message]);
				}
				return false;
			}
			// `agent.prompt` claims the agent with no await before it, so the next run to start is this turn's.
			const firstRun = this.#runCount + 1;
			const run = this.agent.prompt(preparedMessages.length > 0 ? [message, ...preparedMessages] : message);
			dispatched();
			// No dispatch-live wake here: an agent-initiated turn has no
			// client promptTurn, so steers parked on a dispatching CLIENT
			// prompt must keep parking through it — waking on this claim
			// would admit them into a run whose output the client drops.
			await run;
			await this.#waitForPostPromptRecovery();
			outcome.routeStop = this.#routeStopOfRunsFrom(firstRun);
			return true;
		} finally {
			dispatched();
			// The per-turn before_agent_start override lives only for this turn; a run that started meanwhile owns it.
			if (!runStartedMeanwhile) this.#tools.clearTurnSystemPromptOverride();
			this.#usagePreflightReadyForNextModelCall = false;
			this.#recovery.setAcceptTerminalEmptyStop(false);
			this.#endInFlight(inFlightEpoch);
			custody.release();
			this.#turnSetupAbortControllers.delete(setupAbort);
		}
	}

	/**
	 * Prepares the turn a triggered message starts. A user-authored message starts user work, so it gets the same
	 * before_agent_start preparation as a prompt; an agent-attributed wake gets the wake preparation, which applies the
	 * handlers' system prompt alone. A preparation that fails keeps the message in the transcript without a turn
	 * (dropped only when the session it belonged to is gone).
	 */
	async #prepareTriggeredTurn(
		message: CustomMessage,
		signal: AbortSignal,
		sessionGeneration: number,
	): Promise<QueuedMessagePreparation> {
		const userAuthored = isUserAuthoredQueuedMessage(message);
		const images =
			!userAuthored || typeof message.content === "string"
				? []
				: message.content.filter((part): part is ImageContent => part.type === "image");
		try {
			return await this.#prepareAgentStart(
				message,
				userAuthored ? this.#getCustomMessageTextContent(message) : "",
				images.length > 0 ? images : undefined,
				this.#promptGeneration,
				signal,
				"direct",
				userAuthored ? "prompt" : "wake",
			);
		} catch (error) {
			if (!(await this.#sessionGenerationChanged(sessionGeneration))) this.#recordWithoutTurn([message]);
			throw error;
		}
	}

	/** Queue a custom message without starting a turn; returns false if a session change drops an aside. */
	async #queueCustomMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details" | "attribution" | "tag">,
		deliverAs: "steer" | "followUp" | "aside",
		options?: {
			queueChipText?: string;
			/** Content and vision companion already prepared by the caller; skips re-normalizing and re-describing. */
			preprocessed?: { content: CustomMessage<T>["content"]; descriptionNotice?: CustomMessage };
			/** Hidden notices published immediately before this message, in the same synchronous group. */
			prependMessages?: readonly CustomMessage[];
			/** Called synchronously once the message is pushed onto its queue. See {@link PromptOptions.onPromptAdmitted}. */
			onPromptAdmitted?: () => void;
			/** Called synchronously with the messages pushed onto the queue. See {@link PromptOptions.onPromptQueued}. */
			onPromptQueued?: (queued: readonly AgentMessage[]) => void;
			inputAdmission?: QueuedInputAdmission;
			inputEffects?: TaggedInputEffects;
		},
	): Promise<boolean> {
		// Captured before the normalization await below — see #sessionGeneration's doc comment.
		const sessionGeneration = this.#sessionGeneration;
		const details =
			options?.queueChipText !== undefined
				? ({
						...((message.details && typeof message.details === "object" ? message.details : {}) as Record<
							string,
							unknown
						>),
						__queueChipText: options.queueChipText,
					} as T)
				: message.details;
		const appMessage: CustomMessage<T> = {
			role: "custom",
			customType: message.customType,
			content: message.content,
			display: message.display,
			details,
			attribution: message.attribution ?? "agent",
			...(message.tag !== undefined && { tag: message.tag }),
			timestamp: Date.now(),
		};
		const preprocessed = options?.preprocessed;
		const prependMessages = options?.prependMessages ?? [];
		const onPromptAdmitted = options?.onPromptAdmitted;
		const onPromptQueued = options?.onPromptQueued;
		const normalizedAppMessage = preprocessed
			? { ...appMessage, content: preprocessed.content }
			: await this.#normalizeAgentMessageImages(appMessage);
		if (options?.inputAdmission?.withdrawn) {
			this.#providerBoundary.discardImageDescriptionFiles(preprocessed?.descriptionNotice);
			return false;
		}
		const descriptionNotice = preprocessed
			? preprocessed.descriptionNotice
			: await this.#buildSkillImageDescriptionNotice(normalizedAppMessage, options?.inputAdmission?.signal);
		const tagged = queuedInputTag(normalizedAppMessage) !== undefined;
		if (options?.inputAdmission?.withdrawn || (tagged && this.#isDisposed)) {
			this.#providerBoundary.discardImageDescriptionFiles(descriptionNotice);
			return false;
		}
		this.#bindInputModelMentions(options?.inputAdmission, normalizedAppMessage);
		if (options?.inputEffects) this.#taggedInputEffects.set(normalizedAppMessage, options.inputEffects);
		if (deliverAs === "aside") {
			if (
				(await this.#sessionGenerationChanged(sessionGeneration)) ||
				options?.inputAdmission?.withdrawn ||
				(tagged && this.#isDisposed)
			) {
				this.#providerBoundary.discardImageDescriptionFiles(descriptionNotice);
				return false;
			}
			options?.inputAdmission?.finish(true);
			// Non-interrupting: rides the same step-boundary aside poll as
			// sendCustomMessage's streaming aside branch — not an agent-core queue
			// entry, so no drain-retry latch and no idle-queue drain scheduling.
			this.#irc.queueAside([
				...prependMessages,
				...(descriptionNotice ? [descriptionNotice] : []),
				normalizedAppMessage,
			]);
			onPromptAdmitted?.();
			// The image-normalization await above can span the run's settle, so the run may
			// already be idle by the time the record lands in the aside queue with no loop
			// left to drain it. Resuming here is a no-op while streaming and wakes/folds
			// correctly once idle, matching #queueUserMessage's aside branch.
			this.#resumeStrandedIrcAsides();
			return true;
		}
		this.#allowQueuedMessageDrainRetry();
		const group = [...prependMessages, ...(descriptionNotice ? [descriptionNotice] : []), normalizedAppMessage];
		if (!this.#publishQueuedInputGroup(deliverAs, group, options?.inputAdmission)) return false;
		onPromptQueued?.(group);
		onPromptAdmitted?.();
		this.#scheduleIdleQueueDrain();
		return true;
	}

	/**
	 * Send a custom message to the session. Creates a CustomMessageEntry.
	 *
	 * Handles three cases:
	 * - Streaming: queue as steer/follow-up, aside (next step boundary), or store for next turn
	 * - Not streaming + triggerTurn: appends to state/session, starts new turn unless the client cannot own it
	 * - Not streaming + no trigger: appends to state/session, no turn; with the default delivery
	 *   (no deliverAs) a display:true message also paints to the interactive transcript
	 *   immediately (message_start/message_end, no turn)
	 *
	 * @returns true iff this call synchronously started a new turn (awaited
	 * `agent.prompt`); false when the message was queued/appended without a turn
	 * — including when `triggerTurn` is downgraded because the client defers
	 * agent-initiated turns. Callers that must mirror the resulting `agent_end`
	 * use this to avoid acting on a turn that never ran.
	 * @throws {ModelCooldownError} when the turn this call started could go to no route (its `stop`: the code,
	 * and for a cooldown the route and its deadline). The message is in the session, for the next turn.
	 */
	async sendCustomMessage<T = unknown>(
		message: CustomMessagePayload<T>,
		options?: {
			triggerTurn?: boolean;
			deliverAs?: "steer" | "followUp" | "nextTurn" | "aside";
			queueChipText?: string;
			acceptTerminalEmptyStop?: boolean;
			/** Where this message came from; see {@link InputOrigin}. Default: inside. */
			origin?: InputOrigin;
		},
	): Promise<boolean> {
		// Taken here, before #admitSubmission, which can await startup-deferred extension loading
		// first: an interrupt during that load came after this send, so it must fold a `triggerTurn`
		// aside instead of being read as an interrupt that preceded it.
		const userInterruptCount = this.#userInterruptCount;
		// A `triggerTurn` aside is promised a turn from this point on, but its record only becomes
		// visible to #flushPendingAgentEnd once the awaits ahead land it in a queue, a fold or a
		// turn. Hold the promise open across that window so the run it was sent from does not
		// publish a terminal agent_end while the turn it asked for is still being prepared.
		const admission =
			options?.deliverAs === "aside" && options.triggerTurn === true
				? this.#admitTurnRequestingAside(userInterruptCount)
				: undefined;
		try {
			const outcome: PromptDispatchOutcome = { sessionClaimed: false };
			const started = await this.#admitSubmission(() =>
				this.#sendCustomMessage(message, outcome, options, userInterruptCount, admission),
			);
			// The stop of the turn this send started: another run's stop during this send's awaits is not its result.
			if (outcome.routeStop) throw new ModelCooldownError(outcome.routeStop);
			return started;
		} finally {
			if (admission) {
				admission.settle();
				// Every exit that returns without queueing, folding or prompting the record — a
				// session change during the awaits, an ACP downgrade, a throw — leaves the turn this
				// send promised unrun. The helper publishes the end held open for it only once no
				// other record or admission still carries that promise.
				this.#settleCancelledContinuation();
			}
		}
	}

	async #sendCustomMessage<T = unknown>(
		message: CustomMessagePayload<T>,
		outcome: PromptDispatchOutcome,
		options:
			| {
					triggerTurn?: boolean;
					deliverAs?: "steer" | "followUp" | "nextTurn" | "aside";
					queueChipText?: string;
					acceptTerminalEmptyStop?: boolean;
			  }
			| undefined,
		userInterruptCount: number,
		admission: TurnRequestingAsideAdmission | undefined,
	): Promise<boolean> {
		// An extension command parked on a manual compaction may fire this
		// (`pi.sendMessage(..., { triggerTurn: true })`) and return without awaiting
		// it. Claim synchronously, before the normalization await below, so the
		// parked command's `release(false)` cannot hand the interrupted-turn resume
		// back while this turn is still in setup. Only a definitive dispatch, or a
		// live agent turn this message was queued into, counts as a claim.
		const release = this.#maintenance.claimPendingResume();
		if (!release) return this.#dispatchCustomMessage(message, options, outcome, userInterruptCount, admission);
		try {
			return await this.#dispatchCustomMessage(message, options, outcome, userInterruptCount, admission);
		} finally {
			release(outcome.sessionClaimed);
		}
	}

	async #dispatchCustomMessage<T = unknown>(
		message: CustomMessagePayload<T>,
		options:
			| {
					triggerTurn?: boolean;
					deliverAs?: "steer" | "followUp" | "nextTurn" | "aside";
					queueChipText?: string;
					acceptTerminalEmptyStop?: boolean;
			  }
			| undefined,
		outcome: PromptDispatchOutcome,
		userInterruptCount: number,
		admission: TurnRequestingAsideAdmission | undefined,
	): Promise<boolean> {
		// Captured before the awaits below — see #sessionGeneration's doc comment.
		const sessionGeneration = this.#sessionGeneration;
		// The record belongs to the session current here, after any startup-deferred extension load
		// the send waited for: count its admission in that session too.
		if (admission) admission.sessionGeneration = sessionGeneration;
		// `userInterruptCount` is the caller's parameter, taken at the public send (see
		// sendCustomMessage): a triggerTurn aside folds only for a user interrupt after that point.
		// A turn-triggering message waits out context replacement; plain appends do not.
		const contextReplacement =
			options?.triggerTurn || options?.deliverAs === "aside"
				? this.#maintenance.waitForContextReplacement()
				: undefined;
		if (contextReplacement) {
			const promptGeneration = this.#promptGeneration;
			await contextReplacement;
			// A transition (/new, /clear, a switch) aborts long before it replaces the transcript, so let it
			// settle first: only then does the session generation tell an abort from a session change.
			if (this.isSessionTransitioning) await this.waitForSessionTransition();
			// A session change or disposal during the wait drops the message with the transcript it was sent to.
			if (
				this.#isDisposed ||
				(this.#sessionGeneration !== sessionGeneration && (await this.#sessionGenerationChanged(sessionGeneration)))
			) {
				return false;
			}
			// An abort supersedes only the turn. The message stays in this session's transcript, as it did when the
			// aborted turn had already started, and is delivered like any message that triggers none.
			if (this.#promptGeneration !== promptGeneration) {
				options = { ...options, triggerTurn: false, deliverAs: undefined };
			}
		}
		const normalizedPayload = normalizeCustomMessagePayload<T>(message);
		const suppressQueueChip = options?.deliverAs === "nextTurn" || options?.deliverAs === "aside";
		const details =
			options?.queueChipText && !suppressQueueChip
				? ({
						...((normalizedPayload.details && typeof normalizedPayload.details === "object"
							? normalizedPayload.details
							: {}) as Record<string, unknown>),
						__queueChipText: options.queueChipText,
					} as T)
				: normalizedPayload.details;
		const appMessage: CustomMessage<T> = {
			role: "custom",
			customType: normalizedPayload.customType,
			content: normalizedPayload.content,
			display: normalizedPayload.display,
			details,
			attribution: normalizedPayload.attribution,
			timestamp: Date.now(),
		};
		const normalizedAppMessage = await this.#normalizeAgentMessageImages(appMessage);
		if (this.isStreaming) {
			// Queued into a turn the agent owns: that turn holds the session. Busy only
			// from another prompt's setup claims nothing (that prompt decides).
			outcome.sessionClaimed = this.agent.state.isStreaming;
			if (options?.deliverAs === "nextTurn") {
				this.#queueHiddenNextTurnMessage(normalizedAppMessage, options?.triggerTurn ?? false);
				return false;
			}
			if (options?.deliverAs === "aside") {
				if (await this.#sessionGenerationChanged(sessionGeneration)) return false;
				// Past the awaits above the record lands below, where agent_end can see it: close the
				// admission window so this send no longer holds an agent_end open on its own.
				admission?.settle();
				// The generation await above can span the run's settle. As in the idle branch below, an
				// ACP client cannot show or cancel a turn the agent starts after the client's turn ended,
				// so keep the message for the client's next turn.
				if (
					!this.isStreaming &&
					this.#clientBridge?.deferAgentInitiatedTurns &&
					!this.#allowAcpAgentInitiatedTurns
				) {
					outcome.sessionClaimed = false;
					this.#queueHiddenNextTurnMessage(normalizedAppMessage, false);
					return false;
				}
				// Non-interrupting: the agent loop's step-boundary poll (see the setAsideMessageProvider
				// registration in the constructor) picks this up without interrupting the current tool
				// batch. Not an agent-core queue entry, so no drain-retry latch and no idle-queue drain
				// scheduling here.
				if (options.triggerTurn) this.#turnRequestingAsides.set(normalizedAppMessage, userInterruptCount);
				this.#irc.queueAside([normalizedAppMessage]);
				// The generation await above can span the run's settle, leaving no loop to drain the
				// record; resuming is a no-op while streaming (see #queueCustomMessage's aside branch).
				this.#resumeStrandedIrcAsides();
				return false;
			}
			this.#allowQueuedMessageDrainRetry();

			if (options?.deliverAs === "followUp") {
				this.agent.followUp(normalizedAppMessage);
			} else {
				this.agent.steer(normalizedAppMessage);
			}
			this.#scheduleIdleQueueDrain();
			return false;
		}

		if (options?.deliverAs === "nextTurn") {
			if (options?.triggerTurn) {
				if (this.#clientBridge?.deferAgentInitiatedTurns && !this.#allowAcpAgentInitiatedTurns) {
					this.#queueHiddenNextTurnMessage(normalizedAppMessage, false);
					return false;
				}
				outcome.sessionClaimed = await this.#promptAgentInitiatedMessage(normalizedAppMessage, outcome, {
					acceptTerminalEmptyStop: options.acceptTerminalEmptyStop === true,
				});
				return outcome.sessionClaimed;
			}
			this.agent.appendMessage(normalizedAppMessage);
			this.sessionManager.appendCustomMessage(normalizedAppMessage);
			return false;
		}

		if (options?.deliverAs === "aside") {
			// A transition past its bump already owns the outgoing records: this check drops this one
			// with them, as it always did. It runs first so the transition test below is read after
			// the await, synchronously with the dispatch — a transition that starts while this await
			// yields would otherwise pass a check made before it.
			if (await this.#sessionGenerationChanged(sessionGeneration)) return false;
			// A transition (/new, a switch, a context reset) aborts and disconnects the agent long
			// before it bumps the generation, so the check above passes while one is still applying
			// and the dispatch below would run the turn against the replacement transcript. Waiting
			// the transition out here would deadlock a send its own hooks make, so hand the record to
			// the transition the way #wakeForIrc's re-queue arm does: the bump discards it
			// (#discardOutgoingIrcRecords), a rollback restores it, and the resume below gives a
			// restored record a turn of its own.
			if (this.isSessionTransitioning) {
				this.#parkAsideForSessionTransition(normalizedAppMessage, {
					triggerTurn: options.triggerTurn === true,
					userInterruptCount,
					sessionGeneration,
				});
				admission?.settle();
				return false;
			}
			// Past the awaits above the record lands below, where agent_end can see it (same as the
			// busy branch): close the admission window.
			admission?.settle();
			// `triggerTurn` asks for a turn: plan mode and an earlier interrupt's suppression do not
			// fold it, the way they do not stop a steer or follow-up sent with `triggerTurn`. A user
			// interrupt since the send (the normalization await above, and any deferred extension
			// load before it) still folds it.
			const turnRequested = options.triggerTurn === true && userInterruptCount === this.#userInterruptCount;
			if (options.triggerTurn === true && !turnRequested) {
				// The user interrupted after the send, during the awaits above. Since #17243 such an
				// interrupt latches auto-resume suppression only when it stops a run or queued work,
				// so the suppression branch below misses an Esc on an otherwise idle session: fold
				// the turn the user overtook. The end that fold leaves open is decided by the
				// send's own `finally` (sendCustomMessage), which every triggerTurn aside exits
				// through, so no branch here repeats it.
				this.#recordWithoutTurn([normalizedAppMessage]);
				return false;
			}
			if (!turnRequested && this.#planModeState?.enabled) {
				// Plan mode stays user-driven: fold into context without an autonomous turn, same as
				// IrcBridge.deliver()/#resumeStrandedIrcAsides do in plan mode. Routed through the
				// event-emitting fold path (not a direct append) so a displayable aside that began
				// streaming still gets the message_end its sender's rebuild-skip decision expects.
				this.#recordWithoutTurn([normalizedAppMessage]);
				return false;
			}
			if (!turnRequested && this.#advisors.autoResumeSuppressed) {
				// A user interrupt (Esc) is still in effect: it happened before this call (and the
				// aside does not ask for a turn), or isStreaming was true when this method was entered
				// but image normalization above outlasted the interrupt, landing here instead of the
				// streaming branch's queueAside. Starting a fresh autonomous turn would undo the
				// user's deliberate stop. Fold into context (same event-emitting path as the
				// plan-mode branch above) and stay user-driven, matching #resumeStrandedIrcAsides.
				this.#recordWithoutTurn([normalizedAppMessage]);
				return false;
			}
			if (this.#clientBridge?.deferAgentInitiatedTurns && !this.#allowAcpAgentInitiatedTurns) {
				this.#queueHiddenNextTurnMessage(normalizedAppMessage, false);
				return false;
			}
			// The generation check suspends after the isStreaming check above, so a concurrent
			// send (two asides in one tick) can start its turn in between. Re-check and queue
			// behind that turn like the streaming branch, instead of losing the prompt race to
			// AgentBusyError; no await sits between this check and #beginInFlight below.
			if (this.isStreaming) {
				outcome.sessionClaimed = this.agent.state.isStreaming;
				// Keep the turn request, as the streaming branch does, in case that turn ends
				// before its aside poll and the settle drain has to decide.
				if (options.triggerTurn) this.#turnRequestingAsides.set(normalizedAppMessage, userInterruptCount);
				this.#irc.queueAside([normalizedAppMessage]);
				return false;
			}
			// The record stays out of every queue until the branches below put it back or fold it,
			// which outlasts #promptAgentInitiatedMessage's own custody: hold one across the whole
			// window, and let its release make the decision the branches used to make by hand.
			const custody = this.#takeRecordCustody();
			custody.handOff();
			try {
				outcome.sessionClaimed = await this.#promptAgentInitiatedMessage(normalizedAppMessage, outcome, {
					acceptTerminalEmptyStop: options.acceptTerminalEmptyStop === true,
					callerKeepsMessage: true,
				});
				// An interrupt during the usage-aware preflight (quota-health lookup, fallback
				// confirmation) or the turn's preparation returns before any dispatch. The message asked
				// for a turn and the user stopped it, which is the documented fold: keep it, once, instead
				// of dropping it. A session change takes it with the outgoing transcript, as above (a
				// rolled-back switch restores the generation, so wait that out first).
				if (!outcome.sessionClaimed && !(await this.#sessionGenerationChanged(sessionGeneration))) {
					// A transition that has disconnected the agent but not yet cleared the queues takes
					// this record the way the transition branch above hands one over: it clears the
					// queue on commit and restores it on rollback, and the park resumes it there.
					if (this.#unsubscribeAgent === undefined) {
						this.#parkAsideForSessionTransition(normalizedAppMessage, {
							triggerTurn: options.triggerTurn === true,
							userInterruptCount,
							sessionGeneration,
						});
					} else if (this.agent.state.isStreaming) {
						// A run that started during the preparation takes it, as the streaming branch above does.
						if (options.triggerTurn) this.#turnRequestingAsides.set(normalizedAppMessage, userInterruptCount);
						this.#irc.queueAside([normalizedAppMessage]);
					} else this.#recordWithoutTurn([normalizedAppMessage]);
				}
			} finally {
				custody.release();
			}
			return outcome.sessionClaimed;
		}

		if (options?.triggerTurn) {
			if (this.#clientBridge?.deferAgentInitiatedTurns && !this.#allowAcpAgentInitiatedTurns) {
				this.#queueHiddenNextTurnMessage(normalizedAppMessage, false);
				return false;
			}
			outcome.sessionClaimed = await this.#promptAgentInitiatedMessage(normalizedAppMessage, outcome);
			return outcome.sessionClaimed;
		}

		this.agent.appendMessage(normalizedAppMessage);
		this.sessionManager.appendCustomMessageEntry(
			normalizedAppMessage.customType,
			normalizedAppMessage.content,
			normalizedAppMessage.display,
			normalizedAppMessage.details,
			normalizedAppMessage.attribution,
			// Its own timestamp, as `#persistMessageEnd` keeps one: a view rebuilt while its events are
			// queued matches the entry to them by it.
			normalizedAppMessage.timestamp,
		);
		if (normalizedAppMessage.display === true) {
			// Idle display append with no turn: notify session listeners so the interactive
			// transcript paints it now instead of on the next rebuild. The entry is persisted
			// above, before any listener sees these events, so a transcript replay racing this
			// append always finds it — EventController defers pre-initial-render custom paints
			// to that replay. Extension observers are detached so they cannot stall the caller.
			await this.#emitSessionEvent(
				{ type: "message_start", message: normalizedAppMessage },
				{ detachExtensions: true },
			);
			await this.#emitSessionEvent(
				{ type: "message_end", message: normalizedAppMessage },
				{ detachExtensions: true },
			);
		}
		return false;
	}

	/**
	 * Send a user message through the prompt flow.
	 *
	 * Omitted `deliverAs` starts a turn when idle and queues as a steer while streaming.
	 * Explicit `deliverAs` queues without starting a turn in either state; `aside` at
	 * an idle session instead starts a turn, since there is no live run to inject into.
	 */
	async sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: SendUserMessageOptions,
	): Promise<void> {
		// Normalize content to text string + optional images
		let text: string;
		let images: ImageContent[] | undefined;

		if (typeof content === "string") {
			text = content;
		} else {
			const textParts: string[] = [];
			images = [];
			for (const part of content) {
				if (part.type === "text") {
					textParts.push(part.text);
				} else {
					images.push(part);
				}
			}
			text = textParts.join("\n");
			if (images.length === 0) images = undefined;
		}

		let deliveredAsAside = false;
		if (options?.deliverAs === "aside") {
			if (this.isStreaming) {
				if (!(await this.#queueUserMessage(text, images, "aside", { attribution: options.attribution }))) {
					throw new PromptDroppedError();
				}
				return;
			}
			// Idle: fall through to the prompt flow below (starts a turn, like an omitted
			// deliverAs) — there is no live run to inject an aside into.
			deliveredAsAside = true;
		} else if (options?.deliverAs === "followUp") {
			if (!(await this.#queueUserMessage(text, images, "followUp", { attribution: options.attribution }))) {
				throw new PromptDroppedError();
			}
			return;
		} else if (options?.deliverAs === "steer") {
			if (!(await this.#queueUserMessage(text, images, "steer", { attribution: options.attribution }))) {
				throw new PromptDroppedError();
			}
			return;
		}

		// Use prompt() with expandPromptTemplates: false to skip command handling and template
		// expansion. prompt() awaits manual-compaction cleanup and (on the non-streaming path)
		// image normalization/vision description before dispatching, so a stream can start in
		// that gap; prompt() re-checks isStreaming at each await boundary and queues via
		// `streamingBehavior` when it does. Passing "aside" through (instead of hard-coding
		// "steer") keeps that race from degrading a non-interrupting aside into a
		// tool-batch-aborting steer.
		await this.prompt(text, {
			attribution: options?.attribution,
			expandPromptTemplates: false,
			images,
			streamingBehavior: deliveredAsAside ? "aside" : "steer",
			throwOnDrop: true,
		});
	}

	/** Own pre-dispatch effects without tracking withdrawal until the input is queue-bound. */
	createQueuedInputAdmission(tag: string, delivery: "steer" | "followUp" | "aside"): QueuedInputAdmission {
		const queue = delivery === "steer" ? "steering" : delivery;
		const controller = new AbortController();
		const admission: ActiveQueuedInputAdmission = {
			tag,
			queue,
			controller,
			signal: controller.signal,
			withdrawn: false,
			track: () => {
				admission.requiresCompetingRun = false;
				this.#queuedInputAdmissions.add(admission);
			},
			trackSkillRead: () => {
				admission.requiresCompetingRun = true;
				this.#queuedInputAdmissions.add(admission);
				return () => {
					admission.requiresCompetingRun = false;
					if (admission.withdrawn || !this.hasRunInProgress) this.#queuedInputAdmissions.delete(admission);
				};
			},
			finish: admitted => {
				this.#queuedInputAdmissions.delete(admission);
				const mentions = this.#pendingModelMentions.get(admission);
				if (!mentions) return;
				this.#pendingModelMentions.delete(admission);
				if (!admitted) {
					if (admission.modelMentionRecord) this.#pendingModelMentions.delete(admission.modelMentionRecord);
					this.#modelMentions.release(mentions);
				}
				admission.modelMentionRecord = undefined;
			},
		};
		return admission;
	}

	/** Publish the input's aliases when it opens a run instead of entering a queue. */
	#finishOpeningAdmission(admission: QueuedInputAdmission | undefined): CustomMessage | undefined {
		if (!admission) return undefined;
		const mentions = this.#pendingModelMentions.get(admission);
		if (mentions) this.#modelMentions.authorize(mentions);
		admission.finish();
		if (mentions) return this.#tools.takeSessionAgentNotice();
	}

	#trackRunOpeners(records: readonly AgentMessage[]): (() => void) | undefined {
		let tracked = false;
		for (const record of records) {
			if (queuedInputTag(record) === undefined) continue;
			this.#runOpeners.add(record);
			tracked = true;
		}
		if (!tracked) return undefined;
		return () => {
			for (const record of records) this.#runOpeners.delete(record);
		};
	}

	/** Remove matching inputs by tag, without changing which run owns any other input. */
	withdrawQueued(tags: readonly string[], options?: { readonly forInterrupt?: boolean }): WithdrawQueuedResult {
		const withdrawn: WithdrawnQueuedInput[] = [];
		const taken = new Set<string>();
		if (tags.length === 0) return { withdrawn, taken: [] };
		const wanted = new Set(tags);
		const matches = (message: AgentMessage): boolean => {
			const tag = queuedInputTag(message);
			return tag !== undefined && wanted.has(tag);
		};
		const pending = new Set<AgentMessage>();
		const undelivered = new Set<AgentMessage>();
		const asideRecords: AgentMessage[] = [];
		const discard: AgentMessage[] = [];
		let switches: Set<TaggedPrewalkSwitch> | undefined;
		const note = (
			queue: WithdrawnQueuedInput["queue"],
			state: WithdrawnQueuedInput["state"],
			message: AgentMessage,
			companions: readonly AgentMessage[],
		): void => {
			const publication = this.#publishingQueuedInputs.get(message);
			if (publication) {
				publication.withdrawn = true;
				if (publication.admission) publication.admission.withdrawn = true;
			}
			for (const companion of companions) this.#providerBoundary.discardImageDescriptionFiles(companion);
			this.#dropInputModelMentions(message);
			this.#taggedInputEffects.delete(message);
			this.#discardInputThinking(message);
			const switching = this.#queuedPrewalkSwitches.get(message);
			this.#queuedPrewalkSwitches.delete(message);
			if (switching) (switches ??= new Set()).add(switching);
			withdrawn.push({ tag: queuedInputTag(message)!, queue, state, message, companions });
		};
		const batches = this.agent.peekUndeliveredQueuedBatches();
		const isEmitted = (message: AgentMessage): boolean => this.agent.hasEmittedRunInput(message);
		for (const queue of ["steering", "followUp"] as const) {
			for (const batch of batches) {
				if (batch.queue !== queue) continue;
				for (const { message, companions } of matchingQueuedGroups(
					batch.messages,
					matches,
					batch.start,
					isEmitted,
				)) {
					if (options?.forInterrupt && !batch.sent) {
						note(queue, "dequeued", message, companions);
						for (const record of companions) undelivered.add(record);
						undelivered.add(message);
					} else taken.add(queuedInputTag(message)!);
				}
			}
			if (this.#heldQueuedMessages.size > 0) {
				const held = [...this.#heldQueuedMessages].filter(
					message => this.#heldQueuedMessageQueues.get(message) === queue,
				);
				for (const { message, companions } of matchingQueuedGroups(held, matches)) {
					note(queue, "held", message, companions);
					for (const record of companions) this.#withdrawHeldQueuedMessage(record);
					this.#withdrawHeldQueuedMessage(message);
				}
			}
			const records = queue === "steering" ? this.agent.peekSteeringQueue() : this.agent.peekFollowUpQueue();
			for (const { message, companions } of matchingQueuedGroups(records, matches)) {
				note(queue, "queued", message, companions);
				for (const record of companions) pending.add(record);
				pending.add(message);
			}
		}

		const drainedAsides = this.#drainedAsideRun?.pending;
		if (drainedAsides) {
			for (const [message, companions] of drainedAsides) {
				if (!companions || !matches(message)) continue;
				if (options?.forInterrupt) {
					const unrecorded = companions.filter(record => drainedAsides.delete(record));
					note("aside", "drained", message, unrecorded);
					drainedAsides.delete(message);
					asideRecords.push(...unrecorded, message);
				} else taken.add(queuedInputTag(message)!);
			}
		}
		for (const message of this.#runOpeners) {
			if (matches(message) && !isEmitted(message)) taken.add(queuedInputTag(message)!);
		}
		const withdrawAsides = (records: AgentMessage[]): void => {
			for (const { message, companions } of matchingQueuedGroups(records, matches)) {
				note("aside", "queued", message, companions);
			}
			discard.push(...records);
		};
		for (const records of this.#parkedIrcWakes) {
			withdrawAsides(takeQueuedGroups(records, matches));
		}
		for (const snapshot of this.#ircRollbackSnapshots) {
			withdrawAsides(takeQueuedGroups(snapshot.asides, matches));
			withdrawAsides(takeQueuedGroups(snapshot.deferredWakes, matches));
		}
		const queuedAsides = this.#irc.withdrawAsides(matches);
		withdrawAsides(queuedAsides);

		let withdrawnAdmissions: ActiveQueuedInputAdmission[] | undefined;
		for (const admission of this.#queuedInputAdmissions) {
			if (!wanted.has(admission.tag) || (admission.requiresCompetingRun && !this.hasRunInProgress)) continue;
			admission.withdrawn = true;
			admission.finish();
			(withdrawnAdmissions ??= []).push(admission);
			withdrawn.push({ tag: admission.tag, queue: admission.queue, state: "admitting", companions: [] });
		}

		if (asideRecords.length > 0) this.agent.suppressCurrentRunMessages(asideRecords);
		if (pending.size > 0 || undelivered.size > 0) {
			this.#queueUpdateDeferDepth++;
			try {
				if (undelivered.size > 0) this.agent.withdrawUndeliveredQueuedMessages(message => undelivered.has(message));
				if (pending.size > 0) {
					this.agent.removePendingQueuedMessages(pending);
					this.#reconcileQueuedMessageDrain();
				}
			} finally {
				this.#queueUpdateDeferDepth--;
				this.#emitQueueUpdateIfChanged();
			}
		}
		if (switches) {
			for (const switching of switches) switching.withdraw();
		}
		if (discard.length > 0) {
			discardRecordReceipts(discard, new Error("Queued input was withdrawn"));
			if (queuedAsides.length > 0 && this.#ircRollbackSnapshots.size === 0) this.#settleCancelledContinuation();
		}
		if (withdrawnAdmissions) {
			for (const admission of withdrawnAdmissions) admission.controller.abort();
		}
		return { withdrawn, taken: [...taken] };
	}

	#hasPendingDrainedAside = (messages: readonly AgentMessage[]): boolean => {
		const pending = this.#drainedAsideRun?.pending;
		return pending !== undefined && messages.some(message => pending.get(message) !== undefined);
	};

	#trackDrainedAsides(records: readonly AgentMessage[]): void {
		if (records.length === 0) return;
		let run: DrainedAsideRun | undefined;
		for (const { message, companions } of matchingQueuedGroups(
			records,
			record => queuedInputTag(record) !== undefined,
		)) {
			if (!run) {
				const idle = this.agent.waitForIdle();
				const previous = this.#drainedAsideRun;
				if (previous?.idle === idle) {
					run = previous;
				} else {
					const next = { pending: new Map<AgentMessage, readonly AgentMessage[] | undefined>(), idle };
					run = this.#drainedAsideRun = next;
					// A session transition can disconnect its event listener before the loop ends.
					void idle.then(() => this.#clearDrainedAsideRun(next));
				}
			}
			for (const record of companions) run.pending.set(record, undefined);
			run.pending.set(message, companions);
		}
	}

	#clearDrainedAsideRun(run: DrainedAsideRun): void {
		if (this.#drainedAsideRun !== run) return;
		this.#discardInputReservations(run.pending.keys());
		this.#drainedAsideRun = undefined;
	}

	/** Clear queued messages and return the user-restorable ones (text plus any attached images).
	 *  Only user-authored messages (plain user turns, `attribution:"user"` custom like `/skill`) are
	 *  returned for editor restore; their hidden companions leave with them (submitting the restored
	 *  text builds them again). Plain Alt+Up dequeue leaves every other message queued so a
	 *  continuing stream still delivers it. `forInterrupt` (Esc+abort) must neither lose a visible
	 *  queued message an extension or agent sent (a peer notice, an extension card, an agent-
	 *  attributed prompt) nor let abort()'s #drainStrandedQueuedMessages auto-resume the run the
	 *  user just interrupted on it (the drain fires while #hasDrainableQueuedMessages()). So it marks
	 *  those messages for the abort that follows, which takes them out of the queues and records
	 *  them in the transcript without a turn; the next turn delivers them. A recorded prompt keeps
	 *  the hidden companions queued directly before it (keyword notices, image descriptions), as a
	 *  normal delivery would. Other hidden queued context is discarded on interrupt, as before:
	 *  `display: false` custom messages (the session builds its mode context again for the next
	 *  prompt, and a released TTSR reservation lets its rule fire again) and synthetic developer
	 *  directives, which the user never sees.
	 *  Input an extension forwarded with a `tag` (`sendUserInput`) is never handed back as editor
	 *  text (see isRestorableQueuedMessage): a plain clear leaves it queued with its companions, and
	 *  an interrupt records it intact, tag included, like other visible queued messages.
	 *  `forInterrupt` also withdraws input the run already dequeued but never recorded — live-steered
	 *  into the aborted response, or taken for its next model call — and treats it as queued ahead of
	 *  the rest (it was queued first). */
	clearQueue(options?: { forInterrupt?: boolean }): {
		steering: RestoredQueuedMessage[];
		followUp: RestoredQueuedMessage[];
	} {
		const withdrawn = options?.forInterrupt ? this.agent.withdrawUndeliveredQueuedMessages() : undefined;
		const steeringAll = [...(withdrawn?.steering ?? []), ...this.agent.peekSteeringQueue()];
		const followUpAll = [...(withdrawn?.followUp ?? []), ...this.agent.peekFollowUpQueue()];
		const steering = steeringAll.filter(isRestorableQueuedMessage).map(toRestoredQueuedMessage);
		const followUp = followUpAll.filter(isRestorableQueuedMessage).map(toRestoredQueuedMessage);
		const stays: (m: AgentMessage) => boolean = options?.forInterrupt
			? m => m.role !== "developer" && isDisplayableQueuedMessage(m) && !isRestorableQueuedMessage(m)
			: m => !isRestorableQueuedMessage(m) && !isHiddenUserCompanion(m);
		// A message that stays (or, on interrupt, is recorded) keeps the hidden companions queued
		// directly before it, as a normal delivery would; a restored prompt's companions leave with it.
		const kept = new Set<AgentMessage>();
		for (const queue of [steeringAll, followUpAll]) {
			let companionOfKept = false;
			for (let i = queue.length - 1; i >= 0; i--) {
				const message = queue[i]!;
				if (stays(message)) {
					kept.add(message);
					companionOfKept = true;
				} else if (companionOfKept && isHiddenUserCompanion(message)) {
					kept.add(message);
				} else {
					companionOfKept = false;
				}
			}
		}
		for (const message of [...steeringAll, ...followUpAll]) {
			if (!kept.has(message)) {
				this.#providerBoundary.discardImageDescriptionFiles(message);
				this.#dropInputModelMentions(message);
				if (message.role === "custom" && message.customType === "ttsr-injection") {
					this.#ttsr.releaseDeferredReservationFromDetails(message.details);
				}
			} else if (options?.forInterrupt) {
				this.#interruptWithdrawnMessages.add(message);
			}
		}
		this.agent.replaceQueues(
			steeringAll.filter(message => kept.has(message)),
			followUpAll.filter(message => kept.has(message)),
		);
		this.#reconcileQueuedMessageDrain();
		return { steering, followUp };
	}

	/** Number of messages that can wake a session, plus advisor cards parked for abort replay.
	 *  Untriggered hidden next-turn context rides with the next prompt, so it is not queued work for
	 *  hasPendingMessages()/RPC or the empty-submit abort gate. getQueuedMessages() lists the
	 *  user-authored chips; clearQueue() returns the restorable subset (isRestorableQueuedMessage,
	 *  which excludes tagged input). */
	get queuedMessageCount(): number {
		// A scheduled hidden turn runs every pending message; otherwise only advisor cards count.
		let pendingNextTurnCount = this.#pendingNextTurnMessages.length;
		if (this.#scheduledHiddenNextTurnGeneration === undefined) {
			pendingNextTurnCount = 0;
			for (const message of this.#pendingNextTurnMessages) if (isAdvisorCard(message)) pendingNextTurnCount++;
		}
		return (
			this.agent.peekSteeringQueue().filter(isDisplayableQueuedMessage).length +
			this.agent.peekFollowUpQueue().filter(isDisplayableQueuedMessage).length +
			pendingNextTurnCount
		);
	}

	/** Whether an empty submit should interrupt the streaming turn: displayable input is
	 *  queued, or live steering sits in the in-flight response, which the abort requeues
	 *  for the continuation turn. */
	get hasInterruptibleInput(): boolean {
		return this.queuedMessageCount > 0 || this.agent.peekUndeliveredQueuedMessages().some(isDisplayableQueuedMessage);
	}

	/** Chip texts for the queue display. Steering live steering took for the streaming response
	 *  stays listed until the transcript records it, when the model actually switches to it. */
	getQueuedMessages(): { steering: readonly string[]; followUp: readonly string[]; liveSteered: number } {
		const liveSteered = this.agent.peekLiveSteeredMessages().filter(isUserAuthoredQueuedMessage).length;
		return {
			steering: [...this.agent.peekLiveSteeredMessages(), ...this.agent.peekSteeringQueue()]
				.filter(isUserAuthoredQueuedMessage)
				.map(queueChipText),
			followUp: this.agent.peekFollowUpQueue().filter(isUserAuthoredQueuedMessage).map(queueChipText),
			liveSteered,
		};
	}

	/** Last {@link getQueuedMessages} snapshot emitted as a `queue_update` event.
	 *  Coalesces the agent's internal `onQueueChange` notification down to the
	 *  externally observable transitions RPC/ACP/TUI subscribers actually care
	 *  about, so a mutation that leaves the displayable queue unchanged (e.g. an
	 *  agent-authored aside, or a claim/restore round-trip) never re-emits. */
	#lastEmittedQueueSnapshot:
		| { steering: readonly string[]; followUp: readonly string[]; liveSteered: number }
		| undefined;
	#queueUpdateDeferDepth = 0;

	#handleAgentQueueChange(): void {
		this.#wakeQueueDrainWaiters();
		this.#emitQueueUpdateIfChanged();
	}

	#emitQueueUpdateIfChanged(): void {
		if (this.#queueUpdateDeferDepth > 0) return;
		const snapshot = this.getQueuedMessages();
		const last = this.#lastEmittedQueueSnapshot;
		const unchanged =
			last !== undefined &&
			last.steering.length === snapshot.steering.length &&
			last.followUp.length === snapshot.followUp.length &&
			last.liveSteered === snapshot.liveSteered &&
			last.steering.every((text, i) => text === snapshot.steering[i]) &&
			last.followUp.every((text, i) => text === snapshot.followUp[i]);
		if (unchanged) return;
		this.#lastEmittedQueueSnapshot = snapshot;
		this.#emit({
			type: "queue_update",
			steering: [...snapshot.steering],
			followUp: [...snapshot.followUp],
			liveSteered: snapshot.liveSteered,
		});
	}

	/**
	 * Remove the first matching user message and its hidden companions from one queue.
	 * Matches the raw text the caller originally submitted — recorded by
	 * `#queueUserMessage` before any slash/custom-command rewrite, prompt-template
	 * expansion, or `^model` mention substitution — first, then the queued chip
	 * text itself (exact). Raw-text matching covers every transformation `prompt()`
	 * can apply, including the slash/custom-command step no replay can safely
	 * redo (custom commands can have side effects); the chip-text fallback keeps
	 * exact matches working for callers that already hold the queued text (e.g. a
	 * skill invocation's `__queueChipText`, or untransformed text). A missing or
	 * already delivered target changes nothing; repeated calls may remove further
	 * duplicates.
	 *
	 * `{ queueId }` removes exactly the steer queued under that
	 * {@link SteerOptions.queueId}, from `queue` or from a hold that would put it
	 * back, never another message with the same text. A steer a run already took
	 * off the queue but has not put into its context yet cannot be taken back
	 * while that run holds it: the answer waits for the run, and is false once
	 * the run takes the steer (its `onTaken` called first), or the take-back of
	 * it once the run ends having put it back on the queue instead.
	 */
	removeQueuedMessage(target: string, queue: "steering" | "followUp"): boolean;
	removeQueuedMessage(target: QueuedMessageTarget, queue: "steering" | "followUp"): boolean | Promise<boolean>;
	removeQueuedMessage(target: QueuedMessageTarget, queue: "steering" | "followUp"): boolean | Promise<boolean> {
		if (typeof target === "string") return this.takeQueuedMessage(target, queue) !== undefined;
		const { queueId } = target;
		if (this.#removeNamedQueuedMessage(queueId, queue)) return true;
		const inFlight = this.#namedQueuedMessage(this.agent.peekUndeliveredQueuedMessages(), queueId);
		if (!inFlight) return false;
		const taken = Promise.withResolvers<void>();
		const onTaken = this.#queuedMessageTaken.get(inFlight);
		this.#queuedMessageTaken.set(inFlight, () => {
			taken.resolve();
			return onTaken?.();
		});
		return Promise.race([taken.promise, this.agent.waitForIdle()]).then(() =>
			this.#removeNamedQueuedMessage(queueId, queue),
		);
	}

	/** The message among `messages` that a steer named `queueId`. */
	#namedQueuedMessage(messages: Iterable<AgentMessage>, queueId: string): AgentMessage | undefined {
		for (const message of messages) if (this.#queuedMessageIds.get(message) === queueId) return message;
		return undefined;
	}

	/** Take back the steer named `queueId` from `queue` or from a hold; false when neither has it. */
	#removeNamedQueuedMessage(queueId: string, queue: "steering" | "followUp"): boolean {
		const message =
			this.#namedQueuedMessage(
				queue === "steering" ? this.agent.peekSteeringQueue() : this.agent.peekFollowUpQueue(),
				queueId,
			) ?? this.#namedQueuedMessage(this.#heldQueuedMessages, queueId);
		if (!message || !this.withdrawQueuedMessage(message)) return false;
		this.#queuedMessageTaken.delete(message);
		return true;
	}

	/**
	 * {@link SteerOptions.onTaken}: a run took `message`, a queued steer, into its context. Taken, it is no
	 * longer queued, so what only matched it in the queue goes too: its session entry keeps the message object
	 * for the session's life, and a raw text kept for it would hold its body after the entry moved the body to
	 * the cold store, behind a compaction.
	 */
	#reportQueuedMessageTaken(message: AgentMessage): void {
		this.#queuedMessageRawText.delete(message);
		this.#queuedMessageIds.delete(message);
		const onTaken = this.#queuedMessageTaken.get(message);
		if (!onTaken) return;
		this.#queuedMessageTaken.delete(message);
		callSteerSender(onTaken, "Queued steer taken callback");
	}

	/**
	 * Remove exactly `messages` from the steering and follow-up queues; everything else queued
	 * stays. A caller takes back what it queued (the groups reported by `onPromptQueued`) without
	 * touching what other sources queued meanwhile. A message no longer queued (already delivered,
	 * or removed before) is skipped.
	 */
	dropQueuedMessages(messages: Iterable<AgentMessage>): void {
		const dropped = new Set(messages);
		if (dropped.size === 0) return;
		const kept = (queue: readonly AgentMessage[]): AgentMessage[] =>
			queue.filter(message => {
				if (!dropped.has(message)) return true;
				this.#providerBoundary.discardImageDescriptionFiles(message);
				this.#dropInputModelMentions(message);
				return false;
			});
		this.agent.replaceQueues(kept(this.agent.peekSteeringQueue()), kept(this.agent.peekFollowUpQueue()));
		this.#reconcileQueuedMessageDrain();
	}

	/**
	 * {@link removeQueuedMessage}, returning the removed message as editor-restorable
	 * content (its chip text and images); undefined when nothing matched. Tagged input
	 * (`sendUserInput`) never matches: its tag cannot ride editor text, so it stays queued.
	 */
	takeQueuedMessage(text: string, queue: "steering" | "followUp"): RestoredQueuedMessage | undefined {
		const selected = queue === "steering" ? this.agent.peekSteeringQueue() : this.agent.peekFollowUpQueue();
		const index = this.#findQueuedUserMessage(selected, text, isRestorableQueuedMessage);
		if (index < 0) return undefined;

		const removed = selected[index];
		this.agent.replaceQueue(queue, this.#withoutQueuedUserMessage(selected, index));
		this.#reconcileQueuedMessageDrain();
		return toRestoredQueuedMessage(removed);
	}

	/**
	 * Move the first matching user follow-up and its hidden companions to the end of the
	 * steering queue without preprocessing them again. Matches like {@link removeQueuedMessage},
	 * except that tagged `sendUserInput` input can be promoted (the move keeps the message and its
	 * tag); agent-attributed handoffs are never promoted. A missing
	 * or already delivered target changes nothing; repeated calls may promote duplicates.
	 */
	promoteQueuedMessage(text: string): boolean {
		const followUp = this.agent.peekFollowUpQueue();
		const index = this.#findQueuedUserMessage(followUp, text);
		if (index < 0) return false;

		const promoted = followUp.slice(queuedUserGroupStart(followUp, index), index + 1);
		const message = promoted[promoted.length - 1];
		// Plain user turns opt into model-side emphasis. Collab prompts are already
		// recognized by customType in wrapSteeringForModel; other custom types keep
		// their existing rendering semantics. Queue membership controls interruption.
		if (message.role === "user") message.steering = true;
		// One agent-core mutation edits the follow-up queue and appends to steering, so a
		// live steering claim is left alone, queue listeners (and `queue_update`) see a
		// single transition — never the group in both queues or in neither — and the
		// agent's in-flight steering watchers wake.
		this.agent.moveFollowUpsToSteering(this.#withoutQueuedUserMessage(followUp, index, false), promoted);
		this.#allowQueuedMessageDrainRetry();
		this.#scheduleIdleQueueDrain();
		return true;
	}

	/**
	 * Queue-editing matcher shared by removal and promotion (see {@link removeQueuedMessage});
	 * matches the raw text the caller originally submitted first, then the queued chip text
	 * itself (exact); -1 when nothing matches.
	 */
	#findQueuedUserMessage(
		queue: readonly AgentMessage[],
		text: string,
		editable: (message: AgentMessage) => boolean = isUserAuthoredQueuedMessage,
	): number {
		let index = queue.findIndex(message => editable(message) && this.#queuedMessageRawText.get(message) === text);
		if (index < 0) {
			index = queue.findIndex(message => editable(message) && queueChipText(message) === text);
		}
		return index;
	}

	/** Remove one user message and its companions. Promotion transfers the companions to another queue. */
	#withoutQueuedUserMessage(queue: readonly AgentMessage[], userIndex: number, discard = true): AgentMessage[] {
		const start = queuedUserGroupStart(queue, userIndex);
		if (discard) {
			for (let i = start; i <= userIndex; i++) this.#providerBoundary.discardImageDescriptionFiles(queue[i]);
		}
		const remaining = queue.slice();
		remaining.splice(start, userIndex - start + 1);
		return remaining;
	}

	/**
	 * Pop the last queued message (steering first, then follow-up).
	 * Used by dequeue keybinding to restore messages to editor one at a time.
	 * Steps over agent-authored queued messages (advisor cards, hidden/internal steers) and
	 * tagged input (`sendUserInput`), whose tag editor text cannot carry.
	 */
	popLastQueuedMessage(): RestoredQueuedMessage | undefined {
		const steering = this.agent.peekSteeringQueue();
		const followUp = this.agent.peekFollowUpQueue();
		const lastUserIndex = (queue: readonly AgentMessage[]): number => {
			for (let i = queue.length - 1; i >= 0; i--) {
				if (isRestorableQueuedMessage(queue[i])) return i;
			}
			return -1;
		};
		const fromSteer = lastUserIndex(steering);
		if (fromSteer >= 0) {
			const removed = steering[fromSteer];
			this.agent.replaceQueues(this.#withoutQueuedUserMessage(steering, fromSteer), followUp.slice());
			this.#reconcileQueuedMessageDrain();
			return toRestoredQueuedMessage(removed);
		}
		const fromFollowUp = lastUserIndex(followUp);
		if (fromFollowUp >= 0) {
			const removed = followUp[fromFollowUp];
			this.agent.replaceQueues(steering.slice(), this.#withoutQueuedUserMessage(followUp, fromFollowUp));
			this.#reconcileQueuedMessageDrain();
			return toRestoredQueuedMessage(removed);
		}
		return undefined;
	}

	/** Queued messages currently held out of the agent queues to be put back later, in queue order. */
	get heldQueuedMessages(): ReadonlySet<AgentMessage> {
		return this.#heldQueuedMessages;
	}

	/**
	 * Remove one queued user-authored message, by identity, together with its hidden companions
	 * from whichever queue holds it, or keep its holder from putting it back (the editor took it
	 * back); false when it is neither queued nor held, so it can never be delivered again.
	 */
	withdrawQueuedMessage(message: AgentMessage): boolean {
		let queue: "steering" | "followUp" = "steering";
		let pending = this.agent.peekSteeringQueue();
		let index = pending.indexOf(message);
		if (index < 0) {
			queue = "followUp";
			pending = this.agent.peekFollowUpQueue();
			index = pending.indexOf(message);
		}
		if (index >= 0) {
			this.#dropInputModelMentions(message);
			this.agent.replaceQueue(queue, this.#withoutQueuedUserMessage(pending, index));
			this.#reconcileQueuedMessageDrain();
			return true;
		}
		if (!this.#heldQueuedMessages.has(message)) return false;
		const held = [...this.#heldQueuedMessages];
		const heldIndex = held.indexOf(message);
		for (let i = queuedUserGroupStart(held, heldIndex); i <= heldIndex; i++) {
			this.#withdrawHeldQueuedMessage(held[i]);
		}
		return true;
	}

	/** Hold `messages`, just taken out of the agent queues, until {@link #releaseHeldQueuedMessages}. */
	#holdQueuedMessages(messages: readonly AgentMessage[], queue: QueuedMessageQueue): void {
		for (const message of messages) {
			this.#heldQueuedMessages.add(message);
			this.#heldQueuedMessageQueues.set(message, queue);
		}
	}

	#withdrawHeldQueuedMessage(message: AgentMessage): void {
		this.#providerBoundary.discardImageDescriptionFiles(message);
		this.#dropInputModelMentions(message);
		this.#heldQueuedMessages.delete(message);
		this.#heldQueuedMessageQueues.delete(message);
		this.#withdrawnHeldMessages.add(message);
	}

	/** End the hold on `messages`; returns those the editor did not take back meanwhile. */
	#releaseHeldQueuedMessages(messages: readonly AgentMessage[]): AgentMessage[] {
		for (const message of messages) {
			this.#heldQueuedMessages.delete(message);
			this.#heldQueuedMessageQueues.delete(message);
		}
		return messages.filter(message => !this.#withdrawnHeldMessages.has(message));
	}

	get skillsSettings(): SkillsSettings | undefined {
		return this.#tools.skillsSettings;
	}

	/** Skills loaded by SDK (empty if --no-skills or skills: [] was passed) */
	get skills(): readonly Skill[] {
		return this.#tools.skills;
	}

	/** Skills the system prompt lists; behind {@link skills} after {@link reloadSkills}. */
	get promptSkills(): readonly Skill[] {
		return this.#tools.promptSkills;
	}

	/**
	 * The model the system prompt's Model line names: the model the requests go to, or the one a retry-fallback hop
	 * kept the line on while the requests stay on the hop's model.
	 */
	get promptModelString(): string | undefined {
		return this.#tools.promptModelString;
	}

	/**
	 * Load a user-invoked skill and authorize model tags in its arguments. A stale skill (its plugin
	 * install was replaced or deleted) is read from this session's rediscovered same-named skill.
	 */
	async buildUserSkillPrompt(
		skill: Pick<Skill, "name" | "filePath" | "baseDir">,
		input: SkillPromptInput,
	): Promise<BuiltSkillPromptMessage> {
		const loaded = await loadSkillPrompt(skill, this);
		return this.renderUserSkillPrompt(loaded.skill, input, loaded.body);
	}

	/** Render an already-loaded skill only after the invoking submission is still current. */
	renderUserSkillPrompt(
		skill: Pick<Skill, "name" | "filePath" | "baseDir">,
		input: SkillPromptInput,
		body: string,
		inputAdmission?: QueuedInputAdmission,
	): BuiltSkillPromptMessage {
		return renderSkillPromptMessage(skill, input, body, "user", {
			expandUserArgs: args => this.#expandInputModelMentions(args, inputAdmission),
		});
	}

	#expandInputModelMentions(text: string, admission?: QueuedInputAdmission): string {
		if (!admission) return this.#modelMentions.expandMentions(text);
		return this.#modelMentions.expandMentions(text, mention => {
			let mentions = this.#pendingModelMentions.get(admission);
			if (!mentions) this.#pendingModelMentions.set(admission, (mentions = new Set()));
			if (mentions.has(mention)) return;
			mentions.add(mention);
			this.#modelMentions.retain(mention);
		});
	}

	/** Keep the model notice with the prompt when a queued delivery skips idle notice injection. */
	#queuedPromptNotices(notices: CustomMessage[], admission: QueuedInputAdmission | undefined): CustomMessage[] {
		const mentions = admission && this.#pendingModelMentions.get(admission);
		const preview = mentions && this.#tools.previewSessionAgentNotice(this.#modelMentions.sessionAgents(mentions));
		if (preview) this.#previewModelNotices.add(preview);
		const notice = preview ?? this.#tools.takeSessionAgentNotice();
		return notice ? [...notices, notice] : notices;
	}

	#bindInputModelMentions(admission: QueuedInputAdmission | undefined, message: AgentMessage): void {
		const mentions = admission && this.#pendingModelMentions.get(admission);
		if (!admission || !mentions) return;
		(admission as ActiveQueuedInputAdmission).modelMentionRecord = message;
		this.#pendingModelMentions.set(message, mentions);
	}

	#acceptInputModelMentions(message: AgentMessage): void {
		const mentions = this.#pendingModelMentions.get(message);
		if (!mentions) return;
		this.#modelMentions.authorize(mentions);
		const owner = this.#acceptedAliasOwners.get(message);
		if (owner && !owner.signal?.aborted) owner.state = "recorded";
		this.#dropInputModelMentions(message);
	}

	#dropInputModelMentions(message: AgentMessage): void {
		const mentions = this.#pendingModelMentions.get(message);
		if (!mentions) return;
		this.#pendingModelMentions.delete(message);
		const owner = this.#acceptedAliasOwners.get(message);
		if (owner?.state === "pending") owner.state = "discarded";
		this.#acceptedAliasOwners.delete(message);
		this.#modelMentions.release(mentions);
	}

	#discardInputReservations(records: Iterable<AgentMessage>): void {
		for (const record of records) {
			this.#providerBoundary.discardImageDescriptionFiles(record);
			this.#dropInputModelMentions(record);
		}
	}

	#prepareInputMessages = (inputs: readonly AgentMessage[], accepted?: InputMessageReplacements) => {
		let replacements: Map<AgentMessage, readonly AgentMessage[]> | undefined;
		let announced: Set<string> | undefined;
		for (const input of inputs) {
			// Only replace proposed references. Older approvals already recorded in history stay there.
			const approval = input.role === "custom" ? this.#unrecordedPlanReferences.get(input) : undefined;
			if (
				(input.role === "custom" && this.#previewModelNotices.has(input)) ||
				(approval !== undefined && approval !== this.#pendingPlanApproval())
			) {
				(replacements ??= new Map()).set(input, []);
			}
			const pending = this.#pendingModelMentions.get(input);
			if (!pending) continue;
			if (!announced) {
				announced = new Set();
				if (accepted) {
					for (const [original, replacements] of accepted) {
						const notice = replacements[0];
						if (
							notice !== original &&
							notice?.role === "custom" &&
							notice.customType === SESSION_AGENT_NOTICE_TYPE &&
							isRecord(notice.details) &&
							Array.isArray(notice.details.added)
						) {
							for (const name of notice.details.added) if (typeof name === "string") announced.add(name);
						}
					}
				}
			}
			const seen = announced;
			const newMentions = seen.size === 0 ? pending : [...pending].filter(mention => !seen.has(mention.agent));
			const notice = this.#tools.previewSessionAgentNotice(this.#modelMentions.sessionAgents(newMentions));
			if (notice) {
				for (const name of notice.details?.added ?? []) announced.add(name);
				(replacements ??= new Map()).set(input, [notice, input]);
			}
		}
		return replacements;
	};

	#stageInputThinking(message: AgentMessage, candidate: InputThinkingCandidate): void {
		(this.#pendingInputThinking ??= new WeakMap()).set(ensureInputThinkingOwner(message), candidate);
	}

	#discardInputThinking(message: AgentMessage): void {
		const owner = inputThinkingOwner(message);
		if (owner) this.#pendingInputThinking?.delete(owner);
	}

	#commitInputThinking = (messages: readonly Message[], model: Model): PreparedInputThinking | undefined => {
		if (!this.#unsubscribeAgent) return undefined;
		const pending = this.#pendingInputThinking;
		if (!pending) return undefined;
		let sameModel: boolean | undefined;
		let applied = false;
		for (let i = messages.length - 1; i >= 0; i--) {
			const owner = inputThinkingOwner(messages[i]!);
			if (!owner) continue;
			const candidate = pending.get(owner);
			if (!candidate) continue;
			// Only this input's first request may apply it. The latest valid input wins the batch.
			pending.delete(owner);
			sameModel ??= modelsAreEqual(this.model, model);
			applied ||= sameModel && this.#models.applyInputThinking(candidate, model);
		}
		if (!sameModel || (applied && !modelsAreEqual(this.model, model))) return undefined;
		const { thinkingLevel, disableReasoning } = this.agent.state;
		return {
			reasoning: thinkingLevel,
			disableReasoning: disableReasoning ?? false,
			promptCacheKey: this.agent.promptCacheKey,
		};
	};

	#settleInputMessages = (messages: readonly AgentMessage[]): InputMessageReplacements | undefined =>
		this.#unsubscribeAgent ? this.#providerBoundary.settleImageDescriptionFiles(messages) : undefined;

	#prepareInputSettlement = (messages: readonly AgentMessage[]) =>
		this.#unsubscribeAgent ? this.#providerBoundary.prepareImageDescriptionSettlement(messages) : undefined;

	#onInputMessagesEmitted = (messages: readonly AgentMessage[], replacements?: InputMessageReplacements): void => {
		if (!this.#unsubscribeAgent) {
			// These emitted groups have no transcript listener and are no longer queued.
			// Keep them out of memory too, so rollback cannot replay a tagged input or an unowned alias.
			const staged = matchingQueuedGroups(
				messages,
				record => queuedInputTag(record) !== undefined || this.#pendingModelMentions.has(record),
			);
			for (const { message, companions } of staged) {
				this.agent.suppressCurrentRunMessages([message, ...companions, ...(replacements?.get(message) ?? [])]);
				for (const companion of companions) this.#providerBoundary.discardImageDescriptionFiles(companion);
				this.#dropInputModelMentions(message);
				this.#discardInputThinking(message);
			}
			return;
		}
		const asides = this.#drainedAsideRun?.pending;
		// The loop commits these inputs before it sends a request. This hook also runs when
		// a queued input folds into the transcript without a request.
		for (const message of messages) {
			this.#runOpeners.delete(message);
			asides?.delete(message);
			this.#queuedPrewalkSwitches.delete(message);
			const effects = this.#taggedInputEffects.get(message);
			if (effects) {
				this.#taggedInputEffects.delete(message);
				const resume = effects.resumeAtInterrupt === this.#userInterruptCount;
				if (effects.budget) this.#beginInputBudget(effects.budget.value, effects.budget.order);
				effects.discardDeferredPlanChoice?.();
				if (effects.noteUserTurn) this.#noteUserTurn(resume);
				else if (resume) this.#advisors.autoResumeSuppressed = false;
			}
			const approval = message.role === "custom" ? this.#unrecordedPlanReferences.get(message) : undefined;
			if (approval !== undefined) {
				this.#unrecordedPlanReferences.delete(message);
				if (approval === this.#pendingPlanApproval() && replacements?.get(message)?.length !== 0) {
					this.#planReferenceSent = true;
				}
			}
			if (message.role === "custom" && message.customType === MODEL_FALLBACK_NOTICE_TYPE) {
				const index = this.#pendingNextTurnMessagesValue.indexOf(message);
				if (index >= 0) {
					// Removed in place, so wake what waits on the pending next-turn list.
					this.#pendingNextTurnMessagesValue.splice(index, 1);
					this.#wakeQueueDrainWaiters();
				}
			}
			this.#acceptInputModelMentions(message);
		}
	};

	/** Descriptions frozen when this session's system prompt was built. */
	get renderedSkills(): readonly Skill[] {
		const skills = this.skills;
		if (skills !== this.#promptSkillsSource) {
			this.#promptSkillsSource = skills;
			this.#promptSkills = this.#skillDescriptions.snapshot(skills);
		}
		return this.#promptSkills;
	}

	/** Start skill-description compression held by `deferSkillDescriptionCompression` (see `createAgentSession`). */
	startSkillDescriptionCompression(): void {
		this.#skillDescriptions.startCompression();
	}

	/** Frozen skill-URI hint visibility snapshot (see {@link SessionTools.skillHintVisible}). */
	getSkillHintVisible(): boolean {
		return this.#tools.skillHintVisible;
	}

	/**
	 * The settings a tool call reads in place of the session's: inside a call to a tool a held settings change keeps
	 * declared as sent, the ones it was declared under ({@link SessionTools.toolCallSettings}); otherwise undefined.
	 */
	get toolCallSettings(): Settings | undefined {
		return this.#tools.toolCallSettings;
	}

	/**
	 * The settings a call to the tool `name` runs under, for work done on it outside the tool (its arguments'
	 * transform): while a held settings change keeps the tool declared as sent and alters what it would declare, the
	 * ones it was declared under ({@link SessionTools.toolCallSettingsFor}); otherwise undefined.
	 */
	toolCallSettingsFor(name: string): Settings | undefined {
		return this.#tools.toolCallSettingsFor(name);
	}

	/**
	 * The settings the agent's requests read beside the system prompt and the tool declarations (intent field,
	 * description pruning, tool-call dialect): under a held settings change, the values the bound prompt was sent
	 * with ({@link SessionTools.requestSettings}); otherwise the session's own.
	 */
	get requestSettings(): Settings {
		return this.#tools.requestSettings;
	}

	/** Skill loading warnings captured by SDK */
	get skillWarnings(): readonly SkillWarning[] {
		return this.#tools.skillWarnings;
	}

	/** Session-local general-purpose agents pinned to user-tagged models. */
	getSessionAgents(): AgentDefinition[] {
		return this.#modelMentions.sessionAgents();
	}

	/** Scope a named alias to the response that accepted its input, without retaining the batch. */
	authorizeModelAliasForToolCall(name: string): AcceptedModelAlias | undefined {
		const steering = currentToolExecution(this.agent)?.acceptedSteering;
		if (!steering || steering.signal?.aborted) return undefined;
		const { signal } = steering;
		let mention: ModelMention | undefined;
		let owners: AcceptedAliasOwner[] | undefined;
		for (const message of steering.messages) {
			const pending = this.#pendingModelMentions.get(message);
			if (!pending) continue;
			for (const candidate of pending) {
				if (candidate.agent !== name || (mention && candidate !== mention)) continue;
				mention = candidate;
				let owner = this.#acceptedAliasOwners.get(message);
				if (!owner || owner.signal !== signal) {
					if (owner) owner.state = "discarded";
					this.#acceptedAliasOwners.set(message, (owner = { signal, state: "pending" }));
				}
				(owners ??= []).push(owner);
				break;
			}
		}
		if (!mention || !owners) return undefined;
		const [agent] = this.#modelMentions.sessionAgents([mention]);
		if (!agent) return undefined;
		const generation = this.#sessionGeneration;
		const authorizedMention = mention;
		const acceptedOwners = owners;
		return {
			agent,
			isValid: () =>
				this.#sessionGeneration === generation &&
				acceptedOwners.some(owner =>
					owner.state === "recorded"
						? this.#modelMentions.isAuthorized(authorizedMention)
						: owner.state === "pending" && !signal?.aborted,
				),
		};
	}

	/** Registered model pseudonyms on the active branch. */
	get modelMentions(): readonly ModelMention[] {
		return this.#modelMentions.mentions;
	}

	/** Resolve a `provider/id[:level]` mention within the session picker's scope. */
	resolveModelMention(selector: string): ResolvedModelMention | undefined {
		return this.#modelMentions.resolve(selector);
	}

	getTodoPhases(): TodoPhase[] {
		return this.#todo.phases;
	}

	setTodoPhases(phases: TodoPhase[]): void {
		this.#todo.setPhases(phases);
	}

	/** Replace the list from outside the `todo` tool: update the cache and record a `user_todo_edit` entry so reloads keep it. */
	commitTodoPhases(phases: TodoPhase[]): void {
		this.#todo.setPhases(phases);
		this.sessionManager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, { phases });
	}

	/** Active item labels accepted by this pooled turn's incremental yield tool. */
	getWorkPoolYieldItems(): readonly WorkPoolYieldItem[] {
		return this.#workPoolYieldItems;
	}

	/** Replace the pooled-turn yield contract and rebuild the provider prompt when it changes. */
	setWorkPoolYieldItems(items: readonly WorkPoolYieldItem[]): Promise<void> {
		// Publish the new contract synchronously: prompt dispatchers (IRC wakes,
		// follow-up turns) decide on live state in await-free sections, so the
		// mutation must be visible before the first await. Live state is always
		// post-last-call, so the change check cannot go stale; the prompt rebuild
		// stays async on the serialized tail below.
		const current = this.#workPoolYieldItems;
		if (
			current.length === items.length &&
			current.every((item, index) => item.id === items[index]?.id && item.index === items[index]?.index)
		) {
			return this.#workPoolYieldTransition;
		}
		const applied = items.map(item => ({ ...item }));
		this.#workPoolYieldItems = applied;
		const run = this.#workPoolYieldTransition.then(async () => {
			try {
				await this.refreshBaseSystemPrompt();
			} catch (error) {
				// Roll back to the last successfully published contract so gated
				// readers never observe a half-applied runtime/provider pair. A
				// newer transition may have replaced the set meanwhile; only
				// restore what this one installed. `previous` is deliberately not
				// the target: when overlapping transitions fail in sequence, it can
				// belong to a transition whose caller already saw a rejection.
				if (this.#workPoolYieldItems === applied) {
					this.#workPoolYieldItems = this.#lastPublishedWorkPoolYieldItems;
					// Republish inline so waiters gated on this transition observe
					// the restored pair: a trailing entry would settle those
					// waiters before the repair runs. An overlapping refresh may
					// already have published newer bytes, and the equality fast
					// path would otherwise never repair the mismatch. A republish
					// failure only warns since the caller already sees error.
					try {
						await this.refreshBaseSystemPrompt();
					} catch (republishError) {
						logger.warn("WorkPool yield contract republish failed", {
							error: republishError instanceof Error ? republishError.message : String(republishError),
						});
						throw error;
					}
					this.#resumeStrandedIrcAsides();
				}
				throw error;
			}
			// Record what this rebuild published for future rollbacks: the live set
			// as of success. Then drain any wake parked while pooled.
			this.#lastPublishedWorkPoolYieldItems = this.#workPoolYieldItems.map(item => ({ ...item }));
			// Persist the contract now: a batch-end clear makes no model call, and a
			// cold revival must not restore the finished batch's items. Only once a
			// model call has resolved this transcript's session_init; before that,
			// the executor has not written it yet.
			if (this.#sessionInit?.init && this.#sessionInit.sessionFile === this.sessionManager.getSessionFile()) {
				this.#recordModelCallSystemPrompt(this.#tools.baseSystemPrompt);
			}
			// A deferred wake may be parked while pooled; now that the fresh
			// contract is published, let it wake (or stay parked when pooled).
			this.#resumeStrandedIrcAsides();
		});
		this.#workPoolYieldTransition = run.catch(() => {});
		return run;
	}

	/** Settles when any in-flight yield prompt rebuild completes. Wake-turn entry
	 *  joins it so a turn never builds from stale provider bytes. */
	whenWorkPoolYieldSettled(): Promise<void> {
		return this.#workPoolYieldTransition;
	}

	#buildReplanTitleContext(): string {
		return buildReplanTitleContext(this.agent.state.messages);
	}

	/**
	 * Retitle a generated title from recent conversation: after a todo-init
	 * replan, or once `title.refreshAfterPrompts` operator prompts have run since
	 * it was last refreshed and the judge finds it no longer fits. A title the
	 * user set is never replaced.
	 */
	#scheduleTitleRefresh(trigger: SessionNameTrigger): void {
		if ($env.PI_NO_TITLE) return;
		// Headless subagent sessions have no operator-visible title, so a refresh
		// only burns a tiny-model call whose result lands in JSONL and is never
		// shown (issue #5910). In an interactive host the operator can focus a
		// live subagent from the Agent Hub, where the status line renders its
		// session name — so keep the refresh there and only skip subagents when
		// no focusable UI exists (print/RPC/ACP/eval/SDK/CI).
		if (this.#agentKind === "sub" && !isInteractiveHost()) return;
		if (this.#titleRefreshInFlight) return;
		const sessionId = this.sessionManager.getSessionId();
		// The first title is still being named: a refreshed title landing first would
		// make that request, which carries the card, drop its reply.
		if (this.#titleGenerationInFlightFor === sessionId) return;
		if (!this.#titleRefreshable(sessionId, trigger)) return;
		// A check consumes the prompts that triggered it whatever its verdict; prompts sent while it runs count toward the next.
		if (trigger === "drift") this.#titleDrift = undefined;
		const refresh = this.#refreshTitle(sessionId, trigger)
			.catch(err => {
				logger.warn("title-generator: title refresh failed", {
					sessionId,
					trigger,
					error: err instanceof Error ? err.message : String(err),
				});
			})
			.finally(() => {
				if (this.#titleRefreshInFlight === refresh) this.#titleRefreshInFlight = undefined;
			});
		this.#titleRefreshInFlight = refresh;
	}

	/** Whether a `trigger` refresh may still replace the title of `sessionId`. */
	#titleRefreshable(sessionId: string, trigger: SessionNameTrigger): boolean {
		return (
			this.sessionManager.getSessionId() === sessionId &&
			this.#titleRefreshEnabled(trigger) &&
			this.sessionManager.titleSource !== "user"
		);
	}

	#titleRefreshEnabled(trigger: SessionNameTrigger): boolean {
		if (trigger === "replan") return cfgTitleRefreshOnReplan.get(this.settings);
		return this.#autoTitle && cfgTitleRefreshAfterPrompts.get(this.settings) > 0;
	}

	/** Count an operator prompt toward `title.refreshAfterPrompts`. */
	#noteTitleDrift(message: AgentMessage): void {
		if (!this.sessionName || !this.#titleRefreshEnabled("drift")) return;
		const text = operatorTitleText(message);
		if (!text || isLowSignalTitleInput(text)) return;
		const sessionId = this.sessionManager.getSessionId();
		if (this.#titleDrift?.sessionId === sessionId) this.#titleDrift.prompts++;
		else this.#titleDrift = { sessionId, prompts: 1 };
	}

	/** At a settled run's end, check the title once `title.refreshAfterPrompts` operator prompts have counted. */
	#maybeRefreshTitleAfterPrompts(): void {
		const drift = this.#titleDrift;
		if (drift?.sessionId !== this.sessionManager.getSessionId()) return;
		if (drift.prompts < cfgTitleRefreshAfterPrompts.get(this.settings)) return;
		this.#scheduleTitleRefresh("drift");
	}

	/**
	 * Record an operator message as the title source while an auto-titled session
	 * is unnamed. A message {@link isLowSignalTitleInput} declines (a greeting, or
	 * one that is all attachment or markup) records no input; it arms
	 * {@link #deferredTitle} instead, so a session launched from one attached brief
	 * is still titled from the assistant's reading. An existing deferral is kept.
	 */
	#noteTitleInput(message: AgentMessage): void {
		if (!this.#autoTitle || this.sessionName || $env.PI_NO_TITLE) return;
		const text = operatorTitleText(message);
		if (!text) return;
		const sessionId = this.sessionManager.getSessionId();
		if (isLowSignalTitleInput(text)) {
			if (this.#deferredTitle?.sessionId !== sessionId) {
				this.#deferredTitle = { sessionId, declined: true, replied: false, words: 0 };
			}
			return;
		}
		this.#titleInput = { sessionId, text, replied: false, tried: false };
	}

	/**
	 * Name the unnamed session from {@link #titleInput} once its reply has begun:
	 * one request at a time, one try per operator message.
	 *
	 * Under `title.generator: fork` the request is an ephemeral side turn forked
	 * from the streaming reply on the same model, system prompt, tools and
	 * prompt-cache key, so it reads the whole prefix from cache, sees the model's
	 * own reading of the task, and asks for a card (icon and code, unless
	 * `title.icons` is `boring`) to head the title. The title model
	 * ({@link generateTitle}) takes over when the fork fails, times out or
	 * declines, and is the only path under `tiny` or a TITLE_SYSTEM.md override.
	 * Under `fork`, a title that comes back without a card gets one from a card
	 * request ({@link #cardTitle}).
	 *
	 * Returns whether a request started.
	 */
	#maybeStartTitle(): boolean {
		const input = this.#titleInput;
		const sessionId = this.sessionManager.getSessionId();
		if (!input?.replied || input.tried || input.sessionId !== sessionId || this.sessionName) return false;
		if (this.#titleGenerationInFlightFor === sessionId) return false;
		input.tried = true;
		this.#deferredTitle = { sessionId, declined: false, replied: false, words: 0 };
		if (this.#cardsAutoTitles() && this.model !== undefined) this.#forkTitle(input);
		else this.#titleWithTitleModel(input);
		return true;
	}

	/** The title model's turn at naming the session from `input`. */
	#titleWithTitleModel(input: TitleInput): void {
		// A request that only points at an attachment ("fix [Image #1]") names no
		// task the text-only title model can see; skip straight to retitling from
		// the assistant's own description of it.
		if (isAttachmentOnlyTitleInput(input.text)) this.#afterTitleRequest();
		else this.#startAutoTitle(input.text, input.sessionId);
	}

	/**
	 * Fork the streaming reply into the title request. Synchronous up to
	 * {@link runEphemeralTurn}'s snapshot, so the side turn branches from exactly
	 * this point while the main turn streams on undisturbed.
	 */
	#forkTitle(input: TitleInput): void {
		const { sessionId } = input;
		this.#titleGenerationInFlightFor = sessionId;
		const signal = this.#titleGenerationAbortController.signal;
		const started = performance.now();
		const icons = this.#cardIcons();
		// The fork is billed to the branch it branches from, even after the main
		// turn moves the leaf while this request streams.
		const usageOwner = { sessionId, parentId: this.sessionManager.getLeafId() };
		this.runEphemeralTurn({
			promptText: prompt.render(titleForkPrompt, {
				card: icons !== "boring",
				nerdFonts: icons === "nf+emoji",
			}),
			// Journaled where the billed message exists, so a fork that ends in a
			// provider error still records its spend before rejecting.
			onUsage: message => this.#reportTitleUsage(usageOwner, message),
			signal: AbortSignal.any([signal, AbortSignal.timeout(TITLE_FORK_TIMEOUT_MS)]),
		})
			.then(
				async ({ replyText, assistantMessage }) => {
					const title = parseCardTitleReply(replyText, icons, input.text);
					logger.debug("title-generator: fork reply", {
						sessionId,
						ms: Math.round(performance.now() - started),
						usage: assistantMessage.usage,
						reply: replyText.slice(0, 300),
						title,
					});
					if (signal.aborted || !title) {
						if (this.#titleGenerationInFlightFor === sessionId) this.#titleGenerationInFlightFor = undefined;
						this.#fallBackFromTitleFork(input, signal);
						return;
					}
					// A reply that broke the card form (no code, a code over 6 letters) still
					// names the session; the request stays in flight while it gets its card.
					const named = await this.#cardTitle(title).finally(() => {
						if (this.#titleGenerationInFlightFor === sessionId) this.#titleGenerationInFlightFor = undefined;
					});
					if (this.sessionManager.getSessionId() !== sessionId || this.sessionName) return;
					await this.sessionManager.setSessionName(named, "auto");
					this.#deferredTitle = undefined;
				},
				(err: unknown) => {
					logger.debug("title-generator: fork failed", {
						sessionId,
						ms: Math.round(performance.now() - started),
						error: err instanceof Error ? err.message : String(err),
					});
					if (this.#titleGenerationInFlightFor === sessionId) this.#titleGenerationInFlightFor = undefined;
					this.#fallBackFromTitleFork(input, signal);
				},
			)
			.catch(err => {
				logger.warn("title-generator: uncaught fork title error", {
					sessionId,
					error: err instanceof Error ? err.message : String(err),
				});
			});
	}

	/**
	 * Whether automatic titles carry a card: the `fork` generator without a
	 * TITLE_SYSTEM.md override. `tiny` and an override name plain titles.
	 */
	#cardsAutoTitles(): boolean {
		return cfgTitleGenerator.get(this.settings) === "fork" && this.#titleSystemPrompt === undefined;
	}

	/** The icons a new card may show: `title.icons`, an emoji where Nerd Fonts glyphs do not render, no card when boring. */
	#cardIcons(): TitleIcons {
		const icons = cfgTitleIcons.get(this.settings);
		return icons === "nf+emoji" && !nerdGlyphsActive() ? "emoji" : icons;
	}

	#fallBackFromTitleFork(input: TitleInput, signal: AbortSignal): void {
		if (signal.aborted) {
			this.#cancelTitle(input.sessionId);
			return;
		}
		if (this.sessionManager.getSessionId() !== input.sessionId || this.sessionName) return;
		this.#titleWithTitleModel(input);
	}

	/**
	 * Run one title-model request for `sessionId`, applying the result unless the
	 * session was renamed or replaced meanwhile.
	 */
	#startAutoTitle(text: string, sessionId: string): void {
		this.#titleGenerationInFlightFor = sessionId;
		const signal = this.#titleGenerationAbortController.signal;
		this.generateTitle(text)
			.then(async title => {
				// Re-check after generation so a later completion cannot replace
				// the first title, and a request from a replaced session cannot
				// name the current one.
				if (this.sessionManager.getSessionId() !== sessionId) return;
				if (!title || this.sessionName) return;
				const named = this.#cardsAutoTitles() ? await this.#cardTitle(title) : title;
				if (this.sessionManager.getSessionId() !== sessionId || this.sessionName) return;
				await this.sessionManager.setSessionName(named, "auto");
			})
			.catch(err => {
				logger.warn("title-generator: uncaught auto-title error", {
					providerSessionId: this.sessionId,
					reason: "uncaught-auto-title-error",
					error: err instanceof Error ? err.message : String(err),
				});
			})
			.finally(() => {
				if (this.#titleGenerationInFlightFor === sessionId) {
					this.#titleGenerationInFlightFor = undefined;
				}
				if (signal.aborted) this.#cancelTitle(sessionId);
				else this.#afterTitleRequest();
			});
	}

	/**
	 * A title request settled uninterrupted: a newer message whose reply began
	 * while it ran gets its own try, else a decline counts toward
	 * {@link #deferredTitle}.
	 */
	#afterTitleRequest(): void {
		if (!this.#maybeStartTitle()) this.#advanceDeferredTitle("declined");
	}

	/**
	 * An interrupt cancelled `sessionId`'s title request: no title model and no
	 * context retitle, but the operator's latest message tries again when its
	 * next reply begins (a flushed steer or a continue).
	 */
	#cancelTitle(sessionId: string): void {
		this.#deferredTitle = undefined;
		const input = this.#titleInput;
		if (input?.sessionId !== sessionId) return;
		input.tried = false;
		input.replied = false;
	}

	/**
	 * Record one half of the deferred-title condition; once the title model has
	 * declined and the assistant has replied, retitle from conversation context.
	 * The retry runs at most once per deferral, so a still-ambiguous exchange
	 * waits for the next user message instead of retrying every assistant turn.
	 */
	#advanceDeferredTitle(step: "declined" | "replied"): void {
		const deferred = this.#deferredTitle;
		if (!deferred) return;
		const sessionId = this.sessionManager.getSessionId();
		if (deferred.sessionId !== sessionId || this.sessionName) {
			this.#deferredTitle = undefined;
			return;
		}
		deferred[step] = true;
		if (!deferred.declined || !deferred.replied) return;
		// A request still running calls back here when it settles
		// ({@link #afterTitleRequest}), so a ready deferral waits for it rather than
		// being spent on a retry that cannot start — otherwise a brief that arrived
		// while the previous retry ran loses the only try it had.
		if (this.#titleGenerationInFlightFor === sessionId) return;
		this.#deferredTitle = undefined;
		if ($env.PI_NO_TITLE) return;
		const context = this.#buildReplanTitleContext();
		if (!context || isLowSignalTitleInput(context)) return;
		this.#startAutoTitle(context, sessionId);
	}

	#resolveTitleProviderSessionId(parentSessionId: string): string {
		if (this.#titleProviderParentSessionId === parentSessionId && this.#titleProviderSessionId) {
			return this.#titleProviderSessionId;
		}
		const titleSessionId = Bun.randomUUIDv7();
		this.#titleProviderParentSessionId = parentSessionId;
		this.#titleProviderSessionId = titleSessionId;
		return titleSessionId;
	}

	/**
	 * Generate an automatic session title tied to this session's lifecycle.
	 * Input and replan callers share the signal so interruption and disposal cancel
	 * provider and local-worker requests instead of leaving background inference alive.
	 * Online calls use a stable side-request identity so they cannot advance the
	 * foreground provider session while its request is waiting.
	 * `customSystemPrompt` swaps the title prompt for special-purpose titling
	 * (e.g. plan-save filename topics) without touching the session override.
	 */
	generateTitle(firstMessage: string, customSystemPrompt?: string, signal?: AbortSignal): Promise<string | null> {
		// Public and called by hosts (the TUI's first-message title): its model call is this tree's, in its scope.
		return this.#inLogContext(() => this.#generateTitle(firstMessage, customSystemPrompt, signal));
	}

	async #generateTitle(
		firstMessage: string,
		customSystemPrompt?: string,
		signal?: AbortSignal,
	): Promise<string | null> {
		const parentSessionId = this.sessionId;
		const sessionGeneration = this.#sessionGeneration;
		const sessionId = this.#resolveTitleProviderSessionId(parentSessionId);
		// Journal ownership follows the session manager, not the provider-side id
		// titles request under (`sessionId` above is an isolated side identity).
		const usageOwner = { sessionId: this.sessionManager.getSessionId(), parentId: this.sessionManager.getLeafId() };
		// The tiny model is called directly, outside the session's metered stream, so its spend
		// is charged here, to the gate of the session that started the request.
		const costGate = this.#costGate;
		const titleSignal = signal
			? AbortSignal.any([signal, this.#titleGenerationAbortController.signal])
			: this.#titleGenerationAbortController.signal;
		// A capped session sends no further model requests, titles included.
		if (titleSignal.aborted || costGate.check()) return null;
		// The title request carries user text, so it follows this session's own credential
		// redaction policy like its conversation requests (see `settingsAwareStreamFn`).
		const title = await withCredentialRedaction(cfgSecretsEnabled.get(this.settings), () =>
			generateSessionTitle(
				firstMessage,
				this.#modelRegistry,
				this.settings,
				sessionId,
				this.model,
				provider => buildSessionMetadata(sessionId, provider, this.#modelRegistry.authStorage),
				customSystemPrompt ?? this.#titleSystemPrompt,
				titleSignal,
				parentSessionId,
				message => {
					costGate.record(message.usage.cost.total);
					this.#reportTitleUsage(usageOwner, message);
				},
			),
		);
		if (await this.#sessionGenerationChanged(sessionGeneration)) return null;
		return !titleSignal.aborted && this.sessionId === parentSessionId ? title : null;
	}

	/**
	 * Journal a title request's billed usage as a `model_usage` entry on the
	 * branch it ran from, so `/usage`, `getUsageStatistics()`, and `omp stats`
	 * count title spend. Titles are cosmetic: a stale session owner or a failed
	 * journal write is logged and dropped rather than failing the title.
	 */
	#reportTitleUsage(owner: { sessionId: string; parentId: string | null }, message: AssistantMessage): void {
		try {
			this.sessionManager.appendModelUsage(
				{
					purpose: "title",
					api: message.api,
					provider: message.provider,
					model: message.model,
					usage: message.usage,
					stopReason: message.stopReason,
					errorMessage: message.errorMessage,
				},
				owner,
			);
		} catch (err) {
			logger.debug("title-generator: usage accounting failed", {
				sessionId: owner.sessionId,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}

	/** Capture before generation to detect interruption or disposal of a title request. */
	get titleGenerationSignal(): AbortSignal {
		return this.#titleGenerationAbortController.signal;
	}

	/**
	 * The title `/rename` gives the session: `title` as typed, else a fresh
	 * title-model title for the recent conversation that keeps the current
	 * title's card. A result without a card is headed by one the title model
	 * names for it, unless `title.icons` is `boring`; a failed card leaves it plain.
	 *
	 * A request that asks a model reserves a title revision first, which
	 * discards an older rename still generating; one with nothing to generate
	 * leaves it running.
	 *
	 * Resolves `null` when the conversation names no task or title generation
	 * fails, and `undefined` when a session switch or newer rename invalidated
	 * the request, or an interrupt cancelled a generated title (a typed title
	 * still applies, without the card it was waiting for).
	 */
	async renameTitle(title?: string, signal?: AbortSignal): Promise<string | null | undefined> {
		if (title && (this.#cardIcons() === "boring" || splitCardTitle(title))) return title;
		const context = title ? undefined : this.#buildReplanTitleContext();
		if (context !== undefined && (!context || isLowSignalTitleInput(context))) return null;
		const { sessionManager } = this;
		const revision = sessionManager.reserveTitleRevision();
		const sessionId = sessionManager.getSessionId();
		const titleSignal = this.titleGenerationSignal;
		const stale = () =>
			(!title && titleSignal.aborted) ||
			sessionManager.getSessionId() !== sessionId ||
			sessionManager.titleRevision !== revision;
		const named = context === undefined ? title : await this.#retitle(context, signal);
		if (stale()) return undefined;
		if (!named) return null;
		const carded = await this.#cardTitle(named, signal);
		return stale() ? undefined : carded;
	}

	/**
	 * `title` headed by a card the title model names for it, for `/rename` and
	 * automatic titles that came out plain. `title` unchanged when it already has
	 * a card, `title.icons` is `boring`, or the card request fails or names no valid card.
	 */
	async #cardTitle(title: string, signal?: AbortSignal): Promise<string> {
		const icons = this.#cardIcons();
		if (icons === "boring" || splitCardTitle(title)) return title;
		const cardPrompt = prompt.render(titleCardPrompt, { nerdFonts: icons === "nf+emoji" });
		const reply = await this.generateTitle(title, cardPrompt, signal);
		const card = reply ? parseCardReply(reply, icons) : undefined;
		return card ? formatCardTitle(card, title) : title;
	}

	/** A fresh title-model title for `context` that keeps the current title's card; null when generation fails. */
	async #retitle(context: string, signal?: AbortSignal): Promise<string | null> {
		const title = await this.generateTitle(context, undefined, signal);
		return title && keepTitleCard(this.sessionName, title);
	}

	/**
	 * Regenerate the title from recent conversation. A prompt-count check first
	 * asks the judge, and regenerates only a title it finds stale.
	 */
	async #refreshTitle(sessionId: string, trigger: SessionNameTrigger): Promise<void> {
		// A fitting title, one no judge could rate, or a session renamed or switched meanwhile keeps its title.
		if (trigger === "drift" && !((await this.#titleDrifted()) && this.#titleRefreshable(sessionId, trigger))) return;
		const context = this.#buildReplanTitleContext();
		if (!context) return;
		const retitled = await this.#retitle(context);
		if (!retitled) return;
		// A session first named without a card (a subagent, a title-model title) gets one here.
		const title = this.#cardsAutoTitles() ? await this.#cardTitle(retitled) : retitled;
		if (!this.#titleRefreshable(sessionId, trigger) || title === this.sessionName) return;
		const setSessionName = this.sessionManager.setSessionName as SetSessionNameWithTrigger;
		await setSessionName.call(this.sessionManager, title, "auto", trigger);
	}

	/**
	 * Whether the session title no longer fits the latest conversation, per the
	 * `judge` role; undefined when no judge answered. Interruption and disposal
	 * cancel the judgment as they cancel title generation.
	 */
	async #titleDrifted(): Promise<boolean | undefined> {
		const title = this.sessionName;
		if (!title) return undefined;
		const judge = resolveJudge({
			settings: this.settings,
			registry: this.#modelRegistry,
			sessionModel: this.model,
			sessionId: this.sessionId,
			metadataResolver: provider => this.agent.metadataForProvider(provider),
			purpose: "title-drift",
			onUsage: journalJudgmentUsage(this.sessionManager),
			telemetry: this.agent.telemetry,
			cache: sharedJudgmentCache(),
			costGate: this.#costGate,
		});
		const recent = buildTitleDriftTurns(this.agent.state.messages);
		const signal = AbortSignal.any([
			this.#titleGenerationAbortController.signal,
			AbortSignal.timeout(TITLE_DRIFT_JUDGE_TIMEOUT_MS),
		]);
		// The judgment carries user text, so it follows this session's credential redaction policy like its title requests.
		return withCredentialRedaction(cfgSecretsEnabled.get(this.settings), () =>
			classifyTitleDrift(judge, title, recent, signal),
		);
	}

	/** Currently-applied {@link TITLE_SYSTEM.md} override, or undefined when the
	 *  bundled prompt is in effect. Consumed by {@link InteractiveMode} so the
	 *  first-input title path and the replan refresh share one source. */
	get titleSystemPrompt(): string | undefined {
		return this.#titleSystemPrompt;
	}

	/** Replace the title-generation system prompt override. Called by
	 *  {@link InteractiveMode.refreshTitleSystemPrompt} after the session cwd
	 *  changes (e.g. `/move` relocation) so the next replan refresh resolves
	 *  against the destination project's override. */
	setTitleSystemPrompt(prompt: string | undefined): void {
		this.#titleSystemPrompt = prompt;
	}

	/** Install the host hook that receives a typed user prompt dropped before
	 *  dispatch (an Esc abort or usage preflight denial raced turn setup). The
	 *  prompt never reached the agent or the session file, so without this hook
	 *  it would vanish; interactive mode restores it to the editor for editing. */
	setPromptDropped(handler: ((prompt: DroppedPrompt) => void) | undefined): void {
		this.#promptDropped = handler;
	}

	/**
	 * Abort current operation and wait for agent to become idle.
	 *
	 * `reason` (e.g. `USER_INTERRUPT_LABEL`) rides the agent's `AbortController`
	 * and surfaces verbatim on the aborted assistant message's `errorMessage`, so
	 * the transcript can distinguish a deliberate user interrupt from an opaque
	 * abort. Omit it for internal/lifecycle aborts.
	 *
	 * The abort stops a turn waiting to retry: the turn ends with an aborted record
	 * after its failed attempt, and `omp --restore` leaves it. That is right when
	 * whoever aborts takes the aborted result: the user's stop, or an owner whose
	 * own turn goes on. `cutOff` is for a session that is going away instead. The
	 * agent's abort reason tells the turn's tools which it is ({@link turnAbortKind}),
	 * so a sync subagent stops or is cut off with its parent.
	 */
	async abort(options?: {
		goalReason?: "interrupted" | "internal";
		reason?: string;
		/**
		 * The session's process is going away (an exit, a signal, a shutdown): a turn
		 * waiting to retry is cut off, not stopped, and keeps its failed attempt as its
		 * tail, so `omp --restore` goes on with it. The interrupted-turn reason
		 * (`INTERRUPTED_TURN_ERROR`), which a shutdown gives, cuts the turn off too; a
		 * cut-off gives no other reason.
		 */
		cutOff?: boolean;
		/** Force queued user follow-ups into the continuation after a user interrupt. */
		deliverQueuedMessages?: boolean;
		/** Internal `/compact` startup keeps the manual-compaction marker alive while aborting the active turn. */
		preserveCompaction?: boolean;
	}): Promise<void> {
		const userInterrupt = options?.reason === USER_INTERRUPT_LABEL;
		const cutOff = options?.cutOff === true || options?.reason === INTERRUPTED_TURN_ERROR;
		this.#pendingAbortErrorId = userInterrupt ? AIError.create(AIError.Flag.UserInterrupt) : undefined;
		// Counted for every user interrupt, live run or not: a `triggerTurn` aside sent before
		// this point must not start a turn the interrupt has since overtaken.
		if (userInterrupt) this.#userInterruptCount++;
		// Latch only when the interrupt stops something; an idle Esc would otherwise fold
		// every later background completion for the rest of the session.
		if (userInterrupt && (this.isStreaming || this.agent.hasQueuedMessages())) {
			this.#advisors.autoResumeSuppressed = true;
			// The post-turn unwind (`isStreaming` without a live loop) already settled its turn.
			if (this.agent.state.isStreaming || this.agent.hasQueuedMessages()) {
				this.#turnSettledSinceUserInterrupt = false;
			}
		}
		// Pull the agent work an editor-restoring interrupt withdrew (clearQueue({ forInterrupt:
		// true })), and on a user interrupt advisor concerns, out of the steer/follow-up queues
		// before any await so the post-abort stranded-message drain can't auto-resume the run on
		// them. They are recorded in the transcript once the agent settles (below).
		const strandedMessages = this.#extractInterruptedQueuedMessages(userInterrupt);
		// What the preparation of the run this abort ends committed, taken before any await (see below).
		const abortedRun = this.#preparedRun;
		// Session switch/compact paths disconnect first; explicit aborts should
		// leave any queued steer/follow-up visible for the user rather than
		// auto-starting a fresh turn during cleanup.
		this.#abortInProgress = true;
		const forceQueuedDelivery = userInterrupt && options?.deliverQueuedMessages === true;
		if (forceQueuedDelivery) this.#forcedQueuedMessageDeliveryCount++;
		const unwind = Promise.withResolvers<void>();
		this.#abortUnwinds.add(unwind.promise);
		try {
			this.#titleGenerationAbortController.abort();
			if (!this.#isDisposed) this.#titleGenerationAbortController = new AbortController();
			this.#abortAutolearnCapture();
			for (const controller of this.#usagePreflightAbortControllers) controller.abort();
			for (const controller of this.#imageDescriptionAbortControllers) controller.abort(options?.reason);
			this.#recovery.abortRetry({ cutOff });
			this.#promptGeneration++;
			// Cancel any awaited pre-dispatch setup (e.g. Hindsight auto-recall) so the
			// admitted submission unwinds now instead of at the recall timeout (#12668).
			for (const controller of this.#turnSetupAbortControllers) controller.abort(options?.reason);
			this.#scheduledHiddenNextTurnGeneration = undefined;
			// Abort the handoff first so generic compaction cancellation cannot replace
			// the harness reason with an unreasoned "Handoff cancelled".
			this.#handoff.abortHandoff(new Error(options?.reason ?? "Handoff aborted by session"));
			let manualCompactionCleanup: Promise<void> | undefined;
			if (options?.preserveCompaction) {
				// Manual `/compact` installed its own #compactionAbortController before
				// this internal abort and must keep it alive (that marker is what makes
				// isCompacting report true during startup). Any in-flight
				// auto-compaction MUST still be cancelled, though: otherwise a
				// background maintenance pass races the manual run and both
				// appendCompaction/replaceMessages, double-rewriting session history.
				this.#maintenance.abortAutomaticCompaction();
			} else {
				manualCompactionCleanup = this.#maintenance.abortCompaction(options?.reason);
			}
			// Without a reason of the caller's, the reason still says whether this stops the turn or cuts it off,
			// to the turn and to a continuation already running, which aborts first (`AbortSignal.any` keeps it).
			// An eval cell of the turn aborts first too, from the eval abort below: it gets the same reason.
			const turnAbortReason = options?.reason ?? plainTurnAbortReason(cutOff ? "cutOff" : "stop");
			this.abortBash();
			this.abortEval(turnAbortReason);
			const computerControlRevocation = revokeComputerControlForOwner(this.#eval.getKernelOwnerId());
			const postPromptDrain = this.#cancelPostPromptTasks(turnAbortReason);
			this.agent.abort(turnAbortReason);
			await Promise.all([postPromptDrain, computerControlRevocation]);
			await this.agent.waitForIdle();
			// The run has ended. A path that disconnects before it aborts (`/compact`, `/new`, a session switch) sees no
			// `agent_end` of that run, so what the run's preparation committed ends here: a batch of agent messages that
			// starts a later run is prepared for that run. A preparation committed since belongs to a later run and stays.
			if (this.#preparedRun === abortedRun) this.#preparedRun = undefined;
			this.#persistToolResultsEndedWhileDisconnected();
			// agent_end maintenance can enqueue a retry after the first cancellation.
			// Keep the abort barrier up until those handlers settle, then cancel
			// anything they scheduled before making the session revivable. Only
			// agent_end is awaited: a message_end stalled in an extension hook would
			// otherwise hold /new and every abort for the full handler timeout.
			await this.#drainAgentEndMaintenance();
			this.#recovery.abortRetry({ cutOff });
			await this.#cancelPostPromptTasks(turnAbortReason);
			// `/compact` disconnects the agent subscription until its finally block.
			// Do not let abort-and-replace callers start a new prompt before that cleanup
			// finishes, or the replacement turn's events are neither forwarded nor persisted.
			await manualCompactionCleanup;
			await this.#drainAutolearnCapture();
			await this.#goalRuntime.onTaskAborted({ reason: options?.goalReason ?? "interrupted" });
			// The loop has restored any claimed input by now. Promote forced follow-ups
			// before flushing agent_end so observers see the pending continuation.
			if (forceQueuedDelivery) this.#promoteForcedFollowUps();
			// Clear prompt-in-flight state: waitForIdle resolves when the agent loop's finally
			// block runs, but nested prompt setup/finalizers may still be unwinding. Without this,
			// a subsequent prompt() can incorrectly observe the session as busy after an abort.
			this.#resetInFlight();
			this.#resetSessionStopContinuationState();
			this.#clearPendingSessionStopContinuations();
			// Safety net: if the agent loop aborted without producing an assistant
			// message (e.g. failed before the first stream), the in-flight yield was
			// never resolved or rejected by the normal message_end path. Reject it now
			// so any requeue callback still fires and the queue stays consistent.
			if (this.#toolChoiceQueue.hasInFlight) {
				this.#toolChoiceQueue.reject("aborted");
			}
			// Record the queued messages the interrupt took out of the queues as persisted
			// transcript entries without triggering a turn, plus any advisor cards that
			// arrived via AdviseTool routing mid-abort and were parked hidden in
			// #pendingNextTurnMessages while the turn was still tearing down. Other deferred
			// next-turn context (non-advisor) stays queued, in order. A turn another source
			// started during the awaits above (an idle triggerTurn send, an IRC wake) that is
			// already streaming must not get them spliced into its live stream: they ride that
			// turn as follow-ups instead. A prompt still in its setup has sent nothing yet, so
			// recording them now puts them ahead of it, as for any later prompt.
			const parkedAdvisorCards = this.#pendingNextTurnMessages.filter(isAdvisorCard);
			if (parkedAdvisorCards.length > 0) {
				this.#pendingNextTurnMessages = this.#pendingNextTurnMessages.filter(m => !isAdvisorCard(m));
			}
			for (const message of [...strandedMessages, ...parkedAdvisorCards]) {
				if (isAdvisorCard(message)) this.#preserveAdvisorCard(message);
				else if (this.agent.state.isStreaming) {
					// Requeued as ordinary work: a later abort must not take it out again.
					this.#interruptWithdrawnMessages.delete(message);
					this.agent.followUp(message);
				} else this.#recordWithoutTurn([message]);
			}
		} finally {
			if (this.#prewalkRollbacks.size > 0) await Promise.all(this.#prewalkRollbacks);
			this.#abortInProgress = false;
			this.#drainStrandedQueuedMessages();
			if (forceQueuedDelivery) this.#forcedQueuedMessageDeliveryCount--;
			this.#abortUnwinds.delete(unwind.promise);
			unwind.resolve();
		}
	}

	/**
	 * Start a new session, optionally with initial messages and parent tracking.
	 * Clears all messages and starts a new session.
	 * Listeners are preserved and will continue receiving events.
	 * @param options - Optional initial messages and parent session path
	 * @returns true if completed, false if cancelled by hook
	 */
	async newSession(options?: NewSessionOptions): Promise<boolean> {
		const queued = this.#enterSessionTransition(() => this.newSession(options));
		if (queued) return queued;
		using _transition = this.#beginSessionTransition();
		this.#assertVibeSessionTransitionAllowed("start a new session");
		const previousSessionFile = this.sessionFile;

		// Emit session_before_switch event with reason "new" (can be cancelled)
		if (this.#extensionRunner?.hasHandlers("session_before_switch")) {
			const result = (await this.#extensionRunner.emit({
				type: "session_before_switch",
				reason: "new",
			})) as SessionBeforeSwitchResult | undefined;

			if (result?.cancel) {
				return false;
			}
		}

		this.#disconnectFromAgent();
		let advisorRecordersDetached = false;
		await this.abort();
		this.#cancelOwnAsyncJobs(plainTurnAbortReason("stop"));
		this.#closeAllProviderSessions("new session");
		await this.#bash.flushPending();
		const bashTransition = this.#bash.beginSessionTransition({ persistDetached: options?.drop !== true });
		let sessionTransitioned = false;
		try {
			advisorRecordersDetached = true;
			await this.#advisors.drainAndDetachRecorders();
			try {
				this.#releaseQueuedInputReservations();
				this.agent.reset();
				this.tokenRate.reset();
				if (options?.drop && previousSessionFile) {
					try {
						await this.sessionManager.dropSession(previousSessionFile);
					} catch (err) {
						logger.error("Failed to delete session during /delete", { err });
					}
				} else {
					await this.sessionManager.flush();
				}
				await this.sessionManager.newSession({
					...options,
					additionalDirectories: cfgWorkspaceAdditionalDirectories.get(this.settings),
				});
				this.#bash.markSessionTransition(bashTransition);
				// The new session owns the transcript from here, so the previous
				// conversation's advisor spend is retired with it. Clearing at the commit
				// point keeps the status line honest even if a later step below throws.
				this.#advisors.clearCost();
				sessionTransitioned = true;
			} finally {
				// The manager drops the old entries before it writes the new journal, so release
				// what the cache indexed from them even when that write fails.
				this.#maintenance.clearPrefixToolCalls();
				this.#bash.finishSessionTransition(bashTransition, sessionTransitioned);
			}

			this.#clearSessionScopedToolState();
			this.#clearCheckpointRuntimeState();
			this.setTodoPhases([]);
			this.#freshProviderSessionId = undefined;
			this.#clearInheritedProviderPromptCacheKey();
			this.#syncAgentSessionId();
			await this.#prewalk.resetForNewSession(this.#agentKind === "main" && cfgPrewalkEnabled.get(this.settings));
			// Re-apply the configured selector so the new session does not inherit
			// the previous session's auto-classified effort: auto stays auto but
			// restarts at the provisional level; a pinned level re-resolves to itself.
			this.#models.restoreThinkingLevel(this.configuredThinkingLevel());
			// Drop the frozen system-prompt/tool snapshot and synced message bytes
			// (mirrors freshSession()/resetSessionContext()): without this the first
			// post-/new turns keep sending the previous session's StablePrefix, and
			// #syncAppendOnlyContext only re-runs on model or setting changes.
			this.agent.appendOnlyContext?.invalidateForModelChange();
			this.#memory.rekeyForCurrentSessionId();
			await this.#memory.resetContextForNewTranscript();
			this.#pendingNextTurnMessages = [];
			// The abort above may have skipped the loop's final aside poll (issue: stranded
			// asides survive an aborted turn by design so a resumed session can still see
			// them); discard here so they cannot leak into the new session's transcript via
			// the first ordinary prompt's fold. Bump #sessionGeneration in
			// the same breath so an aside-queueing call still awaiting normalization for the
			// outgoing session also drops its record instead of landing in this new one.
			this.#sessionGeneration++;
			this.#discardOutgoingIrcRecords(true);
			// Nothing prepared for the outgoing transcript carries over: a batch of agent messages in the new session
			// gets a preparation of its own.
			this.#preparedRun = undefined;
			this.#scheduledHiddenNextTurnGeneration = undefined;
			this.#queuedMessageDrainBlocked = false;
			this.#usagePreflightReadyForNextModelCall = false;

			this.sessionManager.appendThinkingLevelChange(this.thinkingLevel, this.configuredThinkingLevel());
			this.sessionManager.appendServiceTierChange(this.#models.serviceTierEntry());

			this.#todo.resetCycle();
			this.#planReferenceSent = false;
			this.#planReferencePath = "local://PLAN.md";
			this.#planReferenceApproval = undefined;
			this.#advisors.resetSessionState();
			advisorRecordersDetached = false;
			this.#reconnectToAgent();
			await this.#reconcileModeAfterTransition();
			// Drop the process-lifetime context-file cache so the rebuild re-reads
			// AGENTS.md and friends from disk: the user may have edited them since
			// the previous session started, and refreshBaseSystemPrompt() re-runs
			// discovery but would otherwise hit stale cached bytes (issue #9273).
			// The workspace-roots block must also reflect the new session's
			// directory set, not the previous session's — refresh before the next
			// turn goes out.
			resetCapabilities();
			// A restored transcript's stored prompt stays with that transcript.
			this.#tools.leaveRestoredTranscript();
			await this.refreshBaseSystemPrompt();

			this.#reseedCostGate();
			// Emit session_switch event with reason "new" to hooks
			if (this.#extensionRunner) {
				await this.#extensionRunner.emit({
					type: "session_switch",
					reason: "new",
					previousSessionFile,
				});
			}

			return true;
		} finally {
			if (advisorRecordersDetached) {
				if (sessionTransitioned) this.#advisors.resetSessionState();
				else this.#advisors.reattachRecorderFeeds();
			}
		}
	}

	/**
	 * Set a display name for the current session.
	 */
	setSessionName(name: string, source: "auto" | "user" = "auto", trigger?: SessionNameTrigger): Promise<boolean> {
		const setSessionName = this.sessionManager.setSessionName as SetSessionNameWithTrigger;
		return setSessionName.call(this.sessionManager, name, source, trigger);
	}

	/** Write pending bash output and every session entry to the session file, as {@link fork} does before copying it. */
	async flushToDisk(): Promise<void> {
		await this.#bash.flushPending();
		await this.sessionManager.flush();
	}

	/**
	 * Fork the current session, creating a new session file with the exact same state.
	 * Copies all entries and artifacts to the new session.
	 * Unlike newSession(), this preserves all messages in the agent state.
	 *
	 * With `entryId`, the new file instead holds only the root-to-entry path through that
	 * transcript message, inclusive, plus the artifacts, and the transition runs like
	 * {@link branch} (`session_before_branch`/`session_branch` hooks with reason `"fork"`,
	 * agent messages rebuilt from the cut). A cut inside an assistant tool-call batch is
	 * extended through the batch's recorded tool results (see {@link #resolveForkLeaf}), and
	 * the hook's `entryId` is the last entry the copy keeps under its own id (a label it
	 * re-creates is not, {@link newestCopiedEntryId}). An entry fork always requires an idle
	 * session; `options.requireIdle` applies the same rule to the whole-session fork.
	 * Either refusal throws {@link SessionBusyError} before any session state is discarded.
	 * @returns true if completed, false if cancelled by hook or not persisting
	 */
	async fork(entryId?: string, options?: { requireIdle?: boolean }): Promise<boolean> {
		const queued = this.#enterSessionTransition(() => this.fork(entryId, options));
		if (queued) return queued;
		using _transition = this.#beginSessionTransition();
		this.#assertVibeSessionTransitionAllowed("fork the session");
		const requireIdleFor = entryId !== undefined || options?.requireIdle ? "fork the session" : undefined;
		if (entryId !== undefined) {
			if (this.sessionManager.getEntry(entryId)?.type !== "message") {
				throw new Error(`Invalid entry ID for forking: ${entryId}`);
			}
			const leafId = this.#resolveForkLeaf(entryId);
			// Await inside the `using` scope so the transition stays open until it settles.
			// Kept tool results may cite `artifact://N`, so the fork carries the artifacts too.
			return await this.#branchIntoNewSession(
				"fork",
				newestCopiedEntryId(this.sessionManager.getBranch(leafId)) ?? leafId,
				leafId,
				{
					copyArtifacts: true,
					requireIdleFor,
				},
			);
		}
		if (requireIdleFor) this.#assertIdleForSnapshot(requireIdleFor);
		const previousSessionFile = this.sessionFile;
		const previousSessionId = this.sessionManager.getSessionId();

		// Emit session_before_switch event with reason "fork" (can be cancelled)
		if (this.#extensionRunner?.hasHandlers("session_before_switch")) {
			const result = (await this.#extensionRunner.emit({
				type: "session_before_switch",
				reason: "fork",
			})) as SessionBeforeSwitchResult | undefined;

			if (result?.cancel) {
				return false;
			}
		}

		await this.flushToDisk();
		// Work admitted during the hook or flush awaits would be copied mid-flight.
		if (requireIdleFor) this.#assertIdleForSnapshot(requireIdleFor);
		let advisorRecordersDetached = false;
		try {
			advisorRecordersDetached = true;
			// Fork keeps the conversation, but still needs a quiet artifact boundary:
			// stop and settle in-flight advisors before muting their feeds.
			await this.#advisors.drainAndDetachRecorders();
			const bashTransition = this.#bash.beginSessionTransition();

			// Fork the session (creates new session file with same entries)
			let forkResult: { oldSessionFile: string; newSessionFile: string } | undefined;
			try {
				// No file means fork() is a no-op. Otherwise invalidate admitted
				// prompt setup before the asynchronous identity rewrite begins.
				if (previousSessionFile) this.#promptGeneration++;
				forkResult = await this.sessionManager.fork();
			} catch (error) {
				this.#bash.finishSessionTransition(bashTransition, false);
				throw error;
			}
			if (!forkResult) {
				this.#bash.finishSessionTransition(bashTransition, false);
				return false;
			}
			this.#bash.markSessionTransition(bashTransition);
			this.#bash.finishSessionTransition(bashTransition, true);
			// The fork clones the transcript and keeps this recovery state running
			// under a fresh id, so the work already produced is still this session's.
			this.#recovery.reanchorServedAttribution(previousSessionId);
			// The conversation goes on in the copy, which holds every record of the session.
			this.#followSessionCopy(previousSessionId);

			await copySessionArtifacts(
				forkResult.oldSessionFile,
				forkResult.newSessionFile,
				this.sessionManager.getStorage(),
			);

			// Update agent session ID
			this.#freshProviderSessionId = undefined;
			this.#adoptInheritedProviderPromptCacheKey();
			this.#syncAgentSessionId();
			this.#memory.rekeyForCurrentSessionId();
			this.#advisors.reattachRecorderFeeds();
			advisorRecordersDetached = false;
			await this.#memory.resetContextForNewTranscript();

			// Emit session_switch event with reason "fork" to hooks
			if (this.#extensionRunner) {
				await this.#extensionRunner.emit({
					type: "session_switch",
					reason: "fork",
					previousSessionFile,
				});
			}

			return true;
		} finally {
			if (advisorRecordersDetached) this.#advisors.reattachRecorderFeeds();
		}
	}

	/**
	 * The last entry an entry fork keeps: `entryId`, extended through the recorded tool
	 * results that answer the assistant tool-call batch it sits in, so a fork never ends on
	 * tool calls whose results exist in the source session. Non-message entries between
	 * results (labels, custom entries) are kept only when a later result follows them.
	 * When the kept message is the newest of its branch, the cut goes on through the records
	 * written after it ({@link FORK_TRAILING_RECORD_TYPES}: warm refreshes, hold records),
	 * each the only child of the one before up to the branch's end, so the copy reads what
	 * the source holds after that message.
	 */
	#resolveForkLeaf(entryId: string): string {
		const answered = new Set<string>();
		let batch: AssistantMessage | undefined;
		const path = this.sessionManager.getBranch(entryId);
		for (let index = path.length - 1; index >= 0; index--) {
			const entry = path[index];
			if (entry.type !== "message") continue;
			if (entry.message.role === "toolResult") {
				answered.add(entry.message.toolCallId);
				continue;
			}
			if (entry.message.role === "assistant") batch = entry.message;
			break;
		}
		const pending = new Set<string>();
		for (const block of batch?.content ?? []) {
			if (block.type === "toolCall" && !answered.has(block.id)) pending.add(block.id);
		}

		let leafId = entryId;
		let cursor = entryId;
		while (pending.size > 0) {
			const children = this.sessionManager.getChildren(cursor);
			const result = children.findLast(
				child =>
					child.type === "message" && child.message.role === "toolResult" && pending.has(child.message.toolCallId),
			);
			if (result?.type === "message" && result.message.role === "toolResult") {
				pending.delete(result.message.toolCallId);
				leafId = cursor = result.id;
				continue;
			}
			// Step over a lone bookkeeping entry; any message or fork in the tree ends the batch.
			if (children.length !== 1 || children[0].type === "message") break;
			cursor = children[0].id;
		}
		// The newest message of its branch: keep the records after it, which a process that reads the copy takes in.
		let tail = leafId;
		for (;;) {
			const children = this.sessionManager.getChildren(tail);
			if (children.length === 0) return tail;
			if (children.length !== 1 || !FORK_TRAILING_RECORD_TYPES[children[0].type]) return leafId;
			tail = children[0].id;
		}
	}

	/** Move the active session and artifacts after enforcing mode transition invariants. */
	async moveSession(newCwd: string, targetSessionDir?: string): Promise<void> {
		this.#assertVibeSessionTransitionAllowed("move the session");
		await this.sessionManager.moveTo(newCwd, targetSessionDir);
	}

	// =========================================================================
	// Model Management
	// =========================================================================

	/**
	 * Set model directly.
	 * Validates that a credential source is configured (synchronously, without
	 * refreshing OAuth or running command-backed key programs). Active switches
	 * always take effect; if the current transcript is too large for the target
	 * model, the next prompt's compaction/error path owns that recovery instead
	 * of leaving the session pinned to the old model.
	 * @throws Error if no API key available for the model
	 */
	async setModel(
		model: Model,
		role: string = "default",
		options?: {
			selector?: string;
			thinkingLevel?: ThinkingLevel;
			persist?: boolean;
		},
	): Promise<{ switched: boolean }> {
		return this.#models.setModel(model, role, options);
	}

	/** Selects a model for this session without updating persisted model settings. */
	setModelTemporary(
		model: Model,
		thinkingLevel?: ConfiguredThinkingLevel,
		options?: { ephemeral?: boolean },
	): Promise<void> {
		return this.#models.setModelTemporary(model, thinkingLevel, options);
	}

	/** Cycles the scoped model set, or all available models when no scope exists. */
	cycleModel(direction: "forward" | "backward" = "forward"): Promise<ModelCycleResult | undefined> {
		return this.#models.cycleModel(direction);
	}

	/** Resolves configured role models and the currently active role index. */
	getRoleModelCycle(roleOrder: readonly string[]): RoleModelCycle | undefined {
		return this.#models.getRoleModelCycle(roleOrder);
	}

	/** Applies a resolved role model without changing global settings. */
	applyRoleModel(entry: ResolvedRoleModel): Promise<void> {
		return this.#models.applyRoleModel(entry);
	}

	/** Cycles the configured role models in the supplied order. */
	cycleRoleModels(
		roleOrder: readonly string[],
		direction: "forward" | "backward" = "forward",
	): Promise<RoleModelCycleResult | undefined> {
		return this.#models.cycleRoleModels(roleOrder, direction);
	}

	/** Lists available models after applying the configured enabled-model filter. */
	getAvailableModels(): Model[] {
		return this.#models.getAvailableModels();
	}

	/** Selects the session thinking level and optionally persists it as the default. */
	setThinkingLevel(level: ConfiguredThinkingLevel | undefined, persist: boolean = false): void {
		this.#prewalk.releaseHandoff();
		this.#models.setThinkingLevel(level, persist);
	}

	/** Advances through the thinking selectors supported by the active model. */
	cycleThinkingLevel(): ConfiguredThinkingLevel | undefined {
		this.#prewalk.releaseHandoff();
		return this.#models.cycleThinkingLevel();
	}

	/** Lists all selectable effort selectors for the active model. */
	getAvailableEffortSelectors(): ConfiguredThinkingLevel[] {
		return this.#models.getAvailableEffortSelectors();
	}

	/** Reports whether `/fast` is enabled for the active model family. */
	isFastModeEnabled(): boolean {
		return this.#models.isFastModeEnabled();
	}

	/** Reports whether priority service is realized by the active model. */
	isFastModeActive(): boolean {
		return this.#models.isFastModeActive();
	}

	/** Reports whether a fresh session on `model` realizes a fast tier from configured `tier.*` settings. */
	isFastModeConfiguredFor(model: Model): boolean {
		return this.#models.isFastModeConfiguredFor(model);
	}

	/** Effective wire service tier for a request to `model` under the live per-family tiers. */
	effectiveServiceTier(model: Model): ServiceTier | undefined {
		return this.#models.effectiveServiceTier(model);
	}

	/** Record the Claude account lane that served this session's latest Anthropic request. */
	noteAnthropicSlowModeLane(lane: string): void {
		this.#anthropicSlowModeLane = lane;
	}

	/**
	 * Slow-mode lane of the Claude account this session last used, or
	 * undefined before its first Anthropic subscription request.
	 */
	getAnthropicSlowModeLane(): AnthropicSlowModeLane | undefined {
		const lane = this.#anthropicSlowModeLane;
		return lane === undefined ? undefined : anthropicSlowModeLanes.lane(lane);
	}

	/**
	 * Status-line label for the Claude account's usage-limit stage, e.g.
	 * `limit reached · wrapping up · resets 14:30` or (with `/slow on`)
	 * `low priority until 14:30 · 62% left`; undefined outside both stages or
	 * off an Anthropic model.
	 */
	getAnthropicSlowModeLabel(): string | undefined {
		return formatUsageLimitLabel(this.getUsageLimitState());
	}

	/**
	 * Usage-limit stage of the active model's account (wrap-up allowance or
	 * low-priority lane); undefined outside both stages. Claude subscriptions
	 * are the only producer today.
	 */
	getUsageLimitState(): UsageLimitState | undefined {
		if (this.model?.provider !== "anthropic") return undefined;
		return this.getAnthropicSlowModeLane()?.status(
			undefined,
			cfgProvidersAnthropicSlowMode.get(this.settings) === "auto",
		);
	}

	/**
	 * Mid-run, once per wrap-up window: tell the model to checkpoint when its
	 * Claude account runs on the wrap-up allowance and nothing (low priority,
	 * extra usage) will carry the work past it.
	 */
	#steerAnthropicWrapUp(): void {
		const lane = this.#anthropicSlowModeLane;
		if (lane === undefined || this.model?.provider !== "anthropic") return;
		const window = anthropicSlowModeLanes
			.lane(lane)
			.wrapUpHintKey(cfgProvidersAnthropicSlowMode.get(this.settings) === "auto");
		if (window === undefined) return;
		const key = `${lane}#${window}`;
		if (this.#anthropicWrapUpHinted === key) return;
		this.#anthropicWrapUpHinted = key;
		this.agent.steer({
			role: "custom",
			customType: "anthropic-usage-wrap-up",
			content: anthropicUsageWrapUpPrompt,
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		});
	}

	/** Sets or clears one model family's live service tier. */
	setServiceTierFamily(family: ServiceTierFamily, tier: ServiceTier | undefined): void {
		this.#models.setServiceTierFamily(family, tier);
	}

	/** Enables or disables priority service for the active model family. */
	setFastMode(enabled: boolean): boolean {
		return this.#models.setFastMode(enabled);
	}

	/** Toggles priority service for the active model family. */
	toggleFastMode(): boolean {
		return this.#models.toggleFastMode();
	}

	/** Reports whether `/fast ultra` (the OpenAI `ultrafast` tier) is selected for the active model. */
	isUltrafastModeEnabled(): boolean {
		return this.#models.isUltrafastModeEnabled();
	}

	/** Enables or disables the OpenAI `ultrafast` tier; `false` when the active model does not offer it. */
	setUltrafastMode(enabled: boolean): boolean {
		return this.#models.setUltrafastMode(enabled);
	}

	/**
	 * What `/slow` controls for the active model: the `flex` service tier on the
	 * OpenAI/Google families, or subscription slow mode on direct Anthropic.
	 */
	#slowModeTarget(): { kind: "flex"; family: ServiceTierFamily } | { kind: "anthropic" } | undefined {
		const model = this.model;
		if (!model) return undefined;
		if (model.provider === "anthropic") return { kind: "anthropic" };
		const family = serviceTierFamily(model);
		return family && isServiceTierForFamily(family, "flex") ? { kind: "flex", family } : undefined;
	}

	/** Whether `/slow` applies to the active model (flex tier or Claude low priority). */
	isSlowModeSupported(): boolean {
		return this.#slowModeTarget() !== undefined;
	}

	/**
	 * Where `/slow` for the active model is stored: `global` for the persisted
	 * config every session shares (`providers.anthropic.slowMode`), `session`
	 * for this session's flex service tier; undefined without a slow mode.
	 */
	getSlowModeScope(): "session" | "global" | undefined {
		const target = this.#slowModeTarget();
		if (!target) return undefined;
		return target.kind === "anthropic" ? "global" : "session";
	}

	/**
	 * Reports whether `/slow` is on for the active model. `false` when the
	 * active model has no slow mode, even while another provider's persisted
	 * setting (`providers.anthropic.slowMode`) stays on.
	 */
	isSlowModeEnabled(): boolean {
		const target = this.#slowModeTarget();
		if (!target) return false;
		if (target.kind === "anthropic") return cfgProvidersAnthropicSlowMode.get(this.settings) === "auto";
		return this.serviceTierByFamily[target.family] === "flex";
	}

	/**
	 * `/slow on|off` for the active model. OpenAI/Google: sets or clears this
	 * session's `flex` tier. Anthropic: sets `providers.anthropic.slowMode` to
	 * `auto`/`off`; on also enters an already-offered (or user-stopped) slow
	 * window right away, off stops the active one. Returns false when the model
	 * has no slow mode.
	 */
	setSlowMode(enabled: boolean): boolean {
		const target = this.#slowModeTarget();
		if (!target) return false;
		if (target.kind === "flex") {
			if (enabled) this.setServiceTierFamily(target.family, "flex");
			else if (this.serviceTierByFamily[target.family] === "flex") {
				this.setServiceTierFamily(target.family, undefined);
			}
			return true;
		}
		cfgProvidersAnthropicSlowMode.set(this.settings, enabled ? "auto" : "off");
		const lane = this.getAnthropicSlowModeLane();
		if (enabled) lane?.accept();
		else lane?.stop("user");
		return true;
	}

	/** Flips the `skillful` setting for this session only. See {@link setSkillful}. */
	async toggleSkillful(): Promise<boolean> {
		return this.setSkillful(!cfgSkillful.get(this.settings));
	}

	/**
	 * Sets the `skillful` setting for this session only (never persisted).
	 * Returns the new value.
	 *
	 * With an empty transcript the rebuilt system prompt simply carries or
	 * drops the `<skills>` listing. Mid-session the provider-visible prompt
	 * stays byte-stable: disabling is a no-op until the next session, and
	 * enabling appends a single hidden notice carrying the listing so the
	 * model learns the skills without a prompt-prefix rewrite.
	 */
	async setSkillful(enabled: boolean): Promise<boolean> {
		if (enabled === cfgSkillful.get(this.settings)) return enabled;
		cfgSkillful.override(this.settings, enabled);
		await this.#applySkillful(enabled);
		return enabled;
	}

	/**
	 * Applies a `skillful` change to the live session per {@link setSkillful};
	 * idempotent per value so the setter and the setting watch never double-apply.
	 */
	async #applySkillful(enabled: boolean): Promise<void> {
		if (enabled === this.#skillfulApplied) return;
		this.#skillfulApplied = enabled;
		if (this.agent.state.messages.length === 0) {
			await this.refreshBaseSystemPrompt();
		} else if (enabled) {
			// Enabled covers top-level and xd://-mounted tools: every path through
			// which the model can still reach a reader.
			const hasSkillReader = this.getEnabledToolNames().some(name => toolReadsSkillUris(this.getToolByName(name)));
			const renderedSkills = this.#skillDescriptions.render(
				hasSkillReader ? this.skills.filter(skill => skill.hide !== true) : [],
			);
			// Hidden-only sessions have no catalog rows, but the notice template
			// still carries the `skill://<name>` syntax the model needs: hidden
			// skills stay reachable by URI even though they are never listed.
			const hasReadableSkills = hasSkillReader && this.skills.length > 0;
			const alreadyAnnounced = this.agent.state.messages.some(
				message => message.role === "custom" && message.customType === "skillful-notice",
			);
			if (hasReadableSkills && !alreadyAnnounced) {
				await this.sendCustomMessage(
					{
						customType: "skillful-notice",
						content: prompt.render(skillfulNoticePrompt, { skills: renderedSkills }),
						display: false,
					},
					{ deliverAs: "nextTurn" },
				);
			}
		}
	}

	/** Lists thinking levels supported by the active model. */
	getAvailableThinkingLevels(): ReadonlyArray<Effort> {
		return this.#models.getAvailableThinkingLevels();
	}

	// =========================================================================
	// Message Queue Mode Management
	// =========================================================================

	/**
	 * Set steering mode. Persists to global config by default; pass
	 * `persist: false` for a session-only change (RPC) that leaves Settings —
	 * and therefore later sessions and subagents — untouched.
	 */
	setSteeringMode(mode: "all" | "one-at-a-time", persist = true): void {
		this.agent.setSteeringMode(mode);
		if (persist) {
			cfgSteeringMode.set(this.settings, mode);
		}
	}

	/**
	 * Set follow-up mode. Persists to global config by default; pass
	 * `persist: false` for a session-only change (RPC) that leaves Settings —
	 * and therefore later sessions and subagents — untouched.
	 */
	setFollowUpMode(mode: "all" | "one-at-a-time", persist = true): void {
		this.agent.setFollowUpMode(mode);
		if (persist) {
			cfgFollowUpMode.set(this.settings, mode);
		}
	}

	/**
	 * Set interrupt mode. Persists to global config by default; pass
	 * `persist: false` for a session-only change (RPC) that leaves Settings —
	 * and therefore later sessions and subagents — untouched.
	 */
	setInterruptMode(mode: "immediate" | "wait", persist = true): void {
		this.agent.setInterruptMode(mode);
		if (persist) {
			cfgInterruptMode.set(this.settings, mode);
		}
	}

	/**
	 * Cancel in-progress branch summarization.
	 */
	abortBranchSummary(): void {
		this.#branchSummaryAbortController?.abort();
	}

	/**
	 * Cancel in-progress handoff generation.
	 */
	abortHandoff(): void {
		this.#handoff.abortHandoff();
	}

	/**
	 * Check if handoff generation is in progress.
	 */
	get isGeneratingHandoff(): boolean {
		return this.#handoff.isGeneratingHandoff;
	}

	/**
	 * Generate a handoff document with a oneshot LLM call and commit it as a
	 * compaction entry on the current session (the document becomes the summary;
	 * recent history is kept).
	 *
	 * @param customInstructions Optional focus for the handoff document
	 * @param options Handoff execution options
	 * @returns The handoff document text, or undefined if cancelled/failed
	 */
	handoff(customInstructions?: string, options?: SessionHandoffOptions): Promise<HandoffResult | undefined> {
		return this.#inLogContext(() => this.#maintenance.handoff(customInstructions, options));
	}

	#isTerminalYieldToolResult(event: { toolName: string; isError?: boolean; result?: { details?: unknown } }): boolean {
		if (event.toolName !== "yield" || event.isError) return false;
		const details = event.result?.details;
		if (!details || typeof details !== "object") return true;
		const record = details as Record<string, unknown>;
		return !(
			record.status === "success" &&
			Array.isArray(record.type) &&
			record.type.length > 0 &&
			record.type.every(item => typeof item === "string")
		);
	}

	#markTerminalYieldToolCall(toolCallId: string): void {
		this.#lastSuccessfulYieldToolCallId = toolCallId;
		this.#yieldTerminationPending = true;
	}

	#assistantMessageHasSuccessfulYieldToolCall(assistantMessage: AssistantMessage, toolCallId: string): boolean {
		const lastToolCall = assistantMessage.content
			.slice()
			.reverse()
			.find((content): content is ToolCall => content.type === "toolCall");
		return lastToolCall?.name === "yield" && lastToolCall.id === toolCallId;
	}

	#assistantEndedWithSuccessfulYield(assistantMessage: AssistantMessage): boolean {
		const toolCallId = this.#lastSuccessfulYieldToolCallId;
		return toolCallId ? this.#assistantMessageHasSuccessfulYieldToolCall(assistantMessage, toolCallId) : false;
	}

	#findSuccessfulYieldAssistantMessage(messages: readonly AgentMessage[]): AssistantMessage | undefined {
		const toolCallId = this.#lastSuccessfulYieldToolCallId;
		if (!toolCallId) return undefined;
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i];
			if (message.role !== "assistant") continue;
			if (this.#assistantMessageHasSuccessfulYieldToolCall(message, toolCallId)) return message;
		}
		return undefined;
	}

	#enforceRewindBeforeYield(): boolean {
		if (!this.#checkpointState || this.#pendingRewindReport) {
			return false;
		}
		const reminder = [
			"<system-warning>",
			"You are in an active checkpoint. You MUST call rewind with your investigation findings before yielding. Do NOT yield without completing the checkpoint.",
			"</system-warning>",
		].join("\n");
		this.agent.appendMessage({
			role: "developer",
			content: [{ type: "text", text: reminder }],
			attribution: "agent",
			timestamp: Date.now(),
		});
		this.#scheduleAgentContinue({
			source: "checkpoint-rewind-reminder",
			generation: this.#promptGeneration,
		});
		return true;
	}

	#extractRewindReport(messages: AgentMessage[]): string | undefined {
		const checkpointState = this.#checkpointState;
		if (!checkpointState) return undefined;
		if (this.#pendingRewindReport) return this.#pendingRewindReport;
		for (let i = messages.length - 1; i >= checkpointState.checkpointMessageCount; i--) {
			const message = messages[i];
			if (message?.role !== "toolResult" || message.isError) continue;
			const semanticResult = semanticToolResult(message.toolName, message);
			if (semanticResult?.toolName !== "rewind") continue;
			const details = semanticResult.details;
			const detailReport =
				details && typeof details === "object" && "report" in details && typeof details.report === "string"
					? details.report.trim()
					: "";
			const textReport = message.content.find(part => part.type === "text")?.text.trim() ?? "";
			const report = detailReport || textReport;
			return report.length > 0 ? report : undefined;
		}
		return undefined;
	}

	async #applyRewind(report: string, activeMessages?: AgentMessage[], turn?: AgentTurnEndContext): Promise<void> {
		const checkpointState = this.#checkpointState;
		if (!checkpointState) {
			return;
		}
		// The rewound turn's reply is the exploration branch's newest, so these record its prompt and tools.
		const explorationPromptDigest = this.#tools.recordedPromptDigest();
		const explorationToolsDigest = this.#tools.recordedToolsDigest();
		this.#bash.withBranchTransition(() => {
			try {
				this.sessionManager.branchWithSummary(checkpointState.checkpointEntryId, report, {
					startedAt: checkpointState.startedAt,
				});
			} catch (error) {
				logger.warn("Rewind branch checkpoint missing, falling back to root", {
					error: error instanceof Error ? error.message : String(error),
				});
				this.sessionManager.branchWithSummary(null, report, { startedAt: checkpointState.startedAt });
			}
		});

		const rewoundAt = new Date().toISOString();
		const details = { report, startedAt: checkpointState.startedAt, rewoundAt };
		this.sessionManager.appendCustomMessageEntry(
			REWIND_REPORT_MESSAGE_TYPE,
			prompt.render(rewindReportTemplate, { report }),
			false,
			details,
			"agent",
		);
		// Rewind cuts the exploration branch, but sibling calls in this tool batch
		// have already run. Reparent their calls and results together so the next
		// provider turn (and a resumed session) can see their completed work.
		if (turn?.message.role === "assistant") {
			const siblingResults = turn.toolResults.filter(
				result => semanticToolResult(result.toolName, result)?.toolName !== "rewind",
			);
			if (siblingResults.length > 0) {
				const siblingIds = new Set(siblingResults.map(result => result.toolCallId));
				const calls = turn.message.content.filter(
					(block): block is ToolCall => block.type === "toolCall" && siblingIds.has(block.id),
				);
				if (calls.length > 0) {
					const callIds = new Set(calls.map(call => call.id));
					// The rewind branch ends at the checkpoint, whose records may predate this reply's.
					this.#tools.recordPromptDigest(explorationPromptDigest);
					this.#tools.recordToolsDigest(explorationToolsDigest);
					this.sessionManager.appendMessage(
						sanitizeAssistantForReparentedHistory({ ...turn.message, content: calls }),
					);
					for (const result of siblingResults) {
						if (callIds.has(result.toolCallId)) this.sessionManager.appendMessage(result);
					}
				}
			}
		}
		this.#lastCompletedRewind = { report, startedAt: checkpointState.startedAt, rewoundAt };

		if (activeMessages) {
			for (const message of activeMessages) {
				if (message.role === "toolResult" && semanticToolResult(message.toolName, message)?.toolName === "rewind") {
					this.#rewoundToolResultIds.add(message.toolCallId);
				}
			}
		}
		const sessionContext = this.buildDisplaySessionContext();
		if (activeMessages) {
			activeMessages.splice(0, activeMessages.length, ...sessionContext.messages);
		}
		this.replaceMessagesFromSessionContext(activeMessages ?? sessionContext.messages);
		this.#advisors.resetSessionState({ preserveCost: true });
		this.#todo.syncFromBranch();
		this.#modelMentions.syncFromBranch();
		this.#syncPlanReferenceToBranch();
		// A held settings change keeps declaring what the request the rewind branch continues from declared.
		this.#tools.followBranchDeclarations();
		this.#closeCodexProviderSessionsForHistoryRewrite();
		this.#checkpointState = undefined;
		this.#pendingRewindReport = undefined;
	}
	/** Plan-mode decision affordances: `ask`, or plan approval via `write xd://propose`. */
	#isPlanDecisionTool(toolCall: { name: string; arguments?: Record<string, unknown> }): boolean {
		return toolCall.name === "ask" || isProposeToolCall(toolCall);
	}

	async #enforcePlanModeDecisionAtSettle(): Promise<boolean> {
		if (!this.#planModeState?.enabled) {
			return false;
		}
		const assistantMessage = this.#findLastAssistantMessage();
		if (!assistantMessage) {
			return false;
		}
		if (assistantMessage.stopReason === "error" || assistantMessage.stopReason === "aborted") {
			return false;
		}

		const calledDecisionTool = assistantMessage.content.some(
			content => content.type === "toolCall" && this.#isPlanDecisionTool(content),
		);
		if (calledDecisionTool) {
			this.#planModeReminderCount = 0;
			this.#planModeReminderAwaitingProgress = false;
			return false;
		}

		const hasToolCall = assistantMessage.content.some(content => content.type === "toolCall");
		if (hasToolCall) {
			return false;
		}
		if (this.#planModeReminderAwaitingProgress) {
			return false;
		}
		if (this.#planModeReminderCount >= PLAN_MODE_REMINDER_MAX) {
			logger.debug("Plan mode convergence: reminder cap reached; yielding to user");
			return false;
		}
		const hasRequiredTools = this.#tools.registry.has("ask") && this.#tools.registry.has("write");
		if (!hasRequiredTools) {
			logger.warn("Plan mode enforcement skipped because ask/write tools are unavailable", {
				activeToolNames: this.agent.state.tools.map(tool => tool.name),
			});
			return false;
		}

		this.#planModeReminderCount++;
		this.#planModeReminderAwaitingProgress = true;
		this.#toolChoiceQueue.pushOnce("required", { label: "plan-mode-decision" });
		const reminder = prompt.render(planModeToolDecisionReminderPrompt, {
			askToolName: "ask",
		});
		const reminderMessage: Message = {
			role: "developer",
			content: [{ type: "text", text: reminder }],
			attribution: "agent",
			timestamp: Date.now(),
		};

		this.agent.appendMessage(reminderMessage);
		this.sessionManager.appendMessage(reminderMessage);
		this.#scheduleAgentContinue({
			source: "plan-mode-reminder",
			generation: this.#promptGeneration,
			// If the continuation never runs (new prompt, dispose, compaction,
			// handoff), the forced choice must not leak onto an unrelated turn.
			onSkip: () => this.#toolChoiceQueue.removeByLabel("plan-mode-decision"),
		});
		return true;
	}

	/**
	 * Refits `model` to this session's window settings, adopting its refreshed catalog row when that row is the same
	 * route (a catalog lookup by provider/id carries no `@upstream` pin, so a routed model keeps its own row refitted).
	 */
	#refitModelMetadata(model: Model): Model {
		const found = this.#modelRegistry.find(model.provider, model.id);
		const source = found && formatModelStringWithRouting(found) === formatModelStringWithRouting(model) ? found : model;
		return this.#modelRegistry.fitContextWindow(source, this.settings);
	}

	/**
	 * Rebuild the model catalog after an `extendedContext` toggle or a `compaction.modelThresholds` edit and refit the
	 * serving route's metadata and the requested model's metadata separately, never changing either field's route or
	 * writing the serving route into the requested model.
	 */
	async #reapplyContextWindowPolicy(): Promise<void> {
		// Refit the bound rows right away (fitContextWindow applies this session's settings to known tiers), so a
		// prompt started before the catalog rebuild settles already runs with the new window.
		const previousModel = this.model;
		if (previousModel) this.agent.refitModel(this.#modelRegistry.fitContextWindow(previousModel, this.settings));
		if (this.#requestedModel) {
			this.#requestedModel = this.#modelRegistry.fitContextWindow(this.#requestedModel, this.settings);
		}
		try {
			await this.#modelRegistry.reapplyModelPolicies();
			if (this.#isDisposed) return;
			if (this.#requestedModel) {
				const updatedRequested = this.#refitModelMetadata(this.#requestedModel);
				if (updatedRequested.contextWindow !== this.#requestedModel.contextWindow) {
					this.#requestedModel = updatedRequested;
				}
			}
			const currentModel = this.model;
			if (!currentModel) return;
			const updated = this.#refitModelMetadata(currentModel);
			// Compare against the window bound before the refit so dependent state
			// still reconciles once even though the refit already moved the row.
			const baseline =
				previousModel && formatModelStringWithRouting(previousModel) === formatModelStringWithRouting(currentModel)
					? previousModel
					: currentModel;
			if (updated.contextWindow !== baseline.contextWindow && this.agent.refitModel(updated)) {
				await this.#reconcileModelDependentState(updated);
			}
		} catch (error) {
			logger.warn("context-window policy reapply failed", { error: String(error) });
		}
	}

	/**
	 * Makes the session's own state follow the agent's switch from `currentModel` to `model` (routes compare as
	 * strings) and rebuilds the view that depends on the model before the next request. Returns whether the route
	 * changed (`model_changed` went out).
	 */
	async #followModelSwitch(currentModel: Model | undefined, model: Model): Promise<boolean> {
		const isChanging = this.#publishModelSwitch(currentModel, model);
		await this.#reconcileModelDependentState(model);
		return isChanging;
	}

	/**
	 * The synchronous part of {@link #followModelSwitch}: publishes the route switch (provider state, `model_changed`,
	 * the context a model on another compaction boundary reads) before any subscriber awaits. `isCurrent` false (a
	 * later selection superseded the one that made the switch) leaves the context to that selection.
	 */
	#publishModelSwitch(currentModel: Model | undefined, model: Model, isCurrent?: () => boolean): boolean {
		const isChanging =
			!currentModel || formatModelStringWithRouting(currentModel) !== formatModelStringWithRouting(model);
		if (currentModel) {
			this.#closeProviderSessionsForModelSwitch(currentModel, model);
			// A state the switch closed drops the fallback it kept, as the session's record does now.
			this.#providerFallbacks.sync();
			if (isChanging) {
				this.#clearInheritedProviderPromptCacheKey();
			}
		}

		// Model mutations driven through ModelControls (explicit /model, prewalk
		// hand-offs, retry-fallback, model cycling) funnel through this method,
		// so this is the single point that notifies subscribers (ACP config
		// sync, RPC, TUI status line) of a route switch — callers that bypass
		// ModelControls never need to remember to notify separately. A requested
		// model the serving route does not follow is announced where it is
		// written (`#setModelWithProviderSessionReset`). `switchSession`'s
		// rollback restores via `agent.setModel` directly and emits its own
		// corrective event.
		//
		// Fan-out uses the synchronous `#emit`, matching `thinking_level_changed`:
		// `model_changed` has no extension-facing hook (`#emitExtensionEvent`
		// never maps it), so routing it through `#emitSessionEvent` would only
		// add an extension-delivery await inside every model switch — including
		// retry-fallback on the error path.
		if (isChanging) {
			this.#emit({ type: "model_changed" });
		}

		// A model that cannot replay the latest provider-native compaction reads
		// the history behind it instead (see `BuildSessionContextOptions.model`):
		// rebuild the context whenever the two models stand on different boundaries.
		if (
			isCurrent?.() !== false &&
			isChanging &&
			this.#providerBoundary.readsOtherCompaction(currentModel, model)
		) {
			this.agent.replaceMessages(this.buildDisplaySessionContext(model).messages);
		}

		return isChanging;
	}

	async #reconcileModelDependentState(
		model: Model,
		isCurrent?: () => boolean,
		preserveHeldSettings = false,
	): Promise<void> {
		// Re-evaluate append-only context mode — provider or setting may have changed
		this.#syncAppendOnlyContext(model);

		try {
			await this.#maintenance.renderArchiveForModel(undefined, isCurrent);
		} catch (error) {
			logger.warn("snapcompact archive view after model change failed", { error: String(error) });
		}

		if (isCurrent?.() === false || (preserveHeldSettings && this.#tools.withholdsPromptChange)) return;
		await this.#reconcileModelThinkTool(isCurrent);
	}

	async #reconcileModelThinkTool(isCurrent?: () => boolean): Promise<void> {
		try {
			await this.#tools.reconcileThinkTool(isCurrent);
		} catch (error) {
			if (isCurrent?.() === false) return;
			logger.warn("think tool reconcile after model change failed", { error: String(error) });
		}
	}

	#closeCodexProviderSessionsForHistoryRewrite(): void {
		const currentModel = this.model;
		if (currentModel?.api !== "openai-codex-responses") return;
		this.#closeProviderSessionsForModelSwitch(currentModel, currentModel);
	}

	#resetCodexProviderAfterCompaction(compaction: CodexCompactionContext): void {
		resetOpenAICodexHistoryAfterCompaction({
			providerSessionState: this.#providerSessionState,
			sessionId: this.sessionId,
			compaction,
		});
	}

	#resetCurrentResponsesProviderSession(reason: string): void {
		const currentModel = this.model;
		if (currentModel?.api === "openai-responses") {
			// Keep the closed record: it rebuilds history from message content until
			// the next success, while a fresh one on a host without connection
			// binding would resend the native items the server just refused.
			this.#providerSessionState.get(`openai-responses:${currentModel.provider}`)?.close();
		} else if (currentModel?.api === "openai-codex-responses") {
			this.#closeProviderSessionsForModelSwitch(currentModel, currentModel);
		} else {
			return;
		}
		this.agent.appendOnlyContext?.invalidateForModelChange();
		logger.debug("Reset Responses provider session after stale replay error", {
			provider: currentModel.provider,
			model: currentModel.id,
			api: currentModel.api,
			reason,
		});
	}

	/**
	 * Re-evaluate append-only context mode, creating or destroying the
	 * manager as needed. Called on model switch AND setting change.
	 */
	#syncAppendOnlyContext(model: Model | null | undefined): void {
		const setting = cfgProviderAppendOnlyContext.get(this.settings);
		const enable = shouldEnableAppendOnlyContext(setting, model);
		const providerId = model?.provider;
		const prev = this.#lastAppendOnlyResolution;
		if (prev && prev.enable === enable && prev.providerId === providerId) return;
		this.#lastAppendOnlyResolution = { enable, providerId };

		if (enable && !this.agent.appendOnlyContext) {
			this.agent.setAppendOnlyContext(new AppendOnlyContextManager());
		} else if (enable && this.agent.appendOnlyContext) {
			// Already active — invalidate prefix + log so the next turn
			// rebuilds for the current model's normalization.
			this.agent.appendOnlyContext.invalidateForModelChange();
		} else if (!enable && this.agent.appendOnlyContext) {
			this.agent.setAppendOnlyContext(undefined);
		}
	}

	#closeProviderSessionsForModelSwitch(currentModel: Model, nextModel: Model): void {
		const providerKeys = new Set<string>();
		if (currentModel.api === "openai-codex-responses" || nextModel.api === "openai-codex-responses") {
			providerKeys.add("openai-codex-responses");
		}
		if (currentModel.api === "openai-responses") {
			providerKeys.add(`openai-responses:${currentModel.provider}`);
		}
		if (nextModel.api === "openai-responses") {
			providerKeys.add(`openai-responses:${nextModel.provider}`);
		}

		// `openai-completions` sessions are keyed `openai-completions:<provider>:<resolvedBaseUrl>:<modelId>`
		// and cache backend-specific decisions (strict-tools disable scopes, reasoning-effort
		// fallbacks). The resolved request base URL can differ from the catalog `model.baseUrl`
		// (Moonshot env override, Alibaba Coding Plan enterprise URL, Azure deployment URL),
		// so evict by provider prefix when the user moves away from that completions backend.
		let completionsPrefixToEvict: string | undefined;
		if (currentModel.api === "openai-completions") {
			const currentScope = `${currentModel.provider}:${currentModel.baseUrl ?? ""}`;
			const nextScope =
				nextModel.api === "openai-completions" ? `${nextModel.provider}:${nextModel.baseUrl ?? ""}` : undefined;
			if (currentScope !== nextScope) {
				completionsPrefixToEvict = `openai-completions:${currentModel.provider}:`;
			}
		}

		for (const providerKey of providerKeys) {
			const state = this.#providerSessionState.get(providerKey);
			if (!state) continue;

			try {
				state.close();
			} catch (error) {
				logger.warn("Failed to close provider session state during model switch", {
					providerKey,
					error: String(error),
				});
			}

			this.#providerSessionState.delete(providerKey);
		}

		if (completionsPrefixToEvict !== undefined) {
			for (const [key, state] of this.#providerSessionState) {
				if (!key.startsWith(completionsPrefixToEvict)) continue;
				try {
					state.close();
				} catch (error) {
					logger.warn("Failed to close provider session state during model switch", {
						providerKey: key,
						error: String(error),
					});
				}
				this.#providerSessionState.delete(key);
			}
		}
	}

	// =========================================================================
	// Auto-Retry
	// =========================================================================

	/** Cancel an in-progress retry: the user stops the turn, so it ends as aborted and `omp --restore` leaves it. */
	abortRetry(): void {
		this.#recovery.abortRetry();
	}

	/** Whether auto-retry is currently in progress. */
	get isRetrying(): boolean {
		return this.#recovery.isRetrying;
	}

	/** Whether auto-retry is enabled. */
	get autoRetryEnabled(): boolean {
		return this.#recovery.autoRetryEnabled;
	}

	/** Toggle the auto-retry setting. `persist` saves it to global config; the default applies a session-scoped override. */
	setAutoRetryEnabled(enabled: boolean, persist = false): void {
		this.#recovery.setAutoRetryEnabled(enabled, persist);
	}

	/** Whether the last turn ended aborted/failed on a tool call, so {@link retry} would re-attempt it. */
	get hasAbortedToolCallTail(): boolean {
		return this.#recovery.hasAbortedToolCallTail;
	}

	/** Retry the last failed assistant turn when the session is idle. */
	async retry(): Promise<boolean> {
		const didRetry = await this.#recovery.retry();
		// A manual retry is the user resuming the run they interrupted, so it lifts the
		// interrupt's auto-resume suppression the same way a typed prompt does.
		if (didRetry) this.#advisors.autoResumeSuppressed = false;
		return didRetry;
	}

	/**
	 * Go on with the turn the previous process was in when it ended (`omp --restore`).
	 *
	 * A turn cut off without an exit record (a crash, SIGKILL or power loss records
	 * none) is first closed the way exit recovery closes one whose exit was recorded:
	 * its unfinished tool calls get "outcome unknown" results and an interrupted-turn
	 * abort ends it. That turn is then retried as `/retry` does: a batch whose every
	 * call was cut off runs again, otherwise the model answers from where the
	 * transcript stops. A call in `options.relaunched` or `options.ran` does not run again:
	 * it started subagents restore relaunched, whose results come as follow-up turns, or that
	 * an earlier restore relaunched and that ran since, so running it again would start that
	 * work twice; it gets a result that says so ({@link restoreSkippedCallReason}), and the
	 * batch's other calls run again. A turn
	 * that failed because no request could resolve its provider key is retried the same
	 * way, even after a normal exit: nothing was sent, and a worker that exits on it has
	 * nothing else to resume it. A turn that finished, failed otherwise, or the user
	 * interrupted stays as it is.
	 *
	 * @returns whether a continuation was scheduled; false while a turn runs, without
	 * a model, or with nothing left unfinished.
	 */
	async restoreInterruptedTurn(options: RestoreSkippedCalls = {}): Promise<boolean> {
		const branch = this.sessionManager.getBranch();
		if (this.isStreaming || !hasRestorableTurn(branch)) return false;
		const model = this.model;
		if (!model) return false;
		const abort = createInterruptedTurnAbortMessage(
			branch,
			{ api: model.api, provider: model.provider, model: model.id },
			{ assumeExit: true },
		);
		if (abort) {
			for (const result of createInterruptedToolResults(branch)) this.sessionManager.appendMessage(result);
			this.sessionManager.appendMessage(abort);
			this.replaceMessagesFromSessionContext(this.buildDisplaySessionContext().messages);
		}
		const skipped = new Map<string, { relaunched: readonly string[]; ran: readonly string[] }>();
		for (const [callId, ids] of Object.entries(options.relaunched ?? {})) {
			if (ids.length > 0) skipped.set(callId, { relaunched: ids, ran: [] });
		}
		for (const [callId, ids] of Object.entries(options.ran ?? {})) {
			if (ids.length > 0) skipped.set(callId, { relaunched: skipped.get(callId)?.relaunched ?? [], ran: ids });
		}
		this.#restoreSkippedCalls = skipped.size > 0 ? skipped : undefined;
		const scheduled = await this.retry();
		if (!scheduled) this.#restoreSkippedCalls = undefined;
		return scheduled;
	}

	// =========================================================================
	// Bash Execution
	// =========================================================================

	/**
	 * Execute a bash command and retain the session/branch that owned its start.
	 * @param command The bash command to execute
	 * @param onChunk Optional streaming callback for output
	 * @param options.excludeFromContext If true, command output won't be sent to LLM (!! prefix)
	 * @param options.useUserShell If true, allow caller to request configured user-shell routing
	 * @param options.onRecorded Receives the `bashExecution` message the run is recorded as, once it is persisted or queued; a throw is logged
	 */
	executeBash(command: string, onChunk?: (chunk: string) => void, options?: BashExecuteOptions): Promise<BashResult> {
		return this.#bash.executeBash(command, onChunk, options);
	}

	/** Record a bash result supplied outside executeBash in the current ownership scope. */
	recordBashResult(command: string, result: BashResult, options?: { excludeFromContext?: boolean }): void {
		this.#bash.recordBashResult(command, result, options);
	}

	/** Cancel running bash commands. */
	abortBash(): void {
		this.#bash.abort();
	}

	/** Whether a bash command is currently running */
	get isBashRunning(): boolean {
		return this.#bash.isRunning;
	}

	/** Whether there are pending bash messages waiting to be flushed */
	get hasPendingBashMessages(): boolean {
		return this.#bash.hasPendingMessages;
	}

	// =========================================================================
	// User-Initiated Python Execution
	// =========================================================================

	/**
	 * Execute Python code in the shared kernel.
	 * Uses the same kernel session as eval's Python backend, allowing collaborative editing.
	 * @param code The Python code to execute
	 * @param onChunk Optional streaming callback for output
	 * @param options.excludeFromContext If true, execution won't be sent to LLM ($$ prefix)
	 * @param options.onRecorded Receives the `pythonExecution` message the cell is recorded as, once it is persisted or queued; a throw is logged
	 */
	executePython(
		code: string,
		onChunk?: (chunk: string) => void,
		options?: PythonExecuteOptions,
	): Promise<PythonResult> {
		return this.#eval.executePython(code, onChunk, options);
	}

	assertEvalExecutionAllowed(): void {
		this.#eval.assertExecutionAllowed();
	}

	/**
	 * Track Python work started outside AgentSession.executePython so dispose can await and abort it too.
	 */
	trackEvalExecution<T>(execution: Promise<T>, abortController: AbortController): Promise<T> {
		return this.#eval.trackExecution(execution, abortController);
	}

	/**
	 * Record a Python execution result in session history.
	 */
	recordPythonResult(code: string, result: PythonResult, options?: { excludeFromContext?: boolean }): void {
		this.#eval.recordPythonResult(code, result, options);
	}

	/**
	 * Cancel running eval executions (user Python, eval tool cells) with `reason`, by
	 * default the platform's reason marked as a stop: a sync subagent a cell started
	 * stops or is cut off by its kind ({@link turnAbortKind}).
	 */
	abortEval(reason: unknown = plainTurnAbortReason("stop")): void {
		this.#eval.abort(reason);
	}

	/** Whether a Python execution is currently running */
	get isEvalRunning(): boolean {
		return this.#eval.isRunning;
	}

	/** Whether there are pending Python messages waiting to be flushed */
	get hasPendingPythonMessages(): boolean {
		return this.#eval.hasPendingMessages;
	}

	/**
	 * Flush pending Python messages to agent state and session.
	 */

	// =========================================================================
	// IRC Delivery
	// =========================================================================

	/** Surfaces and consumes every pending IRC record before automatic injection (see {@link IrcBridge.drainInboxMessages}). */
	drainPendingIrcInboxMessages(agentId: string, opts?: { ifAny?: (msg: IrcMessage) => boolean }): IrcMessage[] {
		return this.#irc.drainInboxMessages(agentId, opts);
	}

	/** Delivers an IRC message into this recipient session. */
	deliverIrcMessage(msg: IrcMessage): Promise<"injected" | "woken"> {
		// The sender's context is active here; the delivery is the recipient's work.
		return this.#inLogContext(() => this.#irc.deliver(msg));
	}

	/** Recognizes parent IRC steering at message consumption, without promoting queued requests. */
	isParentIrcSteer(message: AgentMessage): boolean {
		return this.#irc.isParentSteer(message);
	}

	/** Waits for any in-flight IRC wake-turn relays. */
	waitForIrcReplies(): Promise<void> {
		return this.#irc.waitForReplies();
	}

	/** Whether a message from `from` still waits here for a turn of its own (a reply can still come). */
	hasQueuedIrcFrom(from: string): boolean {
		return this.#irc.hasQueuedFrom(from);
	}

	/** Senders with an IRC message still queued here for a turn of its own. */
	queuedIrcSenders(): string[] {
		return this.#irc.queuedSenders();
	}

	/** Registers an in-flight IRC wake-turn relay. */
	trackIrcReply(pending: Promise<void>): void {
		this.#irc.trackReply(pending);
	}

	/**
	 * Installs task-executor monitoring around kept-alive subagent turns that
	 * have no executor caller: IRC wakes, focused prompts and bare continuations.
	 */
	setIrcWakeTurnObserver(
		observer: ((records: AgentMessage[]) => ((error?: unknown) => void | Promise<void>) | undefined) | undefined,
	): void {
		this.#ircWakeTurnObserver = observer;
	}

	/**
	 * Holds IRC wakes from anyone but the parent while the task executor drives
	 * this session's run, whose monitor would take a wake turn's answer as the
	 * run's result. Held messages wait as deferred wakes and get a monitored turn
	 * of their own once every hold is released. Returns the release.
	 */
	holdIrcWakes(): () => void {
		this.#ircWakeHolds++;
		this.#notifyIrcWakeHolds();
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.#ircWakeHolds--;
			this.#resumeStrandedIrcAsides();
			this.#notifyIrcWakeHolds();
		};
	}

	/**
	 * Observe changes of {@link ircWakesPending} that no session event carries: an IRC wake
	 * hold taken or released, an idle compaction's waiting wakes settling. A worker-homed
	 * session's publisher republishes on them, so main's lifecycle parks it once it may.
	 */
	subscribeIrcWakeHolds(listener: () => void): () => void {
		this.#ircWakeHoldListeners.add(listener);
		return () => this.#ircWakeHoldListeners.delete(listener);
	}

	#notifyIrcWakeHolds(): void {
		for (const listener of this.#ircWakeHoldListeners) listener();
	}

	/**
	 * Whether IRC messages still wait here for a turn: under a {@link holdIrcWakes}
	 * hold, behind a running idle compaction, or queued (e.g. behind a pooled yield
	 * contract). The lifecycle must not park this session yet, since parking would
	 * drop them.
	 */
	get ircWakesPending(): boolean {
		return this.#ircWakeHolds > 0 || this.#ircWakesAwaitingCompaction > 0 || this.#irc.hasPending();
	}

	/** Emits an IRC relay observation for UI rendering without persisting it. */
	emitIrcRelayObservation(record: CustomMessage): void {
		this.#irc.emitRelayObservation(record);
	}

	/**
	 * Whether {@link runEphemeralTurn} would honor a `maxTokens` cap on the current model without
	 * otherwise changing the request. On budget-thinking models a cap forces thinking off; when the
	 * main loop thinks, that changes the thinking parameters, which providers key their prompt caches
	 * on. Callers whose cap is optional send one only when this holds.
	 */
	ephemeralMaxTokensPreservesRequest(): boolean {
		const model = this.model;
		if (!model || ephemeralMaxTokensRejection(model)) return false;
		const budgetThinking = model.thinking?.mode === "budget" || model.thinking?.mode === "anthropic-budget-effort";
		// The thinking state the side turn sends, as the main loop does: the agent's.
		return !budgetThinking || this.agent.state.disableReasoning === true;
	}

	/**
	 * Run a single ephemeral side-channel turn against this session's current
	 * model + system prompt + history. The main turn's tool catalog is sent
	 * to preserve the prompt cache unless `tools: false` is requested. The
	 * model is reminded not to call tools and any tool calls are discarded. The side request
	 * does not block on, or interfere with, any in-flight main turn. The
	 * session's history is NOT modified by this call (a snapcompact archive's
	 * no-reasoning view may be stored on its compaction entry).
	 *
	 * Used by `BtwController` (`/btw`) and `OmfgController` (`/omfg`) to share
	 * the snapshot + stream pipeline. The snapshot includes any in-flight
	 * streaming assistant text so the model sees the half-finished response
	 * rather than missing context.
	 *
	 * A side turn runs outside `agentLoop`, so `/pause` — which every agent loop
	 * polls before a model call — would not otherwise stop it, and a paused
	 * session kept paying for automatic titles, composer predictions and idle
	 * recaps. The turn waits for the resume at entry and again at each call that
	 * spends, because the preparation between them awaits; the gate is tested
	 * before awaiting so a running session pays no microtask for it.
	 */
	runEphemeralTurn(args: EphemeralTurnOptions): Promise<EphemeralTurnResult> {
		// Public and called directly (`/btw`, `/omfg`, an extension's context): its model calls are this
		// tree's, in its scope, so another tree's hold does not see them as made outside every session.
		return this.#inLogContext(() => this.#runEphemeralTurn(args));
	}

	async #runEphemeralTurn(args: EphemeralTurnOptions): Promise<EphemeralTurnResult> {
		// Snapshotted before the entry hold, not after: a `/new` during the hold
		// replaces the session this turn was asked for, and the readiness check
		// below is what catches it.
		const sessionGeneration = this.#sessionGeneration;
		// Every hold of this turn ends on either of two lifetimes: the caller's
		// signal and this session's. `/pause` is released by a human, so without
		// the session's own lifetime a disposed session kept a side turn parked
		// and then paid for it on resume.
		const holdSignal = args.signal
			? AbortSignal.any([args.signal, this.#disposeAbortController.signal])
			: this.#disposeAbortController.signal;
		// Entry is not enough: the preparation below awaits image normalization,
		// history conversion and the side-context hooks, and `/pause` engaged
		// during any of them would otherwise still reach a provider. Hold again
		// at each call that spends — the vision request and the side stream.
		// Each site tests the gate before awaiting, so a running session pays no
		// microtask for a pause nobody engaged.
		if (agentPauseGate.paused) await agentPauseGate.waitUntilResumed(holdSignal);
		const serving = this.model;
		if (!serving) {
			throw new Error("No active model on session");
		}
		// The requested model the turn's route was chosen for, once chosen: one requested after the choice supersedes
		// the choice.
		const chosen: { requested?: Model } = {};
		const assertEphemeralTurnReady = () => {
			args.signal?.throwIfAborted();
			// A hold ends on disposal as well as on the caller's signal, and the
			// session is gone by the time it does: nothing of this turn may run on.
			if (this.#isDisposed) throw new Error("Session disposed during ephemeral turn.");
			// The side request must use the exact model snapshot captured above.
			// `modelsAreEqual` intentionally compares only provider/id, while a
			// replacement with that same identity can still change routing and wire
			// behavior (baseUrl, requestModelId, compatibility settings, etc.).
			if (this.model !== serving) throw new Error("Active model changed during ephemeral turn; retry.");
			if (chosen.requested !== undefined && (this.#requestedModel ?? this.model) !== chosen.requested) {
				throw new Error("Requested model changed during ephemeral turn; retry.");
			}
			if (this.#sessionGeneration !== sessionGeneration) {
				throw new Error("Active session changed during ephemeral turn; retry.");
			}
		};
		// The entry hold is a hold like any other: what changed under it counts.
		assertEphemeralTurnReady();
		// The side turn starts from the requested model, as the next run does, and is built for the route chosen
		// for it before anything is built. The choice can wait for a cooldown: what changed under that wait counts too.
		const choice = await this.#chooseConversationSideRoute(holdSignal);
		chosen.requested = choice.requested;
		const model = choice.route;
		assertEphemeralTurnReady();
		// A caller that judged the serving route's prompt cache sends nothing to another route, which holds none of it.
		const route = formatModelStringWithRouting(model);
		if (args.servingRouteOnly && route !== formatModelStringWithRouting(serving)) {
			throw new Error(
				`The side turn's route ${route} is not the serving route ${formatModelStringWithRouting(serving)}, whose prompt cache the caller judged, so nothing is sent.`,
			);
		}
		const modelDescription = `${model.provider}/${model.id} (${model.api})`;
		for (const field of ["maxTokens", "maxContextBytes"] as const) {
			const cap = args[field];
			if (cap !== undefined && (!Number.isSafeInteger(cap) || cap <= 0)) {
				throw new Error(`${field} must be a positive safe integer.`);
			}
		}
		const cappedBudgetThinking =
			args.maxTokens !== undefined &&
			(model.thinking?.mode === "budget" || model.thinking?.mode === "anthropic-budget-effort");
		const maxTokensRejection = args.maxTokens !== undefined ? ephemeralMaxTokensRejection(model) : undefined;
		if (maxTokensRejection) {
			throw new Error(
				`Model ${modelDescription} ${maxTokensRejection}. Omit the cap or use a model that supports output limits.`,
			);
		}
		if (args.tools === false && requiresNativeTools(model)) {
			throw new Error(
				`Model ${modelDescription} does not support tools: false for ephemeral turns because its transport requires native tools.`,
			);
		}
		// Images, those of earlier side turns too, get a prompt's handling for the turn's route: normalized
		// for it, and described by a vision model for a text-only one.
		const promptImages = await this.#normalizeImagesForModel(args.promptImages, model);
		// `#normalizeImagesForModel` above already awaited, so the gate can have
		// closed since the entry test; the description is itself a paid request.
		if (promptImages?.length && agentPauseGate.paused) {
			await agentPauseGate.waitUntilResumed(holdSignal);
			assertEphemeralTurnReady();
		}
		const imageDescriptionNotice = promptImages?.length
			? await this.#buildImageDescriptionNotice(promptImages, holdSignal, model)
			: undefined;
		const history = args.history && (await this.#prepareSideHistory(args.history, args.signal, model));
		assertEphemeralTurnReady();
		const cacheSessionId = this.sessionId;
		const sideSessionId = args.conversationKey
			? `${cacheSessionId}:side:conversation:${args.conversationKey}`
			: `${cacheSessionId}:side:${Snowflake.next()}`;
		// A keyed conversation's notices are kept by its topic: the lineage key rotates after a failed or cancelled turn.
		const noticesKey = args.conversationKey
			? `${cacheSessionId}:side:${args.topicId === undefined ? `conversation:${args.conversationKey}` : `topic:${args.topicId}`}`
			: undefined;
		const snapshot = this.#buildEphemeralSnapshot(
			args.promptText,
			history,
			promptImages,
			imageDescriptionNotice,
			noticesKey,
			args.notices,
		);
		const llmMessages = await this.convertMessagesToLlm(snapshot.messages, args.signal, model);
		assertEphemeralTurnReady();
		const sideContext = await this.agent.buildSideRequestContext(llmMessages, { model });
		const toolHistory = sideContext.messages.some(
			message =>
				message.role === "toolResult" ||
				(message.role === "assistant" &&
					Array.isArray(message.content) &&
					message.content.some(block => block.type === "toolCall")),
		);
		if (args.tools === false && requiresToolFreeHistoryForToolOptOut(model) && toolHistory) {
			throw new Error(
				`Model ${modelDescription} cannot support tools: false with historical tool calls. Omit tools: false or start from tool-free history.`,
			);
		}
		// Apply after context transforms, without mutating a potentially shared context.
		const context = obfuscateProviderContext(
			this.#obfuscator,
			args.tools === false ? { ...sideContext, tools: [] } : sideContext,
		);
		if (
			args.maxContextBytes !== undefined &&
			Buffer.byteLength(stringifyDeepJson(context) ?? "null", "utf8") > args.maxContextBytes
		) {
			throw new Error(`Ephemeral turn context exceeds the configured ${args.maxContextBytes}-byte limit.`);
		}
		// `AssistantMessageEventStream` has no iterator-return cancellation hook, so
		// throwing out of the consumer loop below (a rejected `onTextDelta` delivery,
		// an `error` event) would leave the transport streaming: still burning
		// inference and queueing output nobody reads. Abort the request ourselves when
		// we stop consuming it, without touching the caller's signal.
		const streamAbort = new AbortController();
		const options = this.prepareSimpleStreamOptions(
			{
				apiKey: this.#modelRegistry.resolver(model, cacheSessionId),
				// Side-channel turns must not share OpenAI/Codex append-only
				// conversation state with the main agent turn: IRC and /btw can run
				// while the main turn is mid-tool-call. Keep the prompt-cache key
				// stable, but isolate provider routing from the main conversation.
				// Serialized BTW follow-ups reuse a topic-specific lineage; standalone
				// side requests retain their unique request lineage.
				sessionId: sideSessionId,
				// Request controls (OpenAI effort updates) still replay the main
				// conversation's, so the side request keeps its cached prefix.
				parentSessionId: cacheSessionId,
				promptCacheKey: this.getPromptCacheKeyForModel(model) ?? this.agent.sessionId,
				preferWebsockets: resolveWebsocketPreference(this.settings, model),
				providerSessionState: this.#providerSessionState,
				// The main loop's thinking settings: providers key the cached conversation on them (Anthropic's
				// thinking parameters, OpenAI's `reasoning.effort`). The side stream adds the main loop's budgets.
				// `minimizeEffort` is the caller's own choice.
				reasoning: this.agent.state.thinkingLevel,
				minimizeEffort: args.minimizeEffort,
				// Budget-thinking transports can raise explicit caps to make room for their
				// default thinking budget. A side turn's cap is a hard resource boundary.
				disableReasoning: this.agent.state.disableReasoning || cappedBudgetThinking,
				hideThinkingSummary: this.agent.hideThinkingSummary,
				serviceTier: this.#models.effectiveServiceTier(model),
				maxTokens: args.maxTokens,
				// The check below is this turn's last synchronous one, but the
				// stream still resolves the credential, any command-backed
				// headers and an in-flight slot before the transport, and it
				// re-dispatches on its own after a rotation. The side stream
				// parks each of those dispatches at the gate first, so what
				// changed under the pause is checked here, after the wait.
				beforeDispatch: assertEphemeralTurnReady,
				signal: args.signal ? AbortSignal.any([args.signal, streamAbort.signal]) : streamAbort.signal,
			},
			model.provider,
		);

		if (args.tools === false) {
			options.toolChoice = "none";
		} else if (isAnthropicMessagesModel(model)) {
			// A side turn runs no tool call its reply makes, so on Anthropic Messages it goes out as a main-loop turn that
			// takes no tool call does: `none` with `toolFreeTurn`. The adapter keeps the tools (for the cached prefix) and
			// sends no `tool_choice`, as the main requests do, unless the request as sent declares a tool the provider runs
			// itself, which only `tool_choice: none` keeps from running. Elsewhere `none` can take the tools off the
			// request (Bedrock Converse with no tool history, GitLab Duo Workflow), so the side turn sends the main
			// requests' default.
			options.toolChoice = "none";
			options.toolFreeTurn = true;
		}

		let providerReplyText = "";
		let emittedReplyText = "";
		let assistantMessage: AssistantMessage | undefined;
		// The provider boundary: every await above could have spanned a `/pause`,
		// and `assertEphemeralTurnReady` after the hold rejects a model or
		// session that changed while the gate held this turn.
		if (agentPauseGate.paused) await agentPauseGate.waitUntilResumed(holdSignal);
		// Reported where the provider settles the request, before any later step can throw it away.
		const reportUsage = (message: AssistantMessage) => {
			try {
				args.onUsage?.(message);
			} catch (error) {
				logger.debug("ephemeral-turn: usage reporter failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		};
		assertEphemeralTurnReady();
		try {
			const stream = await this.#sideStreamFn(model, context, options);
			for await (const event of stream) {
				if (event.type === "text_delta") {
					providerReplyText += event.delta;
					if (args.onTextDelta) {
						const readyText = this.#deobfuscatedProviderTextReadyForDelta(providerReplyText);
						if (readyText.length > emittedReplyText.length) {
							const delta = readyText.slice(emittedReplyText.length);
							emittedReplyText = readyText;
							await args.onTextDelta(delta);
						}
					}
					continue;
				}
				if (event.type === "done") {
					// A well-formed provider "done" event carries `content: AssistantContentBlock[]`,
					// but a proxy/wrapper (custom extension providers, gateway-wrapped OAuth streams,
					// see #4323) can hand back a message whose `content` was dropped or replaced with
					// `undefined`. Downstream `.content.filter` at the sanitize step below would then
					// crash the recap turn with `TypeError: undefined is not an object (evaluating
					// 'H.content.filter')`. Normalize to `[]` so the recap surfaces an empty reply
					// instead of turning a malformed side-channel response into a session-mute crash.
					const rawContent = Array.isArray(event.message.content) ? event.message.content : [];
					assistantMessage = this.#obfuscator?.hasSecrets()
						? { ...event.message, content: deobfuscateAssistantContent(this.#obfuscator, rawContent) }
						: { ...event.message, content: rawContent };
					reportUsage(assistantMessage);
					break;
				}
				if (event.type === "error") {
					reportUsage(event.error);
					throw new Error(AIError.errorDisplayText(event.error) || "Ephemeral turn failed");
				}
			}
		} catch (error) {
			streamAbort.abort();
			throw error;
		} finally {
			if (!args.conversationKey) {
				for (const [providerKey, state] of this.#providerSessionState) {
					try {
						state.releaseSession?.(sideSessionId);
					} catch (error) {
						logger.warn("Failed to release side request provider state", { providerKey, error: String(error) });
					}
				}
			}
		}

		if (!assistantMessage) {
			throw new Error("Ephemeral turn ended without a final message");
		}
		if (noticesKey && snapshot.notices) {
			// Re-inserted on each answer, so the cap evicts the topic answered longest ago.
			this.#sideConversationNotices.delete(noticesKey);
			if (snapshot.notices.notices.length > 0) {
				this.#sideConversationNotices.set(noticesKey, {
					notices: snapshot.notices,
					baseLastMessage: snapshot.baseLastMessage,
				});
				while (this.#sideConversationNotices.size > 64) {
					const oldest = this.#sideConversationNotices.keys().next().value;
					if (oldest === undefined) break;
					this.#sideConversationNotices.delete(oldest);
				}
			}
		}
		const replyText = this.#deobfuscateFromProvider(providerReplyText);
		if (args.onTextDelta && replyText.length > emittedReplyText.length) {
			await args.onTextDelta(replyText.slice(emittedReplyText.length));
		}
		const sanitizedMessage: AssistantMessage = {
			...assistantMessage,
			content: assistantMessage.content.filter(block => block.type !== "toolCall"),
		};
		return {
			replyText:
				args.dedupeReply === false ? replyText.trim() : dedupeEphemeralReply(replyText.trim(), args.replyMaxBytes),
			assistantMessage: sanitizedMessage,
			...(snapshot.notices ? { notices: snapshot.notices } : {}),
		};
	}

	/** Detached side history for `model`, the side turn's route: images normalized for it, described for a text-only one. */
	async #prepareSideHistory(
		history: readonly Message[],
		signal: AbortSignal | undefined,
		model: Model,
	): Promise<AgentMessage[]> {
		const prepared: AgentMessage[] = [];
		for (const message of history) {
			const normalized = await this.#normalizeAgentMessageImages(message, model);
			const images =
				normalized.role === "user" && Array.isArray(normalized.content)
					? normalized.content.filter((part): part is ImageContent => part.type === "image")
					: [];
			const notice = images.length > 0 ? await this.#buildImageDescriptionNotice(images, signal, model) : undefined;
			if (notice) prepared.push(notice);
			prepared.push(normalized);
		}
		return prepared;
	}

	/**
	 * Build a message snapshot for an ephemeral side-channel turn. Includes the
	 * in-flight streaming assistant reply, detached side history, and the current
	 * prompt after the no-tools reminder. A keyed conversation (`noticesKey`, its
	 * topic) can cache its replayable side history up to the first regenerated
	 * vision description; the notices its earlier turns sent are replayed before
	 * those turns, from this session's map or, where it keeps none for the topic,
	 * from `savedNotices`, and the returned `notices` add this turn's new ones.
	 */
	#buildEphemeralSnapshot(
		promptText: string,
		history?: readonly AgentMessage[],
		images?: ImageContent[],
		imageDescriptionNotice?: CustomMessage,
		noticesKey?: string,
		savedNotices?: SideConversationNotices,
	): {
		messages: AgentMessage[];
		/** For a keyed conversation, the notices its turns sent, this one's included. */
		notices: SideConversationNotices | undefined;
		baseLastMessage: AgentMessage | undefined;
	} {
		const keyed = noticesKey !== undefined;
		const messages = [...this.messages];
		let streamingBase = false;
		const streaming = this.agent.state.streamMessage;
		if (streaming && streaming.role === "assistant" && Array.isArray(streaming.content)) {
			const preservedBlocks: AssistantMessage["content"] = [];
			// Preserve thinking blocks: DeepSeek-class encoders replay them as
			// `reasoning_content` and reject the request (HTTP 400) when the field
			// goes missing on a turn that previously emitted thinking.
			for (const c of streaming.content) {
				if (c.type === "thinking") preservedBlocks.push(c);
			}
			const streamingText = streaming.content
				.filter((c): c is TextContent => c.type === "text")
				.map(c => c.text)
				.join("");
			if (streamingText) {
				preservedBlocks.push({ type: "text", text: streamingText });
			}
			if (preservedBlocks.length > 0) {
				const normalized: AssistantMessage = {
					...streaming,
					content: preservedBlocks,
				};
				markPerCallContextMessage(normalized);
				const lastMessage = messages.at(-1);
				if (lastMessage?.role === "assistant") {
					messages[messages.length - 1] = normalized;
				} else {
					messages.push(normalized);
				}
				streamingBase = true;
			}
		}
		const baseLength = messages.length;
		const baseLastMessage = messages.at(-1);
		// A reopened session tells the base by its newest conversation entry (entries that hold no message, such as the
		// exit marker a closing process appends, do not move it); a reply still streaming is no entry yet.
		const baseEntryId =
			keyed && !streamingBase
				? (this.sessionManager.getBranchView().findLast(movesConversation)?.id ?? null)
				: undefined;
		const promptDigest = this.#tools.currentPromptDigest();
		// This session's own notices of the topic are checked against the live last message, saved ones (a reopened
		// session's) against that entry.
		const live = keyed ? this.#sideConversationNotices.get(noticesKey) : undefined;
		const candidate = live ? live.notices : keyed ? savedNotices : undefined;
		const priorNotices =
			candidate &&
			candidate.promptDigest === promptDigest &&
			candidate.baseLength === baseLength &&
			(live
				? live.baseLastMessage === baseLastMessage
				: baseEntryId !== undefined && candidate.baseEntryId === baseEntryId)
				? candidate
				: undefined;
		const reminder: AgentMessage = {
			role: "developer",
			content: [{ type: "text", text: sideChannelNoToolsReminder }],
			attribution: "agent",
			timestamp: Date.now(),
		};
		markPerCallContextMessage(reminder);
		messages.push(reminder);
		// A regenerated vision description can change between keyed follow-ups.
		// No breakpoint after it can be read by the next request.
		let volatileSuffix = false;
		let turnIndex = 0;
		if (history?.length) {
			// Detach before the conversion pipeline can await or mutate caller-owned messages; the copy keeps what
			// `structuredClone` keeps (a tool call's `Date`, a result's `Map`), as deep as a transcript line holds.
			const detachedHistory = structuredCloneDeep(history);
			let pendingTurnNotice = true;
			for (const message of detachedHistory) {
				const startsTurn =
					message.role === "user" ||
					(message.role === "custom" && message.customType === IMAGE_ATTACHMENT_DESCRIPTION_TYPE);
				if (startsTurn && pendingTurnNotice) {
					for (const saved of priorNotices?.notices ?? []) {
						if (saved.turn !== turnIndex) continue;
						const notice = structuredCloneDeep(saved.message);
						if (!keyed || volatileSuffix) markPerCallContextMessage(notice);
						messages.push(notice);
					}
					pendingTurnNotice = false;
				}
				if (message.role === "custom" && message.customType === IMAGE_ATTACHMENT_DESCRIPTION_TYPE) {
					volatileSuffix = true;
				}
				if (!keyed || volatileSuffix) markPerCallContextMessage(message);
				messages.push(message);
				if (message.role === "user") {
					turnIndex++;
					pendingTurnNotice = true;
				}
			}
		}
		const newNotices = this.#tools.missingInstructionSectionNotices(messages);
		for (const notice of newNotices) {
			if (!keyed || volatileSuffix) markPerCallContextMessage(notice);
			messages.push(notice);
		}
		if (imageDescriptionNotice) {
			markPerCallContextMessage(imageDescriptionNotice);
			messages.push(imageDescriptionNotice);
			volatileSuffix = true;
		}
		const sidePrompt: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: promptText }, ...(images ?? [])],
			attribution: "agent",
			timestamp: Date.now(),
		};
		if (!keyed || volatileSuffix) markPerCallContextMessage(sidePrompt);
		messages.push(sidePrompt);
		const notices: SideConversationNotices | undefined = keyed
			? {
					promptDigest,
					baseLength,
					...(baseEntryId === undefined ? {} : { baseEntryId }),
					notices:
						newNotices.length === 0
							? (priorNotices?.notices ?? [])
							: [
									...(priorNotices?.notices.filter(notice => notice.turn !== turnIndex) ?? []),
									...structuredCloneDeep(newNotices).map(message => ({ turn: turnIndex, message })),
								],
				}
			: undefined;
		return { messages, notices, baseLastMessage };
	}

	/**
	 * Instruction-section notices a side request (`/btw`, handoff) lacks for the messages in its snapshot, each
	 * marked per-call so breakpoints and reminder placement treat it as part of the side request's own tail rather
	 * than persisted history.
	 */
	#sideInstructionSectionNotices(messages: readonly AgentMessage[]): AgentMessage[] {
		const notices = this.#tools.missingInstructionSectionNotices(messages);
		for (const notice of notices) markPerCallContextMessage(notice);
		return notices;
	}

	// =========================================================================
	// Session Management
	// =========================================================================

	/**
	 * Reload the current session from disk.
	 *
	 * Intended for extension commands and headless modes to re-read the current session
	 * file and re-emit session_switch hooks.
	 */
	async reload(): Promise<void> {
		const sessionFile = this.sessionFile;
		if (!sessionFile) return;
		const switched = await this.switchSession(sessionFile);
		if (!switched) throw new Error("Session reload cancelled");
	}
	/**
	 * Switch to a different session file.
	 * Aborts current operation, loads messages, restores model/thinking.
	 * Listeners are preserved and will continue receiving events.
	 *
	 * When none of the target session's saved models can be restored, the switch
	 * throws `Could not restore model <provider/id>` and the current session stays
	 * active; as with a rejected cwd change, `session_before_switch` has already
	 * run and any in-flight turn has already been aborted (the target's models are
	 * only known once its file is loaded). A session created with `allowSessionModelFallback` (and
	 * `retry.modelFallback` on) instead keeps its current model and reports a
	 * warning, except when the saved model's provider was removed and no exact
	 * `retry.fallbackChains` key migrates it: that switch always refuses.
	 * Reloading the current session keeps the current model.
	 *
	 * The target's routing inputs come with it, as at startup: the candidates its
	 * list gave its requested model (`model-candidates`; that model restores without
	 * a key, and its candidates serve) and the cooldowns it records (`model-cooldown`).
	 * The requested model is written; the router serves it. A rolled-back switch puts
	 * back the requested model, its candidates and the route that served them.
	 * @returns true if switch completed, false if cancelled by hook or cwd change
	 */
	async switchSession(
		sessionPath: string,
		options?: {
			onCwdChange?: (newCwd: string, previousCwd: string) => Promise<boolean>;
			/** Collab snapshot adoption keeps the guest's process cwd and marks the replica runtime-only. */
			preserveLocalCwd?: boolean;
			/**
			 * Use this model instead of the target's saved one, like an explicit
			 * `--model` at startup, and record it in the session when it differs.
			 */
			model?: Model;
			/** Keep the current model without restoring the target's (collab replicas mirror the host's model). */
			keepModel?: boolean;
			/**
			 * Receives the model fallback warning after the switch commits, instead of a
			 * `notice` event; for hosts that re-render the transcript after switching.
			 */
			onModelFallback?: (warning: string) => void;
		},
	): Promise<boolean> {
		const queued = this.#enterSessionTransition(() => this.switchSession(sessionPath, options));
		if (queued) return queued;
		const explicitModel = options?.model;
		if (explicitModel && !this.#modelRegistry.hasConfiguredAuth(explicitModel)) {
			throw new Error(`No API key for ${explicitModel.provider}/${explicitModel.id}`);
		}
		using _transition = this.#beginSessionTransition();
		const previousSessionFile = this.sessionManager.getSessionFile();
		const switchingToDifferentSession = previousSessionFile
			? path.resolve(previousSessionFile) !== path.resolve(sessionPath)
			: true;
		// Emit session_before_switch event (can be cancelled)
		if (this.#extensionRunner?.hasHandlers("session_before_switch")) {
			const result = (await this.#extensionRunner.emit({
				type: "session_before_switch",
				reason: "resume",
				targetSessionFile: sessionPath,
			})) as SessionBeforeSwitchResult | undefined;

			if (result?.cancel) {
				return false;
			}
		}

		this.#disconnectFromAgent();
		await this.abort({ goalReason: "internal" });
		await this.#sessionBeforeSwitchReconciler?.();

		await this.#bash.flushPending();
		// Flush pending writes before switching so restore snapshots reflect committed state.
		await this.sessionManager.flush();
		const previousSessionState = this.sessionManager.captureState();
		const bashTransition = this.#bash.beginSessionTransition();
		// Only same-session reloads compare against the prior context to detect
		// rollback edits (`#didSessionMessagesChange` below). Building it for a
		// different-session switch is a pure waste — and on huge pre-fix sessions
		// it materializes every persisted snapcompact frame plus the
		// `openaiRemoteCompaction.replacementHistory` payload into messages,
		// blowing the heap before the new session even loads (issue #3846). The
		// error-recovery path rebuilds the context on demand from the restored
		// state instead.
		const previousSessionContext = switchingToDifferentSession ? undefined : this.buildDisplaySessionContext();
		// switchSession replaces these arrays wholesale during load/rollback, so retaining
		// the existing message objects is sufficient and avoids structured-clone failures for
		// extension/custom metadata that is valid to persist but not cloneable.
		const previousAgentMessages = [...this.agent.state.messages];
		const previousSteeringMessages = [...this.agent.peekSteeringQueue()];
		const previousFollowUpMessages = [...this.agent.peekFollowUpQueue()];
		const previousPendingNextTurnMessages = [...this.#pendingNextTurnMessages];
		const previousScheduledHiddenNextTurnGeneration = this.#scheduledHiddenNextTurnGeneration;
		const previousQueuedMessageDrainBlocked = this.#queuedMessageDrainBlocked;
		const previousUsagePreflightReadyForNextModelCall = this.#usagePreflightReadyForNextModelCall;
		const previousUsagePreflightReadyModel = this.#usagePreflightReadyModel;
		// The serving route, the requested model and the routing inputs of this transcript go back together on a rollback.
		const previousModel = this.model;
		const previousRequestedModel = this.#requestedModel;
		const previousRequestedRoutePending = this.#requestedRoutePending;
		const previousCandidates = this.#recovery.modelCandidates;
		const previousThinkingSnapshot = this.#models.captureThinkingSnapshot();
		const previousServiceTierByFamily = this.serviceTierByFamily;
		const previousTools = [...this.agent.state.tools];
		const previousBasePrompt = this.#tools.basePromptState;
		const previousSystemPrompt = this.agent.state.systemPrompt;
		// state.
		const previousMemoryTracking = this.#memory.conversationTracking();
		const previousFreshProviderSessionId = this.#freshProviderSessionId;
		const previousInheritedProviderPromptCacheKey = this.#inheritedProviderPromptCacheKey;
		const previousTaskSiblingCandidate = this.sessionManager.getTaskSiblingCandidate();

		// Snapshot the full checkpoint runtime state: the success path calls
		// #rehydrateCheckpointRewindState(), which clears and rebuilds all four
		// fields from the target branch. On rollback every one must be restored,
		// or a failed switch leaks the target session's checkpoint state.
		const previousCheckpointState = this.#checkpointState;
		const previousPendingRewindReport = this.#pendingRewindReport;
		const previousLastCompletedRewind = this.#lastCompletedRewind;
		const previousRewoundToolResultIds = new Set(this.#rewoundToolResultIds);

		this.#holdQueuedMessages(previousSteeringMessages, "steering");
		this.#holdQueuedMessages(previousFollowUpMessages, "followUp");
		this.agent.clearAllQueues();
		// Same rationale as newSession: an aborted turn can skip its final aside poll,
		// stranding IRC/extension asides meant for the outgoing transcript. Snapshot so a
		// rolled-back switch (catch block below) restores them for the still-live session.
		// #sessionGeneration bumps in the same breath (and rolls back with it) so an
		// aside-queueing call still awaiting normalization when the switch started drops its
		// record on success but stays valid if the switch is rolled back to this same session.
		const previousIrcPending = this.#discardOutgoingIrcRecords(false);
		this.#ircRollbackSnapshots.add(previousIrcPending);
		const previousSessionGeneration = this.#sessionGeneration++;
		using generationChange = this.#beginSessionGenerationChange();
		this.#pendingNextTurnMessages = [];
		// As in newSession: nothing prepared for the outgoing transcript carries over, and a rollback restores no run.
		this.#preparedRun = undefined;
		this.#scheduledHiddenNextTurnGeneration = undefined;
		this.#queuedMessageDrainBlocked = false;
		this.#usagePreflightReadyForNextModelCall = false;
		this.#usagePreflightReadyModel = undefined;

		let cwdChangeTarget: string | undefined;
		try {
			if (switchingToDifferentSession) {
				// Stop and settle in-flight advisors while the old-session feeds can
				// still observe message_end, then mute before swapping files.
				await this.#advisors.drainAndDetachRecorders();
			}
			// The file may be reloaded at the same path with a different latest contract (or the
			// switch rolled back via restoreState); re-read it on the next model call either way.
			this.#sessionInit = undefined;
			// Take its lease before the manager takes its id, waiting out another
			// holder's (SQL storage only): while it waits, the manager still reports
			// the session it had, and one another live omp process still holds
			// moves to a minted id in the same step, before any hook hears of it.
			await this.sessionManager.setSessionFile(sessionPath, {
				claim: {
					waitMs: SESSION_OPEN_CLAIM_WAIT_MS,
					onWait: holder =>
						logger.warn("Session switch waits for another omp process's lease", {
							sessionPath,
							host: holder.host,
							pid: holder.pid,
						}),
				},
			});
			this.#bash.markSessionTransition(bashTransition);
			const newCwd = this.sessionManager.getCwd();
			const recordedCwd = this.sessionManager.getRecordedCwd() ?? previousSessionState.cwd;
			if (options?.preserveLocalCwd) {
				this.sessionManager.setCwdWithoutRelocation(previousSessionState.cwd);
			} else {
				if (!options?.onCwdChange && path.resolve(recordedCwd) !== path.resolve(previousSessionState.cwd)) {
					throw SESSION_CWD_CHANGE_REJECTED;
				}
				if (options?.onCwdChange) {
					if (path.resolve(newCwd) !== path.resolve(previousSessionState.cwd)) {
						cwdChangeTarget = newCwd;
						if (!(await options.onCwdChange(newCwd, previousSessionState.cwd))) {
							throw SESSION_CWD_CHANGE_REJECTED;
						}
					} else if (path.resolve(recordedCwd) !== path.resolve(previousSessionState.cwd)) {
						throw SESSION_CWD_CHANGE_REJECTED;
					}
				}
			}
			if (switchingToDifferentSession) {
				this.#freshProviderSessionId = undefined;
				this.#clearInheritedProviderPromptCacheKey();
				this.#adoptInheritedProviderPromptCacheKey();
				// The outgoing session's parent-derived family candidate is scoped
				// to it; the resumed session's own header decides affinity from here.
				this.sessionManager.clearTaskSiblingCandidate();
			}
			this.#syncAgentSessionId(undefined, false);
			this.#memory.rekeyForCurrentSessionId();

			let sessionContext = this.buildDisplaySessionContext();
			// Resolve the target's model before announcing the switch, so an
			// unrestorable one rolls back before any hook sees the target session.
			const targetModelStrings = getRestorableSessionModels(
				sessionContext.models,
				this.sessionManager.getLastModelChangeRole(),
			);
			// The target's routing inputs, as startup reads them from its transcript: the candidates its list gave
			// its requested model (that model is restored without a key, its candidates serve) and its cooldowns.
			// The candidates are read from the branch the switch restores, not from a sibling branch of the file.
			const targetCandidates = options?.keepModel
				? undefined
				: readModelCandidatesEntry(this.sessionManager.getBranchView());
			this.#restoreRecordedCooldowns();
			let targetModel = explicitModel;
			let migratedThinkingLevel: ConfiguredThinkingLevel | undefined;
			let modelFallbackWarning: string | undefined;
			if (!targetModel && !options?.keepModel && targetModelStrings.length > 0) {
				const restored = await this.#resolveSessionModel(targetModelStrings, targetCandidates);
				if (restored && "refusedSelector" in restored) {
					// A removed provider with no exact migration key refuses a switch into its
					// session even where a UI could report a fallback; reloading the current
					// session keeps the current model, as for any unrestorable saved model.
					if (switchingToDifferentSession) {
						throw new Error(
							`Could not restore model ${restored.refusedSelector}. Use --model to choose a model, or add a retry.fallbackChains key that maps the old selector to the new one.`,
						);
					}
				} else {
					targetModel = restored?.model;
					migratedThinkingLevel = restored?.thinkingLevel;
				}
				if (!targetModel && switchingToDifferentSession) {
					// Like startup resume: never hand the transcript to a model the
					// session did not choose unless a UI can say so.
					if (!this.#allowSessionModelFallback || !cfgRetryModelFallback.get(this.settings)) {
						throw new Error(`Could not restore model ${targetModelStrings[0]}. Use --model to choose a model.`);
					}
					const currentModel = this.model;
					modelFallbackWarning = currentModel
						? `Could not restore model ${targetModelStrings[0]}. Using ${currentModel.provider}/${currentModel.id}`
						: `Could not restore model ${targetModelStrings[0]}. Use --model to choose a model.`;
				}
			}
			// The candidates are the requested model's: the target's list's when the session now requests its model
			// (an explicit model that is not it drops them, as `--model` does at startup); none for a model it keeps.
			if (!options?.keepModel && (targetModel || switchingToDifferentSession)) {
				this.#recovery.modelCandidates =
					targetModel && targetCandidates && areCandidatesOf(targetCandidates, targetModel, this.#modelRegistry)
						? targetCandidates
						: undefined;
			}
			// The first build was read by the departing model; rebuild it for the
			// model this session is about to adopt when that one sizes the archive
			// differently or stands on another compaction boundary.
			if (
				targetModel &&
				(frameDataBytesBudget(targetModel) !== frameDataBytesBudget(this.model) ||
					this.#providerBoundary.readsOtherCompaction(targetModel, this.model))
			) {
				sessionContext = this.buildDisplaySessionContext(targetModel);
			}
			const didReloadConversationChange =
				previousSessionContext !== undefined &&
				didSessionMessagesChange(previousSessionContext.messages, sessionContext.messages);
			this.#rehydrateCheckpointRewindState();

			// As on /new: the outgoing session's background jobs share this agent id, so their
			// results would otherwise land in the resumed transcript. Cancelled after the cwd and
			// model checks, so a rejected switch keeps them, and before hooks hear of the switch,
			// so jobs they start belong to the resumed session. Deliveries are held until now.
			if (switchingToDifferentSession) this.#cancelOwnAsyncJobs(plainTurnAbortReason("stop"));

			this.#reseedCostGate();
			// Emit session_switch event to hooks
			if (this.#extensionRunner) {
				await this.#extensionRunner.emit({
					type: "session_switch",
					reason: "resume",
					previousSessionFile,
				});
			}

			// Persisted once the switch can no longer roll back, below.
			this.agent.replaceMessages(sessionContext.messages);
			this.#reseedTokenRate();
			this.#advisors.resetSessionState({ preserveCost: true });
			this.#todo.syncFromBranch();
			this.#modelMentions.syncFromBranch();
			this.#syncPlanReferenceToBranch();
			if (switchingToDifferentSession) {
				this.#closeAllProviderSessions("session switch");
				this.#providerFallbacks.forget();
			} else if (didReloadConversationChange) {
				this.#closeAllProviderSessions("session reload");
				this.#providerFallbacks.forget();
			}

			if (targetModel) {
				const currentModel = this.model;
				const shouldResetProviderState =
					switchingToDifferentSession ||
					(currentModel !== undefined &&
						(currentModel.provider !== targetModel.provider ||
							currentModel.id !== targetModel.id ||
							currentModel.api !== targetModel.api));
				if (shouldResetProviderState) {
					await this.#setModelWithProviderSessionReset(targetModel);
				} else {
					// A reload of this transcript on the route that serves it writes the requested model only: the
					// router's route stays (its provider state too) until the next run's hook chooses again.
					this.#requestedModel = targetModel;
					this.#requestedRoutePending = false;
					if (!currentModel) await this.#serveRequestedModel();
				}
				// Saved selectors may carry a thinking suffix; compare resolved models.
				const savedModel =
					targetModelStrings.length > 0
						? resolveSessionModelSelector(this.#modelRegistry, targetModelStrings[0])?.model
						: undefined;
				if (explicitModel && !(savedModel && modelsAreEqual(savedModel, targetModel))) {
					this.sessionManager.appendModelChange(`${targetModel.provider}/${targetModel.id}`);
				}
			}
			// The provider fallbacks the session records, now that its model's provider state is set.
			this.#providerFallbacks.sync();

			const model = this.model;
			if (model) {
				const interruptedTurnAbort = createInterruptedTurnAbortMessage(this.sessionManager.getBranch(), {
					api: model.api,
					provider: model.provider,
					model: model.id,
				});
				if (interruptedTurnAbort) {
					this.sessionManager.appendMessage(interruptedTurnAbort);
					sessionContext = this.buildDisplaySessionContext();
					this.agent.replaceMessages(sessionContext.messages);
				}
			}

			const hasThinkingEntry = this.sessionManager.getBranch().some(entry => entry.type === "thinking_level_change");
			const hasServiceTierEntry = this.sessionManager
				.getBranch()
				.some(entry => entry.type === "service_tier_change");
			const defaultThinkingLevel = parseConfiguredThinkingLevel(cfgDefaultThinkingLevel.get(this.settings));
			const configuredServiceTierByFamily = buildServiceTierByFamily(
				cfgTierOpenai.get(this.settings),
				cfgTierAnthropic.get(this.settings),
				cfgTierGoogle.get(this.settings),
			);
			// Restore the thinking selector. Each change persists the configured
			// selector (`auto` or a concrete level), so prefer it: an `auto` session
			// resumes in auto mode (reclassifying the next turn) instead of freezing at
			// the last resolved level. Entries written before the `configured` field
			// existed fall back to the concrete level (legacy pin-on-resume behavior).
			// With no thinking entry, fall back to the global default so fresh sessions
			// still classify their first turn.
			const restoredConfigured = sessionContext.configuredThinkingLevel;
			const restoredThinkingLevel: ConfiguredThinkingLevel | undefined =
				hasThinkingEntry || (defaultThinkingLevel === AUTO_THINKING && sessionContext.thinkingLevel !== "off")
					? restoredConfigured === AUTO_THINKING
						? AUTO_THINKING
						: (sessionContext.thinkingLevel as ThinkingLevel | undefined)
					: defaultThinkingLevel;
			this.#models.restoreThinkingLevel(migratedThinkingLevel ?? restoredThinkingLevel);
			this.#models.restoreServiceTiers(
				hasServiceTierEntry ? (sessionContext.serviceTier ?? {}) : configuredServiceTierByFamily,
			);

			if (switchingToDifferentSession) {
				await this.#memory.resetContextForNewTranscript();
			}
			// The switch has committed: a rolled-back one must not write the target's journal.
			this.#persistRebuiltEvalStateContext(this.agent.state.messages);
			// Even a reload of the same file loaded new entries in place of the ones the cache indexed.
			this.#maintenance.clearPrefixToolCalls();
			if (switchingToDifferentSession || didReloadConversationChange) {
				this.#clearSessionScopedToolState();
			}
			this.#reconnectToAgent();
			try {
				await this.#sessionSwitchReconciler?.();
			} catch (error) {
				logger.warn("Failed to reconcile session mode after switch", {
					targetSessionFile: sessionPath,
					error: String(error),
				});
			}
			// A prompt restored for the session left behind stays with it.
			if (switchingToDifferentSession) this.#tools.leaveRestoredTranscript();
			// A held settings change keeps declaring what the request the loaded branch continues from declared.
			this.#tools.followBranchDeclarations();
			// Refresh the workspace-roots block to match the resumed session's directory set.
			// Wrapped so a rebuild failure (e.g. a gate that intentionally fails in tests)
			// doesn't roll back an otherwise-successful session switch.
			try {
				await this.refreshBaseSystemPrompt();
			} catch (refreshErr) {
				logger.warn("Failed to refresh system prompt after session switch", {
					targetSessionFile: sessionPath,
					error: String(refreshErr),
				});
			}
			// Hand the ledger over to the session that just took over, and only once the
			// switch has committed: an earlier swap would be lost work if any step above
			// rolled it back. The target's own advisor transcripts are the record of what
			// it already spent, so a session with history resumes with its total instead
			// of restarting at zero.
			if (switchingToDifferentSession) {
				const providersBySlug = new Map<string, Set<string>>();
				const costs = await loadAdvisorTranscriptCosts(this.sessionFile, {
					providersBySlug,
					storage: this.sessionManager.getStorage(),
				});
				this.#advisors.restoreCost(costs, providersBySlug);
			}
			this.#bash.finishSessionTransition(bashTransition, true);
			// Keep the old reservations during rollback; the target is committed now,
			// so the snapshotted old queues can no longer be restored.
			this.#releaseTtsrReservations(previousSteeringMessages);
			this.#releaseTtsrReservations(previousFollowUpMessages);
			this.#discardInputReservations(previousSteeringMessages);
			this.#discardInputReservations(previousFollowUpMessages);
			this.#releaseHeldQueuedMessages([...previousSteeringMessages, ...previousFollowUpMessages]);
			if (previousSessionState.sessionId !== this.sessionManager.getSessionId()) {
				this.#notifySessionChangeCallbacks();
			}
			generationChange.settle();
			// Past the rollback window: the records this switch cleared are not coming back, so
			// settle them as newSession does: discard a background delivery's receipt among them, and
			// an end an earlier run left open for a turn one of them promised. Before this point a
			// rollback would restore them and they still wake.
			this.#ircRollbackSnapshots.delete(previousIrcPending);
			this.#settleDiscardedIrcRecords(previousIrcPending);
			if (modelFallbackWarning) {
				if (options?.onModelFallback) options.onModelFallback(modelFallbackWarning);
				else this.emitNotice("warning", modelFallbackWarning);
			}
			return true;
		} catch (error) {
			// A switch an OMP_SESSION_EXCLUSIVE=1 stop refused changed nothing in the manager, which holds the stopped
			// session with every entry, saved or not: putting the snapshot back would drop an entry appended since and
			// mark the file current, so flush and close would report an unsaved turn as saved.
			if (!(error instanceof SessionExclusiveStopError)) this.sessionManager.restoreState(previousSessionState);
			this.#freshProviderSessionId = previousFreshProviderSessionId;
			this.#syncAgentSessionId(previousSessionState.sessionId, false);
			this.#memory.rekeyForCurrentSessionId();
			this.agent.setTools(previousTools);
			// The prompt with what it lists, so the notices compare against what the request carries.
			this.#tools.restoreBasePromptState(previousBasePrompt);
			this.#memory.restoreConversationTracking(previousMemoryTracking);
			this.agent.setSystemPrompt(previousSystemPrompt);
			this.agent.replaceMessages(previousAgentMessages);
			this.agent.replaceQueues(
				this.#releaseHeldQueuedMessages(previousSteeringMessages),
				this.#releaseHeldQueuedMessages(previousFollowUpMessages),
			);
			this.#ircRollbackSnapshots.delete(previousIrcPending);
			this.#irc.restorePending(previousIrcPending);
			this.#sessionGeneration = previousSessionGeneration;
			generationChange.settle();
			// The records are back in the live session, but the abort above ran while the agent was
			// disconnected, so its own stranded-aside drain refused them and nothing else resumes
			// them: they would ride the next unrelated prompt into context, and a record promised a
			// turn would never get one. Hand them to this transition's settle, exactly as a parked
			// aside is handed over (#parkAsideForSessionTransition) — the restored generation tells
			// the resume that the rollback, not a commit, owns them.
			this.#resumeIrcRecordsAfterSessionTransition(previousSessionGeneration);
			this.#pendingNextTurnMessages = previousPendingNextTurnMessages;
			this.#scheduledHiddenNextTurnGeneration = previousScheduledHiddenNextTurnGeneration;
			this.#queuedMessageDrainBlocked = previousQueuedMessageDrainBlocked;
			this.#usagePreflightReadyForNextModelCall = previousUsagePreflightReadyForNextModelCall;
			this.#usagePreflightReadyModel = previousUsagePreflightReadyModel;
			this.#inheritedProviderPromptCacheKey = previousInheritedProviderPromptCacheKey;
			if (previousTaskSiblingCandidate !== undefined) {
				this.sessionManager.setTaskSiblingCandidate(previousTaskSiblingCandidate);
			}
			this.#checkpointState = previousCheckpointState;
			this.#pendingRewindReport = previousPendingRewindReport;
			this.#lastCompletedRewind = previousLastCompletedRewind;
			this.#rewoundToolResultIds = previousRewoundToolResultIds;
			// The try block may have already reached #setModelWithProviderSessionReset
			// for the target session's model, which emits `model_changed` for it.
			// Restoring here bypasses that method (it also resets provider-session
			// state we're already unwinding above), so if the rollback actually
			// changes the model back, emit the corrective event ourselves —
			// otherwise ACP/RPC/TUI keep advertising the never-committed target.
			// Deferred until after restoreThinkingSnapshot below: #emit's listeners
			// (ACP's #handleLifetimeEvent -> #pushConfigOptionUpdate) read
			// session state synchronously before their first await, so emitting
			// here — before the target session's thinking level is unwound —
			// would push a { previousModel, target-session-thinking } config that
			// was never a real session state.
			// The switch did not happen: the requested model, its candidates and the route the router last chose for
			// them come back as one, so the next run's hook chooses from this transcript's inputs again. The exact
			// previous route, not a new choice: a new one would run the switch's provider-state steps this rollback
			// unwinds, and the next run's hook chooses anyway.
			this.#requestedModel = previousRequestedModel;
			this.#requestedRoutePending = previousRequestedRoutePending;
			this.#recovery.modelCandidates = previousCandidates;
			let modelRolledBack = false;
			if (previousModel) {
				const rolledBackModel = this.model;
				this.agent.setModel(previousModel);
				modelRolledBack = !modelsAreEqual(rolledBackModel, previousModel);
			}
			this.#models.restoreThinkingSnapshot(previousThinkingSnapshot);
			this.#models.restoreServiceTiers(previousServiceTierByFamily);
			if (modelRolledBack) {
				this.#emit({ type: "model_changed" });
			}
			this.#todo.syncFromBranch();
			this.#modelMentions.syncFromBranch();
			this.#syncPlanReferenceToBranch();
			this.#advisors.resetAllRuntimes();
			this.#advisors.reattachRecorderFeeds();
			this.#reconnectToAgent();
			try {
				await this.#sessionSwitchReconciler?.();
			} catch (reconcileError) {
				logger.warn("Failed to reconcile session mode after switch rollback", {
					targetSessionFile: sessionPath,
					error: String(reconcileError),
				});
			}
			if (cwdChangeTarget && error !== SESSION_CWD_CHANGE_REJECTED && options?.onCwdChange) {
				let rollbackFailure: string | undefined;
				try {
					if (!(await options.onCwdChange(previousSessionState.cwd, cwdChangeTarget))) {
						rollbackFailure = "cwd rollback was rejected";
					}
				} catch (rollbackError) {
					rollbackFailure = `cwd rollback failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`;
				}
				if (rollbackFailure) {
					this.beginDispose();
					this.#bash.finishSessionTransition(bashTransition, false);
					logger.warn("Failed to restore cwd after session switch", { cwd: previousSessionState.cwd });
					const original = error instanceof Error ? error.message : String(error);
					throw new Error(`${original} (${rollbackFailure}; the process may remain in ${cwdChangeTarget})`);
				}
			}
			this.#bash.finishSessionTransition(bashTransition, false);
			if (error === SESSION_CWD_CHANGE_REJECTED) return false;
			throw error;
		}
	}

	/**
	 * First restorable saved session model, resolved like startup resume: when
	 * none is in the catalog, refresh the discovery-backed providers among them
	 * once and retry, then migrate a removed provider through its model-key chain.
	 * Only migrations override the session's saved thinking level with a selector suffix.
	 * A removed provider that no exact key migrates comes back as `refusedSelector`:
	 * whether that refuses depends on whether the caller switches to another session.
	 * A saved model restores when it has configured auth, or, without a key, when it is the requested model of
	 * `listed`, the candidates the transcript's list gave it: they serve while it has none.
	 */
	async #resolveSessionModel(
		selectors: readonly string[],
		listed?: ModelCandidates,
	): Promise<{ model: Model; thinkingLevel?: ConfiguredThinkingLevel } | { refusedSelector: string } | undefined> {
		const restore = (selector: string): { model: Model } | undefined => {
			const restored = resolveSessionModelSelector(this.#modelRegistry, selector);
			if (restored) return { model: restored.model };
			if (listed === undefined) return undefined;
			const unkeyed = resolveSessionModelSelector(this.#modelRegistry, selector, { requireAuth: false });
			return unkeyed && areCandidatesOf(listed, unkeyed.model, this.#modelRegistry)
				? { model: unkeyed.model }
				: undefined;
		};
		const resolve = (): { model: Model } | undefined => {
			for (const selector of selectors) {
				const restored = restore(selector);
				if (restored) return restored;
				// Do not let an older saved role bypass a retired preferred selector.
				// Apply its migration only after the discovery pass below settles.
				if (resolveRetiredSessionModel(this.#modelRegistry, this.settings, selector).kind !== "present") {
					return undefined;
				}
			}
			return undefined;
		};
		const restored = resolve();
		if (restored) return restored;
		const providers = sessionModelDiscoveryProviders(
			this.#modelRegistry,
			selectors,
			disabledProviderIds(this.settings),
		);
		for (const selector of selectors) {
			for (const provider of retiredSessionModelMigrationProviders(this.#modelRegistry, this.settings, selector)) {
				providers.add(provider);
			}
		}
		if (providers.size > 0) {
			await this.#modelRegistry.refreshDiscoverableProviders(providers, "online-if-uncached");
			const discovered = resolve();
			if (discovered) return discovered;
		}
		for (const selector of selectors) {
			const restored = restore(selector);
			if (restored) return restored;
			const resolution = resolveRetiredSessionModel(this.#modelRegistry, this.settings, selector);
			if (resolution.kind === "present") continue;
			if (resolution.kind === "refused") return { refusedSelector: selector };
			return resolution;
		}
		return undefined;
	}

	/**
	 * Create a branch from a specific entry.
	 * Emits before_branch/branch session events to hooks.
	 *
	 * @param entryId ID of the entry to branch from
	 * @returns Object with:
	 *   - selectedText: The text of the selected user message (for editor pre-fill)
	 *   - selectedImages: Image attachments of the selected user message (for editor draft restore)
	 *   - cancelled: True if a hook cancelled the branch
	 */
	async branch(entryId: string): Promise<{
		selectedText: string;
		selectedImages: ImageContent[];
		cancelled: boolean;
	}> {
		const queued = this.#enterSessionTransition(() => this.branch(entryId));
		if (queued) return queued;
		using _transition = this.#beginSessionTransition();
		const selectedEntry = this.sessionManager.getEntry(entryId);

		if (selectedEntry?.type !== "message" || selectedEntry.message.role !== "user") {
			throw new Error("Invalid entry ID for branching");
		}

		const selectedText = this.#extractUserMessageText(selectedEntry.message.content);
		const selectedImages = this.#extractUserMessageImages(selectedEntry.message.content);
		const completed = await this.#branchIntoNewSession("branch", entryId, selectedEntry.parentId);
		return { selectedText, selectedImages, cancelled: !completed };
	}

	/**
	 * The session's transcript was copied into another session file under a new id, which the conversation goes on in
	 * (a whole-session fork, a fork or branch at an entry, a `/btw` branch, a move off a file another process writes):
	 * every copy path follows it the same way. The records of a change the prompt withholds follow it
	 * ({@link SessionTools.followTranscriptCopy}), and, where `imageDrops` holds the image drops the session
	 * recorded before a copy of part of it, those of the conversations the copy holds ({@link carryImageDrops}).
	 */
	#followSessionCopy(fromSessionId: string, imageDrops?: ReadonlyMap<string, RecordedImageDrop>): void {
		this.#tools.followTranscriptCopy(fromSessionId);
		if (imageDrops && imageDrops.size > 0) {
			const messages = this.#providerBoundary.buildDisplaySessionContext(this.model).messages;
			carryImageDrops(this.sessionManager, imageDrops, convertToLlm(messages));
		}
	}

	/**
	 * Shared {@link branch}/{@link fork}(entryId) transition: moves the live session onto a
	 * new session file holding the root-to-`leafId` path (an empty one when `leafId` is
	 * null), emitting `session_before_branch`/`session_branch` with `reason` for `entryId`.
	 * `copyArtifacts` goes to {@link SessionManager.createBranchedSession}; `requireIdleFor`
	 * refuses with {@link SessionBusyError} naming that action unless the session is idle.
	 * @returns false when a `session_before_branch` hook cancelled
	 */
	async #branchIntoNewSession(
		reason: "branch" | "fork",
		entryId: string,
		leafId: string | null,
		options?: { copyArtifacts?: boolean; requireIdleFor?: string },
	): Promise<boolean> {
		const previousSessionFile = this.sessionFile;
		const previousSessionId = this.sessionManager.getSessionId();
		const requireIdleFor = options?.requireIdleFor;
		if (requireIdleFor) this.#assertIdleForSnapshot(requireIdleFor);
		let skipConversationRestore = false;

		// Emit session_before_branch event (can be cancelled)
		if (this.#extensionRunner?.hasHandlers("session_before_branch")) {
			const result = (await this.#extensionRunner.emit({
				type: "session_before_branch",
				reason,
				entryId,
			})) as SessionBeforeBranchResult | undefined;

			if (result?.cancel) {
				return false;
			}
			skipConversationRestore = result?.skipConversationRestore ?? false;
			// A turn or user command may have started while the hook awaited.
			if (requireIdleFor) this.#assertIdleForSnapshot(requireIdleFor);
		}

		await this.#bash.flushPending();
		// Flush pending writes before branching
		await this.sessionManager.flush();
		// Last refusal point. Nothing below is rolled back when the transition stops, so an
		// idle-only snapshot refuses here, after the flush awaits but before any state of the
		// old session (pending messages, auto-learn capture) is discarded.
		if (requireIdleFor) this.#assertIdleForSnapshot(requireIdleFor);

		// Clear pending messages (bound to old session state)
		this.#pendingNextTurnMessages = [];
		this.#scheduledHiddenNextTurnGeneration = undefined;
		this.#queuedMessageDrainBlocked = false;
		this.#usagePreflightReadyForNextModelCall = false;

		const bashTransition = this.#bash.beginSessionTransition();
		this.#abortAutolearnCapture();
		await this.#drainAutolearnCapture();

		let sessionTransitioned = false;
		let advisorRecordersDetached = false;
		// The image drops the session records before the copy, which may sit off the copied path.
		let imageDrops: ReadonlyMap<string, RecordedImageDrop> | undefined;
		try {
			advisorRecordersDetached = true;
			await this.#advisors.drainAndDetachRecorders();
			try {
				// A prompt admitted during the drain awaits above belongs to the history
				// being replaced; the generation bump drops its pending setup.
				this.#promptGeneration++;
				if (!leafId) {
					const title = this.sessionManager.getSessionName();
					const titleSource = this.sessionManager.titleSource;
					await this.sessionManager.newSession({ parentSession: previousSessionFile });
					if (title) await this.sessionManager.setSessionName(title, titleSource);
				} else {
					imageDrops = recordedImageDrops(this.sessionManager.getEntries());
					this.sessionManager.createBranchedSession(leafId, { copyArtifacts: options?.copyArtifacts });
				}
				this.#bash.markSessionTransition(bashTransition);
				this.#advisors.clearCost();
				sessionTransitioned = true;
			} finally {
				// Both manager calls replace the old entries before they write the new journal, so
				// release what the cache indexed from them even when that write fails.
				this.#maintenance.clearPrefixToolCalls();
				this.#bash.finishSessionTransition(bashTransition, sessionTransitioned);
			}
			// As on a switch: the outgoing session's background jobs share this agent id, so their
			// results would otherwise land in the new transcript (their deliveries wait while the
			// transition runs). They are cancelled once the new session exists, so a work pool this
			// stops records its discards in the session the user goes on with, which kept the pool's
			// spawn records, as well as in the one it left. Only a delivery waits: on the empty-session
			// path (a branch from a user message that is the session's first entry) the manager's
			// `newSession` and `setSessionName` await after the swap, so a record a running job or cell
			// appends in that window, such as a pool's spawn record or an eval cell's handover record,
			// goes into the new session.
			this.#cancelOwnAsyncJobs(plainTurnAbortReason("stop"));
			this.#clearSessionScopedToolState();
			this.#rehydrateCheckpointRewindState();
			this.#todo.syncFromBranch();
			this.#modelMentions.syncFromBranch();
			this.#syncPlanReferenceToBranch();
			this.#freshProviderSessionId = undefined;
			this.#clearInheritedProviderPromptCacheKey();
			this.#syncAgentSessionId();
			// A copy of the path goes on with the conversation, and so do the session's records that sat off it: those of
			// a change its prompt withholds, and the image drops of the conversations it holds.
			if (leafId) this.#followSessionCopy(previousSessionId, imageDrops);
			this.#memory.rekeyForCurrentSessionId();
			await this.#memory.resetContextForNewTranscript();

			// Reload messages from entries (works for both file and in-memory mode)
			const sessionContext = this.buildDisplaySessionContext();

			// Emit session_branch event to hooks (after branch completes)
			if (this.#extensionRunner) {
				await this.#extensionRunner.emit({
					type: "session_branch",
					reason,
					previousSessionFile,
				});
			}

			if (!skipConversationRestore) {
				this.replaceMessagesFromSessionContext(sessionContext.messages);
				// A held settings change keeps declaring what the request the new file continues from declared.
				this.#tools.followBranchDeclarations();
				this.#advisors.resetSessionState();
				this.#closeCodexProviderSessionsForHistoryRewrite();
			}

			this.#advisors.reattachRecorderFeeds();
			advisorRecordersDetached = false;
			await this.#reconcileModeAfterTransition();
			return true;
		} finally {
			if (advisorRecordersDetached) {
				if (sessionTransitioned) this.#advisors.resetSessionState();
				else this.#advisors.reattachRecorderFeeds();
			}
		}
	}

	/** Promotes a completed /btw answer from the explicitly authorized session and leaf. */
	async branchFromBtw(
		question: string,
		assistantMessage: AssistantMessage,
		leafId: string,
		sessionId: string,
		images?: ImageContent[],
	): Promise<{ cancelled: boolean; sessionFile: string | undefined }> {
		const queued = this.#enterSessionTransition(() =>
			this.branchFromBtw(question, assistantMessage, leafId, sessionId, images),
		);
		if (queued) return queued;
		using _transition = this.#beginSessionTransition();
		const previousSessionFile = this.sessionFile;
		if (!this.sessionManager.getSessionFile()) {
			throw new Error("Cannot branch /btw: session is not persisted");
		}

		if (!leafId || this.sessionManager.getSessionId() !== sessionId || this.sessionManager.getLeafId() !== leafId) {
			throw new Error("Cannot branch /btw: session changed since /btw started");
		}

		this.#assertIdleForSnapshot("branch /btw");

		if (this.#extensionRunner?.hasHandlers("session_before_branch")) {
			const result = (await this.#extensionRunner.emit({
				type: "session_before_branch",
				reason: "btw",
				// The newest entry the copy keeps under its own id: a label at the leaf is re-created under a new one.
				entryId: newestCopiedEntryId(this.sessionManager.getBranch(leafId)) ?? leafId,
			})) as SessionBeforeBranchResult | undefined;

			if (result?.cancel) {
				return { cancelled: true, sessionFile: previousSessionFile };
			}
		}

		if (this.sessionManager.getSessionId() !== sessionId || this.sessionManager.getLeafId() !== leafId) {
			throw new Error("Cannot branch /btw: session changed since /btw started");
		}

		// The promoted question gets a prompt's image handling, description included.
		const promotedImages = await this.#normalizeImagesForModel(images);
		const imageDescriptionNotice = promotedImages?.length
			? await this.#buildImageDescriptionNotice(promotedImages)
			: undefined;

		await withTimeout(
			this.#cancelPostPromptTasks(plainTurnAbortReason("stop")),
			POST_PROMPT_DRAIN_TIMEOUT_MS,
			"Timed out draining post-prompt tasks before /btw branch",
		);
		this.#assertIdleForSnapshot("branch /btw");

		this.#pendingNextTurnMessages = [];
		this.#scheduledHiddenNextTurnGeneration = undefined;
		this.#releaseQueuedInputReservations();
		this.agent.replaceQueues([], []);
		this.#queuedMessageDrainBlocked = false;
		this.#usagePreflightReadyForNextModelCall = false;
		await this.#bash.flushPending();
		await this.sessionManager.flush();
		const bashTransition = this.#bash.beginSessionTransition();
		this.#abortAutolearnCapture();
		await this.#drainAutolearnCapture();

		let sessionTransitioned = false;
		let advisorRecordersDetached = false;
		// The image drops the session records before the copy, which may sit off the copied path.
		let imageDrops: ReadonlyMap<string, RecordedImageDrop> | undefined;
		try {
			advisorRecordersDetached = true;
			await this.#advisors.drainAndDetachRecorders();
			try {
				if (this.sessionManager.getSessionId() !== sessionId || this.sessionManager.getLeafId() !== leafId) {
					throw new Error("Cannot branch /btw: session changed since /btw started");
				}
				// A prompt may have been admitted during the flush/drain awaits
				// after the idle check. It still belongs to the pre-branch context.
				this.#promptGeneration++;
				imageDrops = recordedImageDrops(this.sessionManager.getEntries());
				this.sessionManager.createBranchedSession(leafId);
				this.#bash.markSessionTransition(bashTransition);
				this.#advisors.clearCost();
				sessionTransitioned = true;
			} finally {
				// The manager replaces the old entries before it writes the new journal, so release
				// what the cache indexed from them even when that write fails.
				this.#maintenance.clearPrefixToolCalls();
				this.#bash.finishSessionTransition(bashTransition, sessionTransitioned);
			}
			// As in {@link #branchIntoNewSession}: cancelled once the new session exists. Before the
			// branch, a work pool this stops would append its discards to the leaf this branch is
			// pinned to, and the branch would refuse the changed session.
			this.#cancelOwnAsyncJobs(plainTurnAbortReason("stop"));

			this.#clearSessionScopedToolState();

			this.#rehydrateCheckpointRewindState();
			if (imageDescriptionNotice) this.sessionManager.appendMessage(imageDescriptionNotice);
			this.sessionManager.appendMessage({
				role: "user",
				content: [{ type: "text", text: question }, ...(promotedImages ?? [])],
				attribution: "user",
				timestamp: Date.now(),
			});
			this.sessionManager.appendMessage(sanitizeAssistantForReparentedHistory(assistantMessage));
			this.#todo.syncFromBranch();
			this.#modelMentions.syncFromBranch();
			this.#freshProviderSessionId = undefined;
			this.#syncAgentSessionId();
			// The conversation goes on in the copy, and so do the session's records that sat off the copied path, as on
			// a fork at an entry.
			this.#followSessionCopy(sessionId, imageDrops);
			this.#memory.rekeyForCurrentSessionId();
			await this.#memory.resetContextForNewTranscript();

			const sessionContext = this.buildDisplaySessionContext();

			if (this.#extensionRunner) {
				await this.#extensionRunner.emit({
					type: "session_branch",
					reason: "btw",
					previousSessionFile,
				});
			}

			this.replaceMessagesFromSessionContext(sessionContext.messages);
			this.#advisors.resetSessionState();
			this.#closeCodexProviderSessionsForHistoryRewrite();
			advisorRecordersDetached = false;
			await this.#reconcileModeAfterTransition();

			return { cancelled: false, sessionFile: this.sessionFile };
		} finally {
			if (advisorRecordersDetached) {
				if (sessionTransitioned) this.#advisors.resetSessionState();
				else this.#advisors.reattachRecorderFeeds();
			}
		}
	}

	// =========================================================================
	// Tree Navigation
	// =========================================================================

	/**
	 * Navigate to a different node in the session tree.
	 * Unlike branch() which creates a new session file, this stays in the same file.
	 *
	 * @param targetId The entry ID to navigate to
	 * @param options.summarize Whether user wants to summarize abandoned branch
	 * @param options.customInstructions Custom instructions for summarizer
	 * @returns Result with editorText/editorImages (if user message) and cancelled status
	 */
	async navigateTree(
		targetId: string,
		options: {
			summarize?: boolean;
			customInstructions?: string;
			/**
			 * Opts into the two-phase `ask` toolResult re-answer protocol
			 * (issue #5642): set only by the interactive `/tree` selector, which
			 * knows how to re-open the picker on `reopenAsk` and complete the
			 * navigation with `reanswerAskResult`. Every other public caller
			 * (extensions, hooks, ACP, session-extension actions) leaves this
			 * unset and gets the pre-#5642 plain leaf move onto `ask`
			 * toolResults instead — they have no picker to re-open and would
			 * otherwise report a successful no-op navigation (roboomp review on
			 * #5895).
			 */
			allowAskReopen?: boolean;
			/**
			 * Completes an in-progress `ask` re-answer (issue #5642): the caller
			 * already received `reopenAsk` from a prior call on the same
			 * `targetId`, re-opened the picker, and is handing back the fresh
			 * answer. Branches a new toolResult sibling instead of landing on
			 * the original one.
			 */
			reanswerAskResult?: AgentToolResult<AskToolDetails>;
			/**
			 * Refuse with {@link SessionBusyError} when work started while the hooks
			 * or the branch summary were awaited, before any tree change is made.
			 */
			requireIdle?: boolean;
			/** `"outside"` when a person (`/tree`) or an RPC client asked for this move; see {@link InputOrigin}. */
			origin?: InputOrigin;
		} = {},
	): Promise<NavigateTreeResult> {
		// Public and called by hosts directly (ACP, RPC, an extension's context): its branch summary is this
		// tree's model call, in its scope, so another tree's hold does not take it for a call made outside every
		// session.
		return this.#inLogContext(() => this.#navigateTreeInScope(targetId, options));
	}

	async #navigateTreeInScope(
		targetId: string,
		options: NonNullable<Parameters<AgentSession["navigateTree"]>[1]>,
	): Promise<NavigateTreeResult> {
		const queued = this.#enterSessionTransition(() => this.navigateTree(targetId, options));
		if (queued) return queued;
		using _transition = this.#beginSessionTransition();
		await this.#bash.flushPending();
		const oldLeafId = this.sessionManager.getLeafId();

		const targetEntry = this.sessionManager.getEntry(targetId);
		if (!targetEntry) {
			throw new Error(`Entry ${targetId} not found`);
		}
		const targetIsAskResult =
			targetEntry.type === "message" &&
			targetEntry.message.role === "toolResult" &&
			targetEntry.message.toolName === "ask";
		const targetIsUserMessage = targetEntry.type === "message" && targetEntry.message.role === "user";

		// No-op if already at target — except for a user message, which always
		// rewinds PAST itself (leaf → parent, text → editor), so a leaf user
		// prompt (turn aborted before any assistant reply) is still a real move
		// — and except mid-flight through the `ask` re-answer protocol (issue
		// #5642): a probe or completion call can legitimately target the
		// *current* leaf (e.g. the user interrupted right after answering
		// `ask`, before a follow-up assistant message landed, or another caller
		// navigated straight onto the ask result), and must still return
		// `reopenAsk` / branch the new answer instead of silently reporting a
		// no-op (chatgpt-codex review on #5895).
		if (targetId === oldLeafId && !targetIsUserMessage && !(options.allowAskReopen && targetIsAskResult)) {
			return { cancelled: false };
		}

		// Model required for summarization
		if (options.summarize && !this.model) {
			throw new Error("No model available for summarization");
		}

		// `ask` toolResult, first pass: hand control back to the caller to
		// re-open the picker instead of landing on the stale answer in place.
		// Nothing is mutated here — see the `reanswerAskResult` branch below for
		// the actual sibling-branch construction once the caller has an answer.
		// Gated on `allowAskReopen` — callers that don't understand `reopenAsk`
		// fall straight through to the plain leaf move below instead of
		// reporting a successful no-op (roboomp review on #5895).
		if (
			options.allowAskReopen &&
			!options.reanswerAskResult &&
			targetEntry.type === "message" &&
			targetEntry.message.role === "toolResult" &&
			targetEntry.message.toolName === "ask"
		) {
			const toolCallId = targetEntry.message.toolCallId;
			const html = this.#recoverAskReanswerHtml(targetEntry.parentId, toolCallId);
			if (html !== undefined) {
				return { cancelled: false, reopenAsk: { toolCallId, html } };
			}
			// Original arguments couldn't be recovered (corrupted/legacy session
			// data) — fall through to a plain leaf move so navigation still works.
		}

		// Collect entries to summarize (from old leaf to common ancestor). For an
		// `ask` re-answer completion, the branch point is `targetEntry.parentId`
		// (the new sibling toolResult lands there, not on `targetId`) — anchor
		// the collection there too, or the old answer entry is neither on the
		// new branch nor included in the summary (chatgpt-codex review on
		// #5895).
		const summaryAnchorId =
			options.reanswerAskResult !== undefined &&
			targetEntry.type === "message" &&
			targetEntry.message.role === "toolResult" &&
			targetEntry.message.toolName === "ask" &&
			targetEntry.parentId !== null
				? targetEntry.parentId
				: targetId;
		const { entries: entriesToSummarize, commonAncestorId } = collectEntriesForBranchSummary(
			this.sessionManager,
			oldLeafId,
			summaryAnchorId,
		);

		// Prepare event data
		const preparation: TreePreparation = {
			targetId,
			oldLeafId,
			commonAncestorId,
			entriesToSummarize,
			userWantsSummary: options.summarize ?? false,
		};

		// Set up abort controller for summarization
		this.#branchSummaryAbortController = new AbortController();
		let hookSummary: { summary: string; details?: unknown } | undefined;
		let fromExtension = false;

		// Emit session_before_tree event
		if (this.#extensionRunner?.hasHandlers("session_before_tree")) {
			const result = (await this.#extensionRunner.emit({
				type: "session_before_tree",
				preparation,
				signal: this.#branchSummaryAbortController.signal,
			})) as SessionBeforeTreeResult | undefined;

			if (result?.cancel) {
				return { cancelled: true };
			}

			if (result?.summary && options.summarize) {
				hookSummary = result.summary;
				fromExtension = true;
			}
		}

		// Run default summarizer if needed
		let summaryText: string | undefined;
		let summaryDetails: unknown;
		if (options.summarize && entriesToSummarize.length > 0 && !hookSummary) {
			// The summary starts from the requested model, as the next run does, and is built for the route chosen
			// for it before anything is built.
			const { route: model } = await this.#chooseConversationSideRoute(this.#branchSummaryAbortController.signal);
			const apiKey = await this.#modelRegistry.getApiKey(model, this.sessionId);
			if (!apiKey) {
				throw new Error(`No API key for ${model.provider}`);
			}
			const result = await generateBranchSummary(entriesToSummarize, {
				model,
				apiKey: this.#modelRegistry.resolver(model, this.sessionId),
				signal: this.#branchSummaryAbortController.signal,
				customInstructions: this.#obfuscateTextForProvider(options.customInstructions),
				reserveTokens: cfgBranchSummaryReserveTokens.get(this.settings),
				metadata: this.agent.metadataForProvider(model.provider),
				convertToLlm: messages => filterAppendOnlyMessages(this.#convertToLlmForSideRequest(messages), model),
				telemetry: resolveTelemetry(this.agent.telemetry, this.sessionId),
				// Same per-provider concurrency cap rationale as the compaction
				// path above (chatgpt-codex review on #3751).
				completeImpl: async (requestModel, requestContext, requestOptions) => {
					const stream = await this.#sideStreamFn(requestModel, requestContext, requestOptions);
					return stream.result();
				},
			});
			this.#branchSummaryAbortController = undefined;
			if (result.aborted) {
				return { cancelled: true, aborted: true };
			}
			if (result.error) {
				throw new Error(result.error);
			}
			summaryText = result.summary;
			summaryDetails = {
				readFiles: result.readFiles || [],
				modifiedFiles: result.modifiedFiles || [],
			};
		} else if (hookSummary) {
			summaryText = hookSummary.summary;
			summaryDetails = hookSummary.details;
		}

		// A run admitted during the hook or summary awaits would keep writing into the branch the leaf leaves.
		if (options.requireIdle) this.#assertIdleForSnapshot("navigate the session tree");

		// All cancellation/no-op exits are behind us. Invalidate prompt setup
		// admitted on the abandoned branch before committing any tree changes.
		this.#promptGeneration++;

		// Determine the new leaf position based on target type
		let newLeafId: string | null;
		let editorText: string | undefined;
		let editorImages: ImageContent[] | undefined;
		// Set when the second-pass `ask` re-answer branch below actually commits a
		// new sibling answer — the trigger for resuming the agent afterwards so the
		// model consumes it, mirroring a live `ask` completion (issue #6483).
		let isAskReanswerCompletion = false;

		if (isTranscriptEntry(targetEntry) && isUserRequestEntry(targetEntry)) {
			// User request (plain prompt, or a user-invoked skill/collab prompt): leaf = parent
			// (null if root), the draft the user typed goes back to the editor with its images.
			newLeafId = targetEntry.parentId;
			editorText = userTurnDraft(targetEntry);
			const request = transcriptEntryMessage(targetEntry);
			const targetImages =
				request && (request.role === "user" || request.role === "custom")
					? this.#extractUserMessageImages(request.content)
					: [];
			if (targetImages.length > 0) editorImages = targetImages;
		} else if (targetEntry.type === "custom_message" && targetEntry.customType !== SKILL_PROMPT_MESSAGE_TYPE) {
			// Other custom message: leaf = parent (null if root), text goes to editor
			newLeafId = targetEntry.parentId;
			editorText =
				typeof targetEntry.content === "string"
					? targetEntry.content
					: targetEntry.content
							.filter((c): c is { type: "text"; text: string } => c.type === "text")
							.map(c => c.text)
							.join("");
		} else if (
			targetEntry.type === "message" &&
			targetEntry.message.role === "toolResult" &&
			targetEntry.message.toolName === "ask" &&
			options.reanswerAskResult
		) {
			// `ask` toolResult, second pass: the caller re-opened the picker and
			// is handing back a fresh answer. Branch a *new* sibling toolResult
			// off the same `ask` toolCall instead of reusing `targetId` — the
			// original answer's branch stays reachable (issue #5642).
			const reanswer = options.reanswerAskResult;
			const toolResultMessage: ToolResultMessage = {
				role: "toolResult",
				toolCallId: targetEntry.message.toolCallId,
				toolName: "ask",
				content: reanswer.content,
				details: reanswer.details,
				isError: reanswer.isError === true,
				timestamp: Date.now(),
			};
			// The new sibling answer itself becomes the leaf below (`branch(newLeafId)`),
			// so it must not record the pre-navigation leaf as its own.
			newLeafId = this.sessionManager.appendMessageToBranch(toolResultMessage, targetEntry.parentId, {
				preserveActiveLeaf: false,
			});
			isAskReanswerCompletion = true;
		} else {
			// Non-user message (or an agent/autoload skill-prompt injection): land the
			// leaf on the selected node so it stays on the active branch. Injected skill
			// prompts must not be re-editable — their content is a large expanded body,
			// not a user turn (issue #5374).
			newLeafId = targetId;
		}

		// Switch leaf (with or without summary)
		// Summary is attached at the navigation target position (newLeafId), not the old branch
		const bashTransition = this.#bash.beginSessionTransition();
		let summaryEntry: BranchSummaryEntry | undefined;
		let branchTransitioned = false;
		try {
			if (summaryText) {
				// Create summary at target position (can be null for root)
				const summaryId = this.sessionManager.branchWithSummary(
					newLeafId,
					summaryText,
					summaryDetails,
					fromExtension,
				);
				summaryEntry = this.sessionManager.getEntry(summaryId) as BranchSummaryEntry;
			} else if (newLeafId === null) {
				this.sessionManager.resetLeaf();
			} else {
				this.sessionManager.branch(newLeafId);
			}
			this.#bash.markSessionTransition(bashTransition);
			branchTransitioned = true;
		} finally {
			this.#bash.finishSessionTransition(bashTransition, branchTransitioned);
		}

		// Update agent state — build display context to populate agent messages.
		const stateContext = this.sessionManager.buildSessionContext({
			maxFrameDataBytes: frameDataBytesBudget(this.model),
			model: this.model,
		});
		const displayContext = this.#withEvalStateContext(deobfuscateSessionContext(stateContext, this.#obfuscator));
		this.replaceMessagesFromSessionContext(displayContext.messages);
		this.#rehydrateCheckpointRewindState();
		this.#advisors.resetSessionState({ preserveCost: true });
		this.#todo.syncFromBranch();
		this.#modelMentions.syncFromBranch();
		this.#syncPlanReferenceToBranch();
		// A held settings change keeps declaring what the request the branch continues from declared.
		this.#tools.followBranchDeclarations();
		this.#closeCodexProviderSessionsForHistoryRewrite();

		this.#branchSummaryAbortController = undefined;

		// Report a committed `ask` re-answer so the interactive caller can resume
		// the agent via `resumeAfterAskReanswer()` *after* rebuilding its
		// transcript. Scheduling the continue here instead would start a fresh
		// streaming turn whose `agent_start`/`turn_start` events could render
		// against the stale pre-rebuild UI and then be clobbered by the caller's
		// `renderInitialMessages(...)` (issue #6483). Plain leaf moves and the
		// read-only `reopenAsk` probe leave the flag unset.

		// Emit session_tree event; only handlers can mutate session entries, so skip
		// the emit and the context rebuild when no handlers are registered (mirrors
		// the session_before_tree guard above).
		if (this.#extensionRunner?.hasHandlers("session_tree")) {
			await this.#extensionRunner.emit({
				type: "session_tree",
				newLeafId: this.sessionManager.getLeafId(),
				oldLeafId,
				summaryEntry,
				fromExtension: summaryText ? fromExtension : undefined,
			});
			const rawContext = this.sessionManager.buildSessionContext({
				maxFrameDataBytes: frameDataBytesBudget(this.model),
				model: this.model,
			});
			return {
				editorText,
				editorImages,
				cancelled: false,
				summaryEntry,
				sessionContext: rawContext,
				askReanswerCommitted: isAskReanswerCompletion,
			};
		}
		return {
			editorText,
			editorImages,
			cancelled: false,
			summaryEntry,
			sessionContext: stateContext,
			askReanswerCommitted: isAskReanswerCompletion,
		};
	}

	/**
	 * Resume the agent after the interactive `/tree` caller has committed an
	 * `ask` re-answer (`navigateTree` returned `askReanswerCommitted`) and
	 * rebuilt its transcript. Mirrors how a live `ask` completion drives a
	 * follow-up turn, but is deferred to the caller so the resumed turn renders
	 * against the rebuilt UI rather than the stale pre-navigation transcript
	 * (issue #6483). The scheduled continue honors the same disposed/compacting
	 * guards as every other post-prompt continuation.
	 */
	resumeAfterAskReanswer(): void {
		this.#scheduleAgentContinue({ source: "ask-reanswer" });
	}

	/**
	 * Look up the `ask` toolCall's persisted `arguments` and validate them
	 * back into its form `html`, for `/tree` `ask` re-answer (issue #5642). Walks
	 * up from the toolResult's parent past any interleaved ancestor entries
	 * — sibling toolResults from other tool calls in the same turn (`ask`
	 * runs `exclusive`, which only serializes *execution*, not persistence
	 * order — roboomp review on #5895), and bookkeeping entries such as the
	 * `tool_execution_start` custom entry `#recordToolExecutionStart()`
	 * appends before every toolResult in real persisted sessions (chatgpt-codex
	 * review on #5895) — until it finds the assistant entry that actually
	 * emitted `toolCallId`. Stops at a `user` message (turn boundary) or a
	 * dead end. Returns `undefined` when no ancestor entry holds a matching
	 * `ask` toolCall, or the arguments can't be resolved — the caller falls
	 * back to a plain leaf move rather than opening a picker with bad data.
	 */
	#recoverAskReanswerHtml(parentId: string | null, toolCallId: string): string | undefined {
		let current = parentId;
		while (current !== null) {
			const entry = this.sessionManager.getEntry(current);
			if (!entry) return undefined;
			if (entry.type === "message") {
				if (entry.message.role === "assistant") {
					const toolCall = entry.message.content.find(
						(block): block is AgentToolCall => block.type === "toolCall" && block.id === toolCallId,
					);
					if (!toolCall) return undefined;
					if (toolCall.name !== "ask") return undefined;
					const args = this.#obfuscator?.hasSecrets()
						? deobfuscateToolArguments(this.#obfuscator, toolCall.arguments)
						: toolCall.arguments;
					return recoverAskHtml(args);
				}
				if (entry.message.role === "user") return undefined;
			}
			current = entry.parentId;
		}
		return undefined;
	}

	/**
	 * Build a standalone `AgentToolContext` for running `AskTool.execute()`
	 * outside a normal agent turn, for `/tree` `ask` re-answer (issue #5642).
	 * `SelectorController` has no reachable `ToolContextStore` (that store is
	 * built inside `sdk.ts` and never threaded through to mode controllers),
	 * so this mirrors `refreshMCPTools()`'s `getCustomToolContext` factory
	 * with real session state instead of a `{ ... } as unknown as
	 * AgentToolContext` cast that could silently compile with an incomplete
	 * context (roboomp review on #5895) — every `CustomToolContext` field is
	 * backed by live session state, so a future required field fails to
	 * compile here instead of surfacing as `undefined` at runtime.
	 */
	buildAskReanswerContext(uiContext: ExtensionUIContext): AgentToolContext {
		return {
			sessionManager: this.sessionManager,
			modelRegistry: this.#modelRegistry,
			model: this.model,
			isIdle: () => !this.isStreaming,
			hasQueuedMessages: () => this.queuedMessageCount > 0,
			abort: () => {
				this.agent.abort(plainTurnAbortReason("stop"));
			},
			settings: this.settings,
			ui: uiContext,
			hasUI: true,
		};
	}

	/**
	 * Get all user messages from session for branch selector.
	 */
	getUserMessagesForBranching(): Array<{ entryId: string; text: string }> {
		const entries = this.sessionManager.getEntries();
		const result: Array<{ entryId: string; text: string }> = [];

		for (const entry of entries) {
			if (entry.type !== "message") continue;
			if (entry.message.role !== "user") continue;

			const text = this.#extractUserMessageText(entry.message.content);
			if (text) {
				result.push({ entryId: entry.id, text });
			}
		}

		return result;
	}

	#extractUserMessageText(content: string | Array<{ type: string; text?: string }>): string {
		if (typeof content === "string") return content;
		if (Array.isArray(content)) {
			return content
				.filter((c): c is { type: "text"; text: string } => c.type === "text")
				.map(c => c.text)
				.join("");
		}
		return "";
	}

	/** Image parts of a stored user request, in submission order — index N-1 backs the
	 *  `[Image #N]` marker in the message text, so restoring them alongside the text keeps
	 *  positional markers resolvable on resubmit. */
	#extractUserMessageImages(content: UserMessage["content"] | CustomMessage["content"]): ImageContent[] {
		if (!Array.isArray(content)) return [];
		return content.filter((c): c is ImageContent => c.type === "image");
	}

	/**
	 * Get session statistics.
	 */
	getSessionStats(): SessionStats {
		return this.#stats.getSessionStats();
	}

	#goalUsage(): GoalTokenUsage {
		const { input, output, cacheRead, cacheWrite } = this.#stats.getTokenTotals();
		return { input, output, cacheRead, cacheWrite };
	}

	/**
	 * Get current context usage statistics.
	 * Uses the last assistant message's usage data when available,
	 * otherwise estimates tokens for all messages.
	 */
	getContextBreakdown(options?: {
		contextWindow?: number;
		pendingMessages?: AgentMessage[];
	}): ContextUsageBreakdown | undefined {
		return this.#stats.getContextBreakdown(options);
	}

	getContextUsage(options?: { contextWindow?: number }): ContextUsage | undefined {
		return this.#stats.getContextUsage(options);
	}

	/**
	 * Monotonic counter that changes whenever the in-flight pending context
	 * snapshot is set or cleared. Status-line context memoization keys on this so
	 * a value computed mid-turn cannot persist after the turn ends/aborts.
	 */
	get contextUsageRevision(): number {
		return this.#stats.revision;
	}

	async fetchUsageReports(signal?: AbortSignal): Promise<UsageReport[] | null> {
		const authStorage = this.#modelRegistry.authStorage;
		if (!authStorage.usage.reports) return null;
		const reports = await authStorage.usage.reports({
			baseUrlResolver: provider => {
				if (provider === "google-antigravity") {
					const mode = cfgProvidersAntigravityEndpoint.get(this.settings);
					if (mode === "sandbox") {
						return "https://daily-cloudcode-pa.sandbox.googleapis.com";
					} else if (mode === "production") {
						return "https://daily-cloudcode-pa.googleapis.com";
					}
				}
				return this.#modelRegistry.getProviderBaseUrl?.(provider);
			},
			signal,
		});
		// Every fresh usage snapshot doubles as the salvage-sweep heartbeat: the
		// status line calls this every 5 minutes while the TUI is open.
		if (reports) {
			this.#usageReports = reports;
			this.#maybeScheduleResetSweep(reports);
		}
		return reports;
	}

	/** The newest usage snapshot, available without a network call. */
	get cachedUsageReports(): UsageReport[] | undefined {
		return this.#usageReports;
	}

	/** Models whose live `/usage` reports map to a quantitative provider scope. */
	getUsageReportingModelSelectors(reports: readonly UsageReport[]): string[] {
		const modelsByProvider = new Map<string, Model[]>();
		for (const model of this.#modelRegistry.getAvailable()) {
			const models = modelsByProvider.get(model.provider) ?? [];
			models.push(model);
			modelsByProvider.set(model.provider, models);
		}
		const selectors = new Set<string>();
		for (const [provider, models] of modelsByProvider) {
			const modelIds = this.#modelRegistry.authStorage.usage.reportingModelIds(
				provider,
				models.map(model => model.id),
				reports,
			);
			for (const modelId of modelIds) selectors.add(`${provider}/${modelId}`);
		}
		return [...selectors].sort((left, right) => left.localeCompare(right));
	}

	/** List stored OAuth accounts for the current model provider and mark this session's active account. */
	async listCurrentProviderOAuthAccounts(): Promise<SessionOAuthAccountList | undefined> {
		const provider = this.model?.provider;
		if (!provider) return undefined;
		const authStorage = this.#modelRegistry.authStorage;
		await authStorage.credentials.reload();
		return {
			provider,
			accounts: authStorage.oauth.accounts(provider, this.sessionId),
		};
	}

	/**
	 * Pin a stored OAuth account to the current model provider for this session.
	 * Returns false while streaming or when the credential is no longer available.
	 */
	pinCurrentProviderOAuthAccount(credentialId: number): boolean {
		const provider = this.model?.provider;
		if (!provider || this.isStreaming) return false;
		return this.#modelRegistry.authStorage.sessions.pin(provider, this.sessionId, credentialId);
	}

	/**
	 * Redeem one provider-selected saved rate-limit reset for an exact stored
	 * credential. Never throws for business outcomes — inspect `code`.
	 */
	async redeemResetCredit(target: ResetCreditTarget, signal?: AbortSignal): Promise<ResetCreditRedeemOutcome> {
		return this.#modelRegistry.authStorage.resets.redeem({
			target,
			baseUrlResolver: provider => this.#modelRegistry.getProviderBaseUrl?.(provider),
			signal,
		});
	}

	/**
	 * List live saved-reset eligibility. An explicit provider lists only that
	 * provider; the public default aggregates Codex and Claude independently.
	 */
	async listResetCredits(signal?: AbortSignal, provider?: string): Promise<ResetCreditAccountStatus[]> {
		const options = {
			sessionId: this.sessionId,
			baseUrlResolver: (candidate: string) => this.#modelRegistry.getProviderBaseUrl?.(candidate),
			signal,
		};
		if (provider) {
			return this.#modelRegistry.authStorage.resets.list({ ...options, provider });
		}
		const [codex, claude] = await Promise.all([
			this.#modelRegistry.authStorage.resets.list({ ...options, provider: "openai-codex" }),
			this.#modelRegistry.authStorage.resets.list({ ...options, provider: "anthropic" }),
		]);
		return [...codex, ...claude];
	}
	/**
	 * Ask before a provider's first automatic spend and return the approved
	 * actions. Consent is persisted in that provider's independent settings
	 * group; a host that cannot prompt (no extension UI, or one whose prompts
	 * cannot reach a human) spends only credits about to expire and gets a
	 * one-shot notice for the rest while the mode is unset.
	 */
	async #confirmAutoRedeem(
		provider: "openai-codex" | "anthropic",
		actions: (CodexResetAction | ClaudeResetAction)[],
		coordinator: CodexAutoRedeemCoordinator,
	): Promise<readonly (CodexResetAction | ClaudeResetAction)[]> {
		if (actions.length === 0) return [];
		const providerLabel = provider === "anthropic" ? "Claude" : "Codex";
		const settingsKey = provider === "anthropic" ? "claudeResets.autoRedeem" : "codexResets.autoRedeem";
		const source = provider === "anthropic" ? "claude-auto-reset" : "codex-auto-reset";
		const runner = this.#extensionRunner;
		if (!runner?.hasUI() || !this.#interactivePrompts) {
			const approved = headlessApprovedResetActions(actions);
			const waiting = actions.find(action => !approved.some(spend => spend.attemptKey === action.attemptKey));
			if (waiting && !coordinator.notifiedKeys.has(waiting.attemptKey)) {
				coordinator.notifiedKeys.add(waiting.attemptKey);
				this.emitNotice(
					"warning",
					`Saved ${providerLabel} resets are eligible to spend, but auto-redeem is unset and no prompt UI is available. Run \`/usage reset\` or set ${settingsKey}.`,
					source,
				);
			}
			for (const action of approved) {
				this.emitNotice(
					"info",
					`Spending a saved ${providerLabel} reset for ${action.label} before it expires in ${formatDuration(action.expiresInMs ?? 0)}; auto-redeem is unset and no prompt UI is available. Set ${settingsKey} to no to let resets expire instead.`,
					source,
				);
			}
			return approved;
		}

		const lines = actions.map(action => {
			if (!("program" in action)) {
				const codex = action;
				return codex.reason === "blocked-account"
					? `${codex.label} is blocked by the Codex ${(codex.blockedWindows ?? []).join(" + ") || "usage"} limit for about ${formatDuration(codex.remainingMs ?? 0)}.`
					: `${codex.label}: a saved reset expires in ${formatDuration(codex.expiresInMs ?? 0)} (${codex.salvageWindow ?? "weekly"} window ${Math.round((codex.salvageUsedFraction ?? codex.weeklyUsedFraction ?? 0) * 100)}% used).`;
			}
			const claude = action;
			const grant = claude.program === "juniper_tide" ? "5h session-only reset" : (claude.title ?? "saved reset");
			const early = claude.requiresLimit
				? ""
				: " This grant permits early use before the covered window is fully blocked.";
			return claude.reason === "blocked-account"
				? `${claude.label}: ${grant} covers ${(claude.blockedWindows ?? []).map(formatUsageResetWindow).join(" + ")} with about ${formatDuration(claude.remainingMs ?? 0)} left.${early}`
				: `${claude.label}: ${grant} expires in ${formatDuration(claude.expiresInMs ?? 0)}; ${formatUsageResetWindow(claude.salvageWindow ?? "")} is ${Math.round((claude.salvageUsedFraction ?? 0) * 100)}% used.${early}`;
		});
		const question =
			actions.length === 1
				? `Spend a saved ${providerLabel} rate-limit reset?\n${lines[0]}`
				: `Spend ${actions.length} saved ${providerLabel} rate-limit resets?\n${lines.join("\n")}`;
		try {
			const choice = await runner.getUIContext().select(question, [
				{
					label: "Yes",
					description: `Redeem now and remember yes for future eligible ${providerLabel} resets.`,
				},
				{
					label: "No",
					description: `Do not auto-redeem saved ${providerLabel} resets.`,
				},
			]);
			if (choice === "Yes") {
				if (provider === "anthropic") cfgClaudeResetsAutoRedeem.set(this.settings, "yes");
				else cfgCodexResetsAutoRedeem.set(this.settings, "yes");
				return actions;
			}
			if (choice === "No") {
				if (provider === "anthropic") cfgClaudeResetsAutoRedeem.set(this.settings, "no");
				else cfgCodexResetsAutoRedeem.set(this.settings, "no");
			}
		} catch (error) {
			logger.warn(`${source} prompt failed`, { error: String(error) });
		}
		return [];
	}

	/** Spend every planned action under `yes`, and only the confirmed ones under `unset`. */
	async #redeemConsentedResets(
		provider: "openai-codex" | "anthropic",
		mode: ResetAutoRedeemMode,
		actions: (CodexResetAction | ClaudeResetAction)[],
		coordinator: CodexAutoRedeemCoordinator,
	): Promise<{ restoredCredentialIds: number[]; poolLimited: boolean }> {
		const approved = shouldPromptCodexAutoRedeem(mode)
			? await this.#confirmAutoRedeem(provider, actions, coordinator)
			: actions;
		return this.#executeResetActions(provider, approved, coordinator);
	}

	#planCodexResets(
		trigger: CodexResetTrigger,
		reports: UsageReport[] | null,
		identity: OAuthAccountIdentity | undefined,
		coordinator: CodexAutoRedeemCoordinator,
		activeBlockUnblockAtMs?: number,
	): CodexResetPlan {
		const cfg = cfgCodexResets.get(this.settings);
		const model = this.model;
		const plan = planCodexResetRedemptions({
			nowMs: Date.now(),
			trigger,
			provider: model?.provider ?? "",
			modelId: model?.id ?? "",
			settings: resetPlanSettings(cfg),
			identity,
			permitsCredential: credentialId =>
				this.#modelRegistry.authStorage.sessions.permits("openai-codex", this.sessionId, credentialId),
			reports,
			attemptedKeys: coordinator.attemptedKeys,
			deferredUntilByKey: coordinator.deferredUntilByKey,
			lastAttemptAtByAccount: coordinator.lastAttemptAtByAccount,
			activeBlockUnblockAtMs,
		});
		if (plan.skipped.length > 0) {
			logger.debug("codex-auto-reset: plan", { trigger, actions: plan.actions.length, skipped: plan.skipped });
		}
		return plan;
	}

	#planClaudeResets(
		trigger: CodexResetTrigger,
		reports: UsageReport[] | null,
		statuses: readonly ResetCreditAccountStatus[],
		coordinator: CodexAutoRedeemCoordinator,
		activeBlockUnblockAtMs?: number,
	): ClaudeResetPlan {
		const cfg = cfgClaudeResets.get(this.settings);
		const model = this.model;
		const plan = planClaudeResetRedemptions({
			nowMs: Date.now(),
			trigger,
			provider: model?.provider ?? "",
			modelId: model?.provider === "anthropic" ? model.id : "",
			settings: resetPlanSettings(cfg),
			reports,
			statuses,
			permitsCredential: credentialId =>
				this.#modelRegistry.authStorage.sessions.permits("anthropic", this.sessionId, credentialId),
			attemptedKeys: coordinator.attemptedKeys,
			deferredUntilByKey: coordinator.deferredUntilByKey,
			lastAttemptAtByAccount: coordinator.lastAttemptAtByAccount,
			activeBlockUnblockAtMs,
		});
		if (plan.skipped.length > 0) {
			logger.debug("claude-auto-reset: plan", { trigger, actions: plan.actions.length, skipped: plan.skipped });
		}
		return plan;
	}

	#adoptResetMarker(lockKey: string, marker: { state: string; atMs: number }): boolean {
		if (
			marker.state !== "reset" ||
			!Number.isFinite(marker.atMs) ||
			Date.now() - marker.atMs >= ATTEMPT_COOLDOWN_MS ||
			marker.atMs <= (this.#adoptedResetMarkers.get(lockKey) ?? 0)
		) {
			return false;
		}
		this.#adoptedResetMarkers.set(lockKey, marker.atMs);
		return true;
	}

	async #adoptRecentReset(
		statuses: readonly ResetCreditAccountStatus[],
		coordinator: CodexAutoRedeemCoordinator,
	): Promise<number | undefined> {
		for (const status of statuses) {
			if (status.provider !== this.model?.provider) continue;
			// A peer's reset of an account outside the session's pool cannot serve its retry.
			if (!this.#modelRegistry.authStorage.sessions.permits(status.provider, this.sessionId, status.credentialId)) {
				continue;
			}
			const lockKey = resetAccountLockKey(status);
			if (!lockKey) continue;
			const lockPath = resetLockPath(lockKey, coordinator.resetLockPath);
			await fs.promises.mkdir(path.dirname(lockPath), { recursive: true });
			const adopted = await withFileLock(
				lockPath,
				async () => this.#adoptResetMarker(lockKey, await readResetMarker(lockPath)),
				{ retries: 300, retryDelayMs: 100 },
			);
			if (adopted) {
				await this.#modelRegistry.authStorage.credentials.revalidate();
				return status.credentialId;
			}
		}
		return undefined;
	}

	/**
	 * Shared consume executor for Codex and Claude plans. Attempt keys enter the
	 * process-wide set before mutation, while nonterminal outcomes release and
	 * defer the episode so a still-banked grant is not buried permanently.
	 * Returns the credentials whose reset was spent or adopted from a peer, and
	 * whether the session's account pool dropped a planned restore.
	 */
	async #executeResetActions(
		provider: "openai-codex" | "anthropic",
		actions: readonly (CodexResetAction | ClaudeResetAction)[],
		coordinator: CodexAutoRedeemCoordinator,
	): Promise<{ restoredCredentialIds: number[]; poolLimited: boolean }> {
		const authStorage = this.#modelRegistry.authStorage;
		const providerLabel = provider === "anthropic" ? "Claude" : "Codex";
		const source = provider === "anthropic" ? "claude-auto-reset" : "codex-auto-reset";
		// Consent, earlier actions, the fence and the live listing all wait after
		// planning: a restore the session's account pool no longer allows is dropped.
		// Checked with no await before the redeem call.
		const outsidePool = (action: CodexResetAction | ClaudeResetAction): boolean =>
			action.reason === "blocked-account" &&
			!authStorage.sessions.permits(provider, this.sessionId, action.target.credentialId);
		const restored: number[] = [];
		let poolLimited = false;
		for (const action of actions) {
			if (coordinator.attemptedKeys.has(action.attemptKey)) continue;
			const previousAttemptAt = coordinator.lastAttemptAtByAccount.get(action.accountKey);
			coordinator.attemptedKeys.add(action.attemptKey);
			coordinator.lastAttemptAtByAccount.set(action.accountKey, Date.now());
			let outcome: ResetCreditRedeemOutcome | undefined;
			let sharedReset = false;
			let leftPool = false;
			try {
				const redeemOptions = {
					target: action.target,
					baseUrlResolver: (candidate: string) => this.#modelRegistry.getProviderBaseUrl?.(candidate),
					// Caller cancellation must not leave an ambiguous consume in flight.
					signal: AbortSignal.timeout(15_000),
				};
				const lockKey = resetAccountLockKey(action.target);
				if (!lockKey) {
					// An account without an upstream identity cannot share a cross-process fence.
					leftPool = outsidePool(action);
					if (!leftPool) outcome = await authStorage.resets.redeem(redeemOptions);
				} else {
					// The coordinator is process-local. Fence concurrent processes and
					// remember a recent attempt so a late 429 cannot spend again.
					outcome = await withResetFence<ResetCreditRedeemOutcome | undefined>(
						resetLockPath(lockKey, coordinator.resetLockPath),
						async marker => {
							sharedReset = this.#adoptResetMarker(lockKey, marker);
							if (sharedReset) await authStorage.credentials.revalidate();
							return undefined;
						},
						async markedRedeem => {
							// Claude's redeem revalidates its exact offer. Codex needs its
							// balance rechecked after acquiring the cross-process fence.
							if (provider === "openai-codex") {
								const statuses = await this.listResetCredits(AbortSignal.timeout(10_000), provider);
								const balance = checkCodexBalance(statuses, action.target.credentialId, action.availableCount);
								if (balance === "spent") return undefined;
								if (balance) return { ok: false, code: balance, provider } satisfies ResetCreditRedeemOutcome;
							}
							const { outcome: result, attemptedAt } = await markedRedeem(async () => {
								// Checked after the pending marker is written, with no await before
								// the redeem. A restore the pool no longer allows is never sent:
								// report a no-op so the fence clears its marker, and drop it below.
								leftPool = outsidePool(action);
								if (leftPool) return { ok: false, code: "nothing_to_reset", provider };
								return authStorage.resets.redeem(redeemOptions);
							});
							if (leftPool) return undefined;
							if (result.code === "reset") this.#adoptedResetMarkers.set(lockKey, attemptedAt);
							return result;
						},
					);
				}
			} catch (error) {
				coordinator.attemptedKeys.delete(action.attemptKey);
				coordinator.deferredUntilByKey.set(action.attemptKey, Date.now() + REDEEM_RETRY_DEFER_MS);
				logger.warn(`${source}: redeem threw, deferred`, {
					account: action.accountKey,
					error: String(error),
				});
				continue;
			}
			if (!outcome) {
				if (sharedReset) restored.push(action.target.credentialId);
				if (leftPool) {
					// Never attempted: the episode and cooldown stay free if the pool allows it again.
					poolLimited = true;
					coordinator.attemptedKeys.delete(action.attemptKey);
					if (previousAttemptAt === undefined) coordinator.lastAttemptAtByAccount.delete(action.accountKey);
					else coordinator.lastAttemptAtByAccount.set(action.accountKey, previousAttemptAt);
					logger.debug(`${source}: restore dropped, account left the session's pool`, {
						account: action.accountKey,
					});
				}
				continue;
			}
			if (!isTerminalRedeemOutcome(outcome.code)) {
				coordinator.attemptedKeys.delete(action.attemptKey);
				coordinator.deferredUntilByKey.set(action.attemptKey, Date.now() + REDEEM_RETRY_DEFER_MS);
			}
			switch (outcome.code) {
				case "reset": {
					restored.push(action.target.credentialId);
					const left =
						action.availableCount === undefined ? undefined : ` (${Math.max(0, action.availableCount - 1)} left)`;
					const detail =
						action.reason === "expiring-credit"
							? `it was set to expire in ${formatDuration(action.expiresInMs ?? 0)}`
							: outcome.cleared?.length
								? `cleared ${outcome.cleared.map(formatUsageResetWindow).join(" + ")}; retrying now`
								: "retrying now";
					this.emitNotice(
						"info",
						`Auto-redeemed a saved ${providerLabel} rate-limit reset for ${action.label}${left ?? ""}; ${detail}.`,
						source,
					);
					break;
				}
				case "already_redeemed":
					this.emitNotice(
						"warning",
						`A saved ${providerLabel} reset for ${action.label} was already redeemed elsewhere.`,
						source,
					);
					break;
				case "no_credit":
					logger.debug(`${source}: no_credit (snapshot/live mismatch)`, { account: action.accountKey });
					break;
				case "nothing_to_reset":
					if (action.reason === "blocked-account") {
						this.emitNotice(
							"warning",
							`${providerLabel} reset for ${action.label} reported nothing to reset; will retry later.`,
							source,
						);
					} else {
						logger.debug(`${source}: nothing_to_reset deferred`, { account: action.accountKey });
					}
					break;
				default:
					if (action.reason === "blocked-account") {
						this.emitNotice(
							"warning",
							`${providerLabel} auto-redeem for ${action.label} failed (${outcome.code}); will retry later.`,
							source,
						);
					} else {
						logger.warn(`${source}: consume failed, deferred`, {
							account: action.accountKey,
							code: outcome.code,
						});
					}
					break;
			}
		}
		if (restored.length > 0) void this.fetchUsageReports();
		return { restoredCredentialIds: restored, poolLimited };
	}

	async #maybeAutoRedeemReset(activeBlockUnblockAtMs?: number): Promise<ResetRecoveryResult> {
		const provider = this.model?.provider;
		if (provider !== "anthropic" && provider !== "openai-codex") return { restored: false };
		const cfg = (provider === "anthropic" ? cfgClaudeResets : cfgCodexResets).get(this.settings);
		if (!shouldEvaluateCodexAutoRedeem(cfg.autoRedeem)) return { restored: false };
		const coordinator = this.#resetCoordinator;
		const authStorage = this.#modelRegistry.authStorage;
		const identity = authStorage.oauth.identity(provider, this.sessionId);
		const identityValue = (identity?.accountId ?? identity?.email ?? identity?.orgId)?.trim().toLowerCase();
		if (!identityValue) return { restored: false };
		const accountKey = `${provider}|${identity?.orgId?.trim().toLowerCase() ?? "-"}|${identityValue}`;
		// A pass plans within its own session's account pool. A session joining it
		// keeps its outcome only if the pass restored an account this session may
		// use, or restored nothing without its pool excluding a candidate.
		let existing = coordinator.inFlightByAccount.get(accountKey);
		while (existing) {
			const shared = await existing;
			const serves = shared.restored
				? shared.restoredCredentialIds?.some(id => authStorage.sessions.permits(provider, this.sessionId, id))
				: !shared.poolLimited;
			if (serves) return shared;
			existing = coordinator.inFlightByAccount.get(accountKey);
		}

		const run = (async (): Promise<ResetRecoveryResult> => {
			let reports: UsageReport[] | null = null;
			if (provider === "openai-codex") {
				await authStorage.usage.invalidate(provider);
				reports = await this.fetchUsageReports();
			}
			// Claude's live reset listing includes the same response's quota
			// windows; a second broker usage poll adds no evidence and can 429.
			const statuses = await this.listResetCredits(AbortSignal.timeout(10_000), provider);
			const plan =
				provider === "anthropic"
					? this.#planClaudeResets("blocked", reports, statuses, coordinator, activeBlockUnblockAtMs)
					: this.#planCodexResets(
							"blocked",
							overlayLiveResetCredits(reports, statuses, { synthesizeActive: true, nowMs: Date.now() }),
							identity,
							coordinator,
							activeBlockUnblockAtMs,
						);
			const poolLimited = plan.skipped.some(skip => skip.reason === "outside-account-pool");
			if (plan.actions.length === 0) {
				const adoptedId = await this.#adoptRecentReset(statuses, coordinator);
				if (adoptedId !== undefined) return { restored: true, restoredCredentialIds: [adoptedId] };
				let retryAfterMs: number | undefined;
				if (provider === "anthropic" && cfg.autoRedeem === "yes") {
					for (const status of statuses) {
						if (!status.error || status.retryAfterMs === undefined || !Number.isFinite(status.retryAfterMs))
							continue;
						const delay = Math.max(0, status.retryAfterMs);
						retryAfterMs = retryAfterMs === undefined ? delay : Math.min(retryAfterMs, delay);
					}
				}
				return { restored: false, retryAfterMs, poolLimited };
			}
			const executed = await this.#redeemConsentedResets(provider, cfg.autoRedeem, plan.actions, coordinator);
			return {
				restored: executed.restoredCredentialIds.length > 0,
				restoredCredentialIds: executed.restoredCredentialIds,
				poolLimited: poolLimited || executed.poolLimited,
			};
		})()
			.catch((error): ResetRecoveryResult => {
				logger.warn("auto-reset: blocked pass failed", { provider, account: accountKey, error: String(error) });
				return { restored: false };
			})
			.finally(() => coordinator.inFlightByAccount.delete(accountKey));
		coordinator.inFlightByAccount.set(accountKey, run);
		return run;
	}

	/**
	 * One process-wide salvage sweep handles both providers, but plans and asks
	 * consent independently. Last-chance expiry checks remain active even with
	 * the broader salvage horizon disabled. Every candidate is refreshed through
	 * its live listing before spend; a failed listing cannot fall back to stale usage.
	 * Claude finds its candidates in the usage reports' reset inventory first, so a
	 * sweep with nothing to salvage lists no Claude account.
	 */
	#maybeScheduleResetSweep(reports: UsageReport[]): void {
		const coordinator = this.#resetCoordinator;
		const codexCfg = cfgCodexResets.get(this.settings);
		const claudeCfg = cfgClaudeResets.get(this.settings);
		const codexEnabled =
			shouldEvaluateCodexAutoRedeem(codexCfg.autoRedeem) &&
			reports.some(report => report.provider === "openai-codex");
		const claudeEnabled =
			shouldEvaluateCodexAutoRedeem(claudeCfg.autoRedeem) && reports.some(report => report.provider === "anthropic");
		if (!codexEnabled && !claudeEnabled) return;
		if (coordinator.sweepInFlight || coordinator.inFlightByAccount.size > 0) return;
		const now = Date.now();
		if (now - coordinator.lastSweepAt < SWEEP_MIN_INTERVAL_MS) return;
		coordinator.sweepInFlight = true;
		coordinator.lastSweepAt = now;
		coordinator.sweepPromise = (async () => {
			if (codexEnabled) {
				try {
					const statuses = await this.listResetCredits(AbortSignal.timeout(10_000), "openai-codex");
					const effectiveReports = overlayLiveResetCredits(reports, statuses);
					const identity = this.#modelRegistry.authStorage.oauth.identity("openai-codex", this.sessionId);
					const plan = this.#planCodexResets("sweep", effectiveReports, identity, coordinator);
					await this.#redeemConsentedResets("openai-codex", codexCfg.autoRedeem, plan.actions, coordinator);
				} catch (error) {
					logger.warn("codex-auto-reset: salvage listing failed", { error: String(error) });
				}
			}
			if (claudeEnabled) {
				try {
					const accounts = this.#modelRegistry.authStorage.oauth.accounts("anthropic", this.sessionId);
					const candidates = this.#planClaudeResets(
						"sweep",
						reports,
						claudeResetStatusesFromReports(accounts, reports),
						coordinator,
					);
					const plan =
						candidates.actions.length > 0
							? this.#planClaudeResets(
									"sweep",
									reports,
									await this.listResetCredits(AbortSignal.timeout(10_000), "anthropic"),
									coordinator,
								)
							: candidates;
					if (plan.actions.length > 0) {
						await this.#redeemConsentedResets("anthropic", claudeCfg.autoRedeem, plan.actions, coordinator);
					}
				} catch (error) {
					logger.warn("claude-auto-reset: salvage listing failed", { error: String(error) });
				}
			}
		})()
			.catch(error => logger.warn("reset salvage sweep failed", { error: String(error) }))
			.finally(() => {
				coordinator.sweepInFlight = false;
			});
	}

	/**
	 * Export session to HTML.
	 * @param outputPath Optional output path
	 * @param useUserThemes Bundle the dark and light TUI themes selected in settings
	 */
	async exportToHtml(outputPath?: string, useUserThemes = false): Promise<string> {
		// Lazy import: the export module embeds the HTML template and pre-built
		// tool renderers as text; only `/export` should pay that load.
		const { exportSessionToHtml } = await import("../export/html");
		return exportSessionToHtml(this.sessionManager, this.state, {
			outputPath,
			palette: useUserThemes ? "theme" : "web",
			themeNames: useUserThemes
				? {
						dark: cfgThemeDark.get(this.settings),
						light: cfgThemeLight.get(this.settings),
					}
				: undefined,
		});
	}

	// =========================================================================
	// Utilities
	// =========================================================================

	/**
	 * Get text content of last assistant message.
	 * Consumed by the `/copy` command and by the yield tool's empty-last-turn
	 * guard (a data-less `useLastTurn` finalize is rejected when this is
	 * undefined, so a thinking-only turn cannot become a null-data run failure).
	 * @returns Trimmed text content, or undefined if no assistant message has text
	 */
	getLastAssistantText(): string | undefined {
		const lastAssistant = this.#getLastCopyCandidateAssistantMessage();
		if (!lastAssistant) return undefined;

		let text = "";
		for (const content of lastAssistant.content) {
			if (content.type === "text") {
				text += content.text;
			}
		}

		return text.trim() || undefined;
	}

	hasCopyCandidateAssistantMessage(): boolean {
		return this.#getLastCopyCandidateAssistantMessage() !== undefined;
	}

	#getLastCopyCandidateAssistantMessage(): AssistantMessage | undefined {
		for (let i = this.messages.length - 1; i >= 0; i--) {
			const message = this.messages[i];
			if (message.role !== "assistant") continue;

			const assistantMessage = message as AssistantMessage;
			// Skip aborted messages with no content
			if (assistantMessage.stopReason === "aborted" && assistantMessage.content.length === 0) continue;

			return assistantMessage;
		}

		return undefined;
	}
	/**
	 * Get text content of the most recent visible handoff message.
	 * Sessions created by older versions injected the handoff document as a
	 * custom message at the top of a fresh session; callers that copy the
	 * "last" message use this as a fallback while no assistant response exists.
	 */
	getLastVisibleHandoffText(): string | undefined {
		for (let i = this.messages.length - 1; i >= 0; i--) {
			const message = this.messages[i];
			if (message.role !== "custom") continue;

			const customMessage = message as CustomMessage;
			if (customMessage.customType !== "handoff" || !customMessage.display) continue;

			if (typeof customMessage.content === "string") {
				return customMessage.content.trim() || undefined;
			}

			let text = "";
			for (const content of customMessage.content) {
				if (content.type === "text") {
					text += content.text;
				}
			}
			return text.trim() || undefined;
		}

		return undefined;
	}

	/**
	 * Format the entire session as plain text for clipboard export: system
	 * prompt, model/thinking config, tool inventory, and the full transcript
	 * rendered with markdown role headings (`## User`, `## Assistant`,
	 * `### Tool Call`/`### Tool Result`).
	 */
	formatSessionAsText(): string {
		return formatSessionDumpText({
			messages: this.messages,
			systemPrompt: this.agent.state.systemPrompt,
			model: this.agent.state.model,
			thinkingLevel: this.thinkingLevel,
			tools: this.agent.state.tools,
			inlineToolDescriptors: this.agent.pruneToolDescriptions,
		});
	}

	/**
	 * Write `/dump all` to an auto-named zip in `os.tmpdir()`: `session.md` (the
	 * {@link formatSessionAsText} transcript), `llm-request.json` (the
	 * {@link dumpLlmRequestToTmpDir} payload), and one `subagents/<path>.md` per
	 * persisted subagent transcript stored next to the session file, nested
	 * subagents included. Subagents still live in this process also carry their
	 * registry status, last activity, pending tool calls, and the in-flight
	 * assistant turn that is not persisted yet. Subagents with no messages and
	 * no in-flight turn are skipped. A subagent discovery failure still writes
	 * the main dump and is reported in `subagentError`.
	 *
	 * The archive persists on disk and may contain raw context/secrets.
	 *
	 * @returns the archive path and member names, or `undefined` when the main
	 * session has no messages.
	 */
	async dumpSessionArchiveToTmpDir(): Promise<SessionDumpArchive | undefined> {
		const messages = this.messages;
		if (messages.length === 0) return undefined;
		const entries: Array<readonly [string, string]> = [["session.md", `${this.formatSessionAsText()}\n`]];
		try {
			entries.push(["llm-request.json", await this.#formatLlmRequestJson(messages)]);
		} catch (error) {
			// Best-effort like the `/dump` sidecar: the transcripts are still archived.
			logger.warn("Failed to build LLM request JSON for dump", { error: String(error) });
		}
		const sessionFile = this.sessionManager.getSessionFile();
		let subSessions: Record<string, SubSession> = {};
		let subagentError: string | undefined;
		try {
			if (sessionFile) subSessions = await collectSubSessions(sessionFile);
		} catch (error) {
			subagentError = error instanceof Error ? error.message : String(error);
			logger.warn("Failed to collect subagent transcripts for dump", { sessionFile, error: subagentError });
		}
		const liveByFile = new Map<string, AgentRef>();
		for (const ref of AgentRegistry.global().list()) {
			if (ref.session && ref.sessionFile) liveByFile.set(path.resolve(ref.sessionFile), ref);
		}
		const subagentRoot = sessionFile?.endsWith(".jsonl") ? sessionFile.slice(0, -6) : undefined;
		let subagentCount = 0;
		for (const [key, sub] of Object.entries(subSessions)) {
			const context = deobfuscateSessionContext(buildSessionContext(sub.entries, sub.leafId), this.#obfuscator);
			const liveRef = subagentRoot
				? liveByFile.get(path.resolve(path.join(subagentRoot, ...key.split("/")) + ".jsonl"))
				: undefined;
			const live = liveRef ? captureLiveDumpState(liveRef) : undefined;
			if (context.messages.length === 0 && !live?.streamMessage) continue;
			const text = formatSubagentDumpText({
				key,
				messages: context.messages,
				model: context.models.default,
				thinkingLevel: context.thinkingLevel,
				aborted: sub.aborted,
				live,
			});
			entries.push([`subagents/${key}.md`, `${text}\n`]);
			subagentCount++;
		}
		const filePath = path.join(os.tmpdir(), `omp-dump-${Snowflake.next()}.zip`);
		await writeArchive(filePath, "zip", entries);
		return { path: filePath, files: entries.map(([name]) => name), subagentCount, subagentError };
	}

	/**
	 * Write `/dump anon` to an auto-named zip in `os.tmpdir()`: `session.jsonl`
	 * and one `subagents/<path>.jsonl` per persisted subagent, anonymized with one
	 * shared token table (see {@link anonymizeSessionTranscripts}).
	 *
	 * @returns the archive path and member names, or `undefined` when the main
	 * session has no messages.
	 */
	async dumpAnonymizedArchiveToTmpDir(): Promise<SessionDumpArchive | undefined> {
		if (this.messages.length === 0) return undefined;
		const result = await anonymizeSessionTranscripts({
			header: this.sessionManager.getHeader(),
			entries: this.sessionManager.getEntries(),
			sessionFile: this.sessionManager.getSessionFile(),
			malformedRecords: this.sessionManager.loadedMalformedRecords,
		});
		const filePath = path.join(os.tmpdir(), `omp-dump-anon-${Snowflake.next()}.zip`);
		await writeArchive(filePath, "zip", result.files);
		return {
			path: filePath,
			files: result.files.map(([name]) => name),
			subagentCount: result.subagentCount,
			subagentError: result.subagentError,
			anonymized: true,
			malformed: result.malformed,
			unreadable: result.unreadable,
		};
	}

	/**
	 * Dump the current session's LLM-facing request context as JSON to a
	 * auto-named file in `os.tmpdir()`. This is the synchronous
	 * `convertToLlm`-boundary snapshot — system prompt, tools (wire schemas),
	 * thinking/service tier, and converted messages — with no network round-trip
	 * and no arming flag, so advisor/side requests cannot intercept it.
	 *
	 * The file persists on disk and may contain the same raw context/secrets
	 * as `/dump`; treat the path accordingly.
	 *
	 * @returns the written file path, or `undefined` when there are no messages.
	 */
	async dumpLlmRequestToTmpDir(): Promise<string | undefined> {
		const messages = this.messages;
		if (messages.length === 0) return undefined;
		const filePath = path.join(os.tmpdir(), `omp-llm-request-${Snowflake.next()}.json`);
		await Bun.write(filePath, await this.#formatLlmRequestJson(messages));
		return filePath;
	}

	async #formatLlmRequestJson(messages: AgentMessage[]): Promise<string> {
		const llmMessages = await this.convertMessagesToLlm(messages);
		const payload = {
			model: this.agent.state.model ?? null,
			thinkingLevel: this.thinkingLevel ?? null,
			serviceTier: this.#models.serviceTierEntry(),
			systemPrompt: this.agent.state.systemPrompt,
			tools: this.agent.state.tools.map(tool => ({
				name: tool.name,
				description: tool.description,
				parameters: toolWireSchema(tool),
				...(tool.strict !== undefined ? { strict: tool.strict } : {}),
				...(tool.customWireName ? { customWireName: tool.customWireName } : {}),
			})),
			messages: llmMessages,
		};
		// Indented for a reader; a request nested past 1,000 levels (a tool call's arguments are any JSON) is written
		// without indentation, which grows with the square of the depth.
		return `${stringifyDeepJson(payload, { space: 2 })}\n`;
	}

	/**
	 * Enable or disable the advisor for this session. The setting is overridden for the session,
	 * and the runtime is started or stopped to match.
	 *
	 * @returns true when the advisor is actively running after the call.
	 */
	setAdvisorEnabled(enabled: boolean): boolean {
		return this.#advisors.setAdvisorEnabled(enabled);
	}

	/**
	 * Reactivate an advisor that resolved to `no_model` at construction because a
	 * discovery-backed provider had not populated the model registry yet. Awaits
	 * the initial background refresh, then rebuilds the advisor and emits
	 * `model_changed` so the status line reflects the now-active advisor. See #9010.
	 */
	async #retryInactiveAdvisorAfterModelDiscovery(): Promise<void> {
		if (this.#isDisposed || !this.#advisors.hasInactiveNoModelAdvisor()) return;
		await this.#modelRegistry.awaitInitialBackgroundRefresh(this.#modelDiscoveryAbortController.signal);
		if (this.#isDisposed) return;
		if (this.#advisors.retryAfterModelDiscovery()) this.#emit({ type: "model_changed" });
	}

	/**
	 * Run the retry.fallbackChains validation a `deferRetryFallbackValidation`
	 * session skipped at construction. Validation composes the catalog slice of
	 * every provider a chain names, so interactive startup runs it after the
	 * first frame; the header picks the warnings up via `config_warnings_changed`.
	 */
	validateRetryFallbackChains(): void {
		if (this.#isDisposed || !this.#fallbackChainValidationDeferred) return;
		this.#fallbackChainValidationDeferred = false;
		const warningCount = this.configWarnings.length;
		this.#recovery.validateRetryFallbackChains();
		if (this.configWarnings.length !== warningCount) this.#emit({ type: "config_warnings_changed" });
		void this.#revalidateFallbackChainsAfterModelDiscovery();
	}

	/**
	 * Re-run retry.fallbackChains validation once the initial background discovery
	 * settles. Startup validation suppresses "unknown model" warnings for
	 * config-declared discovery providers whose cold cache left the registry empty
	 * (#10048); this retracts the ones discovery resolved and surfaces any that
	 * stayed unknown. Uses {@link ModelRegistry.awaitInitialBackgroundRefresh}
	 * because the CLI starts that refresh right after the session is built, so an
	 * in-flight snapshot taken in the constructor would always miss it.
	 */
	async #revalidateFallbackChainsAfterModelDiscovery(): Promise<void> {
		if (this.#isDisposed || !this.#recovery.hasPendingDiscoveryDeferredFallbackValidation()) return;
		await this.#modelRegistry.awaitInitialBackgroundRefresh(this.#modelDiscoveryAbortController.signal);
		if (this.#isDisposed) return;
		if (this.#recovery.revalidateRetryFallbackChainsAfterDiscovery()) {
			this.#emit({ type: "config_warnings_changed" });
		}
	}

	/**
	 * Move registry warnings produced by the initial background discovery into
	 * {@link configWarnings} so the interactive header shows them. Startup drains
	 * the registry before discovery runs, so a discovery-time warning (an
	 * env-redirected built-in provider failing) would otherwise only be logged.
	 */
	async #surfaceModelRegistryWarningsAfterDiscovery(): Promise<void> {
		if (this.#isDisposed || typeof this.#modelRegistry.awaitInitialBackgroundRefresh !== "function") return;
		await this.#modelRegistry.awaitInitialBackgroundRefresh(this.#modelDiscoveryAbortController.signal);
		if (this.#isDisposed) return;
		const warnings = this.#modelRegistry.drainConfigWarnings();
		if (warnings.length === 0) return;
		this.configWarnings.push(...warnings);
		this.#emit({ type: "config_warnings_changed" });
	}

	/**
	 * Rebind the active model to its refreshed registry entry once the initial
	 * background discovery settles.
	 *
	 * Startup resolves the active model from the pre-discovery catalog snapshot
	 * (`main.ts` fires `refreshInBackground` only after the session is built), so
	 * a discovery-backed provider that re-clamps or splits a selector after the
	 * fact leaves the live model holding stale metadata. GitHub Copilot caps a
	 * tiered base selector (e.g. `github-copilot/gpt-5.6-sol`) to its default-tier
	 * context window and synthesizes a separate `-1m` sibling only during live
	 * discovery; the bundled base entry still carries the full long-context
	 * window, so a fresh session runs with the 1.05M window that contradicts the
	 * 400K catalog value until the user re-selects the same model. Re-look-up the
	 * active selector post-discovery and, when its context window changed, fold
	 * the refreshed spec into the live model. Same selector, so this is a metadata
	 * refresh with no provider-session reset; reconcile model-dependent tools and
	 * append-only state before `model_changed` notifies the status line and RPC
	 * subscribers. Issue #10488.
	 */
	async #rebindActiveModelAfterModelDiscovery(): Promise<void> {
		const boundAtStartup = this.model;
		const requestedAtStartup = this.#requestedModel;
		if (this.#isDisposed || (!boundAtStartup && !requestedAtStartup)) return;
		if (typeof this.#modelRegistry.awaitInitialBackgroundRefresh !== "function") return;
		await this.#modelRegistry.awaitInitialBackgroundRefresh(this.#modelDiscoveryAbortController.signal);
		if (this.#isDisposed) return;
		// Only silently re-metadata the startup-bound route: bail if the user
		// switched models while discovery was in flight.
		if (
			requestedAtStartup &&
			this.#requestedModel &&
			formatModelStringWithRouting(this.#requestedModel) === formatModelStringWithRouting(requestedAtStartup)
		) {
			const refreshedRequested = this.#refitModelMetadata(this.#requestedModel);
			if (refreshedRequested.contextWindow !== this.#requestedModel.contextWindow) {
				this.#requestedModel = refreshedRequested;
			}
		}
		const current = this.model;
		if (!boundAtStartup || !current || formatModelStringWithRouting(current) !== formatModelStringWithRouting(boundAtStartup)) {
			return;
		}
		const refreshed = this.#refitModelMetadata(current);
		if (refreshed.contextWindow === current.contextWindow || !this.agent.refitModel(refreshed)) return;
		await this.#reconcileModelDependentState(refreshed);
		if (this.#isDisposed) return;
		this.#emit({ type: "model_changed" });
	}

	/**
	 * Toggle the advisor setting and start/stop the runtime accordingly.
	 *
	 * @returns true when the advisor is actively running after the call.
	 */
	toggleAdvisorEnabled(): boolean {
		return this.#advisors.toggleAdvisorEnabled();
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
		return this.#advisors.applyAdvisorConfigs(advisors, sharedInstructions, sharedMaxNotesPerUpdate);
	}

	/**
	 * Refresh the project context prompt advisor sessions run against after
	 * context files change on `/reload-plugins`. Rebuilds live advisor runtimes so
	 * they stop evaluating turns against stale `AGENTS.md` instructions.
	 */
	setAdvisorContextPrompt(contextPrompt: string | undefined): void {
		this.#advisors.setContextPrompt(contextPrompt);
	}

	/**
	 * Refresh the memory backend instructions advisor sessions run against.
	 * Store-only: live advisors pick the new value up at their next runtime
	 * build (compaction, reset, toggle) — see `SessionAdvisors#setMemoryPrompt`.
	 */
	setAdvisorMemoryPrompt(memoryPrompt: string | undefined): void {
		this.#advisors.setMemoryPrompt(memoryPrompt);
	}

	/**
	 * Whether the advisor setting is enabled for this session.
	 */
	isAdvisorEnabled(): boolean {
		return this.#advisors.isAdvisorEnabled();
	}

	/**
	 * Whether a live advisor agent is attached to this session. True only when
	 * `advisor.enabled` is set for this session (subagents opt in per agent via
	 * frontmatter `advisor` / `task.agentAdvisor`) AND a model resolved for the
	 * `advisor` role — i.e. the actual runtime exists, not merely the setting.
	 * Drives the status-line badge and `/dump advisor`.
	 */
	isAdvisorActive(): boolean {
		return this.#advisors.isAdvisorActive();
	}

	/**
	 * The names of the tools available to advisors this session (the pool a
	 * `/advisor configure` editor lists). The advisor is a full agent, so this is the
	 * full built tool set; a tool whose optional factory returns null (e.g. lsp with
	 * no servers) is absent.
	 */
	getAdvisorAvailableToolNames(): string[] {
		return this.#advisors.getAdvisorAvailableToolNames();
	}

	/**
	 * The live advisor `Agent`, or `undefined` when no advisor runtime is
	 * attached. Surfaced for diagnostics (`/dump advisor` already serializes
	 * its transcript via {@link formatAdvisorHistoryAsText}) and so callers can
	 * verify the advisor inherits the session's provider-shaping options
	 * (`streamFn`, `promptCacheKey`, `providerSessionState`, ...).
	 */
	getAdvisorAgent(): Agent | undefined {
		return this.#advisors.getAdvisorAgent();
	}

	/** WATCHDOG.yml problems from startup discovery; shown by the UI once it is ready. */
	getAdvisorConfigWarnings(): readonly string[] {
		return this.#advisors.configWarnings;
	}

	/**
	 * Lightweight advisor status for the status line: returns just the configured
	 * flag and per-advisor name/status without computing token/cost breakdowns.
	 * Avoids re-tokenizing the advisor transcript on every render frame.
	 */
	getAdvisorStatusOverview(): { configured: boolean; advisors: AdvisorStatusOverviewEntry[] } {
		return this.#advisors.getAdvisorStatusOverview();
	}

	/** Return cumulative cost recorded for the current session's advisor activity. */
	getAdvisorCost(): number {
		return this.#advisors.getAdvisorCost();
	}

	/**
	 * Begin backfilling advisor spend recorded before this resume, off the
	 * critical path. A large transcript would otherwise block startup while
	 * the file is streamed; the status-line total hydrates once the scan
	 * settles. `refresh: false` lists the transcripts from the storage's index
	 * as it stands (see {@link LoadAdvisorTranscriptCostsOptions.refresh}).
	 */
	beginInitialAdvisorCostRestore(options: Pick<LoadAdvisorTranscriptCostsOptions, "refresh"> = {}): void {
		let stale = false;
		const unregisterSessionChange = this.registerSessionChangeCallback(() => {
			stale = true;
		});
		const snapshot = this.#advisors.beginCostRestoreSnapshot();
		const providersBySlug = new Map<string, Set<string>>();
		this.#advisorCostRestore = loadAdvisorTranscriptCosts(this.sessionFile, {
			beforeSnapshot: snapshot.ready,
			onSnapshot: snapshot.release,
			shouldContinue: () => !stale && !this.isDisposed,
			storage: this.sessionManager.getStorage(),
			refresh: options.refresh,
			providersBySlug,
		})
			.then(costs => {
				if (stale || this.isDisposed) return;
				this.restoreInitialAdvisorCosts(costs, snapshot.costsAtSnapshot, providersBySlug);
				this.#emit({ type: "advisor_cost_changed" });
			})
			.catch(err => logger.debug("advisor cost restore failed", { err: String(err) }))
			.finally(() => {
				snapshot.release();
				unregisterSessionChange();
			});
	}

	/** Resolves once {@link beginInitialAdvisorCostRestore}'s scan has settled. */
	get advisorCostRestore(): Promise<void> {
		return this.#advisorCostRestore;
	}

	/**
	 * Restore persisted advisor spend plus the process-local delta billed after
	 * `costsAtSnapshot`. The recorder barrier fixes every transcript's byte length
	 * after capturing that baseline, so a turn completed while the scan runs is added
	 * exactly once.
	 */
	restoreInitialAdvisorCosts(
		costs: ReadonlyMap<string, number>,
		costsAtSnapshot: ReadonlyMap<string, number> = new Map(),
		providersBySlug?: ReadonlyMap<string, ReadonlySet<string>>,
	): void {
		this.#advisors.restoreInitialCost(costs, costsAtSnapshot, providersBySlug);
	}
	/** Return whether any active or configured advisor is running on an OAuth/subscription model. */
	isAdvisorUsingSubscription(): boolean {
		return this.#advisors.isUsingSubscription();
	}
	/**
	 * Return structured advisor stats for the status command and TUI panel.
	 */
	getAdvisorStats(): AdvisorStats {
		return this.#advisors.getAdvisorStats();
	}

	/**
	 * Format a concise advisor status line for ACP/text output.
	 */
	formatAdvisorStatus(): string {
		return this.#advisors.formatAdvisorStatus();
	}

	/**
	 * Format the advisor agent's own transcript (its system prompt, config,
	 * tools, and the markdown deltas it received plus its thinking/advise/read
	 * calls) as plain text — the advisor-side equivalent of
	 * {@link formatSessionAsText}. Returns null when no advisor is active.
	 */
	formatAdvisorHistoryAsText(options?: { compact?: boolean }): string | null {
		return this.#advisors.formatAdvisorHistoryAsText(options);
	}

	// =========================================================================
	// Extension System
	// =========================================================================

	/**
	 * Check if extensions have handlers for a specific event type.
	 */
	hasExtensionHandlers(eventType: string): boolean {
		return this.#extensionRunner?.hasHandlers(eventType) ?? false;
	}

	/**
	 * Get the extension runner (for setting UI context and error handlers).
	 */
	get extensionRunner(): ExtensionRunner | undefined {
		return this.#extensionRunner;
	}

	/** Whether the user approved approval scope `key` for the rest of this session (see {@link ExtensionRunner.hasSessionApproval}). */
	hasSessionApproval(key: string): boolean {
		return this.#extensionRunner?.hasSessionApproval(key) ?? false;
	}

	/** Remembered `always-ask-cached` grants this session's tool calls are checked against. */
	getApprovalGrants(): ApprovalGrantStore {
		return getApprovalGrants(this.settings.getAgentDir(), this.sessionManager.getSessionId());
	}

	/**
	 * Consume any pending Anthropic fallback credit handle for the next retry turn.
	 */
	consumeActiveFallbackCreditRedemption(targetModel?: Model): AnthropicFallbackCreditHandle | undefined {
		return this.#recovery.consumeActiveFallbackCreditRedemption(targetModel);
	}
}
