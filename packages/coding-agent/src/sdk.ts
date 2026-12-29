import { AsyncLocalStorage } from "node:async_hooks";
import * as path from "node:path";
import { ChangeJournal } from "./commit/selective/journal";
import { createCommitPrelude } from "./commit/selective/prelude-definition";
import { LspSession, lspSessionOwners } from "./lsp/session";
import { cancelDeferredDiagnostics, disposeDeferredDiagnostics } from "./lsp/deferred-diagnostics";
import { cfgDisasmBackend } from "./disasm/active";
import { createDsmPrelude, releaseDsmReferences } from "./disasm/prelude-definition";
import {
	Agent,
	agentPauseGate,
	type AgentEvent,
	type AgentMessage,
	type AgentOptions,
	type AgentRouteHook,
	type AgentTelemetryConfig,
	type AgentTool,
	type AgentToolResult,
	AppendOnlyContextManager,
	filterProviderReplayMessages,
	type ProviderContextRequest,
	resolveTelemetry,
	type StreamFn,
	type ThinkingLevel,
} from "@oh-my-pi/pi-agent-core";
import type {
	AssistantMessageEventStream,
	Context,
	CredentialDisabledEvent,
	DispatchHold,
	Message,
	Model,
	ProviderSessionState,
	ServiceTier,
	ServiceTierByFamily,
	SimpleStreamOptions,
	TextContent,
} from "@oh-my-pi/pi-ai";
import { getCustomApi } from "@oh-my-pi/pi-ai/api-registry";
import { resolveApiKeyOnce, withRequestServiceTier } from "@oh-my-pi/pi-ai/auth-retry";
import type { Dialect } from "@oh-my-pi/pi-ai/dialect";
import { isJudgmentApi } from "@oh-my-pi/pi-ai/judgment";
import { getProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { anthropicHostRunsTool } from "@oh-my-pi/pi-ai/providers/anthropic";
import { isOpenAICodexWebSocketPreferred } from "@oh-my-pi/pi-ai/providers/openai-codex-transport";
import { filterAppendOnlyMessages } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { withCredentialRedaction } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { sendsImageInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { serviceTierFamily } from "@oh-my-pi/pi-ai/types";
import { syncOpenAIResponsesHistoryTexts } from "@oh-my-pi/pi-ai/utils";
import { FALLBACK_DIALECT, preferredDialect } from "@oh-my-pi/pi-catalog/identity";
import { $env, isInteractiveHost } from "@oh-my-pi/pi-utils/env";
import { getAgentDir, getHistoryDbPath, getModelDbPath, getProjectDir } from "@oh-my-pi/pi-utils/dirs";
import * as logger from "@oh-my-pi/pi-utils/logger";
import * as postmortem from "@oh-my-pi/pi-utils/postmortem";
import * as prompt from "@oh-my-pi/pi-utils/prompt";
import { Snowflake } from "@oh-my-pi/pi-utils/snowflake";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import { frameDataBytesBudget } from "@oh-my-pi/snapcompact";
import { discoverAdvisorConfigs } from "./advisor/config";
import { cfgAdvisorEnabled } from "./advisor/settings";
import {
	discoverWatchdogFiles,
	formatActiveRepoWatchdogPrompt,
	formatAdvisorContextPrompt,
	formatAdvisorMemoryPrompt,
} from "./advisor/watchdog";
import { AsyncJobManager, type AsyncJobManagerApi, ToolCallBackgrounder } from "./async";
import {
	AUTO_LEARN_TOOL_NAMES,
	type AutoLearnCaptureContent,
	AutoLearnController,
	buildAutoLearnInstructions,
} from "./autolearn/controller";
import { createAutoresearchExtension } from "./autoresearch";
import { autoresearchControlReducer } from "./autoresearch/state";
import { loadCapability, reset as resetCapabilities } from "./capability";
import { MAIN_AGENT_RULE_NAME, type Rule, ruleCapability, SUB_AGENT_RULE_NAME } from "./capability/rule";
import { bucketRules } from "./capability/rule-buckets";
import type { EffectiveExtensionRoots } from "./capability/types";
import { type OAuthAccountPools, SessionAccountPoolScope } from "./config/account-pools";
import { shouldEnableAppendOnlyContext } from "./config/append-only-context-mode";
import { shouldInlineToolDescriptors } from "./config/inline-tool-descriptors-mode";
import { type HydrateStartupModelCaches, ModelRegistry } from "./config/model-registry";
import {
	disabledProviderIds,
	enabledProviderModels,
	extractExplicitThinkingSelector,
	type FallbackChainSource,
	filterAvailableModelsByEnabledPatterns,
	formatModelString,
	formatModelStringWithRouting,
	getModelMatchPreferences,
	getStartupModelRoleSelector,
	modelNotFoundMessage,
	modelSelectorProviderHint,
	type ParsedModelResult,
	parseModelPattern,
	pickDefaultAvailableModel,
	type RefusedMatch,
	refusedSwapOf,
	resolveAllowedModels,
	resolveCliModel,
	type RestoredSessionModel,
	resolveConfiguredModelPatterns,
	type ResolvedModelRoleValue,
	resolveModelRoleValue,
	resolveSessionModelSelector,
	sessionModelDiscoveryProviders,
	swapsToUncredentialedProvider,
	tryResolveStartupModelRole,
} from "./config/model-resolver";
import { formatModelSelectorValue, parseModelString } from "./config/model-selector";
import type { ModelRoleLookup } from "./modes/view-model/overlays/model-browser";
import { loadPromptTemplates as loadPromptTemplatesInternal, type PromptTemplate } from "./config/prompt-templates";
import {
	type AnySetting,
	bindEffects,
	combine,
	everySetting,
	type SettingChange,
	trackSettingsReads,
} from "./config/registry";
import {
	MODEL_SPEED_TIERS,
	type ModelSpeed,
	realizesServiceTierSetting,
	serviceTierSettingToTier,
} from "./config/service-tier";
import { Settings } from "./config/settings";
import type { CursorMcpResourceAdapter } from "./cursor";
import type * as CursorBridgeTools from "./cursor-bridge-tools";
import { daemonMutex } from "./daemon/modules/mutex";
import "./discovery";
import { LiveImageUrlService } from "./blob-broker/live-service";
import { resolveProviderFileCredential } from "./blob-broker/provider-file-credential";
import { wrapStreamFnWithBlobUrlFallback } from "./blob-broker/stream-fallback";
import { initializeWithSettings } from "./discovery";
import { setInvocationConfiguredExtensions, withOmpExtensionRootScope } from "./discovery/omp-extension-roots";
import { disposeVmContextsByOwner } from "./eval/js/context-manager";
import { getEnabledEvalPreludes, type EvalPreludeDefinition } from "./eval/preludes";
import { disposeAllKernelSessions, disposeKernelSessionsByOwner } from "./eval/py/executor";
import { defaultEvalSessionId } from "./eval/session-id";
import type { EditMode } from "./tools/details/edit";
import {
	type CustomCommandsLoadResult,
	type LoadedCustomCommand,
	loadCustomCommands as loadCustomCommandsInternal,
} from "./extensibility/custom-commands";
import { createAnnotationsAPI } from "./extensibility/custom-commands/bundled/annotate/api";
import { discoverCustomToolPaths, loadCustomTools, type ToolPathWithSource } from "./extensibility/custom-tools";
import type {
	CustomTool,
	CustomToolContext,
	CustomToolSessionEvent,
	LoadedCustomTool,
} from "./extensibility/custom-tools/types";
import {
	bindPreparedExtensions,
	discoverAndLoadExtensions,
	discoverExtensionPaths,
	EXTENSION_HANDLER_TIMEOUT_MS,
	type ExtensionAgentIdentity,
	type Extension,
	type ExtensionContext,
	type ExtensionFactory,
	type ExtensionPathEntry,
	ExtensionRunner,
	ExtensionToolWrapper,
	type ExtensionUIContext,
	extensionToolSourceInfo,
	type LoadExtensionsResult,
	loadExtensionFromFactory,
	loadExtensions,
	type PreparedExtensionInput,
	type RegisteredTool,
	type ToolDefinition,
	toExtensionPathEntry,
	wrapRegisteredTools,
} from "./extensibility/extensions";
import type { UserWaitTracker } from "./extensibility/extensions/user-wait";
import { formatExtensionLoadNotifications } from "./extensibility/extensions/load-errors";
import {
	discoverSessionExtensionPaths,
	type ExtensionDiscoveryOptions,
	loadSessionExtensions,
} from "./extensibility/extensions/session-discovery";
import { recordStartupVerdicts } from "./extensibility/extensions/startup-deferral";
import {
	createSkillDescriptionCompressor,
	openSessionSkillDescriptionStore,
	type SkillDescriptionStore,
	sharedSkillDescriptionStore,
} from "./extensibility/skill-descriptions";
import { resolvePath } from "./extensibility/utils";
import {
	type LoadSkillsOptions,
	loadSkillPath,
	loadSkills as loadSkillsInternal,
	type Skill,
	type SkillWarning,
	withExplicitSkills,
} from "./extensibility/skills";
import { type FileSlashCommand, loadSlashCommands as loadSlashCommandsInternal } from "./extensibility/slash-commands";
import type { HindsightSessionStateApi } from "./hindsight/state";
import { type LocalProtocolOptions, outRepliesActive } from "./internal-urls";
import { onJudgeRejection } from "./judgment";
import { holdSharedLsp } from "./lsp/client";
import { holdSharedMcp } from "./mcp/host/access";
import { LSP_STARTUP_EVENT_CHANNEL, type LspStartupEvent } from "./lsp/startup-events";
import {
	deduplicateMCPToolsByName,
	discoverAndLoadMCPTools,
	getMCPToolOriginKey,
	type MCPLoadResult,
	MCPManager,
	type MCPManagerApi,
	type MCPToolScope,
	type MCPToolsLoadResult,
	reconnectMCPServers,
	resolveMCPTransformContext,
	shouldFilterBrowserMCPForPrelude,
} from "./mcp";
import { elicitHandler } from "./mcp/elicitation";
import { parseMCPToolName } from "./tools/details/mcp";
import { isEvalNamespaceTool, MCPEvalNamespaceCatalog } from "./mcp/eval-namespaces";
import { mapPromptArguments } from "./mcp/prompt-args";
import { MCP_CONNECTION_STATUS_EVENT_CHANNEL, type McpConnectionStatusEvent } from "./mcp/startup-events";
import { resolveMCPToolAlias } from "./mcp/tool-bridge";
import { createSessionMemoryRuntimeContext, renderMemoryInstructions, resolveMemoryBackend } from "./memory-backend";
import {
	appendRecallBlock,
	type ConversationRecall,
	recallReducer,
	recallsIntoConversation,
	withoutDeliveredRecall,
} from "./memory-backend/recall-entry";
import { cfgMemoryBackend } from "./memory-backend/settings";
import { MEMORY_BACKEND_TOOL_NAMES } from "./memory-backend/tool-names";
import { shutdownMnemopiEmbedClient } from "./mnemopi/embed-client";
import type { MnemopiSessionStateApi } from "./mnemopi/state";
import autolearnCaptureRefused from "./prompts/system/autolearn-capture-refused.md" with { type: "text" };
import mcpToolCommandGuidanceTemplate from "./prompts/system/mcp-tool-command-guidance.md" with { type: "text" };
import lateDiagnosticTemplate from "./prompts/tools/lsp-late-diagnostic.md" with { type: "text" };
import { AgentIdOwnedError, AgentLifecycleManager, freeAgentIdForSpawn } from "./registry/agent-lifecycle";
import {
	type AgentKind,
	type AgentRef,
	AgentRegistry,
	type AgentRegistryApi,
	MAIN_AGENT_ID,
} from "./registry/agent-registry";
import {
	deobfuscateToolArguments,
	type NamedSecretEntry,
	obfuscateMessages,
	obfuscateProviderContext,
	obfuscateToolResult,
	obfuscateToolArguments,
	type SecretObfuscator,
} from "./secrets";
import {
	AgentSession,
	type InitialRetryFallbackState,
	MCP_DISCOVERY_TURN_WAIT_MS,
	type PlanYolo,
	type Prewalk,
} from "./session/agent-session";
import type { AgentSessionDisposeOptions } from "./session/agent-session-types";
import { holdProcessSnapshots, type ProcessSnapshotHold } from "./session/process-snapshots";
import { isLegacyImageDescription } from "./session/queued-messages";
import type { AdvisorToolFactory } from "./session/session-advisors";
import {
	createAuthStorageSettingsSync,
	discoverSessionAuthStorage as discoverAuthStorage,
} from "./session/auth-broker-config";
import type { AuthStorage } from "./session/auth-storage";
import type { SystemPromptSources } from "./session/context-usage";
import { CostCapError, type CostGateApi, guardStreamFn } from "./session/cost-gate";
import {
	CREDENTIAL_DISABLED_NOTICE_SOURCE,
	formatCredentialDisabledNotice,
} from "./session/credential-disabled-notice";
import { createSessionDateCwdReminderJournal, DateCwdReminderInjector } from "./session/date-cwd-reminder";
import { interruptedTurnAbortOf, restorableTurnReducer, turnTailReducer } from "./session/exit-diagnostics";
import { usageReducer } from "./session/session-usage";
import { branchFactsReducer } from "./session/open-facts";
import { recoverInlineSloppyEdit } from "./session/inline-edit-recovery";
import {
	type CustomMessage,
	convertToLlm,
	LSP_LATE_DIAGNOSTIC_MESSAGE_TYPE,
	replaceLlmImagesWithText,
	restoreLeftOutTurns,
	USER_INTERRUPT_LABEL,
	wrapSteeringForModel,
} from "./session/messages";
import {
	capArchiveFrameBytes,
	dropUnreadableContextImages,
	ProviderImageClamp,
	sessionImageDropRecord,
} from "./session/provider-image-budget";
import {
	absentModelChainContext,
	areCandidatesOf,
	chainServedNotice,
	configuredRetryFallbackChainKey,
	disabledRoleRefusal,
	everyEntryOnDisabledProvider,
	expandDefaultRetryFallbackChains,
	findRetryFallbackChainCandidates,
	installRetryFallbackRole,
	isRetryFallbackModelKey,
	type ModelCandidates,
	refusedSwapMatch,
	registrySwapCredentials,
	type RetryFallbackResolutionContext,
	resolveListDisabledRoleChain,
	resolveRetryFallbackChainKey,
	resolveUnservedSelectorChain,
	roleChainContext,
} from "./session/retry-fallback-chains";
import { kUsageLimitRequestProvider } from "./session/turn-recovery";
import { getRestorableSessionModels } from "./session/session-context";
import { completionRecord, journalCompletion } from "./session/model-usage-journal";
import { SessionManager } from "./session/session-manager";
import { type LivePromptBuild, MODEL_CANDIDATES_ENTRY_TYPE, type ModelFallbackOf } from "./session/session-entries";
import { memoryRecallScope } from "./session/session-memory";
import { cfgOffline } from "./config/auxiliary-model-policy";
import { SHAPE_RULE } from "./spotlight/shape";
import { buildCallContext } from "./spotlight/context";
import { type CalledToolShaper, shapeCalledTool } from "./spotlight";
import {
	accessDeniedNotice,
	NO_CREDENTIAL_NOTICE,
	SPOTLIGHT_INTENT_DESCRIPTION,
	SPOTLIGHT_INTENT_GUIDANCE,
	SPOTLIGHT_NOTICE_SOURCE,
	startSpotlightExperiment,
} from "./spotlight/session";
import {
	collectMountedMCPToolRoutes,
	type BaseSystemPromptState,
	type CommittedPromptRequestSwitches,
	projectMountedMCPToolCommandGuidance,
	type SettingsChangeOptions,
	type SettingsGatedToolDelta,
	type SystemPromptBuild,
	type SystemPromptRebuilder,
	standbyTools,
} from "./session/session-tools";
import { pendingRequestCaptures, ProviderRequestCaptureTurn } from "./session/provider-request-capture";
import { anthropicSlowModeHasNoSiblingHeadroom } from "./session/anthropic-slow-mode";
import {
	CacheWarmer,
	type CacheWarmingMode,
	capCacheWarmingMode,
	resolveBridgeCompactionThreshold,
} from "./session/cache-warmer";
import { SessionModelRestoreError } from "./session/model-restore-error";
import { resolvePlanYoloTarget, resolvePrewalkTarget } from "./session/prewalk-target";
import { resolveRetiredSessionModel, retiredSessionModelMigrationProviders } from "./session/retired-session-model";
import { createSettingsAwareStreamFn, promptCacheModelKey, resolveKimiApiFormat } from "./session/settings-stream-fn";
import { kRequestImagePlaceholder } from "./session/session-stats";
import { SettingsToolCallLoopGuard } from "./session/settings-tool-call-loop-guard";
import { SnapcompactInlineTransformer } from "./session/snapcompact-inline";
import { createSnapcompactSavingsRecorder } from "./session/snapcompact-savings-journal";
import { createSpeculativeToolExecutionConfig } from "./speculation/host";
import { closeAllConnections } from "./ssh/connection-manager";
import {
	type BuildSystemPromptResult,
	buildSystemPrompt as buildSystemPromptInternal,
	cfgSystemPromptInputs,
	composeAppendPrompt,
	loadProjectContextFiles as loadContextFilesInternal,
	projectSystemPromptToolMetadata,
	withoutAgentsMd,
} from "./system-prompt";
import type { AgentDefinition } from "./task/types";
import { refreshAgentDiscovery } from "./task";
import { modelGrantAdvertisementNeedsCatalog } from "./task/model-approval";
import { AgentOutputManager } from "./task/output-manager";
import { wrapStreamFnWithProviderConcurrency } from "./task/provider-concurrency";
import { sessionDelegationBias } from "./task/prompt-policy";
import { spawnRootSessionId } from "./task/root-session";
import { isScoutSpawnable } from "./task/spawn-policy";
import { isMainThread } from "./thread/identity";
import type { StructuredSubagentSchemaMode } from "./task/task-details";
import {
	AUTO_THINKING,
	concreteThinkingLevel,
	effortCeilingFor,
	newSessionThinkingLevel,
	parseConfiguredThinkingLevel,
	parseThinkingLevel,
	resolveConfiguredThinkingLevel,
	resolveTaskEffortLevel,
	shouldDisableReasoning,
	type TaskEffort,
	type ThinkingLevelCeiling,
	toReasoningEffort,
} from "./thinking/levels";
import { type ConfiguredThinkingLevel } from "./utils/render-utils";
import { EditTool } from "./edit";
import { getEditStore } from "./edit/store";
import { discoverStartupLspServers, type LspStartupServerInfo, warmupLspServers } from "./lsp/servers";
import { TaskTool } from "./task";
import { WebSearchTool } from "./web/search";
import { BashTool } from "./tools/bash";
import { releaseComputerSessionsForOwner } from "./tools/computer/owner-state";
import { defaultLoadModeForToolName } from "./tools/essential-tools";
import { EvalTool } from "./tools/eval";
import { GlobTool } from "./tools/glob";
import { GrepTool } from "./tools/grep";
import { ReadTool } from "./tools/read";
import {
	BUILTIN_TOOLS,
	createTools,
	createToolCommandState,
	type DeferredDiagnosticsEntry,
	HIDDEN_TOOLS,
	isBuiltinTaskPlanned,
	resolveBuiltinToolPlan,
	SETTINGS_GATED_BUILTIN_TOOL_NAMES,
	type Tool,
	type ToolSession,
} from "./tools/registry";
import { SPECIAL_TOOL_NAMES, specialToolApplies } from "./tools/special-tools";
import { supportsExternalThinking } from "./tools/think";
import {
	isMountableAsToolCommand,
	listToolCommands,
	planToolCommandPromptDocs,
	renderToolCommandPromptDocs,
	resolveMountedToolCommandExecutable,
	toolCommandEntries,
	toolCommandHostAvailable,
} from "./tools/tool-commands";
import { ToolConversationState } from "./tools/tool-state";
import { WriteTool } from "./tools/write";
import {
	createModelJobCaptionWriter,
	createModelJobWidgetAuthor,
	type JobCaptionWriter,
	type JobWidgetAuthor,
	JobWidgets,
	type ModelJobWidgetAuthorOptions,
	resolveToolCallIntent,
} from "./job-widgets";
import { createBrowserPrelude } from "./tools/browser/host-prelude";
import { isMCPToolName, normalizeToolNames, presentationOrder, promptToolRefs } from "./tools/builtin-names";
import { createRatchetPrelude } from "./ratchet/prelude-definition";
import { createArchivePrelude } from "./archive/prelude-definition";
import { ToolContextStore, type ToolSecretBoundary } from "./tools/context";
import { isIrcEnabled } from "./irc/messaging";
import { imageGenTool } from "./tools/image-gen";
import { isFindEnabled } from "./tools/jfind";
import { wrapToolWithMetaNotice } from "./tools/output-meta";
import { isFilesystemSourcePath } from "./tools/path-utils";
import { isAutoQaEnabled } from "./tools/report-tool-issue";
import { queueResolveHandler } from "./tools/resolve";
import { ttsTool } from "./tools/tts";
import { resolveActiveRepoContext } from "./utils/active-repo-context";
import { EventBus } from "./utils/event-bus";
import { normalizeProviderContextImagesForModel } from "./utils/image-loading";
import { ImageDescriptions, shouldDescribeImagesForTextModel } from "./utils/image-vision-fallback";
import { formatLocalCalendarDate } from "./utils/local-date";
import { normalizePromptPath } from "./utils/prompt-path";
import { buildNamedToolChoice } from "./utils/tool-choice";
import { VibeSessionRegistry } from "./vibe/runtime";
import { registerLocalInferenceApi } from "./tiny/local-inference-api";
import { shutdownTinyTitleClient } from "./tiny/title-client";
import { buildWorkspaceTree, type WorkspaceTree } from "./workspace-tree";

import {
	cfgArchiveEnabled,
	cfgAsyncMaxJobs,
	cfgCommitEnabled,
	cfgAsyncWidgets,
	cfgComputerEnabled,
	cfgRatchetEnabled,
	cfgGenerateImageEnabled,
	cfgSecurityEnabled,
	cfgSpeechgenEnabled,
	cfgToolsAbortOnFabricatedResult,
	cfgToolsIntentTracing,
	cfgToolsMaxTimeout,
	cfgToolsCommands,
	cfgToolsCommandDocs,
	cfgToolsCommandInline,
	cfgSessionToolGates,
} from "./tools/settings";
import { cfgToolsFormat } from "./session/context-settings";
import { cfgAutolearnEnabled, cfgAutolearnMaxTurns } from "./autolearn/settings";
import { cfgBrowserEnabled } from "./tools/browser/settings";
import {
	cfgCaptureProviderRequests,
	cfgProviderCaptureDestination,
	cfgDefaultThinkingLevel,
	cfgEncourageEdits,
	cfgExternalThinking,
	cfgIncludeModelInPrompt,
	cfgIncludeWorkspaceTree,
	cfgInlineToolDescriptors,
	cfgPersonality,
	cfgProviderAppendOnlyContext,
	cfgProvidersCacheWarming,
	cfgProvidersCacheWarmingCompactPercent,
	cfgProvidersCacheWarmingCompactTokens,
	cfgProvidersCacheWarmingStrategy,
	cfgRetryFallbackChains,
	cfgRetryModelFallback,
	cfgRetryRateLimitMaxTotalDelayMs,
	cfgSampling,
	cfgSkillful,
	cfgThinkingBudgets,
	cfgTiers,
	systemPromptTemplatePatterns,
} from "./session/settings";
import { cfgInterruptMode } from "./modes/settings";
import { cfgFollowUpMode } from "./modes/settings";
import { cfgSteeringMode } from "./modes/settings";
import { cfgGitChildRepoDiscovery } from "./modes/settings";
import {
	cfgCommandsEnableClaudeProject,
	cfgCommandsEnableOpencodeProject,
	cfgDisabledExtensions,
	cfgExtensions,
	cfgSkills,
	type SkillsSettings,
} from "./extensibility/settings";
import { cfgTtsr } from "./export/ttsr-settings";
import { cfgDisabledProviders, cfgEnabledModels, cfgModelRoles } from "./config/model-settings";
import { cfgEditRecoverInlineEdits } from "./edit/settings";
import { cfgGoalEnabled } from "./goals/settings";
import {
	cfgImagesNoAutoResize,
	cfgImagesBlockImages,
	cfgStartupQuiet,
	cfgTuiReactions,
	cfgTuiAutoGraph,
	cfgTuiRenderMermaid,
	cfgTuiRenderEmbeds,
	cfgTuiRenderSvg,
} from "./modes/settings";
import { cfgLspEnabled, cfgLspLazy, cfgLspShared, cfgOperatorLspSources } from "./lsp/settings";
import {
	cfgMcpAllowedServers,
	cfgMcpEnableProjectConfig,
	cfgMcpEvalNamespaces,
	cfgMcpNotificationDebounceMs,
	cfgMcpNotifications,
	cfgMcpIdleStopMinutes,
	cfgMcpShared,
	cfgMcpStartupTimeoutMs,
} from "./mcp/settings";
import { maskAssistantMessage, obfuscateProviderError, obfuscateProviderStream } from "./secrets/provider-stream";
import { SessionSecrets, secretIdsReducer } from "./secrets/session-secrets";
import {
	cfgSecretsEnabled,
	cfgSecretsMaskSessionStore,
	isSecretsPasteEnabled,
	isSecretsScannerEnabled,
} from "./secrets/settings";
import { SecretWireNumbers, SecretWireRequest } from "./secrets/wire-aliases";
import {
	cfgSnapcompactShape,
	cfgSnapcompactSystemPrompt,
	cfgSnapcompactToolResults,
	cfgWorkspaceAdditionalDirectories,
} from "./session/context-settings";
import { codexPrewarmHold, prewarmUnlessPaused } from "./session/connection-prewarm";
import { cfgTaskBatch, cfgTaskCrossInstance, cfgTaskDisabledAgents, cfgTaskEager, ovnfsCommand } from "./task/settings";

const NON_DEOBFUSCATED_TOOLS = new Set(["task", "ask", "report_issue"]);

/**
 * Whether tool calls carry {@link INTENT_FIELD}: an explicit `tools.intentTracing` (any settings layer
 * or `PI_INTENT_TRACING`) wins; unset, it follows {@link isInteractiveHost} — on in the interactive TUI
 * and its subagents, whose transcript and task progress show intents, off in print, RPC, ACP, and SDK
 * processes, where the field only costs tokens.
 */
function intentTracingActive(settings: Settings): boolean {
	return cfgToolsIntentTracing.isConfigured(settings) ? cfgToolsIntentTracing.get(settings) : isInteractiveHost();
}

/** Settings skill and file slash-command discovery reads (provider sources gated by `disabledProviders`). */
const cfgSkillsAndCommandsDiscovery = combine({
	skills: cfgSkills,
	commandsClaudeProject: cfgCommandsEnableClaudeProject,
	commandsOpencodeProject: cfgCommandsEnableOpencodeProject,
	disabledProviders: cfgDisabledProviders,
});

/** Settings deciding which configured extension sources a session loads. */
const cfgExtensionSources = combine({ extensions: cfgExtensions, disabledExtensions: cfgDisabledExtensions });

type McpNotificationEntry = {
	serverName: string;
	uri: string;
};

type LateDiagnosticsDetails = {
	files: Omit<DeferredDiagnosticsEntry, "isStale">[];
};

function buildLateDiagnosticsBatchMessage(
	entries: DeferredDiagnosticsEntry[],
): CustomMessage<LateDiagnosticsDetails> | null {
	if (entries.length === 0) return null;
	const files = entries.map(entry => ({
		path: entry.path,
		summary: entry.summary,
		messages: entry.messages,
		errored: entry.errored,
		incomplete: entry.incomplete,
		unreported: entry.unreported,
	}));
	const details: LateDiagnosticsDetails = { files };
	return {
		role: "custom",
		customType: LSP_LATE_DIAGNOSTIC_MESSAGE_TYPE,
		content: prompt.render(lateDiagnosticTemplate, {
			multiple: files.length > 1,
			files,
		}),
		display: true,
		attribution: "agent",
		details,
		timestamp: Date.now(),
	};
}

function buildMcpNotificationBatchMessage(entries: McpNotificationEntry[]): AgentMessage | null {
	const resources: McpNotificationEntry[] = [];
	const seen = new Set<string>();
	for (const entry of entries) {
		const key = `${entry.serverName}\0${entry.uri}`;
		if (seen.has(key)) continue;
		seen.add(key);
		resources.push(entry);
	}
	if (resources.length === 0) return null;
	const lines = [`[MCP notification] ${resources.length} resource(s) updated:`];
	for (const resource of resources) {
		lines.push(`- server="${resource.serverName}" uri=${resource.uri}`);
	}
	lines.push('Use read(path="mcp://<uri>") to inspect if relevant.');
	return {
		role: "user",
		content: [{ type: "text", text: lines.join("\n") }],
		attribution: "agent",
		timestamp: Date.now(),
	};
}

function createPendingMCPTool(name: string): Tool {
	const parsed = parseMCPToolName(name);
	const serverName = parsed?.serverName;
	const mcpToolName = parsed?.toolName ?? name;
	const label = serverName ? `${serverName}/${mcpToolName}` : name;
	const message = serverName
		? `MCP server "${serverName}" is still connecting; tool "${name}" is not yet available. Retry after the MCP connection completes.`
		: `MCP discovery is still in progress; tool "${name}" is not yet available. Retry after MCP connection completes.`;
	const tool: Tool & { mcpServerName?: string; mcpToolName?: string } = {
		name,
		label,
		description: `Pending MCP tool. ${message}`,
		parameters: {
			type: "object",
			properties: {},
			additionalProperties: true,
		},
		approval: "write",
		intent: "omit",
		mcpServerName: serverName,
		mcpToolName,
		async execute() {
			return {
				content: [{ type: "text", text: message }],
				details: { serverName, mcpToolName, isError: true },
				isError: true,
			};
		},
	};
	return tool;
}

/**
 * Stands in for a tool a held settings change disabled: its registry entry is gone while the bound prompt keeps listing
 * it until the rebuild. A call to it by name (the agent loop's fallback, the Cursor exec bridge) is refused with the
 * hold's `refusal` ({@link AgentSession.heldToolRefusal}), the reason a direct call gets, instead of reported missing;
 * its approval denies with that reason, so no gate asks the user about it.
 */
function createHeldToolStandIn(name: string, refusal: string): Tool {
	return {
		name,
		label: name,
		description: refusal,
		parameters: {
			type: "object",
			properties: {},
			additionalProperties: true,
		},
		approval: { tier: "read", policy: "deny", reason: refusal },
		intent: "omit",
		async execute() {
			return { content: [{ type: "text", text: refusal }], isError: true };
		},
	};
}

function collectPendingMCPToolNames(explicitToolNames: readonly string[] | undefined): string[] {
	const names = new Set<string>();
	for (const name of explicitToolNames ?? []) {
		const normalized = name.toLowerCase();
		if (isMCPToolName(normalized)) names.add(normalized);
	}
	return [...names];
}

function logMCPLoadErrors(errors: MCPLoadResult["errors"]): void {
	for (const [serverName, error] of errors) {
		logger.error("MCP tool load failed", { path: `mcp:${serverName}`, error });
	}
}

function applyMCPEnvironment(result: { exaApiKeys: string[] }): void {
	if (result.exaApiKeys.length > 0 && !$env.EXA_API_KEY) {
		Bun.env.EXA_API_KEY = result.exaApiKeys[0];
	}
}

// Types
export interface CreateAgentSessionOptions {
	/** Working directory for project-local discovery. Default: getProjectDir() */
	cwd?: string;
	/** Additional workspace directories beyond cwd (multi-root), absolute or cwd-relative. */
	additionalDirectories?: string[];
	/**
	 * Project directories whose `.omp/secrets.yml` the secret mask loads besides cwd's (each directory once, cwd
	 * included; the global secrets load once either way): a subagent revived from its file whose live inputs come
	 * from a session in another directory passes that directory, so the secrets of both projects stay masked.
	 */
	secretsProjectDirs?: string[];
	/** Global config directory. Default: ~/.omp/agent */
	agentDir?: string;
	/** Spawns to allow. Default: "*" */
	spawns?: string;
	/** User-authorized model agents inherited from the parent session for nested delegation. */
	inheritedSessionAgents?: readonly AgentDefinition[];
	/** User-authorized secrets inherited by a child, never loaded from unrelated sessions. */
	inheritedNamedSecrets?: readonly NamedSecretEntry[];
	/** Child key scope for reconstructing the same keyed tokens as the parent. */
	inheritedSecretKeyDir?: string;

	/** Auth storage for credentials. Default: discoverAuthStorage(agentDir) */
	authStorage?: AuthStorage;
	/** Model registry. Default: constructed from <agentDir>/models.yml */
	modelRegistry?: ModelRegistry;
	/**
	 * Request credential resolver. Defaults to the model registry's normal
	 * session-affine resolver. Security scans use this narrow seam to keep one
	 * durable OAuth row pinned for the operation without changing ordinary
	 * provider routing.
	 */
	getApiKey?: AgentOptions["getApiKey"];
	/**
	 * Session whose stored credential affinities are copied into this session
	 * before any child credential operation: explicit pins always, automatic
	 * affinity only for providers this session's own transcript has not pinned.
	 * @internal
	 */
	credentialSourceSessionId?: string;
	/**
	 * OAuth account pools for this session: provider id → identity keys (see
	 * `AuthStorage.sessions.restrict`). A listed provider authenticates only with
	 * those accounts, never another account or an API key, and requests fail
	 * when none of them can serve. Applied after {@link credentialSourceSessionId}
	 * affinity is copied, and enforced on every key lookup through the session's
	 * model registry, whatever provider session id it carries (title generation,
	 * advisors, subagents this session spawns). A custom {@link getApiKey}
	 * bypasses it.
	 */
	oauthAccountPools?: OAuthAccountPools;

	/** Model to use. Default: from settings, else first available */
	model?: Model;
	/** Role whose alias selected {@link model} (CLI `--model pi/<role>`); retries walk that role's fallback chain. */
	modelRole?: string;
	/**
	 * Called where a deferred {@link modelPattern} selects one of {@link modelRole}'s own models, with that model
	 * (`provider/id`) and the thinking level the selection resolved. The CLI makes it `default` in the settings it
	 * owns, as it does for a role it resolved at once (main.ts); the session itself writes nothing into `settings`,
	 * which a caller may share with other sessions.
	 */
	onModelRoleSelected?: (selector: string, thinkingLevel: ConfiguredThinkingLevel | undefined) => void;
	/**
	 * Allow an explicit {@link model} to be rebound to its same-selector registry
	 * entry after initial background discovery. The CLI enables this for models
	 * it resolved from the registry; SDK-supplied model objects default to false
	 * so caller-owned routing and limits remain authoritative.
	 */
	rebindModelAfterDiscovery?: boolean;
	/**
	 * Skip retry.fallbackChains validation while building the session; the host
	 * MUST call `session.validateRetryFallbackChains()` once its first frame is
	 * up. Validation composes the catalog slice of every provider a chain names,
	 * so interactive startup keeps it off the first-frame path.
	 */
	deferRetryFallbackValidation?: boolean;
	/** @internal Reuse catalog reads made while preparing this launch. */
	hydrateStartupModelCaches?: HydrateStartupModelCaches;
	/** @internal Interactive host starts any deferred offline catalog reads after its first live frame. */
	deferStartupModelCacheHydration?: boolean;
	/** @internal Leave speculative credential reads and MCP discovery to the interactive host's warmup. */
	deferInteractiveStartupWork?: boolean;
	/** Raw model pattern(s) (e.g. from --model CLI flag) to resolve after extensions load.
	 * Used when model lookup is deferred because extension-provided models aren't registered yet. */
	modelPattern?: string | string[];
	/**
	 * Parent model selector a subagent falls back to when its deferred patterns
	 * resolve to no model, or to one without credentials.
	 */
	modelPatternParentFallback?: string;
	/**
	 * The deferred patterns are the model the agent's definition names, which no request named. Where neither they
	 * nor their `retry.fallbackChains` name a model, the session starts on none instead of on
	 * {@link modelPatternParentFallback}, which still ends a chain that serves.
	 */
	modelPatternFromAgentDefinition?: boolean;
	/** Role name used to install retry fallbacks after deferred subagent patterns resolve. */
	modelPatternFallbackRole?: string;
	/** Validated inherited retry chain for a deferred singleton pattern; empty explicitly disables fallbacks. */
	modelPatternDefaultFallbackChain?: string[];
	/**
	 * Called with the model of every main-loop request before it is sent; throw to
	 * refuse it. Per-call `model` subagents use it so no switch reaches a model the
	 * operator did not approve.
	 */
	assertDispatchModel?: (model: Model) => void;
	/**
	 * Disable retry fallback, context promotion and usage-aware fallback: the turn retries on, or fails
	 * with, its own model instead. Startup model selection, and the return to the primary after a
	 * startup fallback, are not affected. Per-call `model` subagents set it.
	 */
	disableModelFallback?: boolean;
	/** Never opt requests into a provider's optional server-side model fallback. Per-call `model` subagents set it. */
	disableServerSideFallback?: boolean;
	/**
	 * The one `retry.fallbackChains` key this session's own model walks: no model-selector, wildcard,
	 * other role or `default` chain applies to it, and context promotion is off. A hinted role (the
	 * advisor's) keeps its own chain. A subagent whose model a selector named sets its `subagent:<id>`
	 * role while `task.namedModelFallback` is off.
	 */
	exclusiveRetryFallbackRole?: string;
	/**
	 * Replace a deferred subagent pattern that cannot serve — absent from the
	 * catalog, or without working credentials — through its own
	 * `retry.fallbackChains` key, refusing the session when that chain is empty
	 * or exhausted, and record any replacement (`modelPatternParentFallback`
	 * included) as a fallback. Task spawns set it, and warm revival, which
	 * rebuilds the session from the spawn's own options, repeats that decision.
	 * Cold revival leaves it unset and keeps the plain credential fallback to
	 * the model session_init recorded.
	 */
	modelPatternChainFallback?: boolean;
	/** Thinking selector. Default: from settings, else unset */
	thinkingLevel?: ConfiguredThinkingLevel;
	/** Hard ceiling on the session's thinking effort (e.g. a task spawn's `task.maxEffort`-capped hint); retry-fallback recovery re-clamps to it. */
	thinkingLevelCeiling?: ThinkingLevelCeiling;
	/**
	 * Coarse task-spawn effort mapped onto the effort ladder of the model the
	 * session settles on, capped by `thinkingLevelCeiling`, for a caller that
	 * could not resolve the model itself. Takes precedence over `thinkingLevel`
	 * unless that model has no controllable effort. Session creation throws when
	 * the model has no effort at or below the ceiling, and a startup fallback
	 * chain skips such candidates.
	 */
	taskEffort?: TaskEffort;
	/** OpenAI service-tier override for this session. `null` omits `service_tier`. */
	openAIServiceTier?: ServiceTier | null;
	/**
	 * Speed from a `--model …:<speed>` suffix: sets the startup model's family tier (`std` clears it)
	 * over the configured, resumed, and `openAIServiceTier` tiers. Ignored when the model cannot run it.
	 */
	modelSpeed?: ModelSpeed;
	/**
	 * Highest prompt-cache warming mode for this session's main loop; the
	 * effective mode is the lower of this and `providers.cacheWarming`.
	 * Defaults to `"idle"` (the setting alone decides). Task subagents pass
	 * `"streaming"` so their long tool waits are bridged but nothing warms
	 * after they settle; one-shot sessions (standalone compaction, agentic
	 * commit, worker warm-up) pass `"off"`, which builds no warmer.
	 */
	cacheWarming?: CacheWarmingMode;
	/**
	 * Per-family service tiers for this session, replacing the `tier.*` settings
	 * and any persisted tier history. Called once the initial model is final —
	 * after deferred `modelPattern` resolution and auth fallback — so the caller
	 * can scope a tier to that model's provider family. The result is always
	 * persisted, even when empty, so resume and cold revival restore it instead
	 * of re-deriving tiers from settings.
	 */
	resolveServiceTierByFamily?: (model: Model | undefined) => ServiceTierByFamily;
	/** Models available for cycling (Ctrl+P in interactive mode) */
	scopedModels?: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>;
	/** The cycling scope was derived from enabledModels rather than an explicit override. */
	scopedModelsFromSettings?: boolean;
	/** Prewalk from the starting model to a fast/cheap target at the first edit/write once the todo list exists. */
	prewalk?: Prewalk;
	/**
	 * CLI prewalk selector awaiting extension provider registration; patterns retain role fallback order, and
	 * `roleLookup` answers what each role names as the launch read it (before `--model` rewrote `default`), also for a
	 * role the target names through another role or inherits from `default`.
	 */
	deferredPrewalk?: { target: string; patterns: string[]; roleLookup?: ModelRoleLookup };
	/**
	 * A plan-yolo hand-off target (`--plan-yolo-into`) whose chain names an entry not in the launch catalog: resolved
	 * once extensions register (`resolvePlanYoloTarget`) into {@link planYolo}, or refused there.
	 */
	deferredPlanYolo?: { target: string };
	/** Host-owned display sink for non-fatal startup prewalk and plan-yolo warnings. */
	onPrewalkWarning?: (warning: string) => void;
	/** Keep `prewalk.auto` away from the startup session (`--no-prewalk`); `/new` lifts it. */
	suppressAutoPrewalk?: boolean;
	/**
	 * Session is IRC-routable before its owner sends the first prompt (task executor spawns): until
	 * then, incoming IRC messages queue for that prompt's turn instead of waking one without it.
	 */
	awaitingAssignment?: boolean;
	/** Force read-only plan mode at start, auto-approve on the model's first resolve call, then switch to execute. */
	planYolo?: PlanYolo;

	/** Provider-facing system prompt override. Replaces the fully rendered default blocks. */
	systemPrompt?: string | string[] | ((defaultPrompt: string[]) => string | string[] | BaseSystemPromptState);
	/**
	 * Exact decisions captured with an internal fixed string/array prompt copy. Omit for an ordinary override:
	 * requesting inline descriptors does not mean arbitrary fixed text contains the generated inventory.
	 * A callback reports inventory through the default blocks it retains instead.
	 */
	systemPromptRequestSwitches?: CommittedPromptRequestSwitches;
	/** Source locations captured with an internal fixed copy; not applied to callback renders. */
	systemPromptSources?: SystemPromptSources;
	/** Raw template replacing the bundled default system prompt rendering. */
	systemPromptTemplate?: string;
	/** Already-loaded custom prompt text rendered through the bundled custom system prompt template. */
	customSystemPrompt?: string;
	/** Already-loaded text appended through the bundled system prompt templates. */
	appendSystemPrompt?: string;
	/**
	 * Already-loaded title-generation system prompt override (typically
	 * {@link discoverTitleSystemPromptFile} → {@link resolvePromptInput}). When
	 * set, every automatic session-title generation path on this session — the
	 * first-input title and the replan-driven refresh — uses this prompt
	 * instead of the bundled default. Refresh on cwd change via
	 * {@link AgentSession.setTitleSystemPrompt}.
	 */
	titleSystemPrompt?: string;
	/** Optional provider-facing session identifier for prompt caches and sticky auth selection.
	 * Keeps persisted session files isolated while reusing provider-side caches. */
	providerSessionId?: string;
	/** Optional provider-facing prompt cache key, distinct from request lineage. */
	providerPromptCacheKey?: string;
	/** Task-derived cache candidate; applied only when the actual request model opts in. */
	taskPromptCacheKey?: string;
	/** Whether `providerPromptCacheKey` is caller-pinned or inherited from a full fork. */
	providerPromptCacheKeySource?: "explicit" | "fork";
	/** Absolute wall-clock deadline in Unix epoch milliseconds. */
	deadline?: number;
	/** Cost gate of the parent session tree; without one the session starts its own from `session.warnCost` / `session.maxCost`. */
	costGate?: CostGateApi;

	/** Custom tools to register (in addition to built-in tools). Accepts both CustomTool and ToolDefinition. */
	customTools?: (CustomTool | ToolDefinition)[];
	/**
	 * Inline extensions (merged with discovery). In-process child sessions (subagents, `/tan` forks)
	 * rebind these factories; worker-thread subagents cannot import a closure, so they run without
	 * them and the parent logs a warning naming each one. Hooks that must also run there belong in an
	 * extension file ({@link additionalExtensionPaths}).
	 */
	extensions?: ExtensionFactory[];
	/**
	 * Inline extensions bound to this session only: never rebound in child sessions or sent to
	 * worker threads. The interactive CLI installs its Warp event bridge here, which belongs to the
	 * top-level terminal session alone.
	 *
	 * @internal
	 */
	topLevelExtensions?: ExtensionFactory[];
	/** Additional extension paths to load (merged with discovery). */
	additionalExtensionPaths?: string[];
	/** Disable extension discovery (explicit paths still load). */
	disableExtensionDiscovery?: boolean;
	/**
	 * Live extension-root policy inherited by a child session. Keeps recursive
	 * sub-discovery aligned with the parent while `preloadedExtensionPaths` only
	 * optimizes extension-module loading.
	 *
	 * @internal
	 */
	extensionRoots?: () => EffectiveExtensionRoots;
	/**
	 * Pre-loaded extensions (skips file discovery and the per-session factory
	 * call). Used by the CLI when extensions are loaded early to parse custom
	 * flags — the same process owns the returned instances, so reusing them is
	 * safe. A prepared extension with no `scope` is read as `explicit`.
	 *
	 * NEVER pass this across session boundaries (e.g. parent → subagent).
	 * `Extension` instances close over a parent-bound `ExtensionAPI` (cwd,
	 * eventBus, runtime), and reusing them would route tools/handlers/commands
	 * back through the parent. For subagents, forward
	 * {@link preloadedPreparedExtensions} instead.
	 *
	 * @internal
	 */
	preloadedExtensions?: Omit<LoadExtensionsResult, "preparedExtensions"> & {
		preparedExtensions?: PreparedExtensionInput[];
	};
	/**
	 * Extension sources whose binding waits until the session's first
	 * {@link AgentSession.loadDeferredExtensions} call (the CLI starts it once the
	 * composer accepts input; every submission and turn awaits it). They bind
	 * into the session runtime of {@link preloadedExtensions}, after it. Ignored
	 * for restricted-tool sessions.
	 *
	 * @internal
	 */
	deferredExtensionPaths?: readonly ExtensionPathEntry[];
	/**
	 * Pre-discovered extension source paths, each with its scope; a bare path is read as `explicit`. When provided,
	 * the filesystem-scan inside `discoverExtensionPaths()` is skipped — the session still calls
	 * `loadExtensions()` itself so each `Extension` is bound to THIS session's
	 * `ExtensionAPI` (cwd, eventBus, runtime).
	 *
	 * Compatibility pass-through for callers that do not have prepared factories.
	 */
	preloadedExtensionPaths?: (string | ExtensionPathEntry)[];
	/**
	 * Session-independent imported extension factories. Child sessions, including
	 * restricted children, rebind these to their own ExtensionAPI without
	 * re-evaluating the module graph. Restricted children retain hooks/providers,
	 * but never expose extension-contributed tools. One with no `scope` is read as `explicit`.
	 * @internal
	 */
	preloadedPreparedExtensions?: readonly PreparedExtensionInput[];
	/**
	 * Pre-discovered custom-tool source paths from `.omp/tools/`, `.claude/tools/`,
	 * plugins, etc. When provided, the filesystem-scan inside
	 * `discoverCustomToolPaths()` is skipped — subagents inherit the parent's
	 * scan result and call `loadCustomTools()` themselves so each session binds
	 * tools to its OWN `CustomToolAPI` (cwd, exec, pushPendingAction, UI).
	 *
	 * Forwarding the loaded `LoadedCustomTool[]` instances directly would reuse
	 * the parent's session-bound API and route tool execution back through the
	 * parent — wrong for isolated tasks and for pending-action routing.
	 */
	preloadedCustomToolPaths?: ToolPathWithSource[];

	/** Shared event bus for tool/extension communication. Default: creates new bus. */
	eventBus?: EventBus;

	/**
	 * Root-scoped bus carrying `task:subagent:*` observability frames for this
	 * session and every subagent it spawns. Default: creates a new bus per
	 * root session; `buildSubagentSession` inherits the spawner's.
	 */
	subagentEventBus?: EventBus;

	/** Skills. Default: discovered from multiple locations */
	skills?: readonly Skill[];
	/** Skill files or directories loaded in addition to `skills`/discovery, even when `skills` is `[]` (`--skill`). */
	skillPaths?: string[];
	/**
	 * Forwarded by a parent session when spawning a subagent so the child
	 * skips full skill discovery (perf only — not an opt-out request). When
	 * `skills` is set for this reason, `discoverStartupSkillPaths()` still
	 * merges directories a subagent's own `resources_discover` handlers
	 * contribute at its own startup into the inherited snapshot (user-configured
	 * entries win) instead of leaving them permanently unreachable. Leave unset
	 * for a caller-supplied fixed snapshot that must stay untouched.
	 */
	mergeDiscoveredSkillPaths?: boolean;
	/** Parent-hidden skill names stay hidden even when child discovery replaces their files. */
	inheritedHiddenSkillNames?: readonly string[];
	/** Rules. Default: discovered from multiple locations */
	rules?: Rule[];
	/** Context files (AGENTS.md content). Default: discovered walking up from cwd */
	contextFiles?: Array<{ path: string; content: string }>;
	/** Discover no context files: not from cwd (on start or a cwd change), not for additional workspace roots, and no nested AGENTS.md list. Explicit `contextFiles` still load. Inherited by subagents. */
	noContextFiles?: boolean;
	/** Drop every context file named `AGENTS.md`: from `contextFiles`, cwd discovery, and additional workspace roots. Set for task subagents. */
	excludeAgentsMd?: boolean;
	/** Pre-built workspace tree (skips re-scanning; passed by parents to subagents). */
	workspaceTree?: WorkspaceTree;
	/** Prompt templates. Default: discovered from cwd/.omp/prompts/ + agentDir/prompts/ */
	promptTemplates?: PromptTemplate[];
	/** File-based slash commands. Default: discovered from commands/ directories */
	slashCommands?: FileSlashCommand[];

	/**
	 * Enable MCP capabilities. `false` skips MCP discovery and ignores
	 * `mcpManager`, preventing process-global or inherited MCP access. Default:
	 * true.
	 */
	enableMCP?: boolean;
	/** Existing MCP manager to reuse when MCP is enabled (skips discovery, propagates to toolSession). */
	mcpManager?: MCPManagerApi;
	/**
	 * MCP tools minted from a parent's shared manager (subagent proxies). They
	 * register as manager-owned MCP tools — active from the start and replaced
	 * wholesale by `refreshMCPTools` — so a parent `/mcp reload` can both add
	 * and remove them. Passed as `customTools` they would instead be retained as
	 * extension-owned tools across every refresh. A same-named `customTools`
	 * entry keeps precedence and drops the proxy. Ignored for restricted sessions.
	 */
	mcpTools?: CustomTool[];
	/** This session's view of {@link mcpManager} when it shares one it does not own (subagents); see `MCPManagerApi.getTools`. */
	mcpToolScope?: MCPToolScope;
	/** Refreshes this session's MCP tools from {@link mcpManager}'s current view at once; set by the follower of a shared manager (`ToolSession.syncMCPTools`). */
	syncMCPTools?: () => Promise<void>;

	/** Enable LSP integration (tool, formatting, diagnostics, warmup). Default: true */
	enableLsp?: boolean;
	/** Restrict LSP to navigation and diagnostics even when enabled. Defaults to true for restricted sessions. */
	lspReadOnly?: boolean;
	/** Whether this invocation may expose IRC. `false` removes it even for subagents. */
	enableIrc?: boolean;
	/** Skip subprocess-kernel availability checks and prelude warmup */
	skipPythonPreflight?: boolean;
	/** Tool names explicitly requested (enables disabled-by-default tools) */
	toolNames?: string[];
	/** Names from `toolNames` that a fork inherits as tool commands rather than explicit top-level tools. */
	mountedToolNames?: string[];
	/** Limit the session to explicitly supplied tool names, without discovered extras. */
	restrictToolNames?: boolean;
	/**
	 * Permit only caller-supplied SDK custom tools inside a restricted session.
	 * They must still be named in {@link toolNames}; discovered extensions, MCP,
	 * and ambient custom tools remain disabled. Default: false.
	 */
	allowRestrictedCustomTools?: boolean;
	/**
	 * Admit tools registered by this restricted session's bound extensions
	 * ({@link preloadedPreparedExtensions}), including same-name overrides of
	 * built-ins. Extension sources stay restricted (no discovery, inline
	 * `extensions`, or extension paths). An admitted tool starts active only
	 * when named in {@link toolNames}; the extension may enable it later via
	 * `pi.setActiveTools`. Restricted subagents spawned from this session
	 * (task tool, revival) inherit the opt-in. Default: false.
	 */
	allowRestrictedExtensionTools?: boolean;

	/** Output schema for structured completion (subagents). */
	outputSchema?: unknown;
	/** Enforcement policy for {@link outputSchema}; defaults to legacy permissive behavior. */
	outputSchemaMode?: StructuredSubagentSchemaMode;
	/** Whether to include the yield tool by default */
	requireYieldTool?: boolean;
	/**
	 * Whether this top-level session takes over, until disposed, the process-global state that
	 * follows one settings instance (setting effects and capability provider toggles) and, from
	 * before its custom tools load, the snapshots callers that name no session read: the skills and
	 * rules `skill://` and `rule://` fall back to and its `localProtocolOptions` as the `local://`
	 * override. A startup that names `expectedAgentRef` takes them only once it holds its agent id.
	 * Helper sessions a host session spawns on its behalf (security scan, agent-spec generation) pass
	 * `false`. Subagents (`parentTaskPrefix`/`taskDepth`) never bind. Default: true.
	 */
	bindProcessState?: boolean;
	/** Task recursion depth (for subagent sessions). Default: 0 */
	taskDepth?: number;
	/**
	 * Mark the session as a `/tan` fork: an idle wait then steers the fork to
	 * wait again while its assignment is blocked.
	 */
	tanFork?: boolean;
	/** Parent Hindsight state to alias for subagent memory tools. */
	parentHindsightSessionState?: HindsightSessionStateApi;
	/** Parent Mnemopi state: subagents alias it; a top-level fork (`/tan`) inherits its delivered recall. */
	parentMnemopiSessionState?: MnemopiSessionStateApi;
	/**
	 * The session a `/tan` clone forks while that session withholds a change (a held settings change, a kept restored
	 * prompt), given while the clone declares the tools that session's requests declare: the clone's fixed
	 * `systemPrompt` is that session's build ({@link AgentSession.withheldPromptBuild}), so the clone restores the
	 * prompt its copied transcript stores, which that session's operator inputs built, and sends its fixed prompt once
	 * the change goes out. The digest it compares is read from the session itself.
	 */
	tanParent?: AgentSession;
	/**
	 * A `/tan` clone's parent's live build ({@link AgentSession.livePromptBuild}), given beside the clone's fixed
	 * `systemPrompt`, a copy of what the parent sends: while the clone's base has the bytes of the parent's, the clone's
	 * instruction-section notices tell the live texts of that build, not the copy's.
	 */
	livePromptBuild?: LivePromptBuild;
	/** Pre-allocated agent identity for IRC routing. Default: "Main" for top-level, parentTaskPrefix-derived for sub. */
	agentId?: string;
	/** Display name for the agent in IRC. Default: "main" or "sub". */
	agentDisplayName?: string;
	/**
	 * Agent definition name used to evaluate rule `agents` scoping. Defaults to
	 * "main" for a top-level session / "sub" for a subagent.
	 */
	agentName?: string;
	/** Optional shared agent registry for IRC routing. Default: AgentRegistry.global(). */
	agentRegistry?: AgentRegistryApi;
	/**
	 * Registry generation authorized for this creation. `null` requires the id
	 * to be absent; an AgentRef allows a parked revival to reuse only that ref.
	 * Undefined preserves legacy unconditional registration for external SDK callers.
	 * @internal
	 */
	expectedAgentRef?: AgentRef | null;
	/** Parent task ID prefix for nested artifact naming (e.g., "Extensions") */
	parentTaskPrefix?: string;
	/** Parent's async jobs and delivery sinks; child sessions never resolve a process-global manager. */
	asyncJobManager?: AsyncJobManagerApi;
	/**
	 * Writes the specs of the root session's live job widgets. Defaults to the
	 * `widget` model role when `hasUI` is true or `async.widgets` is set
	 * explicitly, else none (fallback views only); tests inject a fake. Ignored
	 * for child sessions, which share their root's widgets.
	 */
	jobWidgetAuthor?: JobWidgetAuthor;
	/**
	 * Writes the captions of the root session's long command jobs. Defaults
	 * to the `widget` model role under the same rule as {@link jobWidgetAuthor},
	 * else none; ignored for child sessions, like it.
	 */
	jobCaptionWriter?: JobCaptionWriter;
	/**
	 * Registry id of the spawning agent, recorded as this subagent's parent in
	 * the agent registry. Distinct from `parentTaskPrefix`, which is this agent's
	 * own artifact/output-id prefix (the executor passes the child's own id
	 * there, so it must never double as the parent link). Undefined for the
	 * top-level "Main" session, which has no parent.
	 */
	parentAgentId?: string;
	/** Identity of the live spawning session, recorded alongside its registry id. */
	parentSessionKey?: string;
	/**
	 * Id of the main session whose subagent tree this session joins, which its own spawns join too
	 * (`ToolSession.getRootSessionId`). Undefined for a main session, and for a subagent spawned under none.
	 */
	rootSessionId?: string;

	/** Session manager. Default: session stored under the configured agentDir sessions root */
	sessionManager?: SessionManager;

	/** Override local:// protocol options for subagent local:// sharing. Default: uses the session's own artifacts dir and session ID. */
	localProtocolOptions?: LocalProtocolOptions;

	/** Settings instance. Default: Settings.init({ cwd, agentDir }) */
	settings?: Settings;
	/**
	 * Legacy alias for `settings`. Older Pi extensions pass SettingsManager.create(...)
	 * through this field; accept it so their SDK calls keep the configured settings.
	 */
	settingsManager?: Settings | Promise<Settings>;

	/** Whether UI is available (enables interactive tools like ask). Default: false */
	hasUI?: boolean;
	/**
	 * When a resumed session's saved models cannot be restored even after
	 * discovery, allow continuing with a warning on another model: the settings
	 * default at startup (`modelFallbackMessage`), or the current model when
	 * `switchSession` later opens another session. Applies only when `hasUI` is
	 * true and `retry.modelFallback` is on; otherwise `createAgentSession` and
	 * `switchSession` throw `Could not restore model <provider/id>`. Hosts whose
	 * `hasUI` only enables tool dialogs and cannot show the warning (rpc-ui) set
	 * this to false. Default: true.
	 */
	allowSessionModelFallback?: boolean;
	/**
	 * A human can answer synchronous prompts even without a terminal UI (e.g. an
	 * ACP client rendering elicitation forms). Enables `ask` without enabling
	 * TUI-only session behavior such as eager LSP warmup. An explicit `false` also
	 * keeps saved-reset consent off the extension UI context. Default: `hasUI`.
	 */
	interactivePrompts?: boolean;
	/** Keep `ask` advertised in a headless fork sharing a parent's tool-schema prefix; calls still fail without UI. */
	advertiseHeadlessAsk?: boolean;
	/**
	 * Register the `vibe_*` tools in a fork of a vibe-mode parent (a `/tan` clone) so it keeps the
	 * parent's tool-schema prefix; every call fails. Ignored for top-level sessions, which own the real
	 * vibe tools.
	 */
	advertiseVibeTools?: boolean;
	/**
	 * Whether `read` treats an edit tool as available (hashline output and description), overriding the
	 * value derived from {@link toolNames}. A `/tan` clone passes its parent's value: a vibe-mode parent
	 * keeps `edit` registered but inactive, and its `read` schema must match for the clone to share the
	 * parent's prompt cache.
	 */
	hasEditTool?: boolean;
	/**
	 * The user approves agent `cfg://` settings writes through the process-global
	 * host (`setCfgApprovalHost`). Only the top-level TUI session sets this; every
	 * other session gets no `cfg://` in its prompt and has writes refused. Default: false.
	 */
	settingsApproval?: boolean;
	/**
	 * Replies render in omp's own TUI transcript, which draws Mermaid, ```svg
	 * figures and table charts; only then does the system prompt mention them.
	 * Print, RPC, ACP and subagent sessions read replies as text. Default: false.
	 */
	tuiTranscript?: boolean;
	/**
	 * A one-shot print run (`-p`, `--mode json`) whose reply is read as plain text: the system prompt
	 * drops reader-facing chrome (LaTeX/color formatting, personality). RPC and ACP clients keep it.
	 * Default: false.
	 */
	printMode?: boolean;
	/**
	 * Name the unnamed session from the operator's messages once each reply begins
	 * (see `title.generator`). Only the interactive TUI sets this; ignored for subagents. Default: false.
	 */
	autoTitle?: boolean;
	/**
	 * The host shows the main session's title (RPC and ACP clients), so a todo replan may name an untitled
	 * session. `autoTitle` implies it; ignored for subagents. Default: false.
	 */
	showsTitle?: boolean;
	/**
	 * Hold background routing-hint compression (MCP namespace hints) until
	 * {@link AgentSession.startHintCompression}: resolving its model composes the
	 * whole model catalog. The interactive TUI sets this and starts it after the first frame.
	 * Default: false, which starts it once the session (and so its cost gate) exists.
	 */
	deferHintCompression?: boolean;
	/**
	 * Defer `confirm` reserve-policy fallback until AgentSession prompt-time UI is configured.
	 * ACP uses this while capabilities are negotiated without enabling UI-only tools.
	 */
	deferUsageReserveConfirmation?: boolean;

	/**
	 * Opt-in OpenTelemetry instrumentation forwarded to the underlying Agent.
	 * Passing `{}` enables the loop's GenAI-semantic-convention spans. See
	 * {@link AgentTelemetryConfig} for the full surface (hooks, content capture,
	 * cost estimator, agent identity).
	 *
	 * Safe to enable without an OTEL SDK registered in the host: the
	 * `@opentelemetry/api` package returns a no-op tracer in that case.
	 */
	telemetry?: AgentTelemetryConfig;

	/**
	 * Fired once, when the agent loop hands its first request to the provider
	 * transport (i.e. the `streamFn` wrapper is first invoked). Used to measure
	 * subagent launch latency — the boundary between "session built" and "model
	 * call dispatched". This is the loop's dispatch point, slightly before the
	 * actual provider HTTP call (per-request prep, identical across all
	 * requests, follows it), which is the right granularity for launch timing.
	 */
	onFirstChatDispatch?: () => void;

	/** Whether to auto-approve all tool calls (--auto-approve CLI flag). Default: false */
	autoApprove?: boolean;
}

/** Result from createAgentSession */
export interface CreateAgentSessionResult {
	/** The created session */
	session: AgentSession;
	/** Extensions result (loaded extensions + runtime) */
	extensionsResult: LoadExtensionsResult;
	/** Update tool UI context (interactive mode) */
	setToolUIContext: (uiContext: ExtensionUIContext, hasUI: boolean) => void;
	/** MCP manager for server lifecycle management (undefined if MCP disabled) */
	mcpManager?: MCPManager;
	/** Warning if session was restored with a different model than saved */
	modelFallbackMessage?: string;
	/** LSP servers detected for startup; warmup may continue in the background */
	lspServers?: LspStartupServerInfo[];
	/** Start cache-aware online runtime model discovery after the first UI paint. */
	startBackgroundModelDiscovery?: () => Promise<void>;
	/** @internal Replay the remaining offline catalog before starting interactive background discovery. */
	hydrateDeferredModelCaches?: () => Promise<void>;
	/** @internal Starts deferred MCP discovery and credential prefetch once the composer is live. */
	startDeferredInteractiveWork?: () => void;
	/** Shared event bus for tool/extension communication */
	eventBus: EventBus;
	/** Root-scoped bus carrying this session tree's `task:subagent:*` frames. */
	subagentEventBus?: EventBus;
}

export type DialectFormat = "auto" | "native" | Dialect;

export function resolveDialect(
	format: DialectFormat,
	model: (Pick<Model, "supportsTools"> & Partial<Pick<Model, "id">>) | undefined,
): Dialect | undefined {
	if (format === "native") return undefined;
	if (format === "auto") {
		if (model?.supportsTools !== false) return undefined;
		if (!model.id) return "glm";
		const preferred = preferredDialect(model.id);
		return preferred === FALLBACK_DIALECT ? "glm" : preferred;
	}
	return format;
}

// Re-exports

export type { PromptTemplate } from "./config/prompt-templates";
export { Settings } from "./config/settings";
export type { SkillsSettings } from "./extensibility/settings";
export type { CustomCommand, CustomCommandFactory } from "./extensibility/custom-commands/types";
export type { CustomTool, CustomToolFactory } from "./extensibility/custom-tools/types";
export type * from "./extensibility/extensions";
export type { Skill } from "./extensibility/skills";
export type { FileSlashCommand } from "./extensibility/slash-commands";
export type { MCPManager, MCPServerConfig, MCPServerConnection, MCPToolsLoadResult } from "./mcp";
// Direct SDK sessions (bypassing every built-in mode) must call this once,
// after `createAgentSession()` and before the first `session.prompt()`, to
// get `session_start`/`resources_discover` extension lifecycle events —
// see docs/sdk.md#extension-lifecycle-events-session_start--resources_discover.
export { type InitializeExtensionsOptions, initializeExtensions } from "./modes/runtime-init";
// Agent registry: pass a private instance per `createAgentSession` when
// embedding several concurrent top-level sessions in one process (the default
// global registry admits only one "Main" per process generation).
export { type AgentRef, AgentRegistry, MAIN_AGENT_ID } from "./registry/agent-registry";
export type { Tool } from "./tools";
export { buildDirectoryTree, buildWorkspaceTree, type DirectoryTree, type WorkspaceTree } from "./workspace-tree";

export {
	// Individual tool classes (for custom usage)
	BashTool,
	// Tool classes and factories
	BUILTIN_TOOLS,
	createTools,
	EditTool,
	EvalTool,
	GlobTool,
	GrepTool,
	HIDDEN_TOOLS,
	ReadTool,
	type ToolSession,
	WebSearchTool,
	WriteTool,
};

// Helper Functions

// Discovery Functions

export { discoverAuthStorage };
export { discoverSessionExtensionPaths, loadSessionExtensions };
export { SessionModelRestoreError, resolvePrewalkTarget };

/**
 * Discover extensions from cwd.
 */
export async function discoverExtensions(cwd?: string): Promise<LoadExtensionsResult> {
	const resolvedCwd = cwd ?? getProjectDir();

	return discoverAndLoadExtensions([], resolvedCwd);
}

type CliExtensionProviderOptions = ExtensionDiscoveryOptions & {
	/** Discover extension model catalogs after registration (default true); usage-only commands skip it. */
	discoverModels?: boolean;
};

/**
 * The source entries of the file-backed extensions `result` bound: each bound extension's source file (never an
 * inline factory's per-session `<inline-N>` id), at the scope of the prepared entry it was imported from; a file no
 * prepared entry names (a caller-loaded result without them) is the caller's own, `explicit`. What a session
 * forwards to its children.
 */
function boundExtensionPaths(result: LoadExtensionsResult): ExtensionPathEntry[] {
	const scopes = new Map(
		(result.preparedExtensions ?? []).map(prepared => [prepared.resolvedPath, prepared.scope] as const),
	);
	return result.extensions
		.filter(extension => isFilesystemSourcePath(extension.resolvedPath))
		.map(({ resolvedPath }) => ({ path: resolvedPath, scope: scopes.get(resolvedPath) ?? "explicit" }));
}

/**
 * Load discovered/configured extensions and register their providers into
 * `modelRegistry`, then discover the dynamic provider catalogs. One-shot CLIs
 * (`omp bench`, dry-balance) build a bare {@link ModelRegistry} that only knows
 * built-in catalog providers; without this, providers contributed by an
 * extension (e.g. a custom OpenAI-compatible provider under
 * `~/.omp/agent/extensions/`) never reach model resolution. Mirrors the
 * session / `omp models` path: drain the queued provider registrations, then
 * `refreshRuntimeProviders` so dynamically-discovered models exist before
 * selectors are resolved, unless `discoverModels: false` (e.g. `omp usage`,
 * which needs only registered usage providers).
 */
export async function loadCliExtensionProviders(
	modelRegistry: ModelRegistry,
	settings: Settings,
	cwd: string,
	options: CliExtensionProviderOptions = {},
): Promise<void> {
	const eventBus = new EventBus();
	const extensionsResult = await loadSessionExtensions(options, cwd, settings, eventBus);
	const activeSources = extensionsResult.extensions.map(extension => extension.path);
	modelRegistry.syncExtensionSources(activeSources);
	modelRegistry.clearSourceRegistrations(new Set(activeSources));
	for (const { name, config, sourceId } of extensionsResult.runtime.pendingProviderRegistrations) {
		modelRegistry.registerProvider(name, config, sourceId);
	}
	extensionsResult.runtime.pendingProviderRegistrations = [];
	if (options.discoverModels !== false) await modelRegistry.refreshRuntimeProviders();
}

/**
 * Discover skills from cwd and agentDir.
 */
export async function discoverSkills(
	cwd?: string,
	_agentDir?: string,
	settings?: SkillsSettings & Pick<LoadSkillsOptions, "disabledExtensions">,
): Promise<{ skills: Skill[]; warnings: SkillWarning[] }> {
	return await loadSkillsInternal({
		...settings,
		cwd: cwd ?? getProjectDir(),
	});
}

/**
 * Discover context files (AGENTS.md) walking up from cwd.
 * Returns files sorted by depth (farther from cwd first, so closer files appear last/more prominent).
 */
export async function discoverContextFiles(
	cwd?: string,
	_agentDir?: string,
	disabledExtensions?: string[],
): Promise<Array<{ path: string; content: string; depth?: number }>> {
	return await loadContextFilesInternal({
		cwd: cwd ?? getProjectDir(),
		disabledExtensions,
	});
}

/**
 * Discover prompt templates from cwd and agentDir.
 */
export async function discoverPromptTemplates(cwd?: string, agentDir?: string): Promise<PromptTemplate[]> {
	return await loadPromptTemplatesInternal({
		cwd: cwd ?? getProjectDir(),
		agentDir: agentDir ?? getAgentDir(),
	});
}

/**
 * Discover file-based slash commands from commands/ directories.
 */
export async function discoverSlashCommands(cwd?: string): Promise<FileSlashCommand[]> {
	return loadSlashCommandsInternal({ cwd: cwd ?? getProjectDir() });
}

/**
 * Discover custom commands (TypeScript slash commands) from cwd and agentDir.
 */
export async function discoverCustomTSCommands(cwd?: string, agentDir?: string): Promise<CustomCommandsLoadResult> {
	const resolvedCwd = cwd ?? getProjectDir();
	const resolvedAgentDir = agentDir ?? getAgentDir();

	return loadCustomCommandsInternal({
		cwd: resolvedCwd,
		agentDir: resolvedAgentDir,
	});
}

/**
 * Discover MCP servers from .mcp.json files.
 * Returns the manager and loaded tools.
 */
export async function discoverMCPServers(cwd?: string): Promise<MCPToolsLoadResult> {
	const resolvedCwd = cwd ?? getProjectDir();
	return discoverAndLoadMCPTools(resolvedCwd);
}

// API Key Helpers

// System Prompt

export interface BuildSystemPromptOptions {
	tools?: Tool[];
	skills?: Skill[];
	contextFiles?: Array<{ path: string; content: string }>;
	cwd?: string;
	customPrompt?: string;
	/** Raw template replacing the bundled default system prompt rendering. */
	systemPromptTemplate?: string;
	appendPrompt?: string;
	inlineToolDescriptors?: boolean;
	includeWorkspaceTree?: boolean;
	/** Include the read-only security:// resource inventory entry. Default: false. */
	securityEnabled?: boolean;
	/** Eval preludes to advertise; each contributes its `guidance` block. Default: none. */
	evalPreludes?: readonly Pick<EvalPreludeDefinition, "name" | "guidance">[];
}

/**
 * Build the default provider-facing system prompt blocks.
 *
 * The returned `systemPrompt` preserves the stable harness prompt and dynamic project context
 * as separate entries so providers can cache prompt prefixes without concatenating blocks.
 */
export async function buildSystemPrompt(options: BuildSystemPromptOptions = {}): Promise<BuildSystemPromptResult> {
	const toolNames = options.tools?.map(tool => tool.name);
	const toolMap = options.tools ? new Map(options.tools.map(tool => [tool.name, tool])) : undefined;
	const promptTools = toolMap
		? projectSystemPromptToolMetadata(
				toolMap,
				options.inlineToolDescriptors ? { mode: "full" } : { mode: "compact", toolNames: toolNames ?? [] },
			)
		: undefined;
	return await buildSystemPromptInternal({
		cwd: options.cwd,
		customPrompt: options.customPrompt,
		systemPromptTemplate: options.systemPromptTemplate,
		skills: options.skills,
		contextFiles: options.contextFiles,
		appendSystemPrompt: options.appendPrompt,
		inlineToolDescriptors: options.inlineToolDescriptors,
		includeWorkspaceTree: options.includeWorkspaceTree,
		securityEnabled: options.securityEnabled,
		evalPreludes: options.evalPreludes,
		toolNames,
		tools: promptTools,
	});
}

// Internal Helpers

function createCustomToolContext(ctx: ExtensionContext): CustomToolContext {
	return {
		sessionManager: ctx.sessionManager,
		modelRegistry: ctx.modelRegistry,
		model: ctx.model,
		isIdle: ctx.isIdle,
		hasQueuedMessages: ctx.hasPendingMessages,
		abort: ctx.abort,
		localProtocolOptions: ctx.localProtocolOptions,
		// The call's own UI, not the extension's: plain RPC mode gives tools none.
		ui: ctx.toolContext?.ui,
		hasUI: ctx.toolContext?.hasUI,
		toolCall: ctx.toolContext?.toolCall,
	};
}

function isCustomTool(tool: CustomTool | ToolDefinition): tool is CustomTool {
	// To distinguish, we mark converted tools with a hidden symbol property.
	// If the tool doesn't have this marker, it's a CustomTool that needs conversion.
	return !("__isToolDefinition" in tool);
}

function isLegacyBuiltinToolDefinition(tool: CustomTool | ToolDefinition): boolean {
	return !isCustomTool(tool) && "__ompLegacyBuiltinTool" in tool && tool.__ompLegacyBuiltinTool === true;
}

const TOOL_DEFINITION_MARKER = Symbol("__isToolDefinition");
/** Matches the truncation applied to per-server instructions inside `renderSystemPrompt`. */
const MAX_MCP_INSTRUCTIONS_LENGTH = 4000;
/**
 * Heading of the section `system-prompt.md` renders while tool commands are mounted: a prompt handed over whole (a
 * `/tan` clone's parent's, a revived task's stored one) carries the commands' catalog when it carries this.
 */
const TOOL_COMMANDS_PROMPT_HEADING = "# Tool Commands";
const TOOL_COMMANDS_PROMPT_SECTION = new RegExp(
	`(?:^|\\n)${TOOL_COMMANDS_PROMPT_HEADING}\\n([\\s\\S]*?)(?=\\n(?:# |⁂ )|$)`,
);
/** Built-ins `createTools` force-includes into explicit tool lists; the active set mirrors them. */
const SESSION_MANAGED_BUILTIN_TOOL_NAMES = ["manage_skill", "learn", "context_notes", "new_context"];

/**
 * The role a list given to a session records its candidates under (a spawn names its own). The candidates are the
 * session's ({@link ModelCandidates}); only a spawn's own role goes into its own settings too.
 */
const SESSION_LIST_ROLE = "session:list";

let sshCleanupRegistered = false;

async function cleanupSshResources(): Promise<void> {
	try {
		await closeAllConnections();
	} catch (error) {
		logger.warn("SSH cleanup failed", { error: String(error) });
	}
}

function registerSshCleanup(): void {
	if (sshCleanupRegistered) return;
	sshCleanupRegistered = true;
	postmortem.register("ssh-cleanup", cleanupSshResources);
}

let evalCleanupRegistered = false;

function registerEvalCleanup(): void {
	if (evalCleanupRegistered) return;
	evalCleanupRegistered = true;
	postmortem.register("python-cleanup", disposeAllKernelSessions);
}

export function customToolToDefinition(tool: CustomTool, sourcePath?: string): ToolDefinition {
	const definition: ToolDefinition & { [TOOL_DEFINITION_MARKER]: true } = {
		name: tool.name,
		label: tool.label,
		description: tool.description,
		parameters: tool.parameters,
		hidden: tool.hidden,
		defaultInactive: tool.hidden === true,
		loadMode: defaultLoadModeForToolName(tool.name, tool.loadMode),
		deferrable: tool.deferrable,
		readsSkillUris: tool.readsSkillUris,
		approval: typeof tool.approval === "function" ? tool.approval.bind(tool) : tool.approval,
		// Extension tools take part in Ask-and-remember grants through the same bridge.
		approvalCacheTargets:
			typeof tool.approvalCacheTargets === "function"
				? tool.approvalCacheTargets.bind(tool)
				: tool.approvalCacheTargets,
		// Preserved through RegisteredToolAdapter so MCP-backed tools' explicit
		// `strict: false` (#4336/#4340) survives the custom-tool → definition bridge.
		strict: tool.strict,
		mcpServerName: tool.mcpServerName,
		mcpToolName: tool.mcpToolName,
		mcpReadOnlyHint: tool.mcpReadOnlyHint,
		// Forwarded so MCP tools renamed by the digit-keeping mint keep honoring
		// legacy `deny`/`prompt` policies; RegisteredToolAdapter re-exposes it.
		legacyName: tool.legacyName,
		sourcePath,
		execute: (toolCallId, params, signal, onUpdate, ctx) =>
			tool.execute(toolCallId, params, onUpdate, createCustomToolContext(ctx), signal),
		onSession: tool.onSession ? (event, ctx) => tool.onSession?.(event, createCustomToolContext(ctx)) : undefined,
		renderCall: tool.renderCall,
		renderResult: tool.renderResult
			? (result, options, theme) =>
					tool.renderResult?.(
						result,
						{ expanded: options.expanded, isPartial: options.isPartial, spinnerFrame: options.spinnerFrame },
						theme,
					)
			: undefined,
		[TOOL_DEFINITION_MARKER]: true,
	};
	return definition;
}

/**
 * Source id of one cwd's file custom tools extension. Distinct from `<inline-N>` so a
 * suspended generation never matches a child runner's own inline source in `followSuspension`.
 */
function customToolsSourceId(scopeKey: string): string {
	return `<custom-tools:${scopeKey}>`;
}

/** One cwd's discovered custom tools as an extension factory; `undefined` when it has none. */
function createFileCustomToolsExtension(loaded: readonly LoadedCustomTool[]): ExtensionFactory | undefined {
	if (loaded.length === 0) return undefined;
	const sourcePaths = new Map<string, string>();
	for (const entry of loaded) {
		if (isFilesystemSourcePath(entry.resolvedPath)) sourcePaths.set(entry.tool.name, entry.resolvedPath);
	}
	return createCustomToolsExtension(
		loaded.map(entry => entry.tool),
		sourcePaths,
	);
}

function createCustomToolsExtension(tools: CustomTool[], sourcePaths?: ReadonlyMap<string, string>): ExtensionFactory {
	const uniqueTools = deduplicateMCPToolsByName(tools);
	return api => {
		for (const tool of uniqueTools) {
			api.registerTool(customToolToDefinition(tool, sourcePaths?.get(tool.name)));
		}
		if (!uniqueTools.some(tool => tool.onSession)) return;

		const runOnSession = async (event: CustomToolSessionEvent, ctx: ExtensionContext) => {
			for (const tool of uniqueTools) {
				if (!tool.onSession) continue;
				try {
					await tool.onSession(event, createCustomToolContext(ctx));
				} catch (err) {
					logger.warn("Custom tool onSession error", { tool: tool.name, error: String(err) });
				}
			}
		};

		api.on("session_start", async (_event, ctx) =>
			runOnSession({ reason: "start", previousSessionFile: undefined }, ctx),
		);
		api.on("session_switch", async (event, ctx) =>
			runOnSession({ reason: "switch", previousSessionFile: event.previousSessionFile }, ctx),
		);
		api.on("session_branch", async (event, ctx) =>
			runOnSession({ reason: "branch", previousSessionFile: event.previousSessionFile }, ctx),
		);
		api.on("session_tree", async (_event, ctx) =>
			runOnSession({ reason: "tree", previousSessionFile: undefined }, ctx),
		);
		api.on("session_shutdown", async (_event, ctx) =>
			runOnSession({ reason: "shutdown", previousSessionFile: undefined }, ctx),
		);
		api.on("auto_compaction_start", async (event, ctx) =>
			runOnSession({ reason: "auto_compaction_start", trigger: event.reason, action: event.action }, ctx),
		);
		api.on("auto_compaction_end", async (event, ctx) =>
			runOnSession(
				{
					reason: "auto_compaction_end",
					action: event.action,
					result: event.result,
					aborted: event.aborted,
					willRetry: event.willRetry,
					errorMessage: event.errorMessage,
				},
				ctx,
			),
		);
		api.on("auto_retry_start", async (event, ctx) =>
			runOnSession(
				{
					reason: "auto_retry_start",
					attempt: event.attempt,
					maxAttempts: event.maxAttempts,
					delayMs: event.delayMs,
					errorMessage: event.errorMessage,
					errorId: event.errorId,
				},
				ctx,
			),
		);
		api.on("auto_retry_end", async (event, ctx) =>
			runOnSession(
				{
					reason: "auto_retry_end",
					success: event.success,
					attempt: event.attempt,
					finalError: event.finalError,
					kind: event.kind,
					resetAtMs: event.resetAtMs,
					retryErrors: event.retryErrors,
				},
				ctx,
			),
		);
		api.on("ttsr_triggered", async (event, ctx) =>
			runOnSession({ reason: "ttsr_triggered", rules: event.rules }, ctx),
		);
		api.on("todo_reminder", async (event, ctx) =>
			runOnSession(
				{
					reason: "todo_reminder",
					todos: event.todos,
					attempt: event.attempt,
					maxAttempts: event.maxAttempts,
				},
				ctx,
			),
		);
	};
}

type ExtensionRunnerRestParams =
	ConstructorParameters<typeof ExtensionRunner> extends [unknown, ...infer Rest] ? Rest : never;

/**
 * Internal runner built by {@link createAgentSession} that keeps built-in model-preserving extensions in a
 * closure-private `WeakSet`: no public type carries the mark, and no user extension (whether passed in
 * `options.extensions`, loaded from a path, or added later via deferred loading) can read or set it.
 */
class SessionExtensionRunner extends ExtensionRunner {
	readonly #activeExtensions: readonly Extension[];
	readonly #modelKeepingExtensions: WeakSet<Extension>;

	constructor(
		extensions: Extension[],
		modelKeepingExtensions: WeakSet<Extension>,
		...rest: ExtensionRunnerRestParams
	) {
		super(extensions, ...rest);
		// The base class adds and suspends extensions in this same array, so the test below reads what it emits to.
		this.#activeExtensions = extensions;
		this.#modelKeepingExtensions = modelKeepingExtensions;
	}

	override hasHandlersThatMaySwitchModel(eventType: string): boolean {
		for (const ext of this.#activeExtensions) {
			if (this.#modelKeepingExtensions.has(ext)) continue;
			const handlers = ext.handlers.get(eventType);
			if (handlers && handlers.length > 0) return true;
		}
		return false;
	}
}

// Factory

/**
 * Build LoadedCustomCommand entries for all MCP prompts across connected servers.
 * These are re-created whenever prompts change (setOnPromptsChanged callback).
 */
function buildMCPPromptCommands(manager: MCPManager): LoadedCustomCommand[] {
	const commands: LoadedCustomCommand[] = [];
	for (const serverName of manager.getConnectedServers()) {
		const prompts = manager.getServerPrompts(serverName);
		if (!prompts?.length) continue;
		for (const prompt of prompts) {
			const commandName = `${serverName}:${prompt.name}`;
			commands.push({
				path: `mcp:${commandName}`,
				resolvedPath: `mcp:${commandName}`,
				source: "bundled",
				command: {
					name: commandName,
					description: prompt.description ?? `MCP prompt from ${serverName}`,
					async execute(args, ctx) {
						const promptArgs = mapPromptArguments(prompt.arguments, args);
						// The server may ask the user while it builds the prompt.
						const result = await manager.executePrompt(serverName, prompt.name, promptArgs, {
							signal: ctx.signal,
							elicit: elicitHandler(ctx),
						});
						if (!result) return "";
						const parts: string[] = [];
						for (const msg of result.messages) {
							const contentItems = Array.isArray(msg.content) ? msg.content : [msg.content];
							for (const item of contentItems) {
								if (item.type === "text") {
									parts.push(item.text);
								} else if (item.type === "resource") {
									const resource = item.resource;
									if (resource.text) parts.push(resource.text);
								}
							}
						}
						return parts.join("\n\n");
					},
				},
			});
		}
	}
	return commands;
}

/** `AgentTool` keys that shape the request's tool list; a capture turn copies them so it keeps the primary's cache prefix. */
const CAPTURE_ADVERTISED_KEYS = [
	"name",
	"description",
	"parameters",
	"strict",
	"deferLoading",
	"customFormat",
	"customWireName",
	"native",
	"examples",
	"label",
	"hidden",
	"loadMode",
	"summary",
	"intent",
	"readsSkillUris",
	"deferrable",
	"delegationGuidance",
	"lenientArgValidation",
] as const satisfies readonly (keyof AgentTool)[];

/** `AgentTool` keys that run code or let a call reach an effect; a refused copy has none of them. */
const CAPTURE_DROPPED_KEYS = [
	"execute",
	"servesToolCommandLine",
	"openArgStream",
	"docTopics",
	"effect",
	"speculation",
	"interruptible",
	"handlesToolInterrupt",
	"matcherDigest",
	"matcherPaths",
	"matcherEntries",
	"approval",
	"formatApprovalDetails",
	"approvalCacheTargets",
	"bindApprovalTargets",
	"approvalRestrictionPaths",
	"renderCall",
	"renderResult",
] as const satisfies readonly (keyof AgentTool)[];

// A new `AgentTool` key must be sorted into one of the lists above before this compiles.
type UnsortedCaptureToolKey = Exclude<
	keyof AgentTool,
	(typeof CAPTURE_ADVERTISED_KEYS)[number] | (typeof CAPTURE_DROPPED_KEYS)[number]
>;
const captureToolKeysSorted: [UnsortedCaptureToolKey] extends [never] ? true : UnsortedCaptureToolKey = true;
void captureToolKeysSorted;

const CAPTURE_REFUSED = autolearnCaptureRefused.trim();

/** Why the capture runner stopped a capture before the model finished on its own. */
export type AutoLearnCaptureStop =
	| { reason: "turn-limit"; turns: number }
	| { reason: "repeated-tool-call"; toolName: string; count: number };

/** `tool` as the capture turn advertises it: the same request shape, and a call that runs nothing. */
function refusedCaptureTool(tool: AgentTool): AgentTool {
	const refused: AgentTool = {
		name: tool.name,
		label: tool.label,
		description: tool.description,
		parameters: tool.parameters,
		execute: async () => ({ content: [{ type: "text", text: CAPTURE_REFUSED }], isError: true }),
	};
	for (const key of CAPTURE_ADVERTISED_KEYS) if (tool[key] !== undefined) Object.assign(refused, { [key]: tool[key] });
	return refused;
}

/**
 * The capture turn's tools: the primary turn's list in its order, so the request keeps the primary prompt's cache
 * prefix, with every tool but the capture tools refused; capture tools the primary list lacks go last.
 */
export function captureToolList(primary: readonly AgentTool[], capture: readonly AgentTool[]): AgentTool[] {
	const allowed = new Map(capture.map(tool => [tool.name, tool]));
	const tools = primary.map(tool => allowed.get(tool.name) ?? refusedCaptureTool(tool));
	const advertised = new Set(primary.map(tool => tool.name));
	for (const tool of capture) if (!advertised.has(tool.name)) tools.push(tool);
	return tools;
}

/** Dependencies used to construct an isolated auto-learn capture agent. */
export interface AutoLearnCaptureRunnerOptions {
	sourceAgent: Agent;
	/** Read live for `autolearn.maxTurns` and the `model.toolCallLoopGuard.*` bound on the capture loop. */
	settings: Settings;
	/** Called once when the runner stops a capture: the detached run is otherwise invisible. */
	onCaptureStopped?: (stop: AutoLearnCaptureStop) => void;
	/** Resolves the capture tools per run, so live `autolearn.enabled` / backend changes apply. */
	captureTools: () => AgentTool[];
	createAgent: (options: AgentOptions) => Agent;
	/** The cache key the primary loop sends for `model`; falls back to the source agent's key, then its session id. */
	primaryPromptCacheKey?: (model: Model) => string | undefined;
	onPayload?: SimpleStreamOptions["onPayload"];
	onResponse?: SimpleStreamOptions["onResponse"];
	createSessionId?: () => string;
	/**
	 * Reports a successful skill mutation performed by the capture turn.
	 */
	onSkillMutated?: (mutation: { name: string; action: "create" | "update" | "delete" }) => void;
	/** Choose the source turn's route before the detached capture sends its first request. */
	routeHook?: AgentRouteHook;
}

/** A tool the provider runs itself (a refused copy could not stop it); resolved headers can switch one on. */
function hostRunsTool(model: Model, name: string): boolean {
	return model.api === "anthropic-messages" && anthropicHostRunsTool(model as Model<"anthropic-messages">, name);
}
/** The `details` object a tool returned, when it carries one (name/action for a skill mutation). */
function toolResultDetails(result: unknown): Record<string, unknown> | undefined {
	if (!result || typeof result !== "object" || !("details" in result)) return undefined;
	const { details } = result;
	return details && typeof details === "object" ? (details as Record<string, unknown>) : undefined;
}

/**
 * The skill mutation a `learn` / `manage_skill` result reports, when it completed one. `manage_skill`
 * names the skill as `name`, `learn` as `skill`; a refused shadowed create carries no action.
 */
function skillMutationFromDetails(
	details: Record<string, unknown>,
): { name: string; action: "create" | "update" | "delete" } | undefined {
	const name = typeof details.name === "string" ? details.name : details.skill;
	const action = details.action;
	if (typeof name !== "string" || (action !== "create" && action !== "update" && action !== "delete")) {
		return undefined;
	}
	return { name, action };
}

/**
 * Build a private capture runner over a detached message snapshot and provider session. A capture prompt given as a
 * function is rendered from the capture tools this run offers, each by the name it offers it by.
 */
export function createAutoLearnCaptureRunner(
	options: AutoLearnCaptureRunnerOptions,
): (content: AutoLearnCaptureContent, signal?: AbortSignal) => Promise<void> {
	return async (content, signal) => {
		const captureTools = options.captureTools();
		if (captureTools.length === 0 || signal?.aborted) return;
		const captureText =
			typeof content === "string"
				? content
				: content(
						promptToolRefs(
							new Map(captureTools.map(tool => [tool.name, tool])),
							captureTools.map(tool => tool.name),
							[],
						),
					);
		// One snapshot of the source turn before any await: the primary keeps running while a capture is built.
		const source = options.sourceAgent.state;
		const sourceModel = source.model;
		if (!sourceModel) return;
		const sourceSystemPrompt = [...source.systemPrompt];
		const sourceThinkingLevel = source.thinkingLevel;
		const sourceDisableReasoning = source.disableReasoning;
		const sourceTools = [...source.tools];
		const sourceMessages = [...source.messages];
		const sourceSentToolDefinitions = options.sourceAgent.copySentToolDefinitions();
		const capturePromptCacheKey =
			options.primaryPromptCacheKey?.(sourceModel) ??
			options.sourceAgent.promptCacheKey ??
			options.sourceAgent.sessionId;
		// Resolve headers once so the tool list and the request agree on which tools the host runs.
		const captureModel: Model = sourceModel.resolveHeaders
			? { ...sourceModel, resolveHeaders: undefined, headers: { ...(await sourceModel.resolveHeaders(signal)) } }
			: sourceModel;
		if (signal?.aborted) return;
		const hostRuns = (name: string) => hostRunsTool(captureModel, name);

		const captureSessionId = options.createSessionId?.() ?? Bun.randomUUIDv7();
		const captureProviderSessionState = new Map<string, ProviderSessionState>();
		const stripInheritedReasoning =
			captureModel.api === "openai-responses" ||
			(captureModel.api === "openrouter" && $env.PI_OPENROUTER_RESPONSES !== "0");
		const captureMessages = sourceMessages.map((message): AgentMessage => {
			if (message.role === "assistant") {
				let content = message.content;
				if (
					stripInheritedReasoning &&
					message.provider === captureModel.provider &&
					message.api === captureModel.api &&
					message.model === captureModel.id &&
					content.some(block => block.type === "thinking" && block.thinkingSignature !== undefined)
				) {
					// Fresh capture transport skips inherited native reasoning on its first request.
					// Keep that history stable when the transport warms; new capture reasoning is untouched.
					content = content.map(block =>
						block.type === "thinking" && block.thinkingSignature !== undefined
							? { ...block, thinkingSignature: undefined }
							: block,
					);
				}
				return { ...message, content, responseId: undefined, providerPayload: undefined };
			}
			if (message.role === "user" || message.role === "developer") {
				return { ...message, providerPayload: undefined };
			}
			return message;
		});
		const captureAgent = options.createAgent({
			initialState: {
				systemPrompt: sourceSystemPrompt,
				model: captureModel,
				thinkingLevel: sourceThinkingLevel,
				disableReasoning: sourceDisableReasoning,
				// A provider-executed tool is dropped instead: that costs the prefix only where the gateway search is on.
				tools: captureToolList(
					sourceTools.filter(tool => !hostRuns(tool.name)),
					captureTools,
				),
				messages: captureMessages,
			},
			sessionId: captureSessionId,
			// The primary's cache key; the provider session id stays the capture's own (#10869).
			promptCacheKey: capturePromptCacheKey,
			// Withdrawn tools the replayed history declares keep their sent definitions; host-run ones are dropped.
			sentToolDefinitions: sourceSentToolDefinitions.copy(name => !hostRuns(name)),
			providerSessionState: captureProviderSessionState,
			getApiKey: requestModel => options.sourceAgent.getApiKey?.(requestModel),
			onPayload: options.onPayload,
			onResponse: options.onResponse,
		});
		captureAgent.setMetadataResolver(provider => options.sourceAgent.metadataForProvider(provider));
		// The capture runs detached from the primary session, so its tool cards never reach the UI.
		// Forward a successful skill mutation to the host so an automatic mint stays visible.
		if (options.onSkillMutated) {
			const report = options.onSkillMutated;
			captureAgent.subscribe(event => {
				if (event.type !== "tool_execution_end" || event.isError) return;
				const details = toolResultDetails(event.result);
				if (!details) return;
				if (event.toolName !== "learn" && event.toolName !== "manage_skill") return;
				const mutation = skillMutationFromDetails(details);
				if (mutation) report(mutation);
			});
		}
		// Stop repeats early, but bound the detached loop even when calls keep changing
		// or the repetition guard is disabled.
		const loopGuard = new SettingsToolCallLoopGuard();
		const maxTurns = cfgAutolearnMaxTurns.get(options.settings);
		let turns = 0;
		captureAgent.setOnTurnEnd((_messages, turnSignal, context) => {
			if (turnSignal?.aborted || !context?.willContinue) return;
			if (++turns >= maxTurns) {
				logger.warn("Auto-learn capture reached its model-turn limit; stopping capture", { turns });
				captureAgent.abort(new Error("Auto-learn capture reached its model-turn limit"));
				options.onCaptureStopped?.({ reason: "turn-limit", turns });
				return;
			}
			const detection = loopGuard.recordTurn(options.settings, context);
			if (!detection) return;
			logger.warn("Auto-learn capture tool-call loop detected; stopping capture", {
				kind: detection.kind,
				toolName: detection.toolName,
				count: detection.count,
			});
			captureAgent.abort(new Error(`Auto-learn capture repeated ${detection.toolName}`));
			options.onCaptureStopped?.({
				reason: "repeated-tool-call",
				toolName: detection.toolName,
				count: detection.count,
			});
		});
		if (options.routeHook) captureAgent.setRouteHook(options.routeHook);
		const captureMessage: CustomMessage = {
			role: "custom",
			customType: "autolearn-nudge",
			content: captureText,
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		};
		const abortCapture = () => captureAgent.abort(signal?.reason);
		signal?.addEventListener("abort", abortCapture, { once: true });
		try {
			if (signal?.aborted) {
				abortCapture();
				return;
			}
			await captureAgent.prompt(captureMessage);
		} catch (error) {
			if (!signal?.aborted) throw error;
		} finally {
			signal?.removeEventListener("abort", abortCapture);
			for (const [providerKey, state] of captureProviderSessionState) {
				try {
					state.close();
				} catch (error) {
					logger.warn("Failed to close auto-learn capture provider state", {
						providerKey,
						error: String(error),
					});
				}
			}
			captureProviderSessionState.clear();
		}
	};
}
/**
 * Create an AgentSession with the specified options.
 *
 * @example
 * ```typescript
 * // Minimal - uses defaults
 * const { session } = await createAgentSession();
 *
 * // With explicit model
 * import { ThinkingLevel } from '@oh-my-pi/pi-agent-core';
 * import { getBundledModel } from '@oh-my-pi/pi-catalog/models';
 * const { session } = await createAgentSession({
 *   model: getBundledModel('anthropic', 'claude-opus-4-5'),
 *   thinkingLevel: ThinkingLevel.High,
 * });
 *
 * // Continue previous session
 * const { session, modelFallbackMessage } = await createAgentSession({
 *   continueSession: true,
 * });
 *
 * // Full control
 * const { session } = await createAgentSession({
 *   model: myModel,
 *   getApiKey: async () => Bun.env.MY_KEY,
 *   systemPrompt: ['You are helpful.'],
 *   tools: codingTools({ cwd: getProjectDir() }),
 *   skills: [],
 *   sessionManager: SessionManager.inMemory(),
 * });
 * ```
 */
export async function createAgentSession(options: CreateAgentSessionOptions = {}): Promise<CreateAgentSessionResult> {
	registerLocalInferenceApi();
	const extensionRoots = options.extensionRoots?.();
	const explicit = extensionRoots?.explicit ?? options.additionalExtensionPaths ?? [];
	const mode = extensionRoots?.mode ?? (options.disableExtensionDiscovery ? "explicit-only" : "merge");
	return await withOmpExtensionRootScope(explicit, mode, () => createAgentSessionScoped(options));
}

async function createAgentSessionScoped(options: CreateAgentSessionOptions): Promise<CreateAgentSessionResult> {
	if (options.systemPromptTemplate !== undefined && options.customSystemPrompt !== undefined) {
		throw new Error("systemPromptTemplate cannot be combined with a literal custom system prompt");
	}
	const agentRegistry = options.agentRegistry ?? AgentRegistry.global();
	const resolvedAgentId = options.agentId ?? options.parentTaskPrefix ?? MAIN_AGENT_ID;
	// A fresh spawn (`expectedAgentRef: null`) refuses an id another agent holds
	// before it writes anything: the transcript it was handed is then the holder's,
	// and the header rewrites below would land in it.
	if (options.expectedAgentRef === null && !(await freeAgentIdForSpawn(agentRegistry, resolvedAgentId))) {
		throw new AgentIdOwnedError(resolvedAgentId);
	}
	const cwd = options.cwd ?? getProjectDir();
	const agentDir = options.agentDir ?? getAgentDir();
	const eventBus = options.eventBus ?? new EventBus();
	const subagentEventBus = options.subagentEventBus ?? new EventBus();

	registerSshCleanup();
	registerEvalCleanup();

	const settings = await (options.settings ??
		options.settingsManager ??
		logger.time("settings", Settings.init, { cwd, agentDir }));
	// Discovery provider toggles and process-wide setting effects (theme, request limits, …)
	// follow the newest holder: each top-level session holds both on its settings until disposed,
	// then hands them back to the previous holder. Subagents and helper sessions never take them,
	// so a parent's live edits keep reaching discovery and effects.
	const bindsProcessState = options.bindProcessState !== false && !options.parentTaskPrefix && !options.taskDepth;
	const restoreProviderToggles = bindsProcessState
		? logger.time("initializeWithSettings", initializeWithSettings, settings)
		: undefined;
	const unbindSessionEffects = bindsProcessState ? bindEffects(settings) : undefined;
	// Until the session is handed back (its dispose wrapper then owns the process-state holds
	// and the credential listener), any startup failure below releases them.
	using startupCleanup = new DisposableStack();
	if (restoreProviderToggles) startupCleanup.defer(restoreProviderToggles);
	if (unbindSessionEffects) startupCleanup.defer(unbindSessionEffects);
	// Snapshot this session's effective configured lane onto its invocation scope
	// so startup sub-discovery sees the same complete policy that post-startup
	// reloads and recursively spawned children consume.
	// Inherited child roots stay linked to the owning session; top-level roots
	// use live settings so later discoveries still see scope changes.
	const buildSessionExtensionRoots =
		options.extensionRoots ??
		((): EffectiveExtensionRoots => ({
			explicit: options.additionalExtensionPaths ?? [],
			mode: options.disableExtensionDiscovery ? "explicit-only" : "merge",
			configured: cfgExtensions.get(settings),
			configuredLevel: settings.extensionsSourceLevel(),
		}));
	const extensionRoots = buildSessionExtensionRoots();
	setInvocationConfiguredExtensions(extensionRoots.configured, extensionRoots.configuredLevel);

	// Pin authStorage to modelRegistry.authStorage: ModelRegistry.getApiKey() routes refresh
	// failures through that instance, so any divergent storage handed to the bridge / mcpManager
	// / session would silently miss credential_disabled events.
	let modelRegistry =
		options.modelRegistry ??
		new ModelRegistry(
			options.authStorage ?? (await logger.time("discoverModels", discoverAuthStorage, agentDir, { settings, cwd })),
			path.join(agentDir, "models.yml"),
			{
				settings,
				cacheDbPath: getModelDbPath(agentDir),
			},
		);
	let prewalk = options.prewalk;
	let deferredPrewalk = options.deferredPrewalk;
	let planYolo = options.planYolo;
	// Track whether we internally created the authStorage so we can close it
	// if construction fails before the session takes ownership.
	const ownsAuthStorage = !options.authStorage && !options.modelRegistry;
	const authStorage = modelRegistry.authStorage;
	if (options.authStorage && options.authStorage !== authStorage) {
		throw new Error(
			"options.authStorage and options.modelRegistry.authStorage must be the same instance when both are provided",
		);
	}
	// Subscribe before any getApiKey() call so startup model probes can't fire a
	// credential_disabled event past us. An embedder's constructor handler makes the
	// listener set non-empty from construction, which defeats AuthStorage's no-listener
	// buffer — so we can't rely on it to catch startup events for the extension runner.
	const startupCredentialDisabledEvents: CredentialDisabledEvent[] = [];
	let credentialDisabledTarget: ExtensionRunner | undefined;
	// Set once the session exists; the built-in warning covers disables from then on.
	let credentialNoticeSession: AgentSession | undefined;
	const unsubscribeCredentialDisabled = authStorage.credentials.onDisabled(event => {
		if (credentialNoticeSession) {
			const notice = formatCredentialDisabledNotice(event);
			if (notice) credentialNoticeSession.emitNotice("warning", notice, CREDENTIAL_DISABLED_NOTICE_SOURCE);
		}
		if (credentialDisabledTarget) {
			// Discard return: any handler error is routed through runner.onError listeners.
			void credentialDisabledTarget.emitCredentialDisabled(event);
		} else {
			startupCredentialDisabledEvents.push(event);
		}
	});
	startupCleanup.defer(unsubscribeCredentialDisabled);
	const deferredModelPatterns = Array.isArray(options.modelPattern)
		? options.modelPattern.map(pattern => pattern.trim()).filter(Boolean)
		: options.modelPattern?.trim()
			? [options.modelPattern.trim()]
			: [];
	const hasExplicitModel = options.model !== undefined || deferredModelPatterns.length > 0;
	const hydrateStartupModelCaches =
		options.hydrateStartupModelCaches ?? modelRegistry.createStartupModelCacheHydrator();
	const startStartupModelCacheHydration = (providers?: ReadonlySet<string>) => {
		const hydration = hydrateStartupModelCaches(providers);
		// A worker's owner call may reject before we reach the first reader.
		hydration.catch(() => {});
		return hydration;
	};
	let fullStartupModelCaches: Promise<void> | undefined;
	const hydrateFullStartupModelCaches = () => (fullStartupModelCaches ??= startStartupModelCacheHydration());
	// Start local cache I/O while cwd discovery runs, but wait for the journal
	// before naming resume providers. Unknown or unqualified selectors widen.
	const startupDefaultRole = settings.getModelRole("default");
	const startupProvider = options.model
		? options.hydrateStartupModelCaches && options.model.provider.toLowerCase()
		: !hasExplicitModel && cfgEnabledModels.get(settings).length === 0
			? getStartupModelRoleSelector(startupDefaultRole, settings)?.provider
			: undefined;
	// With a caller-supplied model and no CLI work to reuse, start only the
	// broad pass. In particular, worker mirrors need one owner RPC, not two.
	const startupProviderHydration = startupProvider
		? startStartupModelCacheHydration(new Set([startupProvider]))
		: undefined;
	if (
		!startupProvider &&
		(hasExplicitModel ||
			cfgEnabledModels.get(settings).length > 0 ||
			(startupDefaultRole && startupDefaultRole.trim() !== "default") ||
			!options.sessionManager?.getLeafId())
	) {
		void hydrateFullStartupModelCaches();
	}
	// Kick off workspace tree discovery early. The native workspace scan returns
	// both the rendered-tree input and the AGENTS.md directory-context index, so
	// startup does not perform a second recursive filesystem search. Subagents
	// inherit the parent's resolved values via options.
	const STARTUP_SCAN_DEADLINE_MS = 5000;
	const emptyWorkspaceTree: WorkspaceTree = {
		rootPath: cwd,
		rendered: "",
		truncated: false,
		totalLines: 0,
		agentsMdFiles: [],
	};
	const scanWorkspaceTree = (root: string): Promise<WorkspaceTree> => {
		const scan = logger.time("buildWorkspaceTree", () =>
			buildWorkspaceTree(root, { timeoutMs: STARTUP_SCAN_DEADLINE_MS }),
		);
		scan.catch(() => {});
		return scan;
	};
	// Undefined until needed: enabling `includeWorkspaceTree` mid-session scans
	// on the next prompt rebuild (see renderSystemPrompt).
	let workspaceTreePromise: Promise<WorkspaceTree> | undefined = options.workspaceTree
		? Promise.resolve(options.workspaceTree)
		: cfgIncludeWorkspaceTree.get(settings)
			? scanWorkspaceTree(cwd)
			: undefined;
	// Conversation, directory, and transcript epoch the current tree describes.
	// A rebuild after the conversation's cwd changes (`/move`, resuming a
	// session from another project) or a fresh transcript starts (`/clear`,
	// `/new`) rescans so the prompt reflects the tree on disk (e.g. after a
	// branch checkout). Every other rebuild keeps the conversation's own tree,
	// so its cached prompt prefix stays byte-stable: `workspaceTrees` hands a
	// resumed conversation back the scan it was last sent with, even when
	// another conversation rescanned in between. A tree the caller supplied is
	// theirs: it is never replaced by a scan.
	let workspaceTreeConversation: string | undefined;
	let workspaceTreeRoot = path.resolve(cwd);
	let workspaceTreeEpoch = 0;
	const workspaceTrees = new Map<string, { root: string; scan: Promise<WorkspaceTree> }>();
	// Tree from a mid-session scan; supersedes the startup value handed to subagents.
	let lateWorkspaceTree: WorkspaceTree | undefined;

	// Independent discoveries that depend only on cwd/agentDir — kicked off in parallel and awaited
	// at their respective consumer sites. Their work can overlap with model resolution, secret loading,
	// session-context build, tool creation, MCP discovery, and extension discovery.
	const excludeAgentsMd = options.excludeAgentsMd === true;
	const contextFileFilter = <T extends { path: string }>(files: T[]): T[] =>
		excludeAgentsMd ? withoutAgentsMd(files) : files;
	const pinnedContextFiles = options.contextFiles
		? contextFileFilter(options.contextFiles)
		: options.noContextFiles
			? []
			: undefined;
	const contextFilesPromise = pinnedContextFiles
		? Promise.resolve(pinnedContextFiles)
		: logger.time("discoverContextFiles", discoverContextFiles, cwd, agentDir).then(contextFileFilter);
	contextFilesPromise.catch(() => {});
	const resolveRepoContext = async (repoCwd: string) => {
		if (!cfgGitChildRepoDiscovery.get(settings)) return null;
		try {
			return await resolveActiveRepoContext(repoCwd);
		} catch (err) {
			logger.debug("Failed to resolve active repo context", { err: String(err) });
			return null;
		}
	};
	const activeRepoContextPromise = logger.time("resolveActiveRepoContext", resolveRepoContext, cwd);
	activeRepoContextPromise.catch(() => {});
	const watchdogFilesPromise = logger.time("discoverWatchdogFiles", () => discoverWatchdogFiles(cwd, agentDir));
	watchdogFilesPromise.catch(() => {});
	const advisorConfigsPromise = logger.time("discoverAdvisorConfigs", () => discoverAdvisorConfigs(cwd, agentDir));
	advisorConfigsPromise.catch(() => {});
	const promptTemplatesPromise = options.promptTemplates
		? Promise.resolve(options.promptTemplates)
		: logger.time("discoverPromptTemplates", discoverPromptTemplates, cwd, agentDir);
	promptTemplatesPromise.catch(() => {});
	const slashCommandsPromise = options.slashCommands
		? Promise.resolve(options.slashCommands)
		: logger.time("discoverSlashCommands", discoverSlashCommands, cwd);
	slashCommandsPromise.catch(() => {});
	const customCommandsPromise =
		options.disableExtensionDiscovery || options.restrictToolNames === true
			? Promise.resolve<CustomCommandsLoadResult>({ commands: [], errors: [] })
			: logger.time("discoverCustomCommands", loadCustomCommandsInternal, { cwd, agentDir });
	customCommandsPromise.catch(() => {});
	const skillsSettings = cfgSkills.get(settings);
	const disabledExtensionIds = cfgDisabledExtensions.get(settings);
	const discoveredSkillsPromise =
		options.skills === undefined
			? logger.time("discoverSkills", discoverSkills, cwd, agentDir, {
					...skillsSettings,
					disabledExtensions: disabledExtensionIds,
				})
			: undefined;
	discoveredSkillsPromise?.catch(() => {});

	// Agent identity and rule/custom-tool discovery depend only on options/cwd/agentDir;
	// kick off their filesystem scans in parallel with the other independent discoveries.
	const isSubagentSession = (options.taskDepth ?? 0) > 0 || Boolean(options.parentTaskPrefix);
	const agentKind: AgentKind = isSubagentSession ? SUB_AGENT_RULE_NAME : MAIN_AGENT_RULE_NAME;
	// Visuals (Mermaid, SVG figures, table charts) are drawn only in the top-level TUI transcript.
	const tuiTranscript = options.tuiTranscript === true && !isSubagentSession;
	const resolvedAgentName = (options.agentName ?? agentKind).trim().toLowerCase();
	const rawRulesPromise =
		options.rules !== undefined
			? Promise.resolve<{ items: Rule[]; warnings: string[] | undefined }>({
					items: options.rules,
					warnings: undefined,
				})
			: logger.time("discoverTtsrRules", () =>
					loadCapability<Rule>(ruleCapability.id, {
						cwd,
						agentDir,
						disabledExtensions: [...disabledExtensionIds],
					}),
				);
	rawRulesPromise.catch(() => {});
	const customToolPathsPromise =
		options.restrictToolNames === true
			? undefined
			: options.preloadedCustomToolPaths !== undefined
				? Promise.resolve(options.preloadedCustomToolPaths)
				: logger.time("discoverCustomToolPaths", () =>
						discoverCustomToolPaths([], cwd, agentDir, {
							// Explicit-only sessions keep tools of explicit extension roots only, like custom commands.
							ambient: !(options.extensionRoots
								? options.extensionRoots().mode === "explicit-only"
								: options.disableExtensionDiscovery),
						}),
					);
	customToolPathsPromise?.catch(() => {});
	if (
		isBuiltinTaskPlanned(
			{ settings, taskDepth: options.taskDepth, restrictToolNames: options.restrictToolNames },
			options.toolNames,
		)
	) {
		// TaskTool.create joins this scan only if its live cwd/extension scope
		// still matches; the first request never sees a partial agent roster.
		const taskAgents = logger.time("discoverTaskAgents", () =>
			TaskTool.discoverAgents({
				cwd: options.sessionManager?.getCwd() ?? cwd,
				effectiveExtensionRoots: buildSessionExtensionRoots,
			}),
		);
		taskAgents.catch(() => {});
	}

	const sessionManager =
		options.sessionManager ??
		(await logger.time("sessionManager", async () =>
			SessionManager.create(cwd, await SessionManager.getDefaultSessionDirAsync(cwd, agentDir)),
		));
	// A key-indexed store answers synchronous calls only for paths it loaded: load the session file by its key, for a
	// manager a caller passed in (a security scan's, an ACP client's) as much as one made here, before anything writes.
	await sessionManager.loadSessionScope();
	// The process agent dir's journal is resolved on every write. A session
	// rooted in another agent dir journals its idle recaps in that dir's
	// history.db, so they never reach the default journal or its archive.
	if (path.resolve(agentDir) !== path.resolve(getAgentDir())) {
		sessionManager.setRecapJournalPath(getHistoryDbPath(agentDir));
	}
	// Bind before the first write below: every write masks by this session's settings, with the
	// secrets.yml of the agent dir the provider obfuscator reads.
	sessionManager.setStoreMasking({ enabled: () => cfgSecretsMaskSessionStore.get(settings), agentDir });
	const restrictToolNames = options.restrictToolNames === true;
	// Load extensions. Four paths:
	//   1. `preloadedExtensions` (CLI): caller already loaded — reuse the
	//      Extension instances. Shallow-clone `extensions` so the inline
	//      push below cannot mutate the caller's array. `runtime` is shared
	//      so flag values set pre-creation flow into the live session.
	//   2. `preloadedPreparedExtensions` (subagent): caller imported modules;
	//      re-bind their factories to THIS session's ExtensionAPI without
	//      evaluating the same module graph again.
	//   3. `preloadedExtensionPaths`: compatibility fallback for callers that
	//      only have paths; imports and binds them for this session.
	//   4. No preload: run the full session discovery.
	// `disableExtensionDiscovery` is honored implicitly: a caller that set
	// the flag and pre-resolved the result already reflects that choice.
	let extensionPaths: ExtensionPathEntry[];
	let extensionsResult: LoadExtensionsResult;
	if (!restrictToolNames && options.preloadedExtensions) {
		extensionsResult = {
			...options.preloadedExtensions,
			extensions: [...options.preloadedExtensions.extensions],
			preparedExtensions: options.preloadedExtensions.preparedExtensions?.map(prepared =>
				toExtensionPathEntry(prepared),
			),
		};
		// Capture paths for downstream forwarding; inline-factory entries
		// (`<inline-N>`) are per-session, not source paths.
		extensionPaths = boundExtensionPaths(extensionsResult);
	} else if (restrictToolNames || options.preloadedPreparedExtensions) {
		// Restricted children retain parent hooks, not ambient discovery, new
		// extension inputs, or parent-bound instances. Their tools are admitted only
		// with `allowRestrictedExtensionTools`.
		extensionsResult = await logger.time(
			"bindPreparedExtensions",
			bindPreparedExtensions,
			options.preloadedPreparedExtensions ?? [],
			cwd,
			eventBus,
		);
		// The entries bindPreparedExtensions returns carry a scope: a host-built prepared extension without one binds
		// as `explicit`. As above, `<inline-N>` source ids are not source paths: a child falling back to this list
		// would try to import them as modules.
		extensionPaths = (extensionsResult.preparedExtensions ?? [])
			.filter(prepared => isFilesystemSourcePath(prepared.resolvedPath))
			.map(({ path, scope }) => ({ path, scope }));
		for (const { path, error } of extensionsResult.errors) {
			logger.error("Failed to bind extension", { path, error });
		}
	} else if (options.preloadedExtensionPaths) {
		extensionPaths = options.preloadedExtensionPaths.map(entry => toExtensionPathEntry(entry));
		extensionsResult = await logger.time("loadExtensions", loadExtensions, extensionPaths, cwd, eventBus);
		for (const { path, error } of extensionsResult.errors) {
			logger.error("Failed to load extension", { path, error });
		}
	} else {
		extensionPaths = await logger.time("discoverSessionExtensionPaths", () =>
			discoverSessionExtensionPaths(options, cwd, settings),
		);
		extensionsResult = await logger.time("loadExtensions", loadExtensions, extensionPaths, cwd, eventBus);
		for (const { path, error } of extensionsResult.errors) {
			logger.error("Failed to load extension", { path, error });
		}
	}
	// File-backed and caller extensions declare their reducers before the first restored-state read.
	if (!restrictToolNames && options.extensions?.length) {
		let inlineIndex = 0;
		for (const extension of extensionsResult.extensions) {
			const match = /^<inline-(\d+)>$/.exec(extension.path);
			if (match) inlineIndex = Math.max(inlineIndex, Number(match[1]) + 1);
		}
		for (const factory of options.extensions) {
			const sourceId = `<inline-${inlineIndex++}>`;
			const extension = await loadExtensionFromFactory(factory, cwd, eventBus, extensionsResult.runtime, sourceId);
			extensionsResult.extensions.push(extension);
			(extensionsResult.preparedExtensions ??= []).push({
				path: sourceId,
				scope: "inline",
				resolvedPath: sourceId,
				factory,
				error: null,
			});
		}
	}
	let deferredExtensionPaths = restrictToolNames ? [] : [...(options.deferredExtensionPaths ?? [])];
	if (!sessionManager.isHistoryLoaded() && deferredExtensionPaths.length > 0) {
		const loaded = await loadExtensions(deferredExtensionPaths, cwd, eventBus, extensionsResult.runtime);
		extensionsResult.extensions.push(...loaded.extensions);
		extensionsResult.errors.push(...loaded.errors);
		(extensionsResult.preparedExtensions ??= []).push(...(loaded.preparedExtensions ?? []));
		extensionPaths.push(...boundExtensionPaths(loaded));
		deferredExtensionPaths = [];
	}
	const customToolPaths = await (customToolPathsPromise ?? Promise.resolve<ToolPathWithSource[]>([]));
	// Legacy factories cannot declare reducers before model-dependent tool construction.
	// Their open-time callbacks receive complete history, without replaying a factory or a hook.
	if (customToolPaths.length > 0 && !sessionManager.isHistoryLoaded()) {
		await sessionManager.loadHistory("legacy custom-tool declarations");
	}
	await sessionManager.admitHistory();
	await sessionManager.withHistory(() => sessionManager.readReducer(usageReducer));
	await sessionManager.withHistory(() =>
		sessionManager.readReducer(recallReducer, {
			scope: memoryRecallScope(settings, sessionManager.getCwd(), agentDir),
		}),
	);
	const configuredDirs = options.additionalDirectories
		? options.additionalDirectories
		: cfgWorkspaceAdditionalDirectories.get(settings);
	if (configuredDirs.length > 0) {
		// Merge with any roots restored from the session header (resume/fork), not replace.
		const existing = sessionManager.getAdditionalDirectories();
		const merged = [...new Set([...existing, ...configuredDirs])];
		await sessionManager.setAdditionalDirectories(merged);
	}
	const providerSessionId = options.providerSessionId ?? sessionManager.getSessionId();
	const taskPromptCacheKey = options.taskPromptCacheKey ?? sessionManager.getHeader()?.taskPromptCacheKey;
	if (taskPromptCacheKey !== undefined) await sessionManager.setTaskPromptCacheKey(taskPromptCacheKey);
	if (options.credentialSourceSessionId) {
		// A revived or resumed child already pins, in its own transcript, the accounts that
		// hold its conversation cache. Inheriting the parent's automatic sticky for those
		// providers would make seedCredentialPins defer to it (a live sticky for another
		// account wins) and cold-miss the child's whole prefix. An explicit parent pin is
		// the user's choice and still reaches the child.
		const ownPins = sessionManager.getCredentialPins();
		modelRegistry.authStorage.sessions.inherit(
			options.credentialSourceSessionId,
			providerSessionId,
			(provider, explicit) => explicit || !ownPins.has(provider),
		);
	}
	// From here on the session resolves every key through its pools; see
	// SessionAccountPoolScope. A startup failure leaves no session to lift them.
	const accountPoolScope = options.oauthAccountPools
		? new SessionAccountPoolScope(modelRegistry.authStorage, options.oauthAccountPools, providerSessionId)
		: undefined;
	if (accountPoolScope) {
		modelRegistry = accountPoolScope.registry(modelRegistry);
		startupCleanup.defer(() => accountPoolScope.release());
	}
	const forkCacheShapeChanged =
		options.model !== undefined ||
		options.modelPattern !== undefined ||
		options.thinkingLevel !== undefined ||
		options.systemPrompt !== undefined ||
		options.systemPromptTemplate !== undefined ||
		options.customSystemPrompt !== undefined ||
		options.appendSystemPrompt !== undefined ||
		options.toolNames !== undefined ||
		options.customTools !== undefined ||
		options.mcpTools !== undefined;
	const inheritedPromptCacheKey =
		forkCacheShapeChanged || taskPromptCacheKey !== undefined
			? undefined
			: sessionManager.getHeader()?.providerPromptCacheKey;
	const providerPromptCacheKey =
		taskPromptCacheKey !== undefined && options.providerPromptCacheKeySource === "fork"
			? undefined
			: (options.providerPromptCacheKey ?? inheritedPromptCacheKey);
	const providerPromptCacheKeySource =
		options.providerPromptCacheKey !== undefined
			? (options.providerPromptCacheKeySource ?? "explicit")
			: providerPromptCacheKey !== undefined
				? "fork"
				: undefined;
	// Startup model *selection* only needs to know whether auth is configured for
	// a candidate's provider — never the resolved key bytes. Use the synchronous,
	// side-effect-free probe (`hasConfiguredAuth`): it refreshes no OAuth tokens,
	// executes no `!command` keys, and issues no auth-broker requests. Resolving the
	// real key here (`getApiKey`) blocks resume on those network paths — a slow or
	// unreachable OAuth/broker endpoint stalls startup for the full ~10s refresh
	// timeout per candidate (observed as a hang in `restoreSessionModel`). The real
	// key is resolved lazily per request via ModelRegistry.resolver.
	const hasModelAuth = (candidate: Model): boolean => modelRegistry.hasConfiguredAuth(candidate);
	const swapCredentials = registrySwapCredentials(modelRegistry);

	const secretKeyDir = options.inheritedSecretKeyDir ?? options.agentDir;
	// Besides the session cwd's, the mask loads the `.omp/secrets.yml` of each `secretsProjectDirs` project.
	const secrets = new SessionSecrets(
		settings,
		agentDir,
		() => sessionManager.getCwd(),
		secretKeyDir,
		undefined,
		options.secretsProjectDirs,
	);
	startupCleanup.defer(() => secrets.dispose());

	// Whether the session held any entry when this launch got it: read before this launch appends to it
	// (the interrupted-turn records below, the startup `model_change` and settings entries).
	const sessionHadEntries = sessionManager.hasEntries();

	// An abnormal process exit after a non-terminal message tail is durable
	// evidence that the old process can no longer finish that turn. Preserve the
	// partial transcript and append one terminal aborted assistant record before
	// rebuilding runtime context. The helper is idempotent once that record exists.
	const interruptedTurnAbort = await sessionManager.withHistory(() =>
		interruptedTurnAbortOf(sessionManager.readReducer(restorableTurnReducer)),
	);
	if (interruptedTurnAbort) {
		for (const result of sessionManager.readReducer(turnTailReducer, undefined).interruptedToolResults) {
			sessionManager.appendMessage(result);
		}
		sessionManager.appendMessage(interruptedTurnAbort);
	}
	let existingSession = await sessionManager.withHistory(() =>
		logger.time("loadSessionContext", () => sessionManager.buildSessionContext()),
	);
	await secrets.load(
		await sessionManager.withHistory(() => sessionManager.readReducer(secretIdsReducer)),
		options.inheritedNamedSecrets,
	);
	const hasExistingSession = sessionManager.getLeafEntry() !== undefined;
	const branchFacts = await sessionManager.withHistory(() => sessionManager.readReducer(branchFactsReducer));
	const { hasThinkingEntry, hasServiceTierEntry } = branchFacts;

	// Saved model selectors use exact provider lookup, unlike configured model
	// patterns, which can also be raw aggregator IDs or resolve through aliases.
	// The router's move to a fallback and its return name no choice: the role of
	// the requested model's own entry decides what the session restores.
	const sessionModelStrings =
		!hasExplicitModel && hasExistingSession
			? getRestorableSessionModels(
					existingSession.models,
					sessionManager.getLastModelChangeRole({ skipRouterMoves: true }),
				)
			: [];
	const modelMatchPreferences = getModelMatchPreferences(settings);
	const defaultRoleValue = settings.getModelRole("default");
	const hasModelScope = cfgEnabledModels.get(settings).length > 0;
	const defaultSelector =
		!hasExplicitModel && !hasModelScope ? getStartupModelRoleSelector(defaultRoleValue, settings) : undefined;
	if (options.model) {
		if (startupProviderHydration) await startupProviderHydration;
	} else if (hasModelScope || hasExplicitModel || fullStartupModelCaches) {
		await hydrateFullStartupModelCaches();
	} else {
		const providers = new Set<string>();
		if (defaultSelector) providers.add(defaultSelector.provider);
		let needsFullCatalog = false;
		for (const selector of sessionModelStrings) {
			const provider = modelSelectorProviderHint(selector);
			if (provider) providers.add(provider);
			else needsFullCatalog = true;
		}
		if (needsFullCatalog) {
			await hydrateFullStartupModelCaches();
		} else {
			if (startupProvider) providers.delete(startupProvider);
			await Promise.all([
				startupProviderHydration,
				providers.size > 0 ? hydrateStartupModelCaches(providers) : undefined,
			]);
		}
	}

	let defaultRoleSpec: ResolvedModelRoleValue = {
		model: undefined,
		thinkingLevel: undefined,
		explicitThinkingLevel: false,
		warning: undefined,
	};
	if (!hasExplicitModel && defaultRoleValue && defaultRoleValue.trim() !== "default") {
		const scoped = defaultSelector
			? await tryResolveStartupModelRole(
					defaultSelector,
					modelRegistry,
					modelMatchPreferences,
					hydrateFullStartupModelCaches,
				)
			: undefined;
		// A path-scoped allow-list can change during hydration. A narrow
		// match was made in an open pool, so it cannot decide the restricted role.
		if (scoped && cfgEnabledModels.get(settings).length === 0) {
			defaultRoleSpec = scoped;
		} else {
			const allowedModels = await logger.time("resolveAllowedModels", async () => {
				await hydrateFullStartupModelCaches();
				return resolveAllowedModels(modelRegistry, settings, modelMatchPreferences);
			});
			defaultRoleSpec = logger.time("resolveDefaultModelRole", () =>
				resolveModelRoleValue(defaultRoleValue, allowedModels, {
					settings,
					matchPreferences: modelMatchPreferences,
				}),
			);
		}
	}
	let model = options.model;
	let modelFallbackMessage: string | undefined;
	/** The selector the deferred selection's model serves in place of, recorded with the initial model change. */
	let startupFallbackOf: ModelFallbackOf | undefined;
	let modelPatternRetryFallbackRole: string | undefined;
	// The candidates a list gave the requested model, kept in the transcript so a resume without the list has them, and
	// a revive that passes the requested model it stored too (an explicit model other than that one drops them). They
	// are this session's own (`modelCandidates`), never a key of `settings`, which other sessions may share. They are
	// read from the branch the session restores, not from a sibling branch of its file.
	let listCandidates: ModelCandidates | undefined;
	if (hasExistingSession && deferredModelPatterns.length === 0) {
		const recorded = branchFacts.modelCandidates;
		if (recorded && (!options.model || areCandidatesOf(recorded, options.model, modelRegistry))) {
			listCandidates = recorded;
		}
	}
	if (listCandidates) modelPatternRetryFallbackRole = listCandidates.role;
	const restoredCandidates = listCandidates;
	// A saved model is restored when it has configured auth, or when it is the model a list made the requested one
	// (its candidates serve while it has no key). That model is resolved at each restore, not once: an extension's
	// provider or discovery can bring it after the first pass.
	const restoreSessionSelector = (selector: string): RestoredSessionModel | undefined => {
		const restored = resolveSessionModelSelector(modelRegistry, selector);
		if (restored || !restoredCandidates) return restored;
		const unkeyed = resolveSessionModelSelector(modelRegistry, selector, { requireAuth: false });
		return unkeyed && areCandidatesOf(restoredCandidates, unkeyed.model, modelRegistry) ? unkeyed : undefined;
	};
	// Restore the session model strings (declared above, before hydration) in fallback order. We do an
	// initial pass here so model-dependent setup (thinking-level resolution,
	// host preconnect) can use the restored model; extension-registered
	// providers aren't visible yet, so we retry the preferred candidates once
	// extensions register below.
	let restoredSessionModelIndex = -1;
	let restoredSessionThinkingLevel: ConfiguredThinkingLevel | undefined;
	if (!hasExplicitModel && !model && sessionModelStrings.length > 0) {
		logger.time("restoreSessionModel", () => {
			let failedSessionModel: string | undefined;
			for (let i = 0; i < sessionModelStrings.length; i++) {
				const sessionModelStr = sessionModelStrings[i];
				const restored = restoreSessionSelector(sessionModelStr);
				if (restored) {
					model = restored.model;
					restoredSessionModelIndex = i;
					restoredSessionThinkingLevel = restored.thinkingLevel;
					break;
				}
				failedSessionModel ??= sessionModelStr;
			}
			if (failedSessionModel) {
				modelFallbackMessage = `Could not restore model ${failedSessionModel}`;
			}
		});
	}

	// If still no model, try settings default.
	// Skip settings fallback when an explicit model was requested.
	if (!hasExplicitModel && !model && defaultRoleSpec.model) {
		const settingsDefaultModel = defaultRoleSpec.model;
		logger.time("resolveSettingsDefaultModel", () => {
			// defaultRoleSpec.model already comes from modelRegistry.getAvailable(),
			// so re-validating auth here just repeats the expensive lookup path.
			model = settingsDefaultModel;
		});
	}

	const taskDepth = options.taskDepth ?? 0;

	// Resolves the session/agent thinking level using the same precedence we
	// apply at startup: task effort mapped onto the selected model → explicit
	// `:level` of the model a deferred pattern settled on → explicit option →
	// persisted session entry → restored model selector suffix → default role's
	// explicit selector → selected model's defaultLevel → global settings
	// default. A global `auto` is always an explicit user choice (the setting
	// defaults to a concrete level), so it outranks the model's defaultLevel.
	// Run again after extension role reclaim so the final model's own defaults
	// aren't masked by an earlier fallback model's. `sessionHistory: false`
	// picks as a fresh spawn would, ignoring what this session persisted: a
	// requested model a startup fallback replaced comes back at its own level,
	// while a revived session's thinking entry records the level of whatever
	// served last, normally the fallback.
	let deferredSelectionThinkingLevel: ConfiguredThinkingLevel | undefined;
	const pickInitialThinkingLevel = (
		selectedModel: Model | undefined,
		selectionThinkingLevel: ConfiguredThinkingLevel | undefined,
		{ sessionHistory = true }: { sessionHistory?: boolean } = {},
	): ConfiguredThinkingLevel | undefined => {
		// Throws when the model has nothing at or below the ceiling, exactly as
		// a spawn whose model was known at dispatch is rejected.
		// A task spawn passes its agent definition's default as `thinkingLevel`;
		// the explicit level of the model its deferred pattern settled on
		// outranks it, as the explicit level of a model resolved at dispatch does.
		let level =
			(selectedModel && options.taskEffort !== undefined
				? resolveTaskEffortLevel(
						selectedModel,
						options.taskEffort,
						effortCeilingFor(options.thinkingLevelCeiling, selectedModel),
					)
				: undefined) ??
			selectionThinkingLevel ??
			options.thinkingLevel;
		const persistedThinkingEntry = sessionHistory && hasThinkingEntry;
		if (level === undefined && hasExistingSession && persistedThinkingEntry) {
			level =
				parseConfiguredThinkingLevel(existingSession.configuredThinkingLevel) ??
				parseThinkingLevel(existingSession.thinkingLevel);
		}
		if (level === undefined && sessionHistory && !hasThinkingEntry && restoredSessionThinkingLevel !== undefined) {
			level = restoredSessionThinkingLevel;
		}
		if (level !== undefined) return level;
		const roleLevel =
			!hasExplicitModel && !persistedThinkingEntry && defaultRoleSpec.explicitThinkingLevel
				? defaultRoleSpec.thinkingLevel
				: undefined;
		return newSessionThinkingLevel(
			selectedModel,
			roleLevel,
			parseConfiguredThinkingLevel(cfgDefaultThinkingLevel.get(settings)),
		);
	};
	let thinkingLevel = pickInitialThinkingLevel(model, deferredSelectionThinkingLevel);
	let autoThinking = thinkingLevel === AUTO_THINKING;
	// Concrete level the agent/session start with. With `auto` this is the
	// provisional level shown until the first per-turn classification resolves;
	// `auto` itself stays a session-only concept handled by AgentSession.
	let effectiveThinkingLevel: ThinkingLevel | undefined = concreteThinkingLevel(thinkingLevel);
	const prefetchCredentialUsage = (selected: Model, sessionId: string): void => {
		// Only warm the usage report; the request still owns credential eligibility and selection.
		void logger
			.time("prefetchCredentialUsage", () =>
				modelRegistry.authStorage.keys.prefetchUsage(selected.provider, sessionId, {
					baseUrl: selected.baseUrl,
					modelId: selected.id,
					accountIds: selected.accountAccess && Object.keys(selected.accountAccess),
				}),
			)
			.catch(error => {
				logger.debug("Startup credential usage prefetch failed", {
					provider: selected.provider,
					error: String(error),
				});
			});
	};
	if (model) {
		const resolvedModel = model;
		effectiveThinkingLevel = logger.time("resolveThinkingLevelForModel", () =>
			resolveConfiguredThinkingLevel(resolvedModel, thinkingLevel),
		);
		if (!options.deferInteractiveStartupWork) {
			prewarmUnlessPaused(resolvedModel);
			prefetchCredentialUsage(resolvedModel, providerSessionId);
		}
	}

	// The terminal host can finish the catalog after paint on an ordinary
	// fresh launch. Other hosts and startup code that can list models keep
	// their complete offline snapshot before tool construction.
	const canDeferModelCaches =
		options.deferStartupModelCacheHydration === true &&
		options.hasUI === true &&
		options.modelRegistry !== undefined &&
		options.preloadedExtensions?.extensions.length === 0 &&
		options.preloadedExtensions.runtime.pendingProviderRegistrations.length === 0 &&
		!options.deferredExtensionPaths?.length &&
		!options.extensions?.length &&
		!options.customTools?.length &&
		!hasExistingSession &&
		!fullStartupModelCaches &&
		model !== undefined &&
		!hasModelScope &&
		!options.scopedModels?.length &&
		!deferredPrewalk &&
		!autoThinking &&
		!modelRegistry.hasLazyRuntimeMetadata(model.provider) &&
		!cfgAdvisorEnabled.get(settings) &&
		cfgMemoryBackend.get(settings) === "off" &&
		!modelGrantAdvertisementNeedsCatalog(settings);
	const startupCatalog = (async () => {
		if (canDeferModelCaches) {
			const revision = settings.revision;
			const generation = authStorage.credentials.generation;
			const noNativeJudge = await logger.time("modelRegistry:ruleOutNativeJudge", () =>
				modelRegistry.canRuleOutNativeJudgeAtStartup(isJudgmentApi),
			);
			if (noNativeJudge) {
				return { revision, generation };
			}
		}
		await hydrateFullStartupModelCaches();
		return undefined;
	})();
	startupCatalog.catch(() => {});

	// Re-derives the thinking level whenever startup settles on a different
	// model than the one (possibly none) the level above was resolved against,
	// so the settings default is clamped to the model's actual effort ladder.
	const adoptThinkingForModel = (selectedModel: Model): void => {
		thinkingLevel = pickInitialThinkingLevel(selectedModel, deferredSelectionThinkingLevel);
		autoThinking = thinkingLevel === AUTO_THINKING;
		effectiveThinkingLevel = logger.time("resolveThinkingLevelForModel", () =>
			resolveConfiguredThinkingLevel(selectedModel, thinkingLevel),
		);
	};

	let skills: readonly Skill[];
	let skillWarnings: SkillWarning[];
	if (options.skills !== undefined) {
		skills = options.skills;
		skillWarnings = [];
	} else {
		const discovered = await (discoveredSkillsPromise ?? Promise.resolve({ skills: [], warnings: [] }));
		skills = discovered.skills;
		skillWarnings = discovered.warnings;
	}
	const explicitLoads = await Promise.all((options.skillPaths ?? []).map(skillPath => loadSkillPath(skillPath, cwd)));
	const explicitSkills = explicitLoads.flatMap(load => load.skills);
	if (explicitLoads.length > 0) {
		skillWarnings = [...skillWarnings, ...explicitLoads.flatMap(load => load.warnings)];
		skills = withExplicitSkills(skills, explicitSkills);
	}

	// Bucket discovered rules in one pass now that session history (for restored TTSR state) is ready.
	const discovered = await (async () => {
		const [{ TtsrManager }, rulesResult] = await Promise.all([import("./export/ttsr"), rawRulesPromise]);
		const ttsrSettings = cfgTtsr.get(settings);
		// Live source: enable/repeat/interrupt/context changes apply on the next check.
		const ttsrManager = new TtsrManager(() => cfgTtsr.get(settings));
		const { rulebookRules, alwaysApplyRules } = bucketRules(rulesResult.items, ttsrManager, {
			builtinRules: ttsrSettings.builtinRules,
			disabledRules: ttsrSettings.disabledRules,
			agentName: resolvedAgentName,
		});
		if (existingSession.injectedTtsrRules.length > 0) {
			ttsrManager.restoreInjected(existingSession.injectedTtsrRules);
		}
		return { ttsrManager, rulebookRules, alwaysApplyRules, allRules: rulesResult.items };
	})();
	const { ttsrManager, allRules } = discovered;
	// Mutable so the mid-session prompt rebuild (on /clear and /new) can re-discover
	// rules from disk, mirroring the context-file refresh below (issue #10940).
	// Rebuilding alone preserves injection state; a new transcript resets it.
	let rulebookRules = discovered.rulebookRules;
	let alwaysApplyRules = discovered.alwaysApplyRules;

	// Resolve contextFiles up-front (it's needed before tool creation). The
	// workspace tree scan is slow on large repos and we MUST NOT block startup on
	// it. On timeout we forward `undefined` to ToolSession; buildSystemPromptInternal
	// will re-race the same promise through its own withDeadline path. Background
	// work continues so caches still warm.
	const raceWithDeadline = async <T>(name: string, work: Promise<T>): Promise<T | undefined> => {
		let timedOut = false;
		const deadline = Promise.withResolvers<undefined>();
		// Cleared once the race settles: a pending timer would keep this whole startup
		// scope (settings, session, registries) reachable for the full deadline.
		const timer = setTimeout(() => {
			timedOut = true;
			deadline.resolve(undefined);
		}, STARTUP_SCAN_DEADLINE_MS);
		let result: T | undefined;
		try {
			result = await Promise.race([work, deadline.promise]);
		} finally {
			clearTimeout(timer);
		}
		if (timedOut) {
			logger.warn("Startup scan exceeded deadline; deferring to system prompt fallback", {
				name,
				timeoutMs: STARTUP_SCAN_DEADLINE_MS,
				cwd,
			});
		}
		return result;
	};
	const [initialContextFiles, resolvedWorkspaceTree, watchdogFiles, initialActiveRepoContext, discoveredAdvisors] =
		await Promise.all([
			contextFilesPromise,
			raceWithDeadline("buildWorkspaceTree", workspaceTreePromise ?? Promise.resolve(emptyWorkspaceTree)),
			watchdogFilesPromise,
			activeRepoContextPromise,
			advisorConfigsPromise,
		]);
	let contextFiles = initialContextFiles;

	let agent: Agent;
	const effectiveGetApiKey =
		options.getApiKey ?? (requestModel => modelRegistry.turnResolver(requestModel, agent.sessionId));
	let session!: AgentSession;
	let hasSession = false;
	let hasRegistered = false;
	// Unrestricted sessions always admit extension tools; restricted ones only on opt-in.
	const allowRestrictedExtensionTools = restrictToolNames && options.allowRestrictedExtensionTools === true;
	const admitsExtensionTools = !restrictToolNames || allowRestrictedExtensionTools;
	/** This session's hold on the process-wide `skill://`/`rule://` snapshots and `local://` override, once taken. */
	let processSnapshots: ProcessSnapshotHold | undefined;
	// The session tree shares one cost gate: a subagent is given its parent's; a root
	// session owns one that follows its session file. Read it per request, so a request
	// lands on the gate of the session file it was sent for.
	const currentCostGate = (): CostGateApi | undefined => session?.costGate ?? options.costGate;
	const enableLsp = options.enableLsp ?? !restrictToolNames;
	const lspReadOnly = options.lspReadOnly ?? restrictToolNames;
	// Every root owns its jobs and delivery sinks, even when another root is live.
	// Children use the exact manager passed by their parent; the singleton remains
	// only a legacy pointer to whichever root first installed it, never a routing fallback.
	// `async.maxJobs` caps the running jobs of the root and every subagent under it; 0 lifts the cap.
	const asyncJobManager = !options.parentTaskPrefix
		? new AsyncJobManager({
				maxRunningJobs: () => cfgAsyncMaxJobs.get(settings),
			})
		: undefined;
	if (asyncJobManager) {
		const usagePurpose =
			(purpose: string): ModelJobWidgetAuthorOptions["onUsage"] =>
			(message, userPrompt) => {
				if (!message.usage) return;
				sessionManager.appendModelUsage(
					{
						purpose,
						api: message.api,
						provider: message.provider,
						model: message.model,
						usage: message.usage,
						stopReason: message.stopReason,
						errorMessage: message.errorMessage,
						duration: message.duration,
						ttft: message.ttft,
						completion: completionRecord(userPrompt, message),
					},
					{ sessionId: sessionManager.getSessionId(), parentId: sessionManager.getLeafId() },
				);
			};
		const cheapModelOptions: Omit<ModelJobWidgetAuthorOptions, "onUsage"> = {
			settings,
			modelRegistry,
			sessionId: () => sessionManager.getSessionId(),
			costGate: currentCostGate,
			telemetry: () => agent?.telemetry,
			getSessionProvider: () => (agent?.state.model ?? model)?.provider,
			obfuscate: () => {
				const obfuscator = secrets.obfuscator;
				return obfuscator?.obfuscates() ? text => obfuscator.obfuscate(text) : undefined;
			},
		};
		// Unset, only a UI renders job widgets and captions, so headless sessions
		// keep the local fallback views and send no `widget`-role requests. An
		// explicit `async.widgets` decides everywhere, letting a protocol client
		// that renders `details.jobs[].widget` opt back in.
		const modelWidgets = cfgAsyncWidgets.isConfigured(settings)
			? cfgAsyncWidgets.get(settings)
			: options.hasUI === true;
		asyncJobManager.widgets = new JobWidgets({
			enabled: () => cfgAsyncWidgets.get(settings),
			author:
				options.jobWidgetAuthor ??
				(modelWidgets
					? createModelJobWidgetAuthor({ ...cheapModelOptions, onUsage: usagePurpose("job-widget") })
					: undefined),
			captioner:
				options.jobCaptionWriter ??
				(modelWidgets
					? createModelJobCaptionWriter({ ...cheapModelOptions, onUsage: usagePurpose("job-caption") })
					: undefined),
		});
	}
	const scopedAsyncJobManager = asyncJobManager ?? options.asyncJobManager;

	/** This agent's identity in the session tree's change journal. */
	const journalAgent = { agent: resolvedAgentId, parent: options.parentAgentId };
	/** The session tree's change journal; `null` while the session keeps no artifacts. */
	const changeJournal = (): ChangeJournal | null => {
		const dir = sessionManager.getArtifactsDir();
		return dir ? ChangeJournal.at(dir) : null;
	};
	const resolvedAgentDisplayName = options.agentDisplayName ?? agentKind;
	let registeredAgentRef: AgentRef | undefined;
	/**
	 * Forget the agent ref on teardown — unless it is a retained terminal ref.
	 * Parking disposes the session but keeps the ref addressable (history://,
	 * revive); a hard kill leaves it as a terminal `aborted` tombstone. Both are
	 * detached (session === null) by the time dispose runs, per the AgentRef
	 * invariant, so preserving them never keeps a disposed session reachable — an
	 * aborted ref that still holds a live session is a bug and is unregistered
	 * rather than handed to ensureLive. Only process teardown / a plain release
	 * unregisters.
	 */
	const unregisterUnlessParked = (): void => {
		const ref = registeredAgentRef;
		if (!ref || agentRegistry.get(resolvedAgentId) !== ref) return;
		if (ref.status === "parked" || (ref.status === "aborted" && !ref.session)) return;
		if (AgentLifecycleManager.global().isParking(resolvedAgentId, ref)) return;
		agentRegistry.unregister(resolvedAgentId, ref);
	};
	/**
	 * Take this startup's journal claim, then try its agent id. When a fresh spawn finds the id registered since the
	 * check at the start, returns the registration to try again once {@link freeAgentIdForSpawn} has reclaimed the id.
	 * The caller runs that wait itself and ends with {@link confirmRegistration}, so nothing yields between a
	 * registration and the caller's next step.
	 */
	const claimJournalAndRegister = (): (() => void) | undefined => {
		// This manager now belongs to a running agent loop, which will write its
		// journal. The claim is taken here rather than at the first append, and
		// before the registration below, so the journal is known to be open in
		// this process from the moment anything can see this agent: a roster scan
		// must not offer a session running here as a revivable transcript, and a
		// revive must not reopen it. A resumed pane nobody has typed into yet is
		// as protected as a busy one.
		//
		// A startup that fails from here on (the id collision below, an extension
		// or model failure, a cancelled launch) has no loop to write anything, so
		// the claim goes back: left standing, it would outlive this call for the
		// life of the process and divert the next resume of this very journal to
		// a sibling file. A manager a running caller already owns keeps its claim.
		startupCleanup.defer(sessionManager.claimForWriting());

		// Pre-register in the global agent registry BEFORE building the system prompt,
		// so that subagents launched in the same parallel batch can see each other in
		// their initial `# IRC Peers` block (rendered inside `renderSystemPrompt`).
		// The session reference is attached after construction below; until then
		// the ref names the storage that holds its transcript, so a kill in between
		// writes its tombstone there and not in the process default storage.
		const registrationInput = {
			id: resolvedAgentId,
			displayName: resolvedAgentDisplayName,
			kind: agentKind,
			parentId: options.parentAgentId,
			parentSessionKey: options.parentSessionKey,
			history: options.rootSessionId === undefined ? undefined : { rootSessionId: options.rootSessionId },
			session: null,
			sessionFile: sessionManager.getSessionFile() ?? null,
			status: "running" as const,
			storage: sessionManager.getStorage(),
		};
		registeredAgentRef =
			options.expectedAgentRef === undefined
				? agentRegistry.register(registrationInput)
				: agentRegistry.registerIfAvailable(registrationInput, options.expectedAgentRef);
		if (registeredAgentRef || options.expectedAgentRef !== null) return undefined;
		// A fresh spawn collided with an id registered since the check at the
		// start. If a provably-dead parked corpse holds it, reclaim it so this new
		// generation can take the id instead of failing forever at construction
		// (#8490).
		return () => {
			registeredAgentRef = agentRegistry.registerIfAvailable(registrationInput, null);
		};
	};
	/**
	 * Fail a startup refused its agent id. `onRegistered` runs in the same synchronous step as the registration, and
	 * only while this startup still holds the id.
	 */
	const confirmRegistration = (onRegistered?: () => void): void => {
		if (!registeredAgentRef) {
			throw new AgentIdOwnedError(resolvedAgentId);
		}
		// A reused parked ref remains parked until the new AgentSession is fully
		// constructed and attached. Startup failure therefore leaves it revivable.
		hasRegistered = options.expectedAgentRef === undefined || options.expectedAgentRef === null;
		// Nothing since the registration yielded; a synchronous `registered` listener may still have taken the id back.
		if (onRegistered && agentRegistry.get(resolvedAgentId) === registeredAgentRef) onRegistered();
	};
	// A top-level startup that binds process state and names the ref it expects (`expectedAgentRef`: null for a
	// fresh spawn, or the parked ref it revives) can be refused its id. It takes the id before its custom tools load
	// and takes its hold in that step, so a startup refused at registration publishes nothing, and one that gets its
	// id publishes before its custom tools load. One that names none replaces whatever holds the id and is never
	// refused: it takes its hold at the same point and registers before its system prompt is built, as every other
	// session registers.
	const registersEarly = bindsProcessState && options.expectedAgentRef !== undefined;
	const evalKernelOwnerId = `agent-session:${Snowflake.next()}`;

	const lspSession = new LspSession();
	try {
		// Tools are built and run for the route that serves the run (the edit variant, hashline display), not for
		// the requested model that route stands in for.
		const getActiveModelString = (): string | undefined => {
			const activeModel = agent?.state.model;
			if (activeModel) return formatModelStringWithRouting(activeModel);
			if (model) return formatModelStringWithRouting(model);
			return undefined;
		};
		// A child that inherits this session's model asks for the requested model, with its `@upstream` pin and the
		// candidates its list gave it (`AgentSession.requestedModelPatterns`): the child's own first run chooses its
		// route among them.
		const getRequestedModelPatterns = (): string[] | undefined => {
			if (session) return session.requestedModelPatterns;
			const requested = agent?.state.model ?? model;
			return requested && [formatModelStringWithRouting(requested)];
		};
		// Per-path mutation counter shared across edit/write tools. Late-diagnostics
		// entries capture it at fetch time and are dropped at injection if a newer
		// mutation (any tool) bumped it in the meantime.
		const fileMutationVersions = new Map<string, number>();
		const disposeCallbacks = new Set<() => void>();
		const activeToolNames = new Set<string>();
		const toolRegistry = new Map<string, Tool & Pick<ToolDefinition, "defaultInactive">>();
		const setActiveToolNames = (names: Iterable<string>): void => {
			activeToolNames.clear();
			for (const name of names) {
				activeToolNames.add(name);
			}
		};
		const toolSession: ToolSession = {
			get cwd() {
				return sessionManager.getCwd();
			},
			effectiveExtensionRoots: buildSessionExtensionRoots,
			get costGate() {
				return currentCostGate();
			},
			get agentActionsScope() {
				return session?.agentActionsScope;
			},
			isToolActive: name => activeToolNames.has(name),
			setActiveToolNames,
			toolRegistry,
			hasUI: options.hasUI ?? false,
			canPromptUser: options.interactivePrompts ?? options.hasUI ?? false,
			advertiseHeadlessAsk: options.advertiseHeadlessAsk,
			advertiseVibeTools: options.advertiseVibeTools === true && isSubagentSession,
			settingsApproval: options.settingsApproval === true && !isSubagentSession,
			tuiTranscript,
			// Explicit resolvers retain their existing pass-through contract. Ordinary
			// sessions inherit stored affinity into the child's own provider session.
			getApiKey: options.getApiKey,
			getCredentialSourceSessionId: options.getApiKey ? undefined : () => agent.sessionId,
			obfuscate: text => secrets.obfuscator?.obfuscate(text) ?? text,
			get additionalDirectories() {
				return sessionManager.getAdditionalDirectories();
			},
			enableLsp,
			lspReadOnly,
			enableIrc: restrictToolNames ? false : options.enableIrc,
			/**
			 * Frozen at the last system-prompt rebuild: a mid-session `/skillful`
			 * toggle rides the next turn's notice, never the tool prefix. The
			 * snapshot belongs to `SessionTools` (owner of the rebuild lifecycle);
			 * before SessionTools exists this defaults to the startup settings.
			 */
			get skillHintVisible() {
				return (
					session?.getSkillHintVisible() ??
					(cfgSkillful.get(settings) === true && (session?.skills ?? skills).length > 0)
				);
			},
			/** `find` hints frozen with the primary prompt; see `SessionTools.findHintVisible`. */
			get findHintVisible() {
				return session?.getFindHintVisible();
			},
			restrictToolNames,
			allowRestrictedExtensionTools,
			get hasEditTool() {
				if (options.hasEditTool !== undefined) return options.hasEditTool;
				const requestedToolNames = options.toolNames ? normalizeToolNames(options.toolNames) : undefined;
				return restrictToolNames
					? requestedToolNames?.includes("edit") === true
					: !requestedToolNames || requestedToolNames.includes("edit");
			},
			skipPythonPreflight: options.skipPythonPreflight,
			contextFiles,
			noContextFiles: options.noContextFiles,
			get workspaceTree() {
				return lateWorkspaceTree ?? resolvedWorkspaceTree;
			},
			get skills() {
				return session?.skills ?? skills;
			},
			get hiddenSkillNames() {
				return session?.hiddenSkillNames;
			},
			refreshSkills: () => session.reloadSkills(),
			skillRediscoveryHost: () => session.skillRediscoveryHost(),
			rules: allRules,
			activeRules: [...rulebookRules, ...alwaysApplyRules, ...ttsrManager.getRules()],
			eventBus,
			subagentEventBus,
			outputSchema: options.outputSchema,
			outputSchemaMode: options.outputSchemaMode,
			requireYieldTool: options.requireYieldTool,
			get prewalkArmed() {
				return prewalk !== undefined || deferredPrewalk !== undefined;
			},
			taskDepth: options.taskDepth ?? 0,
			tanFork: options.tanFork === true,
			getSessionFile: () => sessionManager.getSessionFile() ?? null,
			sessionManager,
			getEvalKernelOwnerId: () => evalKernelOwnerId,
			getEvalSessionId: () => session?.getEvalSessionId() ?? defaultEvalSessionId(toolSession),
			assertEvalExecutionAllowed: () => session?.assertEvalExecutionAllowed(),
			trackEvalExecution: (execution, abortController) =>
				session ? session.trackEvalExecution(execution, abortController) : execution,
			getSessionId: () => sessionManager.getSessionId?.() ?? null,
			getRootSessionId: () => options.rootSessionId,
			isDisposed: () => session?.isDisposed ?? false,
			getHindsightSessionState: () => session?.getHindsightSessionState(),
			getMnemopiSessionState: () => session?.getMnemopiSessionState(),
			getAgentId: () => resolvedAgentId,
			getAgentSession: () => session,
			getPromptCacheKey: () => {
				if (!session) return undefined;
				const model = session.agent.state.model;
				if (!model) return undefined;
				return session.getPromptCacheKeyForModel(model) ?? session.agent.sessionId;
			},
			getPromptCacheEntry: () => session?.promptCacheEntry,
			hasWakeAfterTurn: () => session?.hasWakeAfterTurn() ?? false,
			getToolByName: name => session?.getToolByName(name),
			getToolForEvalBridge: name => session?.getToolForEvalBridge(name),
			heldToolRefusal: name => session?.heldToolRefusal(name),
			getAdvertisedEvalToolNames: () => session?.getAdvertisedEvalToolNames() ?? [],
			agentRegistry,
			// The global lifecycle releases through AgentRegistry.global(); wiring it
			// onto a caller-supplied registry would report a cancel while releasing an
			// unrelated global ref. With no lifecycle, explicit cancellation falls back to
			// dispose + unregister on the session's own registry.
			agentLifecycle: options.agentRegistry ? undefined : () => AgentLifecycleManager.global(),
			getSessionSpawns: () => options.spawns ?? "*",
			getSessionAgents: () => session?.getSessionAgents() ?? [],
			getNamedSecrets: () => (secrets.enabled ? (secrets.obfuscator?.getNamedSecrets() ?? []) : []),
			secretKeyDir,
			authorizeModelAliasForToolCall: name => session?.authorizeModelAliasForToolCall(name),
			advertisedSessionAgents: () => session?.getAdvertisedSessionAgents() ?? [],
			advertisedDiscoveredAgents: () => session?.getAdvertisedDiscoveredAgents(),
			advertisedPerCallModel: () => session?.getAdvertisedPerCallModel(),
			advertisedPerCallModels: () => session?.getAdvertisedPerCallModels(),
			getModelString: () => (hasExplicitModel && model ? formatModelStringWithRouting(model) : undefined),
			getActiveModelString,
			getRequestedModelPatterns,
			getActiveModel: () => agent?.state.model ?? model,
			getServiceTierByFamily: () => session?.serviceTierByFamily,
			getImageAttachments: () => session?.getImageAttachments() ?? [],
			getPlanModeState: () => session?.getPlanModeState(),
			getPlanReferencePath: () => session?.getPlanReferencePath() ?? "local://PLAN.md",
			getGoalModeState: () => session?.getGoalModeState(),
			getGoalRuntime: () => session?.goalRuntime,
			getUsageStatistics: () => sessionManager.getUsageStatistics(),
			getTurnBudget: () => sessionManager.getTurnBudget(),
			recordEvalSubagentUsage: output => sessionManager.recordEvalSubagentOutput(output),
			getClientBridge: () => session?.clientBridge,
			emitBeforeSubagentSpawn: (event, signal) =>
				session?.extensionRunner?.emitBeforeSubagentSpawn(event, signal) ?? Promise.resolve(undefined),
			queueDeferredDiagnostics: entry => session?.yieldQueue.enqueue(LSP_LATE_DIAGNOSTIC_MESSAGE_TYPE, entry),
			lspSession,
			openAsyncNotify: job => session?.openAsyncNotify(job) ?? (() => {}),
			queueServiceNotify: entry => session?.queueServiceNotify(entry),
			queueLaunchCompletion: notification =>
				session?.queueLaunchCompletion(notification) ??
				Promise.reject(new Error("Session unavailable for launch completion delivery")),
			registerDisposeCallback: callback => {
				disposeCallbacks.add(callback);
				return () => disposeCallbacks.delete(callback);
			},
			registerSessionChangeCallback: callback => session?.registerSessionChangeCallback(callback),
			bumpFileMutationVersion: path => {
				const next = (fileMutationVersions.get(path) ?? 0) + 1;
				fileMutationVersions.set(path, next);
				return next;
			},
			getFileMutationVersion: path => fileMutationVersions.get(path) ?? 0,
			recordFileChange: change => {
				const journal = changeJournal();
				// Session artifacts (local:// plans, outputs) are never commit material.
				if (!journal || change.path.startsWith(`${journal.dir}${path.sep}`)) return;
				const owner = change.agent ?? journalAgent;
				journal.recordChange({
					agent: owner.agent,
					parent: owner.parent,
					tool: change.tool,
					path: change.path,
					before: change.before,
					after: change.after,
				});
			},
			getTodoPhases: () => session.getTodoPhases(),
			setTodoPhases: phases => session.setTodoPhases(phases),
			commitTodoPhases: phases => session.commitTodoPhases(phases),
			applyTodoChange: (change, commit, signal) => session.applyTodoChange(change, commit, signal),
			getWorkPoolYieldItems: () => session?.getWorkPoolYieldItems() ?? [],
			getToolCallIntent: toolCallId => resolveToolCallIntent(session?.messages ?? [], toolCallId),
			getCallContext: (toolCallId, source) => {
				const messages = session?.messages ?? [];
				return buildCallContext(messages, toolCallId, source, resolveToolCallIntent(messages, toolCallId));
			},
			getContextMessages: () => convertToLlm(session?.messages ?? [], session?.model, secrets.obfuscator),
			noteEvalPreludeCall: name => session?.noteEvalPreludeCall(name),
			setWorkPoolYieldItems: items => session.setWorkPoolYieldItems(items),
			getCheckpointState: () => session.getCheckpointState(),
			setCheckpointState: state => session.setCheckpointState(state ?? undefined),
			getLastCompletedRewind: () => session.getLastCompletedRewind(),
			getToolChoiceQueue: () => session.toolChoiceQueue,
			buildToolChoice: name => {
				const m = session.model;
				return m ? buildNamedToolChoice(name, m) : undefined;
			},
			steer: msg =>
				session.agent.steer({
					role: "custom",
					customType: msg.customType,
					content: msg.content,
					display: false,
					details: msg.details,
					attribution: "agent",
					timestamp: Date.now(),
				}),
			peekQueueInvoker: () => session.peekQueueInvoker(),
			peekPendingInvoker: () => session.peekPendingInvoker(),
			clearPendingInvokers: () => session.clearPendingInvokers(),
			peekPlanProposalHandler: () => session.peekPlanProposalHandler(),
			setPlanProposalHandler: handler => session.setPlanProposalHandler(handler),
			allocateOutputArtifact: async () => {
				try {
					return await sessionManager.allocateArtifactPath();
				} catch {
					return {};
				}
			},
			getArtifactManager: () => sessionManager.getArtifactManager(),
			/**
			 * The session's settings, except inside a call to a tool a held settings change keeps declared as
			 * sent: there the ones it was declared under, so the call runs as declared (`SessionTools`).
			 */
			get settings() {
				return session?.toolCallSettings ?? settings;
			},
			authStorage,
			modelRegistry,
			getTelemetry: () => agent?.telemetry,
			// Late-bound: the session is constructed after this object; completion()
			// and other oneshots record here so their frames surface in `/debug`.
			get rawSseDebugBuffer() {
				return session?.rawSseDebugBuffer;
			},
			// Tools and nested subagents use this root's manager, never another root's singleton.
			asyncJobManager: scopedAsyncJobManager,
		};
		const toolCallBackgrounder = scopedAsyncJobManager ? new ToolCallBackgrounder(toolSession) : undefined;
		// The Spotlight experiment starts before the first prompt build: its shaping rule rides the system prompt
		// and its shaping replaces the native read summarizer / bash minimizer for the session.
		// Helper sessions (security scan, spec generation) stay out of it.
		const spotlightExperiment =
			options.bindProcessState === false
				? undefined
				: startSpotlightExperiment(settings, sessionManager, () => toolSession.getActiveModel?.()?.provider);
		if (spotlightExperiment) toolSession.spotlight = spotlightExperiment;
		let browserPrelude: EvalPreludeDefinition | undefined;
		let computerPrelude: EvalPreludeDefinition | undefined;
		let ratchetPrelude: EvalPreludeDefinition | undefined;
		let archivePrelude: EvalPreludeDefinition | undefined;
		let commitPrelude: EvalPreludeDefinition | undefined;
		let dsmPrelude: EvalPreludeDefinition | undefined;
		// `mcp.evalNamespaces`: MCP servers as eval globals. The catalog is built with the skill
		// description catalog below; until then (and before any MCP tool exists) no namespace is listed.
		const bindsMcpToEval = (): boolean => !restrictToolNames && cfgMcpEvalNamespaces.get(settings);
		// oxlint-disable-next-line prefer-const -- captured by getEvalPreludes before assignment
		let mcpNamespaces: MCPEvalNamespaceCatalog | undefined;
		let initialEvalBoundToolNames: readonly string[] = [];
		const getEvalPreludes = (): readonly EvalPreludeDefinition[] => {
			if (restrictToolNames || !toolRegistry.has("eval") || !activeToolNames.has("eval")) return [];
			const builtins: EvalPreludeDefinition[] = [];
			if (cfgBrowserEnabled.get(settings)) {
				browserPrelude ??= createBrowserPrelude(toolSession);
				builtins.push(browserPrelude);
			}
			if (cfgComputerEnabled.get(settings)) {
				if (!computerPrelude) {
					const { createComputerPrelude } = require("./tools/computer") as typeof import("./tools/computer");
					computerPrelude = createComputerPrelude(toolSession);
				}
				builtins.push(computerPrelude);
			}
			if (cfgRatchetEnabled.get(settings)) {
				ratchetPrelude ??= createRatchetPrelude(toolSession);
				builtins.push(ratchetPrelude);
			}
			if (cfgArchiveEnabled.get(settings)) {
				archivePrelude ??= createArchivePrelude(toolSession);
				builtins.push(archivePrelude);
			}
			if (cfgCommitEnabled.get(settings)) {
				commitPrelude ??= createCommitPrelude(toolSession);
				builtins.push(commitPrelude);
			}
			if (cfgDisasmBackend.get(settings) !== undefined) {
				dsmPrelude ??= createDsmPrelude(toolSession);
				builtins.push(dsmPrelude);
			}
			const enabled = getEnabledEvalPreludes(builtins);
			if (!mcpNamespaces || !bindsMcpToEval()) return enabled;
			const evalBound = (hasSession ? session.getEvalBoundToolNames() : initialEvalBoundToolNames).flatMap(name => {
				const tool = toolRegistry.get(name);
				return tool ? [tool] : [];
			});
			const taken = new Set(enabled.flatMap(prelude => [prelude.name, ...prelude.exports]));
			return [...enabled, ...mcpNamespaces.preludes(evalBound, taken)];
		};
		toolSession.getEvalPreludes = getEvalPreludes;
		// SessionTools owns the advertised snapshot; before it exists the base
		// prompt is built from, and therefore advertises, the live set.
		toolSession.getAdvertisedEvalPreludes = () => session?.getAdvertisedEvalPreludes() ?? getEvalPreludes();

		// Wire process-wide internal URL singletons owned by their real classes.
		// A top-level session that binds process state publishes its skill and rule
		// snapshots and its `local://` mapping before its custom tools load (below);
		// subagents inherit them.
		// Artifact and agent-output URLs resolve via `AgentRegistry.global()` —
		// the protocol handlers walk each ref's `sessionManager.getArtifactsDir()`,
		// which collapses to the parent's dir for subagents (they adopt the
		// parent's ArtifactManager) so one lookup hits everything.
		const getArtifactsDir = () => sessionManager.getArtifactsDir();
		if (asyncJobManager && !AsyncJobManager.instance()) AsyncJobManager.setInstance(asyncJobManager);
		const localProtocolOptions = options.localProtocolOptions ?? {
			getArtifactsDir,
			getSessionId: () => sessionManager.getSessionId?.() ?? null,
		};
		toolSession.getArtifactsDir = getArtifactsDir;
		toolSession.localProtocolOptions = localProtocolOptions;
		toolSession.agentOutputManager = new AgentOutputManager(getArtifactsDir, {
			settings,
			parentPrefix: options.parentTaskPrefix,
			// A subagent's artifacts dir is its root's; its own children are written beside its session file.
			getSessionFile: () => sessionManager.getSessionFile(),
			storage: sessionManager.getStorage(),
		});

		const nativeJudgeAbsence = await startupCatalog;
		const stillRulesOutNativeJudge = () =>
			nativeJudgeAbsence !== undefined &&
			nativeJudgeAbsence.revision === settings.revision &&
			nativeJudgeAbsence.generation === authStorage.credentials.generation;
		if (!stillRulesOutNativeJudge()) await hydrateFullStartupModelCaches();
		if (!options.modelRegistry) modelRegistry.refreshInBackground();
		// Auto-find normally reads the ordered, cross-provider judge chain.
		// A negative proof makes that read unnecessary, not a later roster fixup.
		await logger.time(
			"createAllTools",
			createTools,
			toolSession,
			options.toolNames,
			nativeJudgeAbsence && {
				resolveAutoFind: async () => {
					if (stillRulesOutNativeJudge()) return false;
					await hydrateFullStartupModelCaches();
					return isFindEnabled(toolSession);
				},
			},
		);
		const initialBrowserPreludeAvailable = shouldFilterBrowserMCPForPrelude({
			restrictToolNames,
			browserEnabled: cfgBrowserEnabled.get(settings),
			evalRegistered: toolRegistry.has("eval"),
			evalActive: activeToolNames.has("eval"),
		});

		// Restricted sessions cannot inherit or discover MCP capabilities.
		const enableMCP = !restrictToolNames && (options.enableMCP ?? true);
		// Daemon-hosted MCP servers (see mcp/host/contract.ts). The mode is process
		// state read whenever a server is attached, so like the shared-LSP mode below
		// only a session that binds process state holds it, until disposed. Taken
		// before discovery so the first connects already go to the shared host.
		const sharedMcp = bindsProcessState ? holdSharedMcp(enableMCP && cfgMcpShared.get(settings)) : undefined;
		if (sharedMcp) {
			// Released on dispose, and by a startup that fails before any session exists to dispose.
			disposeCallbacks.add(sharedMcp.release);
			startupCleanup.defer(sharedMcp.release);
		}
		const mcpIdleStopMs = cfgMcpIdleStopMinutes.get(settings) * 60_000;
		let mcpManager: MCPManagerApi | undefined = enableMCP ? options.mcpManager : undefined;
		// A subagent worker thread never connects MCP servers itself: it reuses the main thread's manager.
		if (enableMCP && !mcpManager && !isMainThread()) mcpManager = MCPManager.instance();
		/** Manager this session created by running discovery (it owns its callbacks); unset when reused. */
		let ownedMcpManager: MCPManager | undefined;
		toolSession.mcpManager = mcpManager;
		toolSession.mcpToolScope = options.mcpToolScope;
		toolSession.syncMCPTools = options.syncMCPTools;
		toolSession.enableMCP = enableMCP;
		const deferMCPDiscoveryForUI = enableMCP && !mcpManager && options.hasUI === true;
		const initialMcpManagerTools: CustomTool[] = [];
		let startDeferredMCPDiscovery: ((liveSession: AgentSession) => Promise<void>) | undefined;
		let startupMcpSuperseded = false;
		/** Startup-deferred discovery in flight; an owned-manager reload waits for it so stale results never land after. */
		let initialMcpDiscovery: Promise<void> | undefined;
		const onMCPStatus = (event: McpConnectionStatusEvent) => {
			if (!options.hasUI || cfgStartupQuiet.get(settings)) return;
			if (event.type === "connecting" && event.serverNames.length === 0) return;
			eventBus.emit(MCP_CONNECTION_STATUS_EVENT_CHANNEL, event);
		};
		const mcpDiscoverOptions = {
			onStatus: onMCPStatus,
			startupTimeoutMs: cfgMcpStartupTimeoutMs.get(settings),
			enableProjectConfig: cfgMcpEnableProjectConfig.get(settings),
			// Always filter Exa - we have native integration
			filterExa: true,
			// Filter browser MCP only when Eval can expose the built-in browser prelude.
			filterBrowser: initialBrowserPreludeAvailable,
			builtinTransforms: resolveMCPTransformContext(settings, {
				evalActive: toolRegistry.has("eval") && activeToolNames.has("eval"),
			}),
			extensionRoots: buildSessionExtensionRoots(),
			allowedServers: cfgMcpAllowedServers.get(settings),
		};
		if (enableMCP && !mcpManager && isMainThread()) {
			if (deferMCPDiscoveryForUI) {
				const deferredMCPManager = new MCPManager(cwd, undefined, mcpIdleStopMs);
				ownedMcpManager = deferredMCPManager;
				mcpManager = deferredMCPManager;
				deferredMCPManager.setAuthStorage(authStorage);
				toolSession.mcpManager = deferredMCPManager;

				if (cfgMcpNotifications.get(settings)) {
					deferredMCPManager.setNotificationsEnabled(true);
				}
				startDeferredMCPDiscovery = liveSession => {
					if (initialMcpDiscovery) return initialMcpDiscovery;
					if (startupMcpSuperseded || liveSession.isDisposed) return Promise.resolve();
					// Each configured server's first mount, whether discovery or a later `onToolsChanged`
					// (a slow or retried connect) brings it, is part of this startup, not a change.
					liveSession.setMCPStartupMounts(toolName => deferredMCPManager.isStartupMount(toolName));
					const discovery = (async () => {
						try {
							const mcpResult = await logger.time("discoverAndLoadMCPTools", () =>
								deferredMCPManager.discoverAndConnect({
									...mcpDiscoverOptions,
									enableProjectConfig: cfgMcpEnableProjectConfig.get(settings),
									startup: true,
								}),
							);
							// The session can be torn down while servers are still connecting.
							// Don't resurrect tools on a disposed session, and don't leak the
							// server leases the connect just took.
							if (liveSession.isDisposed) {
								await deferredMCPManager.disconnectAll();
								return;
							}
							applyMCPEnvironment(mcpResult);
							logMCPLoadErrors(mcpResult.errors);
							// Connected MCP tools are
							// enabled and mounted as tool commands right away, so a turn whose
							// wait runs out still carries them.
							await liveSession.refreshMCPTools(mcpResult.tools);
							// Discovery returns after the startup window while slower servers keep
							// connecting. Give them the first turn's wait budget, then publish the
							// final snapshot so that turn's prompt carries their instructions too.
							await deferredMCPManager.waitForStartup(MCP_DISCOVERY_TURN_WAIT_MS);
							if (liveSession.isDisposed) return;
							await liveSession.refreshMCPTools(deferredMCPManager.getTools());
						} catch (error) {
							logger.error("MCP tool load failed", {
								path: ".mcp.json",
								error: error instanceof Error ? error.message : String(error),
							});
						}
					})();
					initialMcpDiscovery = discovery;
					return discovery;
				};
			} else {
				const mcpResult = await logger.time("discoverAndLoadMCPTools", discoverAndLoadMCPTools, cwd, {
					...mcpDiscoverOptions,
					idleStopMs: mcpIdleStopMs,
					authStorage,
				});
				const discoveredMCPManager = mcpResult.manager;
				// Its servers hold host leases from here on; a startup that fails before a
				// session owns the manager must give them back.
				startupCleanup.defer(() => {
					void discoveredMCPManager.disconnectAll().catch(() => {});
				});
				ownedMcpManager = discoveredMCPManager;
				mcpManager = discoveredMCPManager;
				toolSession.mcpManager = discoveredMCPManager;

				if (cfgMcpNotifications.get(settings)) {
					discoveredMCPManager.setNotificationsEnabled(true);
				}
				applyMCPEnvironment(mcpResult);

				// Log MCP errors
				for (const { path, error } of mcpResult.errors) {
					logger.error("MCP tool load failed", { path, error });
				}

				// MCP tools are LoadedCustomTool, extract the tool property while
				// retaining their origins for initial registry ownership.
				const loadedMcpTools = mcpResult.tools.map(loaded => loaded.tool);
				initialMcpManagerTools.push(...loadedMcpTools);
			}
		}
		// For a top-level session that binds process state, its own manager goes into its snapshot hold below, from
		// before its custom tools load until it ends; `MCPManager.instance()` comes from the newest outstanding hold that
		// supplies a manager, so a session can keep its hold while another hold supplies it. Subagents receive the
		// parent's manager via `options.mcpManager` and never publish one.

		/**
		 * Publish, until this session ends or its startup fails, the state callers that name no session read: the
		 * skills `skill://` and the rules `rule://` fall back to, its `local://` mapping, and the MCP manager
		 * `MCPManager.instance()` names. The startup-failure path below and the dispose wrapper release the hold.
		 */
		const holdSnapshots = (): void => {
			processSnapshots = holdProcessSnapshots({
				skills,
				// Include TTSR rules so `rule://<name>` can resolve them too. They are
				// registered with the manager and bucketed out before rulebook/always,
				// so without this a TTSR-only rule (e.g. a triggered builtin) is not
				// addressable and `rule://` reports "Available: none".
				rules: [...rulebookRules, ...alwaysApplyRules, ...ttsrManager.getRules()],
				localProtocolOptions: options.localProtocolOptions,
				mcpManager: mcpManager instanceof MCPManager ? mcpManager : undefined,
			});
		};
		// A session that binds process state takes its hold here: after the caller's extension factories, which can
		// hold a startup open while another session starts, and before its custom tools load, so their modules and
		// factories start out reading this session's lists unless a newer hold has been taken since. One that
		// registers early (see `registersEarly`) takes its journal claim and its agent id in the same step, so a
		// startup refused its id at registration, such as one that outlived its caller while another session took
		// `Main`, publishes nothing; a startup that fails later and the session's end hand the snapshots back.
		if (registersEarly) {
			const registerFreed = claimJournalAndRegister();
			if (registerFreed && (await freeAgentIdForSpawn(agentRegistry, resolvedAgentId))) registerFreed();
			confirmRegistration(holdSnapshots);
		} else if (bindsProcessState) holdSnapshots();

		const builtInToolNames = [...toolRegistry.keys()];
		const inlineExtensions: ExtensionFactory[] = [];
		/** The startup cwd's file custom tools; loaded below as that cwd's custom-tool generation. */
		let customToolsFactory: ExtensionFactory | undefined;
		if (!restrictToolNames) {
			// Discover custom tools from `.omp/tools/`, `.claude/tools/`, plugins, etc.
			// Subagents reuse the parent's scan via `preloadedCustomToolPaths` to skip
			// the FS walk, but ALWAYS re-call `loadCustomTools` here so factories bind
			// to THIS session's `CustomToolAPI` (cwd, exec, pushPendingAction, UI).
			// Forwarding the parent's `LoadedCustomTool[]` directly would route tool
			// execution back through the parent — wrong for isolated tasks and for
			// pending-action queueing.
			if (customToolPaths.length > 0) await hydrateFullStartupModelCaches();
			// A subagent or a session that binds no process state never publishes its own `local://` mapping or MCP
			// manager, so the process-global ones can name another session: hand the factories this session's.
			const customToolsLoadResult = await logger.time("loadCustomTools", () =>
				loadCustomTools(
					customToolPaths,
					cwd,
					builtInToolNames,
					action => queueResolveHandler(toolSession, action),
					{
						localProtocolOptions,
						mcpManager,
					},
				),
			);
			for (const { path, error } of customToolsLoadResult.errors) {
				logger.error("Custom tool load failed", { path, error });
			}
			customToolsFactory = createFileCustomToolsExtension(customToolsLoadResult.tools);

			inlineExtensions.push(...(options.topLevelExtensions ?? []));
			// Autoresearch is the only built-in extension that registers `before_agent_start`, and it is only pushed
			// inside `if (!restrictToolNames)`: an ordinary subagent loads it, and a restricted session has no built-in
			// handler, such as a plan-mode child or a child of a restricted parent, or the commit, compression and
			// security-review sessions. Its handler returns at once unless autoresearch mode is on, and its only
			// session call is `api.setActiveTools`; nothing in `src/autoresearch/` switches the model or the thinking
			// level.
			inlineExtensions.push(createAutoresearchExtension);
			// Discovered MCP tools register through their own extension; the file custom
			// tools stay a separate per-cwd extension so a cwd change can swap them alone.
			if (initialMcpManagerTools.length > 0) {
				inlineExtensions.push(createCustomToolsExtension([...initialMcpManagerTools]));
			}
		}
		// Forward the path list (NOT the loaded tools) to subagents so they
		// re-bind under their own `CustomToolAPI` while skipping the FS scan.
		toolSession.customToolPaths = customToolPaths;

		// Forward the source-path list (NOT the loaded instances) so subagents
		// rebuild their own session-scoped extensions.
		toolSession.extensionPaths = extensionPaths;

		// Inline source ids must remain stable when caller factories are rebound in
		// child sessions. Start after any prepared inline sources so SDK-provided
		// factories (autoresearch/custom tools) keep the same ids as the parent.
		let nextInlineExtensionIndex = 0;
		for (const extension of extensionsResult.extensions) {
			const match = /^<inline-(\d+)>$/.exec(extension.path);
			if (match) {
				nextInlineExtensionIndex = Math.max(nextInlineExtensionIndex, Number(match[1]) + 1);
			}
		}

		// Caller-provided `extensions` were bound, and prepared for child sessions, before reducer admission. These
		// factories (`topLevelExtensions` and this session's own autoresearch and MCP-tool adapters) bind once and stay
		// with this session.
		const modelKeepingExtensions = new WeakSet<Extension>();
		for (const factory of inlineExtensions) {
			const sourceId = `<inline-${nextInlineExtensionIndex++}>`;
			const loaded = await loadExtensionFromFactory(factory, cwd, eventBus, extensionsResult.runtime, sourceId);
			// This adapter consumes a core-registered host reducer; declaring its dependency must not transfer ownership.
			if (factory === createAutoresearchExtension) {
				(loaded.sessionReducerIds ??= new Set()).add(autoresearchControlReducer.id);
				modelKeepingExtensions.add(loaded);
			}
			extensionsResult.extensions.push(loaded);
		}
		// File custom tools load per cwd: each cwd this session is scoped to gets one
		// generation (an extension bound to that cwd), and only the session cwd's stays
		// active (see the project-scope reconcile below).
		const customToolGenerations = new Map<
			string,
			{ extension: Extension | undefined; paths: ToolPathWithSource[] }
		>();
		if (!restrictToolNames) {
			const scopeKey = path.resolve(cwd);
			const extension = customToolsFactory
				? await loadExtensionFromFactory(
						customToolsFactory,
						cwd,
						eventBus,
						extensionsResult.runtime,
						customToolsSourceId(scopeKey),
					)
				: undefined;
			if (extension) extensionsResult.extensions.push(extension);
			customToolGenerations.set(scopeKey, { extension, paths: customToolPaths });
		}
		await sessionManager.admitHistory();
		// Deferred extensions append to the forwarded lists after the session
		// captured them, so subagents and forks still inherit them.
		if (deferredExtensionPaths.length > 0) extensionsResult.preparedExtensions ??= [];
		toolSession.preparedExtensions = extensionsResult.preparedExtensions;
		// Every extension source this session forwards, suspended ones included: the
		// project-scope reconcile republishes the active subset into the forwarded lists.
		const forwardableExtensionPaths = [...extensionPaths];
		const forwardablePreparedExtensions = new Map(
			(extensionsResult.preparedExtensions ?? []).map(prepared => [prepared.resolvedPath, prepared]),
		);

		// Process provider registrations queued during extension loading.
		// This must happen before the runner is created so that models registered by
		// extensions are available for model selection on session resume / fallback.
		if (!restrictToolNames) {
			const activeExtensionSources = extensionsResult.extensions.map(extension => extension.path);
			modelRegistry.syncExtensionSources(activeExtensionSources);
			modelRegistry.clearSourceRegistrations(new Set(activeExtensionSources));
		}
		if (extensionsResult.runtime.pendingProviderRegistrations.length > 0) {
			for (const { name, config, sourceId } of extensionsResult.runtime.pendingProviderRegistrations) {
				modelRegistry.registerProvider(name, config, sourceId);
			}
			extensionsResult.runtime.pendingProviderRegistrations = [];
		}
		// Hydrate cached runtime (extension) provider catalogs before model
		// resolution. Dynamic-only providers have no synchronous registration side
		// effect, so a cold --model/provider resume must see the same fresh SQLite
		// cache that `omp models find` uses before the online refresh continues in
		// the background.
		await modelRegistry.refreshRuntimeProviders("offline");
		// Online runtime discovery must not steal the event loop from the first UI
		// frame. Explicit deferred model selectors still start it immediately
		// because they await it below; normal UI startup receives a one-shot
		// starter in CreateAgentSessionResult and calls it after mode.init paints.
		let runtimeDiscoveryPromise: Promise<void> | undefined;
		const startRuntimeDiscovery = (): Promise<void> => {
			runtimeDiscoveryPromise ??= modelRegistry.refreshRuntimeProviders().catch(error => {
				logger.warn("runtime provider discovery failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			});
			return runtimeDiscoveryPromise;
		};
		if (!options.hasUI || deferredModelPatterns.length > 0) {
			void startRuntimeDiscovery();
		}

		// Retry session-model candidates now that extension providers are
		// registered. The initial restore runs before extensions load, so a role
		// model supplied by an extension would have either fallen back to the
		// saved default (`restoredSessionModelIndex > 0`) or failed entirely
		// (`restoredSessionModelIndex === -1`, with the settings default or
		// downstream fallback filling `model`). Reclaim it here so resume
		// honors the last active role in either case.
		const sessionRetryLimit = restoredSessionModelIndex >= 0 ? restoredSessionModelIndex : sessionModelStrings.length;
		if (!hasExplicitModel && sessionRetryLimit > 0) {
			const retryCandidates = sessionModelStrings.slice(0, sessionRetryLimit);
			const adoptRestoredSessionModel = (restored: RestoredSessionModel, index: number): void => {
				const restoredModel = restored.model;
				model = restoredModel;
				modelFallbackMessage = undefined;
				restoredSessionModelIndex = index;
				restoredSessionThinkingLevel = restored.thinkingLevel;
				// Recompute against the reclaimed model, not the provisional default.
				adoptThinkingForModel(restoredModel);
				prewarmUnlessPaused(restoredModel);
			};
			const restoreSessionModel = (): boolean => {
				for (let i = 0; i < retryCandidates.length; i++) {
					const restored = restoreSessionSelector(retryCandidates[i]);
					if (restored) {
						adoptRestoredSessionModel(restored, i);
						return true;
					}
					// An older saved role cannot bypass a retired preferred selector.
					if (resolveRetiredSessionModel(modelRegistry, settings, retryCandidates[i]).kind !== "present") {
						return false;
					}
				}
				return false;
			};
			const restoreRetiredSessionModel = (): void => {
				for (let i = 0; i < retryCandidates.length; i++) {
					const resolution = resolveRetiredSessionModel(modelRegistry, settings, retryCandidates[i]);
					if (resolution.kind === "present") continue;
					if (resolution.kind === "refused") throw new SessionModelRestoreError(retryCandidates[i], true);
					adoptRestoredSessionModel(resolution, i);
					return;
				}
			};
			if (!restoreSessionModel()) {
				// Give cold saved providers and exact migration targets a scoped
				// discovery pass before deciding whether the retired selector migrates.
				// A built-in provider at a LiteLLM gateway counts here, at a cold
				// startup resume only: its gateway list is the only account of some
				// of its models.
				const candidateProviders = sessionModelDiscoveryProviders(
					modelRegistry,
					retryCandidates,
					disabledProviderIds(settings),
					{ gatewayProviders: true },
				);
				for (const selector of retryCandidates) {
					for (const provider of retiredSessionModelMigrationProviders(modelRegistry, settings, selector)) {
						candidateProviders.add(provider);
					}
				}
				let discovered = false;
				if (candidateProviders.size > 0) {
					// Avoid reloading unrelated runtime providers while they refresh.
					await logger.time("restoreSessionModelDiscoveryFallback", () =>
						modelRegistry.refreshDiscoverableProviders(candidateProviders, "online-if-uncached"),
					);
					discovered = restoreSessionModel();
				}
				if (!discovered) restoreRetiredSessionModel();
			}
		}
		// Exhaust persisted candidates (including configured and extension discovery)
		// before permitting a settings-default or first-available substitution.
		if (
			sessionModelStrings.length > 0 &&
			restoredSessionModelIndex < 0 &&
			(!options.hasUI || options.allowSessionModelFallback === false || !cfgRetryModelFallback.get(settings))
		) {
			throw new SessionModelRestoreError(sessionModelStrings[0]);
		}
		// Resolve deferred --model/subagent patterns now that extension models are
		// registered. Use the same CLI resolver as the immediate path so bare role
		// names, exact model names, and provider selectors keep one precedence rule.
		if (!model && deferredModelPatterns.length > 0) {
			// Deferred `--model` patterns almost always failed at the immediate
			// path (main.ts:881) precisely because discovery-backed providers
			// hadn't populated yet. Await the in-flight runtime discovery
			// already kicked off above (stash + reuse avoids a second concurrent
			// `#refreshRuntimeDiscoveries` pass for the same runtime model
			// managers; it resolves instantly when no runtime managers are
			// registered). `refreshRuntimeProviders()` only covers runtime model
			// managers, not config-discovery providers (e.g. user-configured
			// ollama); fall back to a full cache-aware refresh only when the
			// runtime pass didn't surface a match AND config-discovery providers
			// exist to fetch from. By then runtime managers short-circuit on the
			// fresh cache written by the awaited pass, closing the double-fetch
			// window.
			await logger.time("resolveModelDiscoveryDeferredRetry", startRuntimeDiscovery);
			const matchPreferences = getModelMatchPreferences(settings);
			const disabledProviders = new Set(cfgDisabledProviders.get(settings));
			const runtimeResolved = deferredModelPatterns.some(pattern =>
				pattern.split(",").some(selector => {
					const trimmedSelector = selector.trim();
					if (!trimmedSelector) return false;
					const resolved = resolveCliModel({
						cliModel: trimmedSelector,
						modelRegistry,
						settings,
						preferences: matchPreferences,
					});
					// Only a concretely resolved model counts as a runtime match. A role
					// alias that expanded to `configuredPatterns` but resolved no model
					// (its discoverable provider hasn't been fetched yet) must NOT
					// short-circuit the fallback refresh below — otherwise `@role`
					// selectors pointing at discovery-backed models never trigger the
					// fetch and fail with `Model "@role" not found`. A disabled provider
					// is unreachable, so a match on one likewise must not count: otherwise
					// a disabled first selector suppresses the discovery refresh an enabled
					// later selector still needs.
					return resolved.model !== undefined && !disabledProviders.has(resolved.model.provider);
				}),
			);
			if (!runtimeResolved && modelRegistry.getDiscoverableProviders().length > 0) {
				await logger.time("resolveModelDiscoveryFallbackNonRuntime", () =>
					modelRegistry.refresh("online-if-uncached"),
				);
			}
			const allEnabledModels = enabledProviderModels(modelRegistry.getAll(), disabledProviders);
			const availableModels = enabledProviderModels(modelRegistry.getAvailable(), disabledProviders);
			// A task spawn's selection keeps the level it picked for the spawn (`modelPatternChainFallback`).
			const chainFallback = options.modelPatternChainFallback === true;
			// A task spawn's model the catalog does not hold is read as the list of its own
			// `retry.fallbackChains` entry: the first entry that names a model is the requested model. A
			// subagent held to its named models (`exclusiveRetryFallbackRole`) takes no configured chain.
			const absentChainContext = absentModelChainContext(settings, modelRegistry);
			/**
			 * A pattern of the deferred selection: one the session was given, or a candidate of a fallback chain
			 * (`retryFallback`), with the part of the chain that asked for it (`via`).
			 */
			type DeferredPattern = {
				pattern: string;
				retryFallback: InitialRetryFallbackState | undefined;
				via?: FallbackChainSource;
				/**
				 * The refused match whose chain this candidate comes from: the requested selector, the match the session
				 * will not start on, and the chain's key. Starting here is a fallback of that selector, and the session
				 * says so and records it (`ModelChangeEntry.fallbackOf`).
				 */
				refusedOrigin?: { selector: string; refused: RefusedMatch; chainKey: string };
				/**
				 * The role selector whose chain this candidate comes from, every model of which is on a disabled provider:
				 * the selector, that provider, and the chain's key (`resolveListDisabledRoleChain`). Starting here is that
				 * selector's fallback too, and the session's notice names the provider and the entry (`via`).
				 */
				disabledOrigin?: { selector: string; provider: string; chainKey: string };
				/** The role a role alias the session was given names (`@review`'s `review`), for its patterns and chain. */
				role?: string;
			};
			/**
			 * The candidates of `chainKey`'s chain after `selector`. A candidate's `via` names its entry as configured,
			 * under the key it is written under (a role that takes the `default` chain writes its entries there), or,
			 * for the primary of a role key's chain, the role's own model. The primary of a model or wildcard key's
			 * chain is the model the session was given, and has none.
			 */
			const chainPatterns = (
				context: RetryFallbackResolutionContext,
				chainKey: string,
				selector: string,
				model: Model | undefined,
				retryFallback: InitialRetryFallbackState,
			): DeferredPattern[] => {
				const key = configuredRetryFallbackChainKey(cfgRetryFallbackChains.get(settings), chainKey);
				return findRetryFallbackChainCandidates(context, chainKey, selector, model, {
					allowMissingPrimary: true,
				}).map(({ selector: candidate, entry }) => ({
					pattern: candidate.raw,
					retryFallback,
					via:
						entry !== undefined
							? { kind: "entry", key, entry, expanded: candidate.raw }
							: isRetryFallbackModelKey(chainKey)
								? undefined
								: { kind: "role", role: chainKey, selector: candidate.raw },
				}));
			};
			/**
			 * The match a selector is refused to start on: another provider's copy of it, without credentials. A typed
			 * selector asks the same question (`resolveTypedModelSelector`).
			 */
			const refusedSwapFor = (selector: string): RefusedMatch | undefined =>
				refusedSwapMatch(selector, allEnabledModels, matchPreferences, swapCredentials);
			/**
			 * The chain key of a selector the session cannot start on: a spawn's model the catalog does not hold
			 * (`chainFallback`), or, on any session, one whose only match is refused as another provider's copy. The
			 * configured chain of the model they asked for applies either way.
			 */
			const absentModelChainKey = (selector: string): string | undefined => {
				if (options.exclusiveRetryFallbackRole !== undefined) return undefined;
				if (!cfgRetryModelFallback.get(settings)) return undefined;
				if (
					!refusedSwapFor(selector) &&
					(!chainFallback || parseModelPattern(selector, allEnabledModels, matchPreferences).model)
				) {
					return undefined;
				}
				return resolveRetryFallbackChainKey(absentChainContext, selector, undefined, "default");
			};
			const absentModelChain = (selector: string): DeferredPattern[] => {
				const chainKey = absentModelChainKey(selector);
				if (!chainKey) return [];
				const refused = refusedSwapFor(selector);
				const parsedSelector = parseModelString(selector, { allowMaxSuffix: true, allowAutoAlias: true });
				const candidates = chainPatterns(absentChainContext, chainKey, selector, undefined, {
					role: chainKey,
					originalSelector: selector,
					// A bare id (`missing-model:low`) names no `provider/id`, and its suffix is still the selector's level.
					originalThinkingLevel: parsedSelector
						? parsedSelector.thinkingLevel
						: extractExplicitThinkingSelector(selector, settings, {
								isLiteralModelId: (_provider, id) => allEnabledModels.some(model => model.id === id),
							}),
				});
				return refused
					? candidates.map(candidate => ({ ...candidate, refusedOrigin: { selector, refused, chainKey } }))
					: candidates;
			};
			/** The refusal of a selector every model of which is on a disabled provider (`disabledRoleRefusal` for a role). */
			let disabledRefusal: string | undefined;
			let disabledRoleRefused = false;
			// A role every model of which is on a disabled provider, one an extension may have registered after main.ts
			// deferred, serves its chain only where every entry of the list is on a disabled provider
			// (`resolveListDisabledRoleChain`, as at launch): then that chain's entries are the selection, as that
			// selector's fallback. Any other list resolves as it did before. A session held to its named models takes no
			// chain.
			const listArgs = { selector: deferredModelPatterns, settings, modelRegistry, preferences: matchPreferences };
			const everyEntryDisabled = everyEntryOnDisabledProvider(listArgs);
			const listDisabledRole =
				options.exclusiveRetryFallbackRole === undefined && everyEntryDisabled
					? resolveListDisabledRoleChain(listArgs)
					: undefined;
			const disabledRolePatterns: DeferredPattern[] = listDisabledRole
				? listDisabledRole.chain.entries.map(({ model: entryModel, thinkingLevel, via }) => ({
						pattern: formatModelSelectorValue(formatModelStringWithRouting(entryModel), thinkingLevel),
						retryFallback: undefined,
						via,
						disabledOrigin: {
							selector: listDisabledRole.selector,
							provider: listDisabledRole.chain.disabled,
							chainKey: listDisabledRole.chain.chainKey,
						},
					}))
				: [];
			const expandedModelPatterns =
				disabledRolePatterns.length > 0
					? disabledRolePatterns
					: deferredModelPatterns.flatMap(pattern =>
							pattern.split(",").flatMap((selector): DeferredPattern[] => {
								const trimmedSelector = selector.trim();
								if (!trimmedSelector) return [];
								const resolved = resolveCliModel({
									cliModel: trimmedSelector,
									modelRegistry,
									settings,
									preferences: matchPreferences,
								});
								// Every model the selector names is on a disabled provider. `resolveCliModel` has tried every
								// enabled match, so the selector itself names nothing to try: read as a model pattern, a role's
								// bare name would match another provider's id (`review`, `…-preview`). Where every entry is
								// disabled, a role's chain served through the list's decision above. A role whose chain has no
								// entry (`[]`, or no chain at all) refuses there, naming the provider: its models' chain would
								// otherwise be `default`'s. A role whose chain is exhausted, and any other list, keep their models,
								// each read as a spawn's model the catalog lacks (`absentModelChain`): `default`'s chain, unless a key
								// names that model, can still serve a spawn, without a notice; a role's refusal names the chain it tried.
								if (resolved.disabledProvider !== undefined) {
									const roleRefused =
										everyEntryDisabled &&
										resolved.configuredRole !== undefined &&
										options.exclusiveRetryFallbackRole === undefined;
									disabledRefusal ??= roleRefused
										? disabledRoleRefusal({
												selector: trimmedSelector,
												resolved,
												settings,
												modelRegistry,
												preferences: matchPreferences,
											})
										: (resolved.error ?? `Provider "${resolved.disabledProvider}" is disabled.`);
									if (everyEntryDisabled && resolved.configuredRole !== undefined) {
										const roleChain = resolveUnservedSelectorChain({
											selector: trimmedSelector,
											role: { name: resolved.configuredRole, patterns: resolved.configuredPatterns ?? [] },
											disabled: resolved.disabledProvider,
											settings,
											modelRegistry,
											preferences: matchPreferences,
										});
										if (!roleChain || roleChain.tried.entries.length === 0) {
											disabledRoleRefused = true;
											return [];
										}
									}
									return resolveConfiguredModelPatterns([trimmedSelector], settings).flatMap(absentModelChain);
								}
								if (resolved.configuredPatterns && resolved.configuredPatterns.length > 0) {
									const primaryPatterns: DeferredPattern[] = resolved.configuredPatterns.map(pattern => ({
										pattern,
										retryFallback: undefined,
										role: resolved.configuredRole,
									}));
									if (!resolved.configuredRole || !cfgRetryModelFallback.get(settings)) {
										return primaryPatterns;
									}
									const fallbackContext = roleChainContext(settings, modelRegistry, resolved.configuredRole);
									const originalSelector = resolved.configuredPatterns[0];
									const availableOriginal = parseModelPattern(
										originalSelector,
										availableModels,
										matchPreferences,
									);
									const originalModel =
										availableOriginal.model ??
										parseModelPattern(originalSelector, allEnabledModels, matchPreferences).model;
									const chainKey = resolveRetryFallbackChainKey(
										fallbackContext,
										originalSelector,
										originalModel,
										resolved.configuredRole,
									);
									if (!chainKey) return primaryPatterns;
									const parsedOriginal = parseModelString(originalSelector, {
										allowMaxSuffix: true,
										allowAutoAlias: true,
										isLiteralModelId: (provider, id) => modelRegistry.find(provider, id) !== undefined,
									});
									const retryFallback: InitialRetryFallbackState = {
										role: chainKey,
										originalSelector,
										// A bare id (`missing-model:low`) names no `provider/id`, and its suffix is still the role's level.
										originalThinkingLevel: parsedOriginal
											? parsedOriginal.thinkingLevel
											: extractExplicitThinkingSelector(originalSelector, settings, {
													isLiteralModelId: (_provider, id) =>
														allEnabledModels.some(model => model.id === id),
												}),
									};
									const candidates = chainPatterns(
										fallbackContext,
										chainKey,
										originalSelector,
										originalModel,
										retryFallback,
									).map(candidate => ({ ...candidate, role: resolved.configuredRole }));
									// A role none of whose models the session may start on, and one of them only another provider's copy
									// without credentials, serves its chain as that role selector's fallback, as a typed role alias does
									// (`resolveUnservedSelectorChain`): marked, with the notice. A role whose models are absent or only
									// lack a key keeps its chain as its own candidates, as before.
									const refusedRole = resolved.model
										? undefined
										: resolved.configuredPatterns.map(refusedSwapFor).find(match => match !== undefined);
									return [
										...primaryPatterns,
										...(refusedRole
											? candidates.map(candidate => ({
													...candidate,
													refusedOrigin: { selector: trimmedSelector, refused: refusedRole, chainKey },
												}))
											: candidates),
									];
								}
								if (resolved.model) {
									return [
										{
											pattern: formatModelSelectorValue(
												resolved.selector ?? formatModelStringWithRouting(resolved.model),
												resolved.thinkingLevel,
											),
											retryFallback: undefined,
										},
									];
								}
								return resolveConfiguredModelPatterns([trimmedSelector], settings).flatMap(pattern => [
									{ pattern, retryFallback: undefined },
									...absentModelChain(pattern),
								]);
							}),
						);
			const resolutionModels = expandedModelPatterns.some(
				({ pattern }) => parseModelPattern(pattern, availableModels, matchPreferences).model,
			)
				? availableModels
				: allEnabledModels;
			// Every deferred selection ends the same way: the session adopts the
			// model's thinking level and warms the model's connection.
			const settleDeferredModel = (selected: Model): void => {
				adoptThinkingForModel(selected);
				modelFallbackMessage = undefined;
				prewarmUnlessPaused(selected);
			};
			// A pattern names the model it resolves to among models with configured auth, else among every
			// enabled model: a requested model without a key is still the requested model.
			const parsePattern = (pattern: string): ParsedModelResult => {
				const keyed = parseModelPattern(pattern, resolutionModels, matchPreferences);
				return keyed.model || resolutionModels === allEnabledModels
					? keyed
					: parseModelPattern(pattern, allEnabledModels, matchPreferences);
			};
			const heldToNamedModels = options.exclusiveRetryFallbackRole !== undefined;
			// A session given only a role alias (`--model @review`, which main.ts defers until extensions load) keeps
			// that role (`modelRole`), as the role resolved at once does: the role's chain governs its model, and the
			// session's own list does not stand in for it. A spawn's or a revive's list keeps its own role and tail.
			const namedRole =
				options.modelPatternFallbackRole === undefined &&
				options.modelPatternParentFallback === undefined &&
				options.modelPatternDefaultFallbackChain === undefined
					? options.modelRole
					: undefined;
			let refusedSwap: RefusedMatch | undefined;
			// The named role's models, in the role's order: the first whose match has credentials, now that extensions
			// have loaded, as startup resolves a role (`resolveCliModel`, `TurnRecovery`'s role reading); only where
			// none has, the first that names a model. main.ts defers a role whose keyed match comes after another of
			// its models so that a model an extension registers late can come first, not to start on one that cannot
			// run. Every other list keeps its order: its first model is the requested one, keyed or not.
			const order = expandedModelPatterns.map((_, index) => index);
			const keyedOwnIndex =
				namedRole === undefined
					? -1
					: expandedModelPatterns.findIndex(({ pattern, role, retryFallback }) => {
							if (role !== namedRole || retryFallback !== undefined) return false;
							const { model: owned } = parsePattern(pattern);
							return (
								owned !== undefined &&
								!swapsToUncredentialedProvider(pattern, owned, swapCredentials) &&
								hasModelAuth(owned)
							);
						});
			if (keyedOwnIndex > 0) order.unshift(...order.splice(keyedOwnIndex, 1));
			for (const patternIndex of order) {
				const {
					pattern,
					retryFallback,
					via,
					refusedOrigin,
					disabledOrigin,
					role: patternRole,
				} = expandedModelPatterns[patternIndex];
				const primary = parsePattern(pattern);
				// The first pattern that names a model is the requested model. Startup passes over none for
				// its key, usage or cooldown: the patterns after it, its configured chain and the parent's
				// model are its candidates (`TurnRecovery.routeCandidates`), and the first run's route hook
				// chooses among them, so startup never fails for a candidate that cannot serve.
				if (!primary.model) continue;
				// A task spawn never requests a model its dispatch policy refuses; route choice passes over the
				// candidates it refuses too (`TurnRecovery.routeCandidates`).
				if (chainFallback) {
					try {
						options.assertDispatchModel?.(primary.model);
					} catch {
						continue;
					}
				}
				// `parsePattern` falls back to every enabled model so a requested model without a key is still
				// the requested one; another provider's flat id is not. A fallback chain's candidate carries the
				// part of the chain that asked for it (`via`), which the notice names.
				if (swapsToUncredentialedProvider(pattern, primary.model, swapCredentials)) {
					refusedSwap ??= refusedSwapOf(pattern, primary.model, swapCredentials, via);
					continue;
				}
				// A candidate of the chain of a refused selector, or of a role on a disabled provider, stands in for a model
				// the session will not start, as a fallback; one without credentials cannot serve in its place. The first
				// entry with credentials is the requested model, and with none the refusal stands (`modelNotFoundMessage`
				// below), as a typed selector's walk keeps it (`resolveUnservedSelectorChain`).
				if ((refusedOrigin || disabledOrigin) && !hasModelAuth(primary.model)) continue;
				let selectedThinkingLevel = primary.thinkingLevel;
				let selectedExplicitThinkingLevel = primary.explicitThinkingLevel;
				// A chain entry without its own `:level` suffix inherits the
				// primary's configured thinking level, matching runtime
				// fallback-chain semantics.
				if (retryFallback && !selectedExplicitThinkingLevel && retryFallback.originalThinkingLevel !== undefined) {
					selectedThinkingLevel = retryFallback.originalThinkingLevel;
					selectedExplicitThinkingLevel = true;
				}
				const primarySelector = formatModelSelectorValue(
					formatModelStringWithRouting(primary.model),
					primary.thinkingLevel,
				);
				const seenSelectors = new Set<string>([primarySelector]);
				const fallbackSelectors: string[] = [];
				// Through the named role, one of the role's own models takes no candidates: the role's chain serves it,
				// from the settings, as for the role resolved at once. An entry of the role's chain, serving for the
				// role's models, leads the rest of that chain.
				const throughNamedRole = namedRole !== undefined && patternRole === namedRole;
				const laterPatterns = expandedModelPatterns.slice(patternIndex + 1);
				const candidatePatterns = !throughNamedRole
					? laterPatterns
					: retryFallback
						? laterPatterns.filter(entry => entry.role === namedRole)
						: [];
				for (const fallbackEntry of candidatePatterns) {
					const fallback = parsePattern(fallbackEntry.pattern);
					if (
						!fallback.model ||
						swapsToUncredentialedProvider(fallbackEntry.pattern, fallback.model, swapCredentials)
					) {
						continue;
					}
					const fallbackSelector = formatModelSelectorValue(
						formatModelStringWithRouting(fallback.model),
						fallback.thinkingLevel,
					);
					if (seenSelectors.has(fallbackSelector)) continue;
					seenSelectors.add(fallbackSelector);
					fallbackSelectors.push(fallbackSelector);
				}
				// After the requested model's own chain: the spawn's default chain (when the list names no later
				// model), then the parent's model, which a task spawn or a cold revive names for a requested model
				// without working credentials (the router passes over a keyless model). A subagent held to its named
				// models takes no parent's model.
				const tailSelectors: string[] = [];
				if (fallbackSelectors.length === 0) {
					for (const selector of options.modelPatternDefaultFallbackChain ?? []) {
						if (typeof selector !== "string" || seenSelectors.has(selector)) continue;
						seenSelectors.add(selector);
						tailSelectors.push(selector);
					}
				}
				if (
					options.modelPatternParentFallback &&
					!heldToNamedModels &&
					!seenSelectors.has(options.modelPatternParentFallback)
				) {
					tailSelectors.push(options.modelPatternParentFallback);
				}
				// A list makes its first model the requested one and the rest its candidates, under the spawn's
				// role or, for a list given to a session, `session:list`. They are the session's own
				// (`modelCandidates`), and the transcript keeps them, so a resume without the list has the same
				// candidates (`MODEL_CANDIDATES_ENTRY_TYPE`). A spawn's role goes into its own settings overlay too,
				// where its revival contract reads it back (`session_init`, the spawn spec); `settings` a caller
				// passes may be another session's too, and takes no session's list. The rest of the named role's
				// chain is the session's under that role, also when nothing is left of it: the role's chain ends there.
				const hasCandidates = fallbackSelectors.length > 0 || tailSelectors.length > 0;
				const roleChainServes = throughNamedRole && retryFallback !== undefined;
				const role =
					options.modelPatternFallbackRole ??
					(throughNamedRole ? namedRole : hasCandidates ? SESSION_LIST_ROLE : undefined);
				if (role && (hasCandidates || roleChainServes || options.modelPatternDefaultFallbackChain?.length === 0)) {
					if (options.modelPatternFallbackRole !== undefined) {
						installRetryFallbackRole(settings, role, { primary: primarySelector, chain: fallbackSelectors });
					}
					modelPatternRetryFallbackRole = role;
					listCandidates = { role, primary: primarySelector, chain: fallbackSelectors, tail: tailSelectors };
				}
				model = primary.model;
				// One of the named role's own models: the CLI makes it its `default`, as main.ts does for the role
				// resolved at once, so the session walks as that one does. An SDK caller's settings stay as they were,
				// as for its own resolved-at-once twin (`{ model, modelRole }`).
				if (throughNamedRole && retryFallback === undefined) {
					options.onModelRoleSelected?.(
						formatModelString(primary.model),
						selectedExplicitThinkingLevel ? selectedThinkingLevel : undefined,
					);
				}
				if (selectedExplicitThinkingLevel) {
					if (chainFallback) deferredSelectionThinkingLevel = selectedThinkingLevel;
					else restoredSessionThinkingLevel = selectedThinkingLevel;
				}
				settleDeferredModel(primary.model);
				// A candidate of the chain of a model the session refused to start on, or of a role every model of which
				// is on a disabled provider: the user asked for that model, so the session says which one it served
				// instead rather than switching in silence, and records the model as that selector's fallback, which its
				// recovery reads (`TurnRecovery.requestedSelectorFallback`).
				const served = refusedOrigin
					? { origin: refusedOrigin, why: { refused: refusedOrigin.refused } }
					: disabledOrigin
						? { origin: disabledOrigin, why: { disabled: disabledOrigin.provider, via } }
						: undefined;
				if (served) {
					modelFallbackMessage = chainServedNotice(served.origin.selector, served.why);
					startupFallbackOf = {
						selector: served.origin.selector,
						chainKey: served.origin.chainKey,
						notice: modelFallbackMessage,
					};
				}
				break;
			}
			// A task spawn's model the catalog does not hold, whose own `retry.fallbackChains` entry names no model,
			// has no requested model: the spawn is refused. With no entry of its own it starts as any session whose
			// model the catalog lacks does, with the not-found notice below. So does a spawn left with no model when
			// one of its patterns, or a candidate of a fallback chain, matched only a refused swap (`refusedSwap`):
			// the notice names that match, and the part of the chain that asked for it, and a `session_start`
			// handler can still give the session a model.
			const refusedChain =
				model || refusedSwap || disabledRoleRefused
					? undefined
					: deferredModelPatterns.map(absentModelChainKey).find(Boolean);
			if (refusedChain !== undefined) {
				throw new Error(
					`Subagent ${options.agentName ?? "(unnamed)"} requested ${deferredModelPatterns.join(", ")}, which matches no model in the catalog, and retry.fallbackChains["${refusedChain}"] names none.`,
				);
			}
			if (!model) {
				// A refused swap is named in the message, with the part of a chain that asked for it (`refusedSwapNote`).
				// A selector whose models are all on disabled providers names the provider, as main.ts does at launch.
				modelFallbackMessage =
					disabledRefusal ?? modelNotFoundMessage(deferredModelPatterns, allEnabledModels, refusedSwap);
				// A subagent whose own patterns match nothing runs on its parent's model
				// rather than starting with none; the message names the substitution. A refused
				// swap, or a model only the agent's definition names, does not: the session stays
				// on no model, for a `session_start` handler to give it one or for the spawn to be
				// refused with the message.
				const parentFallback =
					options.modelPatternParentFallback && !refusedSwap && !options.modelPatternFromAgentDefinition
						? parseModelPattern(options.modelPatternParentFallback, availableModels, matchPreferences)
						: undefined;
				if (parentFallback?.model) {
					model = parentFallback.model;
					if (parentFallback.explicitThinkingLevel) {
						if (chainFallback) deferredSelectionThinkingLevel = parentFallback.thinkingLevel;
						else restoredSessionThinkingLevel = parentFallback.thinkingLevel;
					}
					adoptThinkingForModel(parentFallback.model);
					prewarmUnlessPaused(parentFallback.model);
					// The disabled-provider refusal ends with its own period; the not-found notice does not.
					modelFallbackMessage += `${modelFallbackMessage.endsWith(".") ? "" : "."} Using parent model ${parentFallback.model.provider}/${parentFallback.model.id}`;
				}
			}
		}

		// Fall back to first available model with a valid API key, honoring the
		// path-scoped `enabledModels` allow-list when configured. Skip when the
		// user explicitly requested a model via --model that wasn't found.
		if (!model && deferredModelPatterns.length === 0) {
			await hydrateFullStartupModelCaches();
			// Retry the configured default role against the current catalog,
			// setting `model` (+ thinking level) when it resolves. Extension
			// factories register providers AFTER the early `defaultRoleSpec`
			// resolution, and configured discovery providers may still be
			// mid-discovery, so a role pointing at such a model (an openai-compat
			// plugin's `posthog/claude-opus-4-8`, a models.yml `openai-models-list`
			// endpoint) returned `undefined` there. Without this retry the
			// `pickDefaultAvailableModel` fallback below happily replaces the
			// user's configured default with a bundled provider's default whenever
			// a stray `OPENAI_API_KEY`/`ANTHROPIC_API_KEY` is in the environment.
			// (issues #3569, #6162)
			const tryResolveDefaultRole = async (): Promise<boolean> => {
				if (hasExplicitModel) return false;
				// Re-resolve the allowed set: extension factories and discovery
				// refreshes above may have registered models not visible earlier.
				const fallbackCandidates = await resolveAllowedModels(modelRegistry, settings, modelMatchPreferences);
				const reResolvedRoleSpec = resolveModelRoleValue(settings.getModelRole("default"), fallbackCandidates, {
					settings,
					matchPreferences: modelMatchPreferences,
				});
				if (!reResolvedRoleSpec.model) return false;
				defaultRoleSpec = reResolvedRoleSpec;
				const resolvedDefaultModel = reResolvedRoleSpec.model;
				model = resolvedDefaultModel;
				modelFallbackMessage = undefined;
				// Recompute the thinking level against the now-real model.
				// `pickInitialThinkingLevel` closes over `defaultRoleSpec`,
				// so the role's explicit selector (e.g. `:max`) now applies.
				adoptThinkingForModel(resolvedDefaultModel);
				prewarmUnlessPaused(resolvedDefaultModel);
				return true;
			};

			/** The notice of a default role on a disabled provider whose chain serves; it names its entry already. */
			let servedChainNotice: string | undefined;
			const tryResolveDefaultRoleFallback = (fallbackCandidates: Model[]): boolean => {
				const originalSelector = settings.getModelRole("default");
				if (hasExplicitModel || !originalSelector || !cfgRetryModelFallback.get(settings)) return false;
				const chains = expandDefaultRetryFallbackChains(cfgRetryFallbackChains.get(settings), [
					...Object.keys(settings.getModelRoles()),
					"default",
				]);
				// Candidates come only from configured chain entries. Without one,
				// bail before any catalog lookup so the first-paint path never
				// composes the full catalog.
				if (!Object.values(chains).some(chain => Array.isArray(chain) && chain.length > 0)) return false;
				const fallbackContext: RetryFallbackResolutionContext = {
					chains,
					getModelRole: role => settings.getModelRole(role),
					modelLookup: modelRegistry,
				};
				const parsedOriginal = parseModelString(originalSelector, {
					allowMaxSuffix: true,
					allowAutoAlias: true,
					isLiteralModelId: (provider, id) => modelRegistry.find(provider, id) !== undefined,
				});
				// A provider-qualified selector resolves within its provider's
				// catalog; only bare/alias selectors need the full catalog.
				const originalModel = parsedOriginal
					? (modelRegistry.find(parsedOriginal.provider, parsedOriginal.id) ??
						parseModelPattern(
							originalSelector,
							modelRegistry.getProviderModels(parsedOriginal.provider),
							modelMatchPreferences,
						).model)
					: parseModelPattern(originalSelector, modelRegistry.getAll(), modelMatchPreferences).model;
				const chainKey = resolveRetryFallbackChainKey(fallbackContext, originalSelector, originalModel, "default");
				if (!chainKey) return false;
				const retryFallback: InitialRetryFallbackState = {
					role: chainKey,
					originalSelector,
					// A bare id (`missing-model:low`) names no `provider/id`, and its suffix is still the role's level.
					originalThinkingLevel: parsedOriginal
						? parsedOriginal.thinkingLevel
						: extractExplicitThinkingSelector(originalSelector, settings, {
								isLiteralModelId: (_provider, id) => modelRegistry.getAll().some(model => model.id === id),
							}),
				};
				// `fallbackCandidates` is the default-availability pool, which ignores
				// cross-provider env aliases (`xai-oauth` borrowing `XAI_API_KEY`).
				// An explicit chain entry is bound only by the `enabledModels` scope,
				// so outside one it resolves from its provider's catalog and
				// `hasModelAuth` decides whether requests can authenticate.
				const enabledModelsScope = cfgEnabledModels.get(settings) ?? [];
				const disabledProviders = cfgDisabledProviders.get(settings);
				let served: (ParsedModelResult & { model: Model }) | undefined;
				let servedVia: FallbackChainSource | undefined;
				// Every entry within that scope, keyed or not, in chain order: the role model's candidates.
				const scopedChain: string[] = [];
				const key = configuredRetryFallbackChainKey(cfgRetryFallbackChains.get(settings), chainKey);
				for (const { selector: candidate, entry } of findRetryFallbackChainCandidates(
					fallbackContext,
					chainKey,
					originalSelector,
					originalModel,
					{ allowMissingPrimary: true },
				)) {
					let resolved = parseModelPattern(candidate.raw, fallbackCandidates, modelMatchPreferences);
					const pooled = resolved.model !== undefined;
					if (!pooled && !disabledProviders?.includes(candidate.provider)) {
						resolved = parseModelPattern(
							candidate.raw,
							modelRegistry.getProviderModels(candidate.provider),
							modelMatchPreferences,
						);
					}
					if (!resolved.model) continue;
					const inScope =
						pooled ||
						filterAvailableModelsByEnabledPatterns([resolved.model], enabledModelsScope, settings).length > 0;
					if (!inScope) continue;
					scopedChain.push(
						formatModelSelectorValue(formatModelStringWithRouting(resolved.model), resolved.thinkingLevel),
					);
					// Within a scope, only an entry of the pool serves at startup.
					if (!served && (pooled || enabledModelsScope.length === 0) && hasModelAuth(resolved.model)) {
						served = { ...resolved, model: resolved.model };
						servedVia = entry === undefined ? undefined : { kind: "entry", key, entry, expanded: candidate.raw };
					}
				}
				if (!served) return false;
				// A chain entry with a key can serve the role's model, so that model, keyed or not, is the requested
				// model wherever the catalog holds it in scope. The chain's entries within the scope are its candidates
				// (`TurnRecovery.routeCandidates`): the first run's route hook serves on one while the model has no key,
				// and on the model once it has one. They are the session's own, under the chain's key, and recorded
				// with the model (`MODEL_CANDIDATES_ENTRY_TYPE`): its runs stay in the scope startup applied, and a
				// resume restores the model without a key. Only a role model the catalog lacks requests nothing, and
				// then the entry is the session's model.
				const requested =
					originalModel &&
					!disabledProviders?.includes(originalModel.provider) &&
					filterAvailableModelsByEnabledPatterns([originalModel], enabledModelsScope, settings).length > 0
						? resolveModelRoleValue(originalSelector, [originalModel], {
								settings,
								matchPreferences: modelMatchPreferences,
							})
						: undefined;
				const selected = requested?.model ?? served.model;
				if (requested?.model) {
					defaultRoleSpec = requested;
					listCandidates = {
						role: chainKey,
						primary: formatModelSelectorValue(
							formatModelStringWithRouting(requested.model),
							requested.thinkingLevel,
						),
						chain: scopedChain,
						tail: [],
					};
				} else if (served.explicitThinkingLevel) {
					restoredSessionThinkingLevel = served.thinkingLevel;
				} else if (retryFallback.originalThinkingLevel !== undefined) {
					restoredSessionThinkingLevel = retryFallback.originalThinkingLevel;
				}
				model = selected;
				// Resolve the role rather than its unexpanded value: the value may be another role or a list.
				// Only a role whose matches are all disabled needs this notice; its existing walk selected `servedVia`.
				const disabledRole = resolveCliModel({
					cliModel: "@default",
					modelRegistry,
					settings,
					preferences: modelMatchPreferences,
				});
				modelFallbackMessage = servedChainNotice =
					!requested?.model && disabledRole.disabledProvider
						? chainServedNotice(originalSelector, { disabled: disabledRole.disabledProvider, via: servedVia })
						: undefined;
				adoptThinkingForModel(selected);
				prewarmUnlessPaused(selected);
				return true;
			};

			await tryResolveDefaultRole();

			if (!model) {
				let fallbackCandidates = await resolveAllowedModels(modelRegistry, settings, modelMatchPreferences);
				let pick = pickDefaultAvailableModel(fallbackCandidates.filter(hasModelAuth), provider =>
					modelRegistry.hasConcreteAuth(provider),
				);

				// Cold-cache discovery race (issues #6114, #6162): a discovery
				// provider (models.yml openai-models-list, LM Studio/Ollama/
				// llama.cpp, or an openai-compat proxy) ships no static models, so
				// the static+cached catalog resolved nothing above. Background
				// discovery in main.ts fires only AFTER createAgentSession returns,
				// so on a cache-cold boot the configured default stays unresolved.
				// Await one cache-aware discovery pass before choosing either its
				// configured retry fallback or an unrelated provider default.
				const defaultRoleConfigured = Boolean(settings.getModelRole("default"));
				if (
					!hasExplicitModel &&
					(defaultRoleConfigured || !pick) &&
					modelRegistry.getDiscoverableProviders().length > 0
				) {
					await logger.time("resolveModelDiscoveryFallback", () => modelRegistry.refresh("online-if-uncached"));
					if (!(await tryResolveDefaultRole()) && !model) {
						fallbackCandidates = await resolveAllowedModels(modelRegistry, settings, modelMatchPreferences);
						pick = pickDefaultAvailableModel(fallbackCandidates.filter(hasModelAuth), provider =>
							modelRegistry.hasConcreteAuth(provider),
						);
					}
				}

				if (!model && !tryResolveDefaultRoleFallback(fallbackCandidates) && pick) {
					model = pick;
					adoptThinkingForModel(pick);
					// A configured default that no longer resolves (a renamed or retired
					// id) must not be replaced silently; the suffix below names `pick`.
					// The checks above ran against usable models only, so tell a model
					// the catalog lacks apart from one without credentials or scope.
					const configuredDefault = settings.getModelRole("default");
					if (configuredDefault && !hasExplicitModel) {
						const inCatalog = resolveModelRoleValue(configuredDefault, modelRegistry.getAll(), {
							settings,
							matchPreferences: modelMatchPreferences,
						}).model;
						const defaultReason = inCatalog
							? `Default model ${configuredDefault} is unavailable (no credentials, or not in enabledModels)`
							: `Default model ${configuredDefault} not found`;
						// Keep an earlier diagnostic (a saved session model that could not be restored).
						modelFallbackMessage = modelFallbackMessage
							? `${modelFallbackMessage}. ${defaultReason}`
							: defaultReason;
					}
				}
			}
			if (model) {
				if (modelFallbackMessage && modelFallbackMessage !== servedChainNotice) {
					modelFallbackMessage += `. Using ${model.provider}/${model.id}`;
				}
			} else {
				const patterns = cfgEnabledModels.get(settings);
				modelFallbackMessage =
					patterns && patterns.length > 0
						? `No model available matching enabledModels (${patterns.join(", ")}) with usable credentials. Configure auth for an allowed provider or adjust enabledModels.`
						: "No default model selected. Use /login, set an API key environment variable, or select a local model with /model or --model.";
			}
		}

		if (deferredPrewalk) {
			const { target, patterns, roleLookup } = deferredPrewalk;
			const discoveryInFlight = runtimeDiscoveryPromise;
			const selection = await resolvePrewalkTarget(
				patterns,
				target,
				modelRegistry,
				modelMatchPreferences,
				settings,
				{ beforeRefresh: discoveryInFlight ? () => discoveryInFlight : undefined, roleLookup },
			);
			prewalk = selection.prewalk;
			deferredPrewalk = undefined;
			for (const warning of selection.warnings) {
				logger.warn("Prewalk startup warning", { warning });
				options.onPrewalkWarning?.(warning);
			}
		}

		// A plan-yolo target main.ts deferred, now that extensions have registered: it serves, or the session refuses.
		if (options.deferredPlanYolo) {
			const selection = resolvePlanYoloTarget({
				requested: options.deferredPlanYolo.target,
				settings,
				modelRegistry,
				preferences: modelMatchPreferences,
			});
			if ("planYolo" in selection) {
				planYolo = selection.planYolo;
				for (const warning of selection.warnings) {
					logger.warn("Plan-yolo startup warning", { warning });
					options.onPrewalkWarning?.(warning);
				}
			}
		}

		if (model) {
			const selectedModel = model;
			const refreshedModel = await logger.time("refreshInitialModelMetadata", () =>
				modelRegistry.refreshSelectedModelMetadata(selectedModel),
			);
			if (refreshedModel !== selectedModel) {
				model = refreshedModel;
				adoptThinkingForModel(refreshedModel);
			}
		}

		// A first-turn user tail has no assistant metadata to copy. Once startup
		// has selected its final model, use that model to terminate the
		// interrupted turn before the live agent consumes the restored context.
		if (model) {
			const selectedModelAbort = interruptedTurnAbortOf(sessionManager.readReducer(restorableTurnReducer), {
				api: model.api,
				provider: model.provider,
				model: model.id,
			});
			if (selectedModelAbort) {
				for (const result of sessionManager.readReducer(turnTailReducer, undefined).interruptedToolResults) {
					sessionManager.appendMessage(result);
				}
				sessionManager.appendMessage(selectedModelAbort);
				existingSession = logger.time("loadRecoveredUserTailContext", () => sessionManager.buildSessionContext());
			}
		}

		// Discovery started with the other cwd/agentDir-only scans, before model
		// resolution and tool construction, so command module I/O stays off the
		// session-creation critical path.
		const customCommandsResult = await customCommandsPromise;
		if (!options.disableExtensionDiscovery && !restrictToolNames) {
			for (const { path, error } of customCommandsResult.errors) {
				logger.error("Failed to load custom command", { path, error });
			}
		}

		// The runner is created unconditionally — even with zero extensions loaded — because the
		// `ExtensionToolWrapper` installed below is the only place the per-tool approval gate runs.
		// A conditional runner means the approval system silently disappears for users with no
		// extensions, contradicting non-yolo `tools.approvalMode` settings without feedback.
		// (The builtin autoresearch extension is unconditionally loaded above, so this scenario
		// is unreachable; unconditional runner construction keeps that invariant explicit and
		// prevents future optional extensions from silently re-opening the hole.)
		const extensionRunner: ExtensionRunner = new SessionExtensionRunner(
			extensionsResult.extensions,
			modelKeepingExtensions,
			extensionsResult.runtime,
			cwd,
			sessionManager,
			modelRegistry,
			() => (hasSession ? createSessionMemoryRuntimeContext(session, agentDir, cwd) : undefined),
			settings,
			localProtocolOptions,
			{
				getSnapshot: () => (hasSession ? session.getAsyncJobSnapshot() : null),
				cancel: id => hasSession && session.cancelAsyncJob(id),
				backgroundToolCall: (sessionId, toolCallId) =>
					hasSession ? toolCallBackgrounder?.backgroundToolCall(sessionId, toolCallId) : undefined,
			},
			Object.freeze({
				kind: isSubagentSession ? "sub" : "main",
				id: resolvedAgentId,
				name: resolvedAgentName,
				depth: taskDepth,
				...(options.parentAgentId ? { parentId: options.parentAgentId } : {}),
			}),
			createAnnotationsAPI,
		);
		// A dialog waits for the user, not the agent: the session lets the display sleep while one is open.
		const trackUserWait: UserWaitTracker = dialog => (hasSession ? session.waitForUser(dialog) : dialog());
		extensionRunner.setUserWaitTracker(trackUserWait);

		credentialDisabledTarget = extensionRunner;
		for (const event of startupCredentialDisabledEvents.splice(0)) {
			// Discard return: any handler error is routed through runner.onError listeners.
			void extensionRunner.emitCredentialDisabled(event);
		}

		// resources_discover: extensions may contribute skill directories, but the
		// event's public contract fires it AFTER `session_start` (so handlers that
		// build state there, or use runtime actions wired by `initialize()`, work
		// correctly). Session construction happens before any mode calls
		// `initialize()`/emits `session_start`, so that emission — and the resulting
		// skill-snapshot refresh — happens later, in `initializeExtensions`
		// (modes/runtime-init.ts), right after `session_start`.

		// Every tool's result crosses the meta wrapper with this session's tool context, which carries the hook.
		const spotlightShape: CalledToolShaper | undefined = spotlightExperiment
			? call => shapeCalledTool(toolSession, call)
			: undefined;
		function prepareSecretArguments(
			obfuscator: SecretObfuscator | undefined,
			args: Record<string, unknown>,
			toolName: string,
		): Record<string, unknown> {
			if (
				!obfuscator?.obfuscates() ||
				NON_DEOBFUSCATED_TOOLS.has(toolName) ||
				(toolName === "write" && typeof args.path === "string" && args.path.startsWith("out://"))
			)
				return args;
			const prepared = deobfuscateToolArguments(obfuscator, args);
			if (prepared !== args && toolName === "bash" && typeof args.name === "string") {
				throw new Error(
					"Secret placeholders cannot be substituted in a persistent shell service. Use a foreground or session job.",
				);
			}
			return prepared;
		}

		const toolSecretBoundary = (): ToolSecretBoundary | undefined => {
			const obfuscator = secrets.obfuscator;
			if (!obfuscator?.obfuscates()) return undefined;
			return {
				prepareArguments: (args, toolName) => prepareSecretArguments(obfuscator, args, toolName),
				sanitizeArguments: args => obfuscateToolArguments(obfuscator, args),
				transformResult: result => obfuscator.withOutputRedaction(() => obfuscateToolResult(obfuscator, result)),
				sanitizeText: text => obfuscator.withOutputRedaction(() => obfuscator.obfuscate(text)),
			};
		};
		const getSessionContext = () => ({
			sessionManager,
			modelRegistry,
			model: agent.state.model,
			isIdle: () => !session.isStreaming,
			hasQueuedMessages: () => session.queuedMessageCount > 0,
			abort: () => {
				session.abort({ reason: USER_INTERRUPT_LABEL });
			},
			settings,
			localProtocolOptions,
			autoApprove: options.autoApprove ?? false,
			toolSecrets: toolSecretBoundary(),
			spotlightShape,
			approvalBroker: extensionRunner.approvalBroker,
		});
		const toolContextStore = new ToolContextStore(getSessionContext, trackUserWait);
		toolSession.getToolContext = () => toolContextStore.getContext();
		const setSessionActiveToolNames = (names: Iterable<string>): void => {
			const snapshot = Array.from(names);
			setActiveToolNames(snapshot);
			toolContextStore.setToolNames(snapshot);
		};
		// Native built-in implementations backing same-tool `ctx.invokeTool`, so a tool that
		// re-registers a built-in (e.g. wrapping `write`) can delegate to the original — reaching the
		// unwrapped native execute, which inherits the caller's already-granted approval rather than
		// re-running the gate. Seeded from the toolCommands registry when present (it retains discoverable
		// built-ins like `browser` that toolCommands partitioning removes from the active tool array), else
		// from the built-in registry; captured before the ExtensionToolWrapper pass so the natives
		// stay unwrapped. The extension runner exposes it to re-registered tools via createContext.
		const nativeToolsByName = new Map<string, Tool>(toolSession.toolCommands?.tools ?? undefined);

		const registeredTools = admitsExtensionTools ? extensionRunner.getAllRegisteredTools() : [];
		const initialRegisteredTools = new WeakSet(registeredTools);
		// Manager-owned proxies register like SDK custom tools but are classified
		// as manager tools via their origins. An explicitly supplied custom tool
		// keeps its name: the proxy is dropped rather than registered as a loser
		// whose manager classification would let a refresh replace the winner.
		const explicitCustomTools =
			restrictToolNames && options.allowRestrictedCustomTools !== true
				? []
				: (options.customTools?.filter(tool => !isLegacyBuiltinToolDefinition(tool)) ?? []);
		const explicitCustomToolNames = new Set(explicitCustomTools.map(tool => tool.name));
		const sdkMcpTools = restrictToolNames
			? []
			: (options.mcpTools ?? []).filter(tool => !explicitCustomToolNames.has(tool.name));
		initialMcpManagerTools.push(...sdkMcpTools);
		const sdkCustomTools = [...sdkMcpTools, ...explicitCustomTools];
		const sdkCustomToolNames = new Set(sdkCustomTools.map(tool => tool.name));
		const allCustomTools = [
			...registeredTools,
			...sdkCustomTools.map(tool => {
				const definition = isCustomTool(tool) ? customToolToDefinition(tool) : tool;
				return { definition, extensionPath: "<sdk>", sourceInfo: extensionToolSourceInfo(definition, "<sdk>") };
			}),
		];
		// `wrapToolWithMetaNotice` runs the centralized large-output → artifact spill.
		// Built-in tools get it in `createTools`; extension, SDK-custom, image-gen,
		// TTS, and startup (non-deferred) MCP tools all funnel through here, so apply
		// it once at this adapter boundary (idempotent — a no-op if already wrapped).
		const wrappedExtensionTools: Tool[] = deduplicateMCPToolsByName(
			wrapRegisteredTools(allCustomTools, extensionRunner).map(wrapToolWithMetaNotice),
		);
		const initialMcpManagerToolNames = new Set<string>();
		for (const tool of wrappedExtensionTools) {
			const originKey = getMCPToolOriginKey(tool);
			const matchesManagerOrigin =
				originKey !== undefined &&
				initialMcpManagerTools.some(
					managerTool => managerTool.name === tool.name && getMCPToolOriginKey(managerTool) === originKey,
				);
			if (matchesManagerOrigin) initialMcpManagerToolNames.add(tool.name);
		}

		// All built-in tools are active (conditional tools like git/ask return null from factory if disabled)
		const builtInRegistryToolNames = toolSession.toolCommands?.builtInNames ?? new Set(toolRegistry.keys());
		// Capture the native built-in implementations before extension re-registration replaces registry
		// entries and before the ExtensionToolWrapper pass below, so `ctx.invokeTool` reaches the
		// unwrapped native execute (inheriting the caller's already-granted approval, not re-gating).
		for (const [name, tool] of toolRegistry) {
			nativeToolsByName.set(name, tool);
		}
		if (!restrictToolNames && !toolRegistry.has("goal") && cfgGoalEnabled.get(settings)) {
			const goalTool = await logger.time("createTools:goal:session", HIDDEN_TOOLS.goal, toolSession);
			if (goalTool) {
				const wrapped = wrapToolWithMetaNotice(goalTool);
				toolRegistry.set(goalTool.name, wrapped);
				builtInRegistryToolNames.add(goalTool.name);
				nativeToolsByName.set(goalTool.name, wrapped);
			}
		}
		for (const tool of wrappedExtensionTools) {
			toolRegistry.set(tool.name, tool);
			builtInRegistryToolNames.delete(tool.name);
		}
		// Expose the native built-ins to same-tool `ctx.invokeTool` on re-registered tools. Set after
		// the override loop so the map holds the natives, not the extension replacements. The context
		// factory is the loop's own tool context, so a delegated native call sees ordinary session state.
		extensionRunner.setNativeToolResolver(name => {
			const tool = nativeToolsByName.get(name);
			return tool ? { tool, makeContext: () => toolContextStore.getContext() } : undefined;
		});
		if (deferMCPDiscoveryForUI && mcpManager) {
			for (const name of collectPendingMCPToolNames(options.toolNames)) {
				if (!toolRegistry.has(name)) {
					toolRegistry.set(name, createPendingMCPTool(name));
					initialMcpManagerToolNames.add(name);
				}
			}
		}

		// Wrap every tool with `ExtensionToolWrapper` so the per-tool approval gate runs on every
		// call site, regardless of whether any user extensions are loaded. See the runner-construction
		// comment above for the safety invariant this enforces.
		for (const tool of toolRegistry.values()) {
			toolRegistry.set(tool.name, new ExtensionToolWrapper(tool, extensionRunner));
		}
		// Image and speech generation are optional custom tools gated by live settings.
		// They install here, not through the custom-tools extension, so the settings
		// reconcile can add and remove exactly the entries it owns and never a
		// same-named extension tool, which keeps precedence over them.
		const settingsGatedCustomEntries = new Map<string, Tool>();
		// The setting that gates each: the live reconcile reports it with the tool it adds or removes.
		const settingsGatedCustomGates = new Map<string, AnySetting>([
			[imageGenTool.name, cfgGenerateImageEnabled],
			[ttsTool.name, cfgSpeechgenEnabled],
		]);
		const reconcileSettingsGatedCustomTools = async (): Promise<{ added: Tool[]; removed: string[] }> => {
			const added: Tool[] = [];
			const removed: string[] = [];
			if (restrictToolNames) return { added, removed };
			const wanted: CustomTool[] = [];
			// Image generation also honors an explicit tool whitelist: custom tools are
			// force-activated, so `--no-tools` or a list without `generate_image` must
			// keep it out (issue #5305).
			const imageGenRequested = !options.toolNames || options.toolNames.includes("generate_image");
			if (cfgGenerateImageEnabled.get(settings) && imageGenRequested) {
				wanted.push(imageGenTool as unknown as CustomTool);
			}
			if (cfgSpeechgenEnabled.get(settings)) wanted.push(ttsTool as unknown as CustomTool);
			const wantedNames = new Set(wanted.map(tool => tool.name));
			for (const [name, entry] of settingsGatedCustomEntries) {
				if (wantedNames.has(name)) continue;
				settingsGatedCustomEntries.delete(name);
				// A later same-named registration superseded this entry; it stays.
				if (toolRegistry.get(name) !== entry) continue;
				toolRegistry.delete(name);
				removed.push(name);
			}
			for (const tool of wanted) {
				if (toolRegistry.has(tool.name)) continue;
				const definition = customToolToDefinition(tool);
				const [adapted] = wrapRegisteredTools(
					[{ definition, extensionPath: "<sdk>", sourceInfo: extensionToolSourceInfo(definition, "<sdk>") }],
					extensionRunner,
				);
				if (!adapted) continue;
				const entry = new ExtensionToolWrapper(wrapToolWithMetaNotice(adapted), extensionRunner) as Tool;
				toolRegistry.set(tool.name, entry);
				settingsGatedCustomEntries.set(tool.name, entry);
				added.push(entry);
			}
			return { added, removed };
		};
		await reconcileSettingsGatedCustomTools();
		// Hashline `edit` stays in the registry so Cursor can call it as MCP.
		// Native StrReplace arrives as `editToolCall` and materializes through
		// exec `readArgs`/`writeArgs`; `pi_edit` still needs a `replace`-mode
		// instance because `PiEditExecArgs` carries `old_string`/`new_string`,
		// which is exactly `replace`'s schema and nothing else's. The registry
		// instance follows the session's configured mode, so the bridge builds
		// its own and serves it through `getEditReplaceTool` — not `getTool`,
		// which doubles as the agent loop's fallback for unadvertised calls.
		//
		// The grant is captured here, independently of the session's provider:
		// a session that starts on another provider can switch to Cursor later,
		// and the roster is built once, at session creation.
		const editWasGranted = toolRegistry.has("edit");
		const grepWasGranted = toolRegistry.has("grep");

		// Goal mode can be enabled after the session was created (settings UI,
		// `/set goal.enabled true`). The eager registration above only runs at
		// creation, so a runtime enable would leave the registry without `goal`
		// and `#enterGoalMode`'s `setActiveToolsByName([...tools, "goal"])` would
		// silently drop the unknown name — goal mode starts, the model is told to
		// use the `goal` tool, and the call fails (issue #9444). Register it
		// lazily on demand.
		let goalRegistration: Promise<boolean> | undefined;
		const ensureGoalRegistered = (): Promise<boolean> => {
			if (toolRegistry.has("goal")) return Promise.resolve(true);
			if (restrictToolNames || !cfgGoalEnabled.get(settings)) return Promise.resolve(false);
			goalRegistration ??= (async () => {
				const goalTool = await logger.time("createTools:goal:session", HIDDEN_TOOLS.goal, toolSession);
				if (!goalTool || toolRegistry.has("goal")) return toolRegistry.has("goal");
				const nativeGoal = wrapToolWithMetaNotice(goalTool);
				toolRegistry.set(goalTool.name, new ExtensionToolWrapper(nativeGoal, extensionRunner) as Tool);
				builtInRegistryToolNames.add(goalTool.name);
				nativeToolsByName.set(goalTool.name, nativeGoal);
				return true;
			})().finally(() => {
				goalRegistration = undefined;
			});
			return goalRegistration;
		};

		// `tools.commands` flips allocate or release the tool command state createTools
		// builds over the canonical map; the session re-partitions on its next apply. Mounting
		// needs a native `bash` to run the commands, in the registry slot or behind a same-name
		// extension override.
		const commandHostAvailable = (): boolean =>
			toolCommandHostAvailable(builtInRegistryToolNames, name => extensionRunner.hasNativeTool(name));
		const syncToolCommandState = (): void => {
			const wanted =
				!restrictToolNames && cfgToolsCommands.get(settings) && toolRegistry.has("bash") && commandHostAvailable();
			if (wanted === (toolSession.toolCommands !== undefined)) return;
			if (wanted) {
				toolSession.toolCommands = createToolCommandState(toolSession, toolRegistry, builtInRegistryToolNames);
				return;
			}
			toolSession.toolCommands?.mountedNames.clear();
			toolSession.toolCommands = undefined;
		};
		// Settings-gated tools follow live settings: `AgentSession.reconcileBuiltinTools`
		// (run on every gating setting change) calls this under the registry lock.
		// Built-ins re-run the shared `createTools` plan, so explicit lists, restricted
		// sessions and task depth are honored exactly as at construction; a same-named
		// extension tool keeps its registry slot and only its native backing changes.
		const reconcileSettingsGatedTools = async (
			isBuiltIn: (name: string) => boolean,
		): Promise<SettingsGatedToolDelta> => {
			const plan = await resolveBuiltinToolPlan(toolSession, options.toolNames);
			const planned = new Set(plan.names);
			const explicitToolNames = options.toolNames ? new Set(normalizeToolNames(options.toolNames)) : undefined;
			const added: { name: string; builtIn: boolean; activate: boolean }[] = [];
			const removed: string[] = [];
			// Each setting the gate of a tool this reconcile moves reads, with its value: the settings that gate the tool,
			// whichever setting's listener started the reconcile (`SessionTools` holds and names only those).
			const gates = new Map<string, ReadonlyMap<AnySetting, unknown>>();
			const trackGate = async (name: string): Promise<void> => {
				const gate = await trackSettingsReads(settings, async () => plan.isAllowed(name));
				gates.set(name, gate.read);
			};
			for (const name of SETTINGS_GATED_BUILTIN_TOOL_NAMES) {
				const registered = toolRegistry.has(name);
				if (!plan.isAllowed(name)) {
					nativeToolsByName.delete(name);
					if (!registered || !isBuiltIn(name)) continue;
					toolRegistry.delete(name);
					builtInRegistryToolNames.delete(name);
					removed.push(name);
					await trackGate(name);
					continue;
				}
				if (!planned.has(name) || (registered && (isBuiltIn(name) || nativeToolsByName.has(name)))) continue;
				const tool = await logger.time(`createTools:${name}:settings`, BUILTIN_TOOLS[name], toolSession);
				if (!tool) continue;
				const native = wrapToolWithMetaNotice(tool);
				nativeToolsByName.set(name, native);
				if (registered) continue;
				toolRegistry.set(name, new ExtensionToolWrapper(native, extensionRunner) as Tool);
				builtInRegistryToolNames.add(name);
				// As at construction: explicit lists activate requested names, session-managed
				// force-includes and the checkpoint/rewind pair; other auto-includes stay inactive.
				const activate = explicitToolNames
					? explicitToolNames.has(name) ||
						SESSION_MANAGED_BUILTIN_TOOL_NAMES.includes(name) ||
						name === "checkpoint" ||
						name === "rewind"
					: native.hidden !== true;
				added.push({ name, builtIn: true, activate });
				await trackGate(name);
			}
			const custom = await reconcileSettingsGatedCustomTools();
			removed.push(...custom.removed);
			for (const entry of custom.added) {
				added.push({ name: entry.name, builtIn: false, activate: entry.hidden !== true });
			}
			for (const name of [...custom.removed, ...custom.added.map(entry => entry.name)]) {
				const gate = settingsGatedCustomGates.get(name);
				if (gate) gates.set(name, new Map([[gate, gate.get(settings)]]));
			}
			syncToolCommandState();
			return { added, removed, toolCommands: toolSession.toolCommands, gates };
		};

		// oxlint-disable-next-line prefer-const -- captured by tool command closures before assignment
		let cursorEventEmitter: ((event: AgentEvent) => void) | undefined;
		// Cursor and the agent loop may call a mounted tool command by its tool
		// name. Resolve that name from the canonical map and apply the same
		// execution-only ACP decorator the command handler uses; docs and
		// renderer lookup continue to use the undecorated canonical instance.
		//
		// `advertised` is the agent loop's per-request tool snapshot, the very set
		// exact-name dispatch just searched. It is NOT read from `agent.state`:
		// an MCP `tools/list_changed` reassigns the agent's tools mid-stream, so
		// live state can hold a roster the model never saw for this request, and
		// recovering a name against it would dispatch a tool that was never
		// advertised while exact dispatch still answered from the snapshot.
		// Callers with no request snapshot (the Cursor exec bridge) pass none and
		// get tool command resolution only.
		//
		// A tool a held settings change disabled is out of the registry while the
		// bound prompt keeps listing it until the rebuild, so its name resolves to
		// a stand-in that refuses with the hold's reason (`createHeldToolStandIn`)
		// on every route that comes here, not to nothing (tool not found).
		const heldToolStandIn = (name: string): AgentTool | undefined => {
			const refusal = toolSession.heldToolRefusal?.(name);
			return refusal === undefined ? undefined : createHeldToolStandIn(name, refusal);
		};
		const resolveToolCommandTool = (name: string, advertised: readonly AgentTool[] = []): AgentTool | undefined => {
			// First, as the session refuses a held name before any call runs.
			const held = heldToolStandIn(name);
			if (held) return held;
			const state = toolSession.toolCommands;
			// An exact mounted name is the name itself, not a guess.
			const exact = state ? resolveMountedToolCommandExecutable(state, name) : undefined;
			if (exact) return exact;
			// One lookup spanning BOTH presentation sets this request can reach, so
			// the uniqueness rule applies across their union: an alias answered by
			// a mounted command AND by a different advertised tool is ambiguous, not
			// a race the mounted set happens to win.
			//
			// Tool command state exists only when `tools.commands` is on and the
			// session is unrestricted (`createTools`), so the advertised arm is what
			// recovers an MCP alias when there is no state at all. That arm reads a
			// set already execution-wrapped by `#applyActiveToolsByName`, so a
			// deselected, `defaultInactive`, or hidden tool stays unreachable and
			// no permission wrapper is bypassed. Only `mcp__`
			// names yield candidates, so no first-party tool is reachable this way.
			return resolveMCPToolAlias(
				name,
				candidate =>
					heldToolStandIn(candidate) ??
					(state ? resolveMountedToolCommandExecutable(state, candidate) : undefined) ??
					advertised.find(tool => tool.name === candidate),
			);
		};
		// Mounted commands are absent from the advertised tool set, so a miss on a
		// command name has nothing to suggest unless the loop is told they exist.
		// Only the commands the catalog shows: a held one (out of the registry
		// until the rebuild) refuses every call, so naming it would send the model
		// to a refusal.
		const suggestToolCommandNames = (): Iterable<string> =>
			toolSession.toolCommands ? listToolCommands(toolSession.toolCommands).map(tool => tool.name) : [];
		// Cursor's resource frames ask what THIS client's servers advertise; only
		// live connections have any. Built once: the advisor bridges answer from
		// the same connections the primary does.
		const cursorMcpResources: CursorMcpResourceAdapter | undefined = mcpManager && {
			serverNames: () => mcpManager.getConnectedServers(),
			getServerResources: async name => {
				// The manager registers a server's tools before its background
				// resource load finishes, so a frame arriving in that window
				// would read an empty cache and report "advertises nothing".
				await mcpManager.ensureServerResources(name);
				return mcpManager.getServerResources(name);
			},
			readServerResource: (name, uri) => mcpManager.readServerResource(name, uri),
		};
		const cursorExecHandlers = async () => {
			const [{ CursorExecHandlers }, { createBridgeEditTool, createBridgeGrepFactory }] = await Promise.all([
				import("./cursor"),
				import("./cursor-bridge-tools"),
			]);
			// Built on first use rather than eagerly: a session that never reaches
			// Cursor never constructs it.
			let cursorBridgeEditTool: AgentTool | undefined;
			const getCursorBridgeEditTool = (): AgentTool | undefined => {
				// Only when the session actually granted `edit`. `createTools` omits
				// it entirely for a restricted tool set, and the bridge answers native
				// frames that arrive regardless of the advertised catalog — so
				// building one unconditionally would hand a read-only agent a
				// mutating tool it was denied (the issue #5680 escalation).
				if (!editWasGranted) return undefined;
				cursorBridgeEditTool ??= createBridgeEditTool(toolSession, extensionRunner);
				return cursorBridgeEditTool;
			};
			return new CursorExecHandlers({
				cwd,
				// The session's cwd moves (`/cd`, resume, branch restore) while this
				// bridge is built once at startup. Path-confining frames — the native
				// `delete` and a `download_path` resource read — resolve against
				// whichever of the two they are given, so without the live resolver the
				// primary would write into the workspace the session has left while
				// reporting success for the path the server asked about. The advisor
				// bridge already passes one.
				getCwd: () => sessionManager.getCwd(),
				tools: toolRegistry,
				getExecutableTool: resolveToolCommandTool,
				// `pi_edit` needs the `replace`-mode instance specifically, and the
				// registry may still hold the session's own `edit` (any mode) when
				// this session did not start on Cursor.
				getEditReplaceTool: getCursorBridgeEditTool,
				getToolContext: () => toolContextStore.getContext(),
				getJudge: (purpose, s) => extensionRunner.getJudge(purpose, s),
				mcpResources: cursorMcpResources,
				emitEvent: event => cursorEventEmitter?.(event),
				getTodoPhases: () => session.getTodoPhases(),
				commitTodoPhases: phases => session.commitTodoPhases(phases),
				// `pi_grep` carries its own context width and match cap, which the
				// shared grep instance fixed at construction cannot express. Gated on
				// the grant: the factory builds a fresh tool and `executeTool` prefers
				// it over the registry, so installing it unconditionally would let a
				// session without `grep` search anyway.
				createGrepTool: grepWasGranted ? createBridgeGrepFactory(toolSession, extensionRunner) : undefined,
				// Native delete and resource-download frames mutate files without a
				// registry tool. Resolve both the transactional active predicate and
				// live access mode: Agent.state.tools commits only after prompt rebuilding,
				// while this predicate revokes before the await and rolls back on failure.
				allowDirectFileMutation: () =>
					(editWasGranted && toolSession.isToolActive?.("edit") === true) ||
					(toolSession.isToolActive?.("write") === true && toolRegistry.has("write")),
			});
		};

		// Resolve the inline-descriptors setting of `source` against `forModel`, the model a build renders for.
		// `auto` enforces the per-model policy (inline for Gemini, off otherwise), so
		// a mid-session model switch re-decides it. Prompt and agent (description
		// pruning) must agree: every prompt rebuild re-syncs the agent's pruning.
		const resolveInlineToolDescriptors = (source: Settings, forModel: Model | undefined): boolean =>
			shouldInlineToolDescriptors(cfgInlineToolDescriptors.get(source), forModel?.id);
		// The settings the requests read: the live ones, or while a held settings change keeps the bound prompt, the
		// ones it was sent with.
		const requestSettings = (): Settings => (hasSession ? session.requestSettings : settings);
		// The process agent dir uses the process-wide store; a session rooted in
		// another agent dir keeps its own, closed when the session is disposed.
		// Either opens only when a hint is first looked up, so a session that
		// renders no MCP namespace never creates the database.
		let ownedSkillDescriptionStore: SkillDescriptionStore | undefined;
		// Set by the disposer: a rebuild still running must not open a store nothing would close.
		let skillDescriptionStoreReleased = false;
		const hintStore =
			path.resolve(agentDir) === path.resolve(getAgentDir())
				? undefined
				: (): SkillDescriptionStore | undefined => {
						if (skillDescriptionStoreReleased) return undefined;
						ownedSkillDescriptionStore = openSessionSkillDescriptionStore(agentDir);
						return ownedSkillDescriptionStore ?? sharedSkillDescriptionStore();
					};
		const hintCompressorOptions = {
			getCostGate: currentCostGate,
			getSessionProvider: () => (agent?.state.model ?? model)?.provider,
			usageLedger: sessionManager,
			getTelemetry: () =>
				agent
					? resolveTelemetry(agent.telemetry, agent.sessionId)
					: resolveTelemetry(options.telemetry, providerSessionId),
		};
		// One omp process asks the model for a hint; the others wait on the daemon and read its answer.
		const hintLock = (job: string) => daemonMutex("routing-hints").lock(job);
		mcpNamespaces = new MCPEvalNamespaceCatalog({
			store: hintStore,
			deferCompression: true,
			resources: () => toolSession.mcpManager,
			compress: createSkillDescriptionCompressor(modelRegistry, settings, {
				...hintCompressorOptions,
				purpose: "mcp-namespace-hint",
				oneshotKind: "mcp_namespace_hint",
			}),
			lock: hintLock,
		});
		// Instructions from MCP servers the host connects outside `mcpManager`
		// (ACP client-declared servers); installed via
		// `AgentSession.setMcpServerInstructionsSource`.
		let hostMcpServerInstructions: (() => Map<string, string> | undefined) | undefined;
		/** Live server instructions from the session's own manager and any host source, sorted by server name. */
		const readMcpServerInstructions = (): Map<string, string> | undefined => {
			const own = mcpManager?.getServerInstructions();
			const hosted = hostMcpServerInstructions?.();
			if (!hosted || hosted.size === 0) return own;
			if (!own || own.size === 0) return hosted;
			return new Map([...own, ...hosted].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)));
		};
		const renderSystemPrompt: SystemPromptRebuilder = async (
			toolNames,
			tools,
			toolCommands,
			listedSkills,
			promptModel,
		): Promise<SystemPromptBuild & { pruneToolDescriptions: boolean; intentTracing: boolean }> => {
			// The model this build renders for, read before the first await (`SessionTools` passes the one it records
			// the prompt as rendered for): the Model line, the template, the delegation wording, the tool dialect and the
			// inline-descriptor decision are all that model's, whichever model serves once the awaits below end.
			const renderModel = promptModel ?? agent?.state.model ?? model;
			const promptCwd = sessionManager.getCwd();
			// The settings this build renders from: the session's, or inside a settings frame (`ToolSession.settings`:
			// a build `SessionTools` makes with a change's settings set back) the frame's. A setting whose change
			// reaches the prompt through state the session keeps in step with it (the rules a build registers, the
			// context files it keeps, the memory backend, the workspace roots, the obfuscator, the skill list), or
			// through whether it is configured (`out.enabled`, `dev.autoqa`), is read from `settings` itself below:
			// no frame sets that state back, so a build inside one still reports the read (`settingsRead`).
			const renderSettings = toolSession.settings;
			let activeRepoContext = initialActiveRepoContext;
			// Re-discover rules and context files from disk on every session-scoped
			// rebuild. The rule buckets are otherwise frozen at
			// session creation, so a `RULES.md` (or any rule) created or edited while omp
			// runs never reaches the prompt on /clear or /new until restart (issue #10940).
			// resetCapabilities() clears the fs cache at those boundaries, so this observes
			// the current file. TTSR registrations are replaced from the new snapshot while
			// injection state is retained only for rule names that remain registered.
			// Sessions handed an explicit rule set (subagents inherit the parent's) keep it
			// but still re-bucket, so live `ttsr.*` filter changes apply to them too.
			if (hasSession) {
				const disabledExtensions = [...cfgDisabledExtensions.get(settings)];
				// These reads share only the cwd and discovery scope. Start them together:
				// a slow repository lookup must not delay context files or rules, including
				// the first refresh after session_start hooks have edited those files.
				const [repoContext, refreshedContextFiles, ruleItems] = await Promise.all([
					logger.time("resolveActiveRepoContext", resolveRepoContext, promptCwd),
					pinnedContextFiles === undefined
						? logger.time("discoverContextFiles", discoverContextFiles, promptCwd, agentDir, disabledExtensions)
						: undefined,
					options.rules ??
						logger
							.time("rediscoverRules", () =>
								// Rebuilds run outside the creation-time invocation scope; pass the
								// session's effective roots so overlay/runtime `extensions:` survive.
								loadCapability<Rule>(ruleCapability.id, {
									cwd: promptCwd,
									agentDir,
									disabledExtensions,
									extensionRoots: buildSessionExtensionRoots(),
								}),
							)
							.then(result => result.items),
				]);
				activeRepoContext = repoContext;
				if (refreshedContextFiles !== undefined) {
					contextFiles = contextFileFilter(refreshedContextFiles);
					toolSession.contextFiles = contextFiles;
					session.setAdvisorContextPrompt(formatAdvisorContextPrompt(contextFiles));
				}
				const ttsrSettings = cfgTtsr.get(settings);
				const buckets = bucketRules(ruleItems, ttsrManager, {
					builtinRules: ttsrSettings.builtinRules,
					disabledRules: ttsrSettings.disabledRules,
					agentName: resolvedAgentName,
					replaceTtsrRules: true,
				});
				rulebookRules = buckets.rulebookRules;
				alwaysApplyRules = buckets.alwaysApplyRules;
				const nextActiveRules = [...rulebookRules, ...alwaysApplyRules, ...ttsrManager.getRules()];
				// Refresh the session-local snapshots too: `rule://` resolution reads
				// `toolSession.activeRules` and spawned subagents inherit `toolSession.rules`,
				// so leaving the construction-time arrays would advertise a new `rule://<name>`
				// the read tool rejects and hand children the stale set.
				toolSession.rules = ruleItems;
				toolSession.activeRules = nextActiveRules;
				processSnapshots?.setRules(nextActiveRules);
			}
			const memoryBackend = restrictToolNames ? undefined : await resolveMemoryBackend(settings);
			// The tools this build mounts as commands; with `toolNames`, every tool its requests let the model call.
			const mountedPromptToolNames = toolCommands ? toolCommandEntries(toolCommands).map(entry => entry.name) : [];
			// The memory and auto-learn instructions tell the model to use only those tools, named as the prompt names them.
			const offeredToolRefs = promptToolRefs(tools, toolNames, mountedPromptToolNames);
			// One read of the backend's memory per build. The session's instructions and its advisors' block are both
			// renders of it, so both carry the same memory (local's file snapshot, Mnemopi's and Hindsight's recall,
			// Hindsight's mental models, Sharpshooter's decisions), whatever changes after the read.
			const memoryRead = await memoryBackend?.buildDeveloperInstructions(
				agentDir,
				sessionManager.getCwd(),
				settings,
				session,
				{ taskDepth, sessionManager },
			);
			const backendInstructions = renderMemoryInstructions(memoryRead, { toolRefs: offeredToolRefs });
			// Advisors get the backend's memory block wrapped as shared background knowledge. An advisor calls its own
			// tools, not this session's, so its block names no tool: each memory tool an advisor has describes itself.
			// The session hands the block to them when this render commits.
			const advisorMemory = {
				prompt: formatAdvisorMemoryPrompt(renderMemoryInstructions(memoryRead, { toolRefs: {} })),
			};
			const inlineToolDescriptors = resolveInlineToolDescriptors(renderSettings, renderModel);
			// Report the request switches with the build, rather than mutating the agent while rendering a candidate.
			// SessionTools applies them only when that prompt commits; a held rebuild keeps the bound prompt's switches.
			const intentTracing = intentTracingActive(renderSettings);
			// The recall the conversation carries itself (`AgentSession.memoryRecall`): the session's, or, for the
			// startup build made before the session exists, the one the loaded branch leaves it carrying, which the
			// session adopts under Hindsight or Mnemopi (`SessionMemory`): a recall of the scope the live backend's
			// recall reads, never another backend's, bank's or server's. One it carries as the system prompt's own last
			// block goes out after the prompt as that block, as the conversation's first request sent it, so every build
			// lays the prompt out as that request did.
			let memoryRecall: ConversationRecall | undefined;
			if (hasSession) {
				memoryRecall = session.memoryRecall;
			} else if (!restrictToolNames && recallsIntoConversation(cfgMemoryBackend.get(settings))) {
				memoryRecall = sessionManager.readReducer(recallReducer, {
					scope: memoryRecallScope(settings, sessionManager.getCwd(), agentDir),
				}).conversation;
			}
			const recallBlock = memoryRecall && !memoryRecall.hidden ? memoryRecall.text : undefined;
			// A caller's prompt that ends with that block already (a `/tan` clone sends its parent's prompt as sent, a
			// revived task its stored one) carries it as the conversation sent it.
			const withRecallBlock = (blocks: string[]): string[] =>
				recallBlock === undefined ? blocks : appendRecallBlock(blocks, recallBlock);
			// A prompt that is not this build's own render (a fixed one, or a caller's that drops the default prompt's
			// first block, such as a revived task's stored prompt rendered before a tool command or skill change) but
			// carries the tool-command section lists the commands the caller hands over as mounted (`mountedToolNames`:
			// a `/tan` clone's parent's, a revived task's own); one without that section lists none.
			const handedToolCommandCatalogNames = (blocks: readonly string[]): readonly string[] | undefined =>
				blocks.some(block => block.includes(TOOL_COMMANDS_PROMPT_HEADING)) ? options.mountedToolNames : undefined;
			// A fixed string or array in systemPrompt replaces all generated blocks.
			// Preserve the bookkeeping above, but skip discovering or rendering a
			// template whose output would be discarded.
			if (options.systemPrompt !== undefined && typeof options.systemPrompt !== "function") {
				const blocks = typeof options.systemPrompt === "string" ? [options.systemPrompt] : options.systemPrompt;
				return {
					systemPrompt: withRecallBlock(blocks),
					sources: options.systemPromptSources,
					toolCommandCatalogNames: handedToolCommandCatalogNames(blocks),
					pruneToolDescriptions: options.systemPromptRequestSwitches?.pruneToolDescriptions ?? false,
					intentTracing: options.systemPromptRequestSwitches?.intentTracing ?? intentTracing,
					advisorMemory,
				};
			}
			// Advisors keep the recall; the prompt leaves out the one the conversation carries itself, on every branch:
			// a request whose context lacks a hidden one sends it again, and a block one follows the prompt.
			let memoryInstructions = backendInstructions;
			if (memoryBackend && memoryRecall !== undefined) {
				const instructions = renderMemoryInstructions(memoryRead, {
					toolRefs: offeredToolRefs,
					recallDelivered: true,
				});
				memoryInstructions = withoutDeliveredRecall(instructions, memoryRecall.text);
			}

			// Build combined append prompt: memory instructions + auto-learn guidance
			// + mounted MCP route guidance + optional MCP server instructions. For UI
			// sessions MCP discovery is deferred, so the initial registry and
			// `getServerInstructions()` are empty until the background connect
			// completes; the rebuild that `refreshMCPTools` triggers post-discovery
			// then picks up the mounted routes and any connected-server instructions.
			const serverInstructions = readMcpServerInstructions();
			// Drive guidance off the auto-learn BUILTINS currently registered (provenance,
			// not just an active name): a custom/extension tool that merely shares the
			// name is not built-in, and the settings reconcile adds/removes the built-ins
			// as `autolearn.enabled` flips — so a subagent that filtered them out or a
			// same-named custom tool while auto-learn is off get no guidance. A built-in
			// the session registers but its requests do not offer gets none either.
			const offersBuiltIn = (name: string): boolean =>
				name in offeredToolRefs && (hasSession ? session.hasBuiltInTool(name) : builtInRegistryToolNames.has(name));
			// Each by the name the request offers it by.
			const autoLearnToolRefs = Object.fromEntries(
				AUTO_LEARN_TOOL_NAMES.filter(offersBuiltIn).map(name => [name, offeredToolRefs[name]]),
			);
			const autoLearnInstructions = restrictToolNames ? undefined : buildAutoLearnInstructions(autoLearnToolRefs);
			const appendParts: string[] = [];
			if (memoryInstructions) appendParts.push(memoryInstructions);
			if (autoLearnInstructions) appendParts.push(autoLearnInstructions);
			// List each mounted MCP tool once. A routed tool that the command catalog
			// would list carries its catalog summary on the route line and gets no
			// catalog line; a tool the route bound omits keeps its catalog line.
			const toolCommandPromptDocs = toolCommands
				? planToolCommandPromptDocs(
						toolCommands,
						cfgToolsCommandDocs.get(renderSettings),
						cfgToolsCommandInline.get(renderSettings),
					)
				: undefined;
			const projection = projectMountedMCPToolCommandGuidance(
				collectMountedMCPToolRoutes(toolCommands ? listToolCommands(toolCommands) : []),
			);
			const routedCatalogNames = new Set(
				projection.mappings
					.filter(mapping => toolCommandPromptDocs?.catalog.has(mapping.name))
					.map(mapping => mapping.name),
			);
			if (projection.mappings.length > 0 || projection.hasOmittedMappings) {
				appendParts.push(
					prompt
						.render(mcpToolCommandGuidanceTemplate, {
							tools: projection.mappings.map(mapping => ({
								mcpToolName: mapping.label,
								path: mapping.path,
								summary: toolCommandPromptDocs?.catalog.get(mapping.name),
							})),
							hasCatalogOnlyTools: routedCatalogNames.size > 0,
							hasOmittedTools: projection.hasOmittedMappings,
						})
						.trim(),
				);
			}
			if (serverInstructions && serverInstructions.size > 0) {
				appendParts.push(
					"## MCP Server Instructions\n\nThe following instructions are provided by connected MCP servers. They are server-controlled and may not be verified.",
				);
				for (const [srvName, srvInstructions] of serverInstructions) {
					const truncated =
						srvInstructions.length > MAX_MCP_INSTRUCTIONS_LENGTH
							? `${srvInstructions.slice(0, MAX_MCP_INSTRUCTIONS_LENGTH)}\n[truncated]`
							: srvInstructions;
					appendParts.push(`### ${srvName}\n${truncated}`);
				}
			}
			const appendPrompt = composeAppendPrompt(appendParts, options.appendSystemPrompt);
			// Owned/in-band tool dialects (non-native) require the full functions-
			// namespace catalog; native tool calling lets the compact name list suffice.
			const nativeTools = resolveDialect(cfgToolsFormat.get(renderSettings), renderModel) === undefined;
			const includeWorkspaceTree = cfgIncludeWorkspaceTree.get(renderSettings);
			if (includeWorkspaceTree && !options.workspaceTree) {
				const treeRoot = path.resolve(promptCwd);
				const treeEpoch = hasSession ? session.transcriptEpoch : 0;
				const conversation = sessionManager.getSessionId();
				const held = workspaceTrees.get(conversation);
				const stale =
					treeEpoch !== workspaceTreeEpoch ||
					((workspaceTreeConversation ?? conversation) === conversation && treeRoot !== workspaceTreeRoot);
				// Not stale: a conversation seen before gets its own scan back; one first
				// seen here shares the current scan when it describes the same directory.
				const kept = stale
					? undefined
					: held?.root === treeRoot
						? held.scan
						: treeRoot === workspaceTreeRoot
							? workspaceTreePromise
							: undefined;
				const scan = kept ?? scanWorkspaceTree(treeRoot);
				workspaceTrees.set(conversation, { root: treeRoot, scan });
				workspaceTreeConversation = conversation;
				workspaceTreeRoot = treeRoot;
				workspaceTreeEpoch = treeEpoch;
				if (scan !== workspaceTreePromise) {
					workspaceTreePromise = scan;
					scan.then(
						tree => {
							if (workspaceTreePromise === scan) lateWorkspaceTree = tree;
						},
						() => {},
					);
				}
			}
			// Mounted reader commands stay out of the direct inventory, but their skill
			// capability still drives catalog/URI guidance: project them into the
			// compact metadata map (inventory rendering stays driven by `toolNames`).
			const promptTools = projectSystemPromptToolMetadata(
				tools,
				nativeTools && !inlineToolDescriptors
					? { mode: "compact", toolNames: [...toolNames, ...mountedPromptToolNames] }
					: { mode: "full" },
			);
			// The workspace roots the prompt lists follow `workspace.additionalDirectories` (the session keeps the
			// setting's roots among its own): the build reads the setting from the session's own settings, so a change
			// of it is one the prompt moves with, and one no build can set back.
			cfgWorkspaceAdditionalDirectories.get(settings);
			const toolCommandDocs = toolCommandPromptDocs
				? renderToolCommandPromptDocs(toolCommandPromptDocs, routedCatalogNames)
				: "";
			const defaultPrompt = await buildSystemPromptInternal({
				cwd: promptCwd,
				additionalWorkspaceRoots: sessionManager.getAdditionalDirectories(),
				noContextFiles: options.noContextFiles,
				excludeAgentsMd,
				mountedCommands: toolCommands ? toolCommandEntries(toolCommands) : [],
				toolCommandDocs,
				resolvedCustomPrompt: options.customSystemPrompt,
				systemPromptTemplate: options.systemPromptTemplate,
				modelSystemPromptTemplates: systemPromptTemplatePatterns.get(renderSettings),
				skills: cfgSkillful.get(settings) ? (listedSkills ?? session?.promptSkills ?? skills) : [],
				hiddenSkills: session?.hiddenSkillNames,
				contextFiles,
				tools: promptTools,
				toolNames,
				rules: rulebookRules,
				alwaysApplyRules,
				resolvedAppendSystemPrompt: appendPrompt,
				skillsSettings: cfgSkills.get(renderSettings),
				inlineToolDescriptors,
				nativeTools,
				intentField: intentTracingActive(renderSettings) ? INTENT_FIELD : undefined,
				// Spotlight ranks output against the call's intent: experiment sessions ask what each call's output is for.
				intentGuidance: spotlightExperiment ? SPOTLIGHT_INTENT_GUIDANCE : undefined,
				// task.eager steers the top-level agent only; subagents keep the model's own delegation policy.
				eagerTasks: agentKind === "main" && cfgTaskEager.get(renderSettings) !== "default",
				eagerTasksAlways: agentKind === "main" && cfgTaskEager.get(renderSettings) === "always",
				taskBatch: cfgTaskBatch.get(renderSettings),
				scoutAvailable: isScoutSpawnable(cfgTaskDisabledAgents.get(renderSettings), options.spawns ?? "*"),
				delegationBias: sessionDelegationBias(toolSession, renderModel),
				taskIrcEnabled:
					!restrictToolNames && isIrcEnabled(renderSettings, options.taskDepth ?? 0, isSubagentSession),
				autoQaEnabled: !restrictToolNames && isAutoQaEnabled(settings),
				ovnfs: ovnfsCommand(renderSettings),
				// The obfuscator follows `secrets.enabled`: the build reads the setting from the session's own
				// settings, so a change of it is one the prompt moves with, and one no build can set back.
				secretsEnabled: isSecretsPasteEnabled(cfgSecretsEnabled.get(settings)),
				// Shaping needs `read` to bring cut lines back; without it nothing is shaped (`shapingExperiment`).
				resultShaping: spotlightExperiment && toolNames.includes("read") ? SHAPE_RULE : undefined,
				workspaceTree: workspaceTreePromise ?? emptyWorkspaceTree,
				includeWorkspaceTree,
				memoryBackend: memoryBackend?.id,
				securityEnabled: cfgSecurityEnabled.get(renderSettings),
				settingsApproval: toolSession.settingsApproval === true,
				outReplies: outRepliesActive(settings, tuiTranscript),
				crossInstanceAgents: cfgTaskCrossInstance.get(settings),
				evalPreludes: toolSession.getAdvertisedEvalPreludes?.(),
				// The prompt names the model serving its requests (the route), not the requested model a child inherits:
				// the model this build renders for.
				model:
					session?.promptModelStringFor(renderModel) ?? (renderModel && formatModelStringWithRouting(renderModel)),
				includeModelInPrompt: cfgIncludeModelInPrompt.get(renderSettings),
				personality:
					agentKind === "sub" || options.printMode === true ? "none" : cfgPersonality.get(renderSettings),
				interactiveChrome: options.printMode !== true,
				subagent: agentKind === "sub",
				agentMessaging: isIrcEnabled(renderSettings, options.taskDepth ?? 0, isSubagentSession),
				renderMermaid: tuiTranscript && cfgTuiRenderMermaid.get(renderSettings),
				renderSvg: tuiTranscript && cfgTuiRenderSvg.get(renderSettings),
				renderEmbeds: tuiTranscript && cfgTuiRenderEmbeds.get(renderSettings),
				autoGraph: tuiTranscript && cfgTuiAutoGraph.get(renderSettings) !== "off",
				reactions: agentKind === "main" && options.hasUI === true && cfgTuiReactions.get(renderSettings),
				encourageEdits: cfgEncourageEdits.get(renderSettings),
				activeRepoContext,
			});

			if (typeof options.systemPrompt !== "function") {
				return {
					...defaultPrompt,
					systemPrompt: withRecallBlock(defaultPrompt.systemPrompt),
					pruneToolDescriptions: defaultPrompt.inlinedToolInventory !== undefined,
					intentTracing,
					advisorMemory,
				};
			}
			const catalogBlock =
				defaultPrompt.toolCommandCatalogNames === undefined ? undefined : defaultPrompt.systemPrompt[0];
			const customPrompt = options.systemPrompt(defaultPrompt.systemPrompt);
			const captured = typeof customPrompt === "object" && !Array.isArray(customPrompt) ? customPrompt : undefined;
			const blocks =
				typeof customPrompt === "string"
					? [customPrompt]
					: Array.isArray(customPrompt)
						? customPrompt
						: customPrompt.systemPrompt;
			const inventory = defaultPrompt.inlinedToolInventory;
			const carriesInventory = inventory !== undefined && blocks.some(block => block.includes(inventory));
			// Compare the whole section: unrelated skills may change block 0, but extra commands must break the match.
			// Without that heading, compare the exact rendered block; a docs substring can hide extra commands.
			const catalogSection =
				catalogBlock === undefined ? undefined : TOOL_COMMANDS_PROMPT_SECTION.exec(catalogBlock)?.[1];
			const keepsCatalog =
				catalogBlock !== undefined &&
				(catalogSection === undefined
					? blocks.includes(catalogBlock)
					: blocks.some(block => TOOL_COMMANDS_PROMPT_SECTION.exec(block)?.[1] === catalogSection));
			return {
				systemPrompt: withRecallBlock(blocks),
				// The viewer attributes only default blocks the callback left unchanged.
				sources: captured ? captured.sources : defaultPrompt.sources,
				toolCommandCatalogNames: keepsCatalog
					? defaultPrompt.toolCommandCatalogNames
					: handedToolCommandCatalogNames(blocks),
				inlinedToolInventory: carriesInventory ? inventory : undefined,
				pruneToolDescriptions: captured?.pruneToolDescriptions ?? carriesInventory,
				intentTracing: captured?.intentTracing ?? intentTracing,
				advisorMemory,
			};
		};
		// Each build reports every setting it read, with the value it read: a bound prompt holds a change of any of
		// them, whether or not a listener rebuilds the prompt for it (`SessionTools.holdToolDeclarationChange`).
		const rebuildSystemPrompt: SystemPromptRebuilder = async (
			toolNames,
			tools,
			toolCommands,
			listedSkills,
			promptModel,
		) => {
			const { value, read } = await trackSettingsReads(settings, () =>
				renderSystemPrompt(toolNames, tools, toolCommands, listedSkills, promptModel),
			);
			return { ...value, settingsRead: read };
		};

		const toolNamesFromRegistry = Array.from(toolRegistry.keys());
		const explicitlyRequestedToolNames = options.toolNames ? normalizeToolNames(options.toolNames) : undefined;
		// When `requireYieldTool` is set, the subagent's prompts and idle-reminders demand a
		// `yield` call to terminate. The tool registry already includes `yield` (see
		// `createTools`), but an explicit `toolNames` list (agent frontmatter `tools` omits
		// it) would otherwise drop it from the active set — leaving the model unable to
		// satisfy the contract.
		if (
			options.requireYieldTool === true &&
			explicitlyRequestedToolNames &&
			!explicitlyRequestedToolNames.includes("yield")
		) {
			explicitlyRequestedToolNames.push("yield");
		}
		// Session-managed builtins may be force-included by createTools. Keep the
		// active set consistent with that registry decision, using built-in
		// provenance so same-named extension tools are never force-activated.
		if (!restrictToolNames && explicitlyRequestedToolNames) {
			for (const name of SESSION_MANAGED_BUILTIN_TOOL_NAMES) {
				if (builtInToolNames.includes(name) && !explicitlyRequestedToolNames.includes(name)) {
					explicitlyRequestedToolNames.push(name);
				}
			}
		}
		// Checkpoint and rewind are a pair: `createTools` auto-includes the sister
		// tool in the registry, but an explicit `toolNames` list would otherwise
		// drop it from the ACTIVE set — leaving the agent able to checkpoint but
		// unable to rewind (or vice versa). Mirror the pairing here. Unlike the
		// manage_skill/learn mirror above, this is a safety pairing — it applies
		// to restricted sessions too.
		if (explicitlyRequestedToolNames) {
			if (builtInToolNames.includes("checkpoint") && !explicitlyRequestedToolNames.includes("rewind")) {
				explicitlyRequestedToolNames.push("rewind");
			} else if (builtInToolNames.includes("rewind") && !explicitlyRequestedToolNames.includes("checkpoint")) {
				explicitlyRequestedToolNames.push("checkpoint");
			}
		}
		const requestedToolNames = explicitlyRequestedToolNames ?? toolNamesFromRegistry;
		const normalizedRequested = requestedToolNames.filter(name => toolRegistry.has(name));
		const defaultInactiveToolNames = new Set(
			toolNamesFromRegistry.filter(name => {
				const tool = toolRegistry.get(name);
				return tool?.defaultInactive === true || tool?.hidden === true;
			}),
		);
		const requestedActiveToolNames = normalizedRequested.filter(name => name !== "goal");
		const explicitlyRequestedToolNameSet = explicitlyRequestedToolNames
			? new Set(explicitlyRequestedToolNames)
			: undefined;
		const inheritedMountedNames = options.mountedToolNames && new Set(options.mountedToolNames);
		const presentationPinnedToolNames =
			explicitlyRequestedToolNames && inheritedMountedNames
				? new Set(explicitlyRequestedToolNames.filter(name => !inheritedMountedNames.has(name)))
				: explicitlyRequestedToolNameSet;
		// Special tools are never requested: their presentation follows the command
		// transport and whether each has something to act on (see below).
		const initialRequestedActiveToolNames = (
			options.toolNames
				? requestedActiveToolNames
				: requestedActiveToolNames.filter(name => !defaultInactiveToolNames.has(name))
		).filter(name => !SPECIAL_TOOL_NAMES.has(name));
		let initialToolNames = [...initialRequestedActiveToolNames];

		// Custom tools and extension-registered tools are always included
		// unless the effective registry winner is hidden / defaultInactive. Restricted callers own the list.
		const alwaysInclude: string[] = restrictToolNames
			? []
			: [
					...sdkCustomTools.map(t => t.name),
					...registeredTools.map(t => t.definition.name),
					...settingsGatedCustomEntries.keys(),
				].filter(name => !defaultInactiveToolNames.has(name));
		for (const name of alwaysInclude) {
			if (toolRegistry.has(name) && !initialToolNames.includes(name)) {
				initialToolNames.push(name);
			}
		}
		initialToolNames = presentationOrder(initialToolNames, builtInRegistryToolNames);

		// Every other startup takes its journal claim and its agent id here, before its system prompt is built.
		if (!registersEarly) {
			const registerFreed = claimJournalAndRegister();
			if (registerFreed && (await freeAgentIdForSpawn(agentRegistry, resolvedAgentId))) registerFreed();
			confirmRegistration();
		}

		// `mcp.evalNamespaces`: with `eval` top-level, MCP tools present only as eval
		// namespace methods (same rule as `SessionTools` applies on every later change).
		if (bindsMcpToEval() && initialToolNames.includes("eval")) {
			initialEvalBoundToolNames = initialToolNames.filter(name => isEvalNamespaceTool(toolRegistry.get(name)));
			const evalBound = new Set(initialEvalBoundToolNames);
			initialToolNames = initialToolNames.filter(name => !evalBound.has(name));
		}
		// Partition the initial enabled set for the command transport. Tool instances
		// remain in the canonical map; only presentation names move between layers.
		// Tools run as commands inside the `bash` tool, so mounting engages only
		// when `bash` starts enabled and a tool that can run them is still there.
		const commandTransportActive =
			toolSession.toolCommands !== undefined && commandHostAvailable() && initialToolNames.includes("bash");
		if (toolSession.toolCommands) {
			const topLevelToolNames: string[] = [];
			const mountedNames: string[] = [];
			for (const name of initialToolNames) {
				const tool = toolRegistry.get(name);
				const explicitlyRequested = presentationPinnedToolNames?.has(name) === true;
				if (tool && commandTransportActive && !explicitlyRequested && isMountableAsToolCommand(tool))
					mountedNames.push(name);
				else topLevelToolNames.push(name);
			}
			toolSession.toolCommands.mountedNames.clear();
			for (const name of mountedNames) toolSession.toolCommands.mountedNames.add(name);
			initialToolNames = topLevelToolNames;
		}
		// Without the command transport, the special tools present top-level.
		if (!commandTransportActive) {
			const topLevelTools = initialToolNames.flatMap(name => {
				const tool = toolRegistry.get(name);
				return tool ? [tool] : [];
			});
			const planModeEnabled = toolSession.getPlanModeState?.()?.enabled === true;
			for (const name of SPECIAL_TOOL_NAMES) {
				if (toolRegistry.has(name) && specialToolApplies(name, { tools: topLevelTools, planModeEnabled })) {
					initialToolNames.push(name);
				}
			}
		}

		setSessionActiveToolNames(initialToolNames);
		const {
			systemPrompt,
			sources: systemPromptSources,
			settingsRead: baseSettingsRead,
			pruneToolDescriptions,
			intentTracing,
			advisorMemory: initialAdvisorMemory,
		} = await logger.time(
			"buildSystemPrompt",
			rebuildSystemPrompt,
			initialToolNames,
			toolRegistry,
			toolSession.toolCommands,
		);

		const promptTemplates = await promptTemplatesPromise;
		toolSession.promptTemplates = promptTemplates;

		const slashCommands = await slashCommandsPromise;

		// Keep image blocks off the wire when they'd be rejected: either the user
		// disabled images (`images.blockImages`) or the active model's wire sends
		// none. The latter covers switching from a vision model to a text-only
		// one mid-session — historical image blocks would otherwise be replayed to
		// a provider that 400s on them (#5400) — and routes that strip images,
		// whose blocks would otherwise be normalized and published for nothing.
		// Read both dynamically so a `/model` switch or setting change takes
		// effect on the next turn.
		const imagePlaceholder = (activeModel: Model | undefined): string | undefined => {
			if (cfgImagesBlockImages.get(settings)) return "Image reading is disabled.";
			// Leave images in place when `images.describeForTextModels` will replace them in
			// `transformProviderContext`. Stripping first leaves only the omitted placeholder,
			// so this turn (and later ones) never see the vision description.
			if (
				activeModel &&
				!sendsImageInputOnWire(activeModel) &&
				!shouldDescribeImagesForTextModel(activeModel, settings)
			) {
				return "[image omitted: the active model does not support image input]";
			}
			return undefined;
		};
		const convertToLlmWithBlockImages = (messages: AgentMessage[], reader: Model | undefined): Message[] => {
			const converted = convertToLlm(messages, reader, secrets.obfuscator);
			const placeholder = imagePlaceholder(reader ?? agent?.state.model ?? model);
			return placeholder === undefined ? converted : replaceLlmImagesWithText(converted, placeholder);
		};

		// Final convertToLlm: live provider replay drops API-level refusal errors,
		// then applies secret obfuscation to the remaining outbound context.
		const convertToLlmFinal = (messages: AgentMessage[], reader: Model | undefined): Message[] => {
			const converted = filterProviderReplayMessages(convertToLlmWithBlockImages(messages, reader));
			const obfuscator = secrets.obfuscator;
			if (!obfuscator?.hasSecrets()) return converted;
			return obfuscateMessages(obfuscator, converted);
		};

		const transformContext = async (messages: AgentMessage[], signal?: AbortSignal) => {
			// Descriptions recorded by older versions were made for the model active back then; the provider
			// transform describes each image for the model actually receiving it.
			const current = messages.some(isLegacyImageDescription)
				? messages.filter(message => !isLegacyImageDescription(message))
				: messages;
			// Instruction-section notices of a restored prompt the session released go no further: the system prompt
			// Released notices and carried failures are reconciled before hooks can clone away their symbols.
			const sent = session?.withoutReleasedSectionNotices(current) ?? current;
			const withContext = await extensionRunner.emitContext(restoreLeftOutTurns(sent), signal);
			return wrapSteeringForModel(withContext);
		};
		// Per-request provider-context transforms. Obfuscate FIRST so secrets are
		// redacted from text before snapcompact rasterizes it into PNG frames. Clamp
		// to the provider budget before normalizing decoder-incompatible images so
		// dropped historical images never pay a transcode cost.
		// URL-mirrored images: providers that fetch image URLs get a broker URL
		// instead of inline base64. Decoration runs LAST among image transforms so
		// the served bytes are exactly the bytes that would have shipped inline.
		// Live-bound: `images.urls.*` changes rebuild the service between requests.
		const blobBroker = new LiveImageUrlService(
			settings,
			() => sessionManager.getCwd(),
			model => resolveProviderFileCredential(modelRegistry, model, providerSessionId),
		);
		disposeCallbacks.add(() => blobBroker.dispose());
		// Always installed; the getter-backed options are snapshotted per request,
		// so `snapcompact.*` changes apply on the next call (a no-op while both are off).
		const snapcompactInline = new SnapcompactInlineTransformer(
			{
				get renderSystemPrompt() {
					return cfgSnapcompactSystemPrompt.get(settings);
				},
				get renderToolResults() {
					return cfgSnapcompactToolResults.get(settings);
				},
				get shape() {
					return cfgSnapcompactShape.get(settings);
				},
			},
			// Journal the tokens each imaged tool result keeps off the wire
			// (frames never reach session.jsonl, so this is their only trace).
			createSnapcompactSavingsRecorder(() => sessionManager.getSessionFile() ?? null),
			// With a serving blob broker, frames become lazy URLs: rasterized
			// only when a provider fetches them, never held as pixels here.
			blobBroker,
		);
		// Shared by every conversation, so an image is described once for the session.
		const imageDescriptions = new ImageDescriptions(() => ({
			modelRegistry,
			settings,
			localProtocolOptions,
			telemetryConfig: agent?.telemetry,
			sessionId: sessionManager.getSessionId(),
			costGate: currentCostGate(),
			usageLedger: sessionManager,
		}));
		// One transform per conversation: the date/cwd reminder remembers what each
		// conversation was sent, and the image clamp what each request dropped, so
		// the main loop and every advisor get their own. Only the main loop
		// journals its reminders in the session and only its injector hears of the
		// session's compactions: an advisor's history is not the session's. A side
		// request (`buildSideRequestContext`) is no part of the history either: it
		// reads the conversation's image drops and changes none.
		const createTransformProviderContext = (
			injector = new DateCwdReminderInjector(),
			imageClamp = new ProviderImageClamp(),
		) => {
			const sideImageClamp = imageClamp.sideRequestClamp();
			return async (
				context: Context,
				transformModel: Model,
				signal?: AbortSignal,
				request?: ProviderContextRequest,
			): Promise<Context> => {
				const clamp = request?.sideRequest ? sideImageClamp : imageClamp;
				// First, so the obfuscator also redacts secrets a description read off an image.
				const messages = await sessionManager.resolveRequestImages(
					filterAppendOnlyMessages(context.messages, transformModel),
				);
				let transformed = await imageDescriptions.transform(
					messages === context.messages ? context : { ...context, messages },
					transformModel,
					signal,
				);
				transformed = obfuscateProviderContext(secrets.obfuscator, transformed);
				// The archive was sized for the model active at the last context build; a model switch may have lowered the budget.
				transformed = capArchiveFrameBytes(transformed, transformModel);
				transformed = await snapcompactInline.transform(transformed, transformModel);
				transformed = clamp.clampImageCount(transformed, transformModel);
				transformed = await normalizeProviderContextImagesForModel(
					transformed,
					transformModel,
					!cfgImagesNoAutoResize.get(settings),
				);
				// After the model-specific normalizers: they carry better wording for the
				// cases they own (STB WebP), so this stays the backstop for everything
				// else, and it runs before the blob broker uploads any of these bytes.
				transformed = await dropUnreadableContextImages(transformed, transformModel);
				transformed = await blobBroker.decorateContext(transformed, transformModel);
				// Byte budget after decoration: URL/file-referenced images carry no inline bytes.
				transformed = clamp.clampImageBytes(transformed, transformModel);
				// Keep per-request volatility out of the system prompt: the date/cwd
				// reminder rides on the first user turn so open-weight providers keep
				// their tool-schema prefix cache (#7404).
				return injector.transform(
					transformed,
					formatLocalCalendarDate(),
					normalizePromptPath(sessionManager.getCwd()),
				);
			};
		};
		const dateCwdReminder = new DateCwdReminderInjector(createSessionDateCwdReminderJournal(sessionManager));
		// Each forced drop is kept in the session, so a resumed process drops the same images.
		const mainImageClamp = new ProviderImageClamp(undefined, sessionImageDropRecord(sessionManager));
		const transformProviderContext = createTransformProviderContext(dateCwdReminder, mainImageClamp);
		const onPayload = async (payload: unknown, model?: Model, signal?: AbortSignal) => {
			return await extensionRunner.emitBeforeProviderRequest(payload, model, signal);
		};
		const onResponse: SimpleStreamOptions["onResponse"] = async (response, model, signal) => {
			await extensionRunner.emitAfterProviderResponse(response, model, signal);
		};

		const setToolUIContext = (uiContext: ExtensionUIContext, hasUI: boolean) => {
			toolContextStore.setUIContext(uiContext, hasUI);
		};

		const initialTools = initialToolNames
			.map(name => toolRegistry.get(name))
			.filter((tool): tool is AgentTool => tool !== undefined);

		// `model` is final here: deferred patterns, auth fallback, and extension
		// role reclaim have all run, so a resolver can scope tiers to its family.
		const resolvedServiceTierByFamily = options.resolveServiceTierByFamily?.(model);
		const configuredServiceTierByFamily =
			resolvedServiceTierByFamily ??
			(hasServiceTierEntry ? (existingSession.serviceTier ?? {}) : cfgTiers.get(settings));
		const persistInitialServiceTier =
			options.openAIServiceTier !== undefined ||
			resolvedServiceTierByFamily !== undefined ||
			options.modelSpeed !== undefined;
		const initialServiceTierByFamily = { ...configuredServiceTierByFamily };
		if (options.openAIServiceTier === null) {
			delete initialServiceTierByFamily.openai;
		} else if (options.openAIServiceTier !== undefined) {
			initialServiceTierByFamily.openai = options.openAIServiceTier;
		}
		if (options.modelSpeed && model) {
			const family = serviceTierFamily(model);
			const setting = MODEL_SPEED_TIERS[options.modelSpeed];
			if (family && realizesServiceTierSetting(setting, model)) {
				const tier = serviceTierSettingToTier(setting);
				if (tier) initialServiceTierByFamily[family] = tier;
				else delete initialServiceTierByFamily[family];
			} else {
				logger.warn("Startup model cannot run the requested speed; keeping its configured tier", {
					model: formatModelString(model),
					speed: options.modelSpeed,
				});
			}
		}

		// One-shot launch-latency marker: fired the first time the loop dispatches
		// a chat request to the provider transport. See onFirstChatDispatch.
		let notifyFirstChatDispatch = options.onFirstChatDispatch;
		// Shared, settings-aware stream wrapper used by the main agent, advisor,
		// and side-channel requests (`/btw`, `/omfg`, IRC auto-replies, handoff).
		// Keeps OpenRouter sticky-routing variants, in-flight caps,
		// , and the loop guard consistent across every provider call
		// the session drives. Wrapped in a per-provider concurrency limiter so
		// each LLM HTTP request — not the whole subagent lifecycle — holds the
		// slot, preventing the nested-spawn deadlock from issue #3749.
		// Every attempt this session sends (primary, side-channel, advisor, cache warming,
		// image-source retries) passes the session tree's cost gate once it holds its
		// concurrency slot, and adds its cost to the gate before releasing the slot.
		const settingsBoundStreamFn = wrapStreamFnWithBlobUrlFallback(
			wrapStreamFnWithProviderConcurrency(
				settings,
				guardStreamFn(
					createSettingsAwareStreamFn(settings, undefined, {
						canAutoAccept: streamModel =>
							anthropicSlowModeHasNoSiblingHeadroom(modelRegistry.authStorage, streamModel, session?.sessionId),
						notify: (level, message) => session?.emitNotice(level, message, "anthropic-slow-mode"),
						onLane: lane => session?.noteAnthropicSlowModeLane(lane),
						disableServerSideFallback: options.disableServerSideFallback,
					}),
					currentCostGate,
				),
			),
			() => blobBroker.current,
		);
		// Outbound credential-pattern redaction follows THIS session's `secrets.enabled` per
		// request, not the process-wide switch (the newest effect holder's): concurrent ACP/SDK
		// sessions in one process each keep their own policy.
		const secretWireNumbers = new SecretWireNumbers();
		const settingsAwareStreamFn: StreamFn = (streamModel, context, streamOptions) => {
			if (cfgOffline.get(settings) && streamModel.provider !== session?.model?.provider) {
				return Promise.reject(new Error("Offline mode restricts model calls to the active session provider."));
			}
			const obfuscator = secrets.obfuscator?.obfuscates() ? secrets.obfuscator : undefined;
			const secretWire =
				obfuscator && !streamModel.requiresGlyphTokenization
					? new SecretWireRequest(obfuscator, secretWireNumbers, context)
					: undefined;
			// Custom APIs take Context directly. Provider hooks and pi-native routing
			// win before that registry lookup; those paths require payload proof.
			const directContext =
				secretWire !== undefined &&
				streamModel.transport !== "pi-native" &&
				!getProviderHooks(streamModel.provider)?.stream &&
				getCustomApi(streamModel.api) !== undefined;
			const outbound = directContext ? (secretWire?.projectContext(context) ?? context) : context;
			const stream = withCredentialRedaction(isSecretsScannerEnabled(cfgSecretsEnabled.get(settings)), () =>
				settingsBoundStreamFn(streamModel, outbound, {
					...streamOptions,
					thinkingCapabilityDbPath: modelRegistry.modelsDbPath,
					onPayload:
						secretWire && !directContext
							? async (payload, model, signal) => {
									const project = secretWire.projectPayload(payload);
									const replacement = await streamOptions?.onPayload?.(payload, model, signal);
									const final = replacement === undefined ? payload : replacement;
									const projected = project(final);
									return projected === final ? replacement : projected;
								}
							: streamOptions?.onPayload,
					// An attempt a replay-safe retry discarded was sent and may be billed: journal it as its
					// own call so its tokens, cost and credits count, apart from the reply that replaced it.
					onDiscardedAttempt:
						streamOptions?.onDiscardedAttempt ??
						((message, reason) =>
							journalCompletion(sessionManager, { purpose: `stream-retry:${reason}`, usageOnly: true })?.(
								message,
							)),
				}),
			);
			if (!obfuscator) return stream;
			const scrub = (inner: AssistantMessageEventStream) =>
				obfuscator.withOutputRedaction(() => obfuscateProviderStream(obfuscator, inner, secretWire?.canonicalize));
			return stream instanceof Promise
				? stream.then(scrub, error => {
						throw obfuscator.withOutputRedaction(() => obfuscateProviderError(obfuscator, error));
					})
				: scrub(stream);
		};
		// Primary-agent (and its auto-learn capture twin) provider options read per
		// request, so `/settings` changes to budgets, Kimi format, or the Codex
		// websocket policy reach the next call without a session recreate.
		const primaryStreamFn: StreamFn = (streamModel, context, streamOptions) =>
			settingsAwareStreamFn(streamModel, context, {
				...streamOptions,
				thinkingBudgets: streamOptions?.thinkingBudgets ?? cfgThinkingBudgets.get(settings),
				kimiApiFormat: resolveKimiApiFormat(settings, streamOptions?.kimiApiFormat),
			});
		// Prompt-cache warmer for the main agent loop only: refreshes the last
		// request through the same primary wrapper just before the entry would
		// expire, so long tool calls and idle gaps do not force a full-prefix
		// cache re-write, and bridges a wait that outgrows renting with
		// compaction. One-shot sessions opt out via `cacheWarming: "off"`.
		const cacheWarmingCap = options.cacheWarming ?? "idle";
		const cacheWarmer: CacheWarmer | undefined =
			cacheWarmingCap === "off"
				? undefined
				: new CacheWarmer({
						stream: (model, context, streamOptions) => primaryStreamFn(model, context, streamOptions),
						getPromptTokens: () => session.lastPromptTokens(),
						getMode: () => capCacheWarmingMode(cfgProvidersCacheWarming.get(settings), cacheWarmingCap),
						decide: event => extensionRunner.emitCacheWarmingDecision(event),
						bridge: {
							strategy: () => cfgProvidersCacheWarmingStrategy.get(settings),
							thresholdTokens: model =>
								resolveBridgeCompactionThreshold(
									model.contextWindow ?? 0,
									cfgProvidersCacheWarmingCompactPercent.get(settings),
									cfgProvidersCacheWarmingCompactTokens.get(settings),
								),
							estimate: promptTokens => session.bridgeCompactionEstimate(promptTokens),
							compact: () => session.startBridgeCompaction(),
						},
					});
		const transformToolCallArguments = (args: Record<string, unknown>, toolName: string): Record<string, unknown> => {
			const obfuscator = secrets.obfuscator;
			const safe = obfuscator?.obfuscates() ? obfuscateToolArguments(obfuscator, args) : args;
			// A call to a tool a held settings change keeps declared as sent runs under the settings it was
			// declared under. Secret expansion remains at the execution boundary, never in this observed rewrite.
			const maxTimeout = cfgToolsMaxTimeout.get((hasSession && session.toolCallSettingsFor(toolName)) || settings);
			return maxTimeout > 0 && typeof safe.timeout === "number"
				? { ...safe, timeout: Math.min(safe.timeout, maxTimeout) }
				: safe;
		};
		const prepareToolExecutionArguments = (args: Record<string, unknown>, toolName: string, tool?: AgentTool) =>
			tool instanceof ExtensionToolWrapper ? args : prepareSecretArguments(secrets.obfuscator, args, toolName);
		const transformToolResult = (result: AgentToolResult<unknown>) => {
			const obfuscator = secrets.obfuscator;
			return obfuscator?.obfuscates() ? obfuscateToolResult(obfuscator, result) : result;
		};
		const sanitizeToolText = (text: string) => secrets.obfuscator?.obfuscate(text) ?? text;
		// Live-bound speculation config: the Agent captures this object once at
		// construction but reads `enabled` per turn through a getter, so
		// mid-session settings UI toggles take effect without a session recreate.
		const speculativeToolExecution = createSpeculativeToolExecutionConfig(settings, toolSession, extensionRunner);
		/** Main request identity, captured independently of setting changes while its response streams. */
		let mainRequest: { provider: string; cacheModelKey: string; dispatched: boolean } | undefined;
		let requestCaptureTurn: ProviderRequestCaptureTurn | undefined;
		let convertedImagePlaceholder: string | null = null;
		let mainRequestImagePlaceholder: string | null = null;

		agent = new Agent({
			initialState: {
				systemPrompt,
				model,
				thinkingLevel: toReasoningEffort(effectiveThinkingLevel),
				disableReasoning: shouldDisableReasoning(effectiveThinkingLevel),
				tools: initialTools,
			},
			cwd,
			// Live cwd: `/move` updates SessionManager (and process cwd) without
			// reconstructing the Agent, so a static cwd would strand GitLab Duo Agent
			// namespace/project discovery on the original repo's git remote. Re-read it
			// per turn from the SessionManager.
			cwdResolver: () => sessionManager.getCwd(),
			// The Kimi Code format the requests go out in, read per call as `primaryStreamFn` adds it: the strict
			// hash, the fallback lookup and the declared tools read the model the request goes out as in it.
			kimiApiFormatResolver: () => resolveKimiApiFormat(settings),
			convertToLlm: (messages, reader) => {
				convertedImagePlaceholder = imagePlaceholder(reader ?? agent?.state.model ?? model) ?? null;
				return convertToLlmFinal(messages, reader);
			},
			imagePlaceholder,
			onPayload,
			onResponse,
			sessionId: providerSessionId,
			promptCacheKey: providerPromptCacheKey,
			deadline: options.deadline,
			transformContext,
			transformProviderContext,
			steeringMode: cfgSteeringMode.get(settings),
			followUpMode: cfgFollowUpMode.get(settings),
			interruptMode: cfgInterruptMode.get(settings),
			...cfgSampling.get(settings),
			getToolContext: tc => toolContextStore.getContext(tc),
			getApiKey: effectiveGetApiKey,
			streamFn: (streamModel, context, streamOptions) => {
				mainRequest = undefined;
				requestCaptureTurn = undefined;
				options.assertDispatchModel?.(streamModel);
				// The loop checks the cap before each request, but a side request can finish
				// in between: refuse here, as this run's refusal, before announcing a dispatch.
				const refusal = currentCostGate()?.check();
				if (refusal) {
					session.reportCostCapRefusal(refusal);
					return Promise.reject(new CostCapError(refusal));
				}
				if (notifyFirstChatDispatch) {
					const cb = notifyFirstChatDispatch;
					notifyFirstChatDispatch = undefined;
					try {
						cb();
					} catch (error) {
						logger.warn("onFirstChatDispatch hook threw", {
							error: error instanceof Error ? error.message : String(error),
						});
					}
				}
				const externalThinking =
					cfgExternalThinking.get(settings) &&
					agent.state.tools.some(tool => tool.name === "think") &&
					supportsExternalThinking(streamModel);
				const fallbackCreditRedemption = session?.consumeActiveFallbackCreditRedemption(streamModel);
				if (streamOptions?.promptCacheKey === undefined) session?.promoteTaskSiblingCandidate(streamModel);
				const merged: SimpleStreamOptions = {
					...streamOptions,
					promptCacheKey: streamOptions?.promptCacheKey ?? session?.getPromptCacheKeyForModel(streamModel),
					forceReasoningOff: externalThinking || streamOptions?.forceReasoningOff,
					omitDemotedReasoning: session?.omitsDemotedReasoning(streamModel) || streamOptions?.omitDemotedReasoning,
					// The warmer's tool-choice rule reads the model the request goes out as in this format.
					kimiApiFormat: resolveKimiApiFormat(settings, streamOptions?.kimiApiFormat),
					// With another route for this model, or a limit on the sum of the turn's
					// rate-limit waits, a rate limit reaches turn recovery after one request
					// instead of the provider resending it.
					...(cfgRetryRateLimitMaxTotalDelayMs.get(settings) > 0 || session?.hasRateLimitFallback(streamModel)
						? { retryRateLimits: false }
						: {}),
				};
				const request = {
					provider: streamModel.provider,
					cacheModelKey: promptCacheModelKey(streamModel, merged.kimiApiFormat),
					dispatched: false,
				};
				mainRequest = request;
				mainRequestImagePlaceholder = convertedImagePlaceholder;
				const loopHold = merged.beforeDispatch;
				const captureSettings = requestSettings();
				const optIn = cfgCaptureProviderRequests.provenance(captureSettings);
				const destinationSource = cfgProviderCaptureDestination.provenance(captureSettings);
				const destination =
					destinationSource === "global" || destinationSource === "overlay"
						? cfgProviderCaptureDestination.get(captureSettings)
						: undefined;
				const capture =
					(optIn === "global" || optIn === "overlay") && cfgCaptureProviderRequests.get(captureSettings)
						? new ProviderRequestCaptureTurn(sessionManager, destination ?? "")
						: undefined;
				requestCaptureTurn = capture;
				const markDispatched = (sentAt?: number) => {
					capture?.beginAttempt();
					loopHold?.onDispatch?.(sentAt);
					request.dispatched = true;
					session.markPromptCacheDispatched(context, sentAt);
					session.markPrimaryCallDispatched();
				};
				const beforeDispatch: DispatchHold = loopHold
					? Object.assign(() => loopHold(), { isClosed: loopHold.isClosed, onDispatch: markDispatched })
					: Object.assign(() => {}, { onDispatch: markDispatched });
				const openAIResponsesPrefix = session.openAIResponsesPrefix(streamModel, context);
				const wireOptions: SimpleStreamOptions = {
					...merged,
					beforeDispatch,
					openAIResponsesPrefix,
					...(fallbackCreditRedemption !== undefined ? { fallbackCreditRedemption } : {}),
				};
				if (capture) beforeDispatch.onWireRequest = capture.observe;
				const stream = primaryStreamFn(streamModel, context, wireOptions);
				// A request that waited for a provider slot is checked again when it goes out.
				if (stream instanceof Promise) {
					stream.catch(error => {
						if (error instanceof CostCapError) session.reportCostCapRefusal(error.refusal);
					});
				}
				// Every request through this streamFn is this session's own main
				// loop (side-channel, advisor, and maintenance requests use
				// dedicated wrappers), so it owns the warmer. The replay omits the
				// one-shot fallback-credit redemption.
				session.startCacheWarming(
					streamModel,
					context,
					openAIResponsesPrefix ? { ...merged, openAIResponsesPrefix } : merged,
				);
				return stream;
			},
			cursorExecHandlers,
			getCursorTools: () => (toolSession.toolCommands ? listToolCommands(toolSession.toolCommands) : []),
			transformToolCallArguments,
			prepareToolExecutionArguments,
			transformToolResult,
			sanitizeToolText,
			// A stray sloppy payload in plain text becomes a real edit tool call so
			// the normal pipeline (validation, approval, rendering) executes it.
			transformAssistantMessage: async (message, signal) => {
				if (cfgEditRecoverInlineEdits.get(settings)) {
					// The live tool is an ExtensionToolWrapper whose proxy forwards the
					// EditTool `mode` getter; a bridge/custom edit tool without a sloppy
					// mode (e.g. Cursor's replace-pinned pi_edit) never recovers.
					const editTool = agent.state.tools.find(tool => tool.name === "edit") as { mode?: EditMode } | undefined;
					if (editTool?.mode === "sloppy") {
						const recovered = recoverInlineSloppyEdit(message);
						if (recovered > 0) {
							logger.info("recovered inline sloppy edit payload into edit tool call", { regions: recovered });
						}
					}
				}
				const content = await session?.extensionRunner?.emitAssistantMessage(message, signal);
				if (content) {
					// Same-model Responses replay sends the captured payload items
					// verbatim; sync the rewrite into them or it never reaches the wire.
					const texts = content
						.filter((block): block is TextContent => block.type === "text")
						.map(block => block.text);
					const synced = syncOpenAIResponsesHistoryTexts(message.providerPayload, texts);
					message.content = content;
					if (synced) message.providerPayload = synced;
				}
				const obfuscator = secrets.obfuscator;
				if (obfuscator?.obfuscates()) {
					const safe = maskAssistantMessage(obfuscator, message);
					if (safe !== message) Object.assign(message, safe);
				}
			},
			// Recovery only fires on turns without tool calls and appends a new one,
			// so streamed calls (and their speculation sessions) are never rewritten.
			transformAssistantMessagePreservesToolCalls: true,
			resolveFallbackTool: (name, advertised) => {
				const refusal = session?.withdrawnResponsesToolRefusal(name);
				return refusal === undefined
					? resolveToolCommandTool(name, advertised)
					: createHeldToolStandIn(name, refusal);
			},
			suggestFallbackToolNames: suggestToolCommandNames,
			intentTracing,
			intentDescription: spotlightExperiment ? SPOTLIGHT_INTENT_DESCRIPTION : undefined,
			pruneToolDescriptions,
			pruneToolDescriptionsFor: target => resolveInlineToolDescriptors(requestSettings(), target),
			// Per request against the model actually requested, so `tools.format`
			// changes and model switches reach the next provider call; a change a
			// held settings rebuild keeps from the bound prompt waits for the rebuild.
			dialectResolver: dialectModel => resolveDialect(cfgToolsFormat.get(requestSettings()), dialectModel),
			abortOnFabricatedToolResult: cfgToolsAbortOnFabricatedResult.get(settings),
			speculativeToolExecution,
			getToolChoice: () => session?.nextToolChoiceDirective(),
			onToolChoiceUnavailable: () => session?.toolChoiceQueue.reject("unavailable"),
			telemetry: options.telemetry,
			appendOnlyContext: model
				? shouldEnableAppendOnlyContext(cfgProviderAppendOnlyContext.get(settings), model)
					? new AppendOnlyContextManager()
					: undefined
				: undefined,
		});
		agent.setStandbyTools(standbyTools(toolRegistry, initialToolNames));
		// The main Agent's issued provider is available before AgentSession accounts
		// for the finalized message, including errors synthesized after a stream throws.
		// The reply carries the model its request went out as, as the prompt cache keys
		// it, into the transcript the session writes: a resumed process compares it with
		// the key its own requests go out under.
		agent.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "assistant" && mainRequest !== undefined) {
				if (requestCaptureTurn) {
					pendingRequestCaptures.set(event.message, requestCaptureTurn);
					requestCaptureTurn = undefined;
				}
				const issued = event.message as typeof event.message & {
					[kUsageLimitRequestProvider]?: string;
					[kRequestImagePlaceholder]?: string | null;
				};
				issued[kUsageLimitRequestProvider] = mainRequest.provider;
				issued[kRequestImagePlaceholder] = mainRequestImagePlaceholder;
				if (
					mainRequest.dispatched ||
					event.message.content.some(block => block.type !== "text" || block.text.length > 0)
				) {
					event.message.promptCacheModelKey = mainRequest.cacheModelKey;
				}
			} else if (event.type === "turn_end" || event.type === "agent_end") {
				mainRequest = undefined;
				requestCaptureTurn = undefined;
			}
		});
		// Catalog rows carry the registry settings' extended-window opt-ins; this
		// session adopts every model with the window its own settings select (a
		// subagent with a compaction override must not inherit the parent's).
		agent.setModelResolver(next => modelRegistry.fitContextWindow(next, settings));

		cursorEventEmitter = event => agent.emitExternalEvent(event);

		// The retry role follows the explicit default entry, as the task executor records it,
		// so chain lookup prefers the role's chain while resume still restores this model as the default.
		const retryRole = options.modelRole ?? modelPatternRetryFallbackRole;
		// A model that serves a refused selector's chain (`startupFallbackOf`) is recorded as that selector's fallback, so
		// the session's recovery marks it (`TurnRecovery.requestedSelectorFallback`) and a resume reads it back.
		const recordInitialModelChange = (initialModel: string) => {
			sessionManager.appendModelChange(initialModel, undefined, { fallbackOf: startupFallbackOf });
			if (retryRole && retryRole !== "default")
				sessionManager.appendModelChange(initialModel, retryRole, { fallbackOf: startupFallbackOf });
			if (listCandidates && listCandidates !== restoredCandidates) {
				sessionManager.appendCustomEntry(MODEL_CANDIDATES_ENTRY_TYPE, listCandidates);
			}
		};

		// Restore messages if session has existing data
		if (hasExistingSession) {
			const frameBudget = frameDataBytesBudget(model);
			const restored = await sessionManager.withHistory(() =>
				sessionManager.buildSessionContext({ maxFrameDataBytes: frameBudget, model }),
			);
			agent.replaceMessages(restored.messages);
			// Only an explicit role alias re-owns a resumed branch; any other explicit model
			// (subagent revival, SDK callers) keeps the role its history recorded.
			if (model && (options.modelRole || startupFallbackOf))
				recordInitialModelChange(formatModelStringWithRouting(model));
			if (persistInitialServiceTier) {
				sessionManager.appendServiceTierChange(
					Object.keys(initialServiceTierByFamily).length > 0 ? initialServiceTierByFamily : null,
				);
			}
		} else {
			// Save initial model, thinking level, and service tier for new sessions so they can be restored on resume.
			if (model) {
				// The model startup chose is the requested model, with its `@upstream` route: an unflagged `model_change`
				// records the requested model (a fallback's entry is flagged `resolvedModelIsFallback`, and each reply
				// records the route that answered it).
				recordInitialModelChange(formatModelStringWithRouting(model));
			}
			if (!autoThinking) {
				// Do not write the `auto` selector before the first turn resolves; auto
				// classification persists its concrete effort once a real user turn runs.
				sessionManager.appendThinkingLevelChange(effectiveThinkingLevel);
			}
			if (persistInitialServiceTier || Object.keys(initialServiceTierByFamily).length > 0) {
				sessionManager.appendServiceTierChange(
					Object.keys(initialServiceTierByFamily).length > 0 ? initialServiceTierByFamily : null,
				);
			}
		}

		// Advisors share this session's extension runner (for the approval gate
		// below), so their tool calls must name the advisor as `ctx.agent`; the
		// runner's own identity would report them as this session's agent.
		const advisorAgent: ExtensionAgentIdentity = Object.freeze({
			kind: "sub",
			id: "advisor",
			name: "advisor",
			depth: 0,
			parentId: resolvedAgentId,
		});

		// Each advisor is its own conversation and gets its own ToolSession with a
		// fresh `state`: tools keep what a conversation accumulated there
		// (snapshots, conflict history, repeat-read counts), so sharing it across
		// the roster would attribute one advisor's reads to another (#18834). Each
		// is also distinct from the primary (its own `-advisor` session id + agent
		// id), while edit/bash/write stay fully functional: the advisor is a full
		// agent and its config's `tools` selects which of these it actually gets
		// (defaulting to read/grep/glob).
		const createAdvisorToolSession = (): ToolSession => ({
			...toolSession,
			state: new ToolConversationState(),
			// Not the primary's: its callbacks would hold every retired slate's tools until the
			// session ends. A slate registers its own cleanup (see `create`); the roster probe has none.
			registerDisposeCallback: undefined,
			// An advisor is a conversation of its own with no hidden-message channel: its preludes stay read-first.
			noteEvalPreludeCall: undefined,
			get cwd() {
				return sessionManager.getCwd();
			},
			get skillHintVisible() {
				return toolSession.skillHintVisible;
			},
			// The advisor's own roster decides its `find` hints (`isToolActive`), not the primary's prompt.
			findHintVisible: undefined,
			// Live, not the spread's copy: a rediscovery after a plugin upgrade replaces the primary's list.
			get skills() {
				return toolSession.skills;
			},
			get hiddenSkillNames() {
				return toolSession.hiddenSkillNames;
			},
			hasEditTool: true,
			requireYieldTool: false,
			// Subagent-only settings (e.g. `task.peerMessaging`) bind advisors too, though they share the primary's depth.
			advisor: true,
			getSessionId: () => {
				const id = sessionManager.getSessionId?.();
				return id ? `${id}-advisor` : null;
			},
			// Its spawns join the subagent tree of the session it advises, not one named by its own session id.
			getRootSessionId: () => spawnRootSessionId(toolSession),
			queueLaunchCompletion: notification =>
				session?.queueLaunchCompletion(notification) ??
				Promise.reject(new Error("Session unavailable for launch completion delivery")),
			// An advisor's job or service is not the primary's: its matches have no transcript to land in.
			openAsyncNotify: undefined,
			queueServiceNotify: undefined,
			getAgentId: () => advisorAgent.id,
			// The primary's availability signals are wrong for advisors: their tool
			// slate is filtered separately at runtime (default read/grep/glob), so
			// they mount no tool commands. Images are inlined,
			// and the provider boundary handles text-only advisor models.
			toolCommands: undefined,
			// Each slate binds its own predicate and registry in `create`. The primary's
			// active set, the callback that mutates it, and its tools (whose wire names a
			// description would give) are not advisor state.
			isToolActive: undefined,
			setActiveToolNames: undefined,
			toolRegistry: undefined,
		});
		// Advisor rosters build synchronously; `task` is the one built-in that
		// discovers asynchronously, so resolve its agents once up front.
		const advisorTaskAgents = await TaskTool.discoverAgents(createAdvisorToolSession());
		const advisorBuiltinNames = Object.keys(BUILTIN_TOOLS) as Array<keyof typeof BUILTIN_TOOLS>;
		const buildAdvisorTool = (name: keyof typeof BUILTIN_TOOLS, advisorSession: ToolSession): Tool | null => {
			if (name === "task") return TaskTool.withAgents(advisorSession, advisorTaskAgents);
			const tool = BUILTIN_TOOLS[name](advisorSession);
			if (tool instanceof Promise) throw new Error(`Advisor tool "${name}" must build synchronously`);
			return tool;
		};
		let advisorAvailableToolNames: string[] | undefined;
		const advisorTools: AdvisorToolFactory = {
			names: () => {
				if (!advisorAvailableToolNames) {
					const probeSession = createAdvisorToolSession();
					// This metadata-only session has no owner to release tool registrations.
					probeSession.registerSessionChangeCallback = undefined;
					advisorAvailableToolNames = advisorBuiltinNames.filter(name => buildAdvisorTool(name, probeSession));
				}
				return advisorAvailableToolNames;
			},
			create: granted => {
				const {
					createBridgeEditTool,
					createBridgeGrepFactory,
				}: typeof CursorBridgeTools = require("./cursor-bridge-tools");
				const advisorSession = createAdvisorToolSession();
				// Descriptions, schemas, and execute-time gates read this live. A name
				// is active only once its factory returns a tool, so a grant for an
				// unavailable built-in (lsp with language servers off) is not advertised.
				const activeToolNames = new Set<string>();
				advisorSession.isToolActive = name => activeToolNames.has(name);
				const advisorRegistry = new Map<string, Tool>();
				advisorSession.toolRegistry = advisorRegistry;
				// Cleanup the slate's tools register runs when the slate is released, and goes with it.
				const releaseCallbacks = new Set<() => void>();
				advisorSession.registerDisposeCallback = callback => {
					releaseCallbacks.add(callback);
					return () => releaseCallbacks.delete(callback);
				};
				const tools: Tool[] = [];
				for (const name of advisorBuiltinNames) {
					if (!granted.has(name)) continue;
					// Visible to this tool while it builds: bash reads its own launch gate live.
					activeToolNames.add(name);
					const tool = buildAdvisorTool(name, advisorSession);
					if (!tool) {
						activeToolNames.delete(name);
						continue;
					}
					advisorRegistry.set(name, tool);
					// Wrapped like every registry tool: `ExtensionToolWrapper` is where the
					// approval mode, per-tool `tools.approval.<tool>` policies and
					// `autoApprove` are enforced. The advisor's loop and its Cursor exec
					// bridge both run these instances directly, so a raw one would execute a
					// `bash`/`write` the user configured as `ask` or `deny`. Meta-notice
					// first, matching the registry's wrap order.
					tools.push(new ExtensionToolWrapper(wrapToolWithMetaNotice(tool), extensionRunner, advisorAgent));
				}
				return {
					tools,
					// Same per-call `grep` seam the primary bridge gets, built against the
					// advisor's own tool session so a `pi_grep` frame's context width and
					// match cap are honored there too.
					createGrepTool: createBridgeGrepFactory(advisorSession, extensionRunner, advisorAgent),
					// Same `replace`-mode requirement as the primary bridge; the advisor
					// path gates it on the advisor's own `edit` grant.
					createEditTool: () => createBridgeEditTool(advisorSession, extensionRunner, advisorAgent),
					resetState: () => {
						// Closed first, like the primary's at /new: dropped, the store would keep its
						// native snapshots, and what a call still in flight records into it, until a
						// collection its small JS wrapper never triggers.
						advisorSession.state?.editStore?.close();
						advisorSession.state = new ToolConversationState();
					},
					release: () => {
						// oxlint-disable-next-line unicorn/no-useless-spread -- a callback may unregister another mid-release
						for (const callback of [...releaseCallbacks]) callback();
						releaseCallbacks.clear();
						// Through the getter: a store no call created yet is created closed, so a
						// late call cannot create an open one.
						getEditStore(advisorSession).close();
					},
				};
			},
		};

		const advisorWatchdogPrompts = [...watchdogFiles];
		if (initialActiveRepoContext) {
			advisorWatchdogPrompts.push(formatActiveRepoWatchdogPrompt(initialActiveRepoContext));
		}
		const advisorWatchdogPrompt = advisorWatchdogPrompts.length > 0 ? advisorWatchdogPrompts.join("\n\n") : undefined;
		// Hand the advisor the same project context files (AGENTS.md, etc.) the
		// primary agent gets in its system prompt, so the read-only reviewer judges
		// against the user's standing project rules instead of advising blind.
		const advisorContextPrompt = formatAdvisorContextPrompt(contextFiles);
		// The owning session reloads its manager for the session's current cwd: a
		// `/move` re-points project config and the advertised root, then every server
		// reconnects (roots carry no `listChanged`). Serialized; the first reload also
		// waits out startup-deferred discovery so its stale result cannot land after.
		let ownedMcpReload: Promise<unknown> = Promise.resolve();
		const owningMcpManager = ownedMcpManager;
		const reloadOwnedMcpServers = owningMcpManager
			? (): Promise<MCPLoadResult | undefined> => {
					const takesOverStartup = startDeferredMCPDiscovery && !initialMcpDiscovery && !startupMcpSuperseded;
					startupMcpSuperseded = true;
					const reload = async (): Promise<MCPLoadResult | undefined> => {
						await initialMcpDiscovery;
						// Dispose already ran its one disconnect; never spawn servers after it.
						if (session.isDisposed) return undefined;
						owningMcpManager.setCwd(sessionManager.getCwd());
						const result = await reconnectMCPServers(owningMcpManager, session, {
							...mcpDiscoverOptions,
							enableProjectConfig: cfgMcpEnableProjectConfig.get(settings),
							filterBrowser: session.getEvalPreludes().some(definition => definition.name === "browser"),
							builtinTransforms: resolveMCPTransformContext(settings, {
								evalActive: session.getActiveToolNames().includes("eval"),
							}),
							extensionRoots: buildSessionExtensionRoots(),
						});
						if (session.isDisposed) {
							await owningMcpManager.disconnectAll();
							return undefined;
						}
						applyMCPEnvironment(result);
						logMCPLoadErrors(result.errors);
						return result;
					};
					const next = ownedMcpReload.catch(() => {}).then(reload);
					ownedMcpReload = next;
					if (takesOverStartup) session.setPendingMCPDiscovery(next.then(() => {}));
					return next;
				}
			: undefined;
		// The prompt inputs the operator gives explicitly: a resumed transcript's stored prompt is sent again only
		// while they are unchanged (`SessionTools`), or while all but the appended text are, whose changed sections
		// the model is told of; a `/tan` clone compares its parent's instead (`tanParent`). A prompt function cannot
		// be compared, so it never is.
		const operatorFrame = [options.systemPrompt, options.customSystemPrompt, options.systemPromptTemplate];
		const comparable = typeof options.systemPrompt !== "function";
		const operatorPromptDigest = comparable
			? Bun.hash.wyhash(JSON.stringify([...operatorFrame, options.appendSystemPrompt])).toString(16)
			: undefined;
		const operatorFrameDigest = comparable ? Bun.hash.wyhash(JSON.stringify(operatorFrame)).toString(16) : undefined;
		// Owned only when this session created the manager; subagents receive a
		// parent's manager via `options.mcpManager` and MUST NOT disconnect it.
		// Settings can opt into a synchronous startup reader while other setup yields.
		if (
			!fullStartupModelCaches &&
			(cfgAdvisorEnabled.get(settings) || modelGrantAdvertisementNeedsCatalog(settings))
		) {
			await hydrateFullStartupModelCaches();
		}
		// Advisor spend recorded before this resume is restored off the critical
		// path below (issue #9553): a large advisor transcript would otherwise
		// block createAgentSession for tens of seconds while the whole file is
		// streamed and parsed on the main thread.
		session = new AgentSession({
			cacheWarmer,
			costGate: options.costGate,
			advisorWatchdogPrompt,
			advisorContextPrompt,
			advisorMemoryPrompt: initialAdvisorMemory?.prompt,
			advisorSharedInstructions: discoveredAdvisors.sharedInstructions,
			advisorSharedMaxNotesPerUpdate: discoveredAdvisors.sharedMaxNotesPerUpdate,
			advisorConfigs: discoveredAdvisors.advisors,
			advisorConfigWarnings: discoveredAdvisors.warnings,
			advisorConfigDir: agentDir,
			agent,
			thinkingLevel: autoThinking ? AUTO_THINKING : effectiveThinkingLevel,
			thinkingLevelCeiling: options.thinkingLevelCeiling,
			assertDispatchModel: options.assertDispatchModel,
			disableModelFallback: options.disableModelFallback,
			exclusiveRetryFallbackRole: options.exclusiveRetryFallbackRole,
			modelCandidates: listCandidates,
			deferRetryFallbackValidation: options.deferRetryFallbackValidation,
			prewalk,
			suppressAutoPrewalk: options.suppressAutoPrewalk,
			awaitingAssignment: options.awaitingAssignment,
			planYolo,
			serviceTierByFamily: initialServiceTierByFamily,
			sessionManager,
			settings,
			additionalExtensionPaths: options.additionalExtensionPaths,
			extensionRoots: buildSessionExtensionRoots,
			preparedExtensions: extensionsResult.preparedExtensions,
			extensionPaths,
			disableExtensionDiscovery: options.disableExtensionDiscovery,
			autoApprove: options.autoApprove,
			spawns: options.spawns,
			evalKernelOwnerId,
			// Children borrow their parent's manager but never dispose it.
			ownedAsyncJobManager: asyncJobManager,
			asyncJobManager: scopedAsyncJobManager,
			scopedModels: options.scopedModels,
			scopedModelsFromSettings: options.scopedModelsFromSettings,
			inheritedSessionAgents: options.inheritedSessionAgents,
			promptTemplates,
			slashCommands,
			extensionRunner,
			getEvalPreludes,
			evalToolSession: toolSession,
			customCommands: customCommandsResult.commands,
			skills,
			explicitSkills,
			mcpNamespaces,
			skillWarnings,
			skillsReloadable: options.skills === undefined,
			mergeDiscoveredSkillPaths: options.mergeDiscoveredSkillPaths === true,
			inheritedHiddenSkillNames: options.inheritedHiddenSkillNames,
			skillsSettings: cfgSkills.get(settings),
			modelRegistry,
			allowSessionModelFallback: options.hasUI === true && options.allowSessionModelFallback !== false,
			interactivePrompts: options.interactivePrompts,
			rebindModelAfterDiscovery: options.model === undefined || options.rebindModelAfterDiscovery === true,
			toolRegistry,
			reconcileBrowserMcpFilter: mcpManager
				? async enabled => {
						await mcpManager.reconcileBrowserFilter(enabled);
						return mcpManager.getTools();
					}
				: undefined,
			restrictToolNames,
			allowRestrictedExtensionTools,
			memoryEnabled: !restrictToolNames,
			memoryAgentDir: agentDir,
			memoryTaskDepth: taskDepth,
			createMemoryTools: restrictToolNames
				? undefined
				: async () => {
						const tools = await Promise.all(
							MEMORY_BACKEND_TOOL_NAMES.map(name => BUILTIN_TOOLS[name](toolSession)),
						);
						return tools.filter((tool): tool is AgentTool => tool !== null);
					},
			createThinkTool: async () => (await HIDDEN_TOOLS.think(toolSession)) ?? null,
			createVibeTools:
				(options.taskDepth ?? 0) === 0 && !options.parentTaskPrefix
					? () => {
							const { createVibeTools } = require("./tools/vibe") as typeof import("./tools/vibe");
							return createVibeTools(toolSession);
						}
					: undefined,
			builtInToolNames: builtInRegistryToolNames,
			hasNativeTool: name => extensionRunner.hasNativeTool(name),
			mcpManagerToolNames: initialMcpManagerToolNames,
			transformContext,
			transformProviderContext,
			createAdvisorTransformProviderContext: () => createTransformProviderContext(),
			imageDescriptions,
			dateCwdReminder,
			onPayload,
			onResponse,
			sideStreamFn: settingsAwareStreamFn,
			advisorStreamFn: settingsAwareStreamFn,
			convertToLlm: convertToLlmFinal,
			rebuildSystemPrompt,
			systemPromptSources,
			baseSettingsRead,
			operatorPromptDigest,
			operatorFrameDigest,
			tanParent: options.tanParent,
			livePromptBuild: options.livePromptBuild,
			getToolCommandEntries: () => (toolSession.toolCommands ? toolCommandEntries(toolSession.toolCommands) : []),
			toolCommands: toolSession.toolCommands,
			presentationPinnedToolNames,
			bindsMcpToEval,
			evalBoundToolNames: initialEvalBoundToolNames,
			setActiveToolNames: setSessionActiveToolNames,
			ensureGoalRegistered,
			reconcileSettingsGatedTools,
			getMcpServerInstructions: () => {
				const raw = readMcpServerInstructions();
				if (!raw || raw.size === 0) return raw;
				const out = new Map<string, string>();
				for (const [name, text] of raw) {
					out.set(
						name,
						text.length > MAX_MCP_INSTRUCTIONS_LENGTH ? text.slice(0, MAX_MCP_INSTRUCTIONS_LENGTH) : text,
					);
				}
				return out;
			},
			setMcpServerInstructionsSource: source => {
				hostMcpServerInstructions = source;
			},
			disconnectOwnedMcpManager: ownedMcpManager ? () => ownedMcpManager.disconnectAll() : undefined,
			reloadOwnedMcpServers,
			ttsrManager,
			secrets,
			agentId: resolvedAgentId,
			agentKind,
			processSnapshots,
			agentRegistry,
			providerSessionId: options.providerSessionId,
			accountPoolScope,
			providerPromptCacheKeySource,
			advisorTools,
			// The advisor's bridge tools are wrapped for approval, but the wrapper
			// reads the mode and per-tool policies only from the execute-time
			// context — the primary bridge passes the same store.
			advisorGetToolContext: toolCall => toolContextStore.getContext(toolCall),
			// Same live connections the primary bridge reads; an advisor's
			// resource frame would otherwise report every server as empty.
			advisorMcpResources: cursorMcpResources,
			titleSystemPrompt: options.titleSystemPrompt,
			autoTitle: options.autoTitle === true && !isSubagentSession,
			showsTitle: options.showsTitle === true && !isSubagentSession,
		});
		hasSession = true;
		lspSessionOwners.set(session, lspSession);
		session.addDisposer(() => {
			disposeDeferredDiagnostics(toolSession);
			lspSession.abort();
		});
		session.registerSessionChangeCallback(() => {
			cancelDeferredDiagnostics(toolSession);
			lspSession.cancel();
		});
		session.captureInitialToolSignature();
		// The session now owns its cost gate; the interactive TUI starts compression after its first frame.
		if (options.deferHintCompression !== true) session.startHintCompression();
		credentialNoticeSession = session;
		// Tool state belongs to one conversation: /new and switchSession fire the
		// change callbacks, so start a fresh one there. Stale hashline tags would
		// otherwise surface as "issued in this session" in mismatch diagnostics
		// (#13370), and conflict ids, already-shown diagnostics and repeat-read
		// counts would leak into the new conversation. The tools and @file
		// mentions keep their state on THIS session. The replaced state's edit
		// store is closed first: dropped, it would keep its native snapshots, and
		// what a call still in flight records into it, until a collection its
		// small JS wrapper never triggers.
		session.registerSessionChangeCallback(() => {
			toolSession.state?.editStore?.close();
			toolSession.state = new ToolConversationState();
		});
		// Dispose closes the tool session's edit store, or a parked subagent's
		// keeps its native snapshots until a collection its small JS wrapper never
		// triggers. Through the getter, so a store no call created yet is created
		// closed and a late call records nothing. Each advisor's store closes when
		// dispose tears the advisor down.
		session.addRetainedMemoryRelease(() => getEditStore(toolSession).close());
		if (hintStore) {
			// Let in-flight compressions land before releasing the file, if a hint opened it.
			session.addDisposer(() => {
				skillDescriptionStoreReleased = true;
				const owned = ownedSkillDescriptionStore;
				if (!owned) return;
				void (mcpNamespaces?.waitForPending() ?? Promise.resolve()).finally(() => owned.close());
			});
		}
		// A caller-supplied store belongs to the caller (the CLI keeps it in sync itself).
		if (ownsAuthStorage) createAuthStorageSettingsSync(session, authStorage, modelRegistry);
		// One coalesced prompt rebuild for every prompt input (rule bucketing, the
		// `tools.format` catalog dialect, personality, …), so a bulk change rebuilds once.
		// The placeholder rule depends on policy, not on the active registry. Each settings-started rebuild below
		// passes the change, so a bound prompt holds what of it moves the prompt or a tool definition until a cut, a
		// lapsed cache entry or five minutes on, and nothing of a change that moves neither (`SessionTools`).
		cfgSystemPromptInputs.listenChanges(session, async settingsChange => {
			if (settingsChange.some(change => change.setting === cfgSecretsEnabled)) {
				try {
					await secrets.reconfigure();
				} catch (error) {
					logger.warn("Hide Secrets change not applied", { error: String(error) });
				}
			}
			if (session.isDisposed) return;
			try {
				await session.refreshBaseSystemPrompt(undefined, { settingsChange });
			} catch (error) {
				session.emitNotice("error", `Failed to rebuild the system prompt after a settings change: ${error}`);
			}
		});
		// The loop snapshots this switch per prompt run. `tools.intentTracing` is synced by each
		// prompt build instead (`renderSystemPrompt`), with the intent-field guidance it renders.
		cfgToolsAbortOnFabricatedResult.listen(session, abortOnFabricatedResult => {
			agent.abortOnFabricatedToolResult = abortOnFabricatedResult;
		});
		// Tool-gating settings add or remove the tools they gate and refresh the
		// prompt once per coalesced change. Restricted (structured) sessions keep the
		// exact host-provided tool list they were built with.
		if (!restrictToolNames) {
			const reconcileGatedTools = async (
				options: { refreshPrompt?: boolean } & SettingsChangeOptions = {},
			): Promise<void> => {
				try {
					await session.reconcileBuiltinTools(options);
				} catch (error) {
					session.emitNotice("error", `Failed to apply tool settings: ${error}`);
				}
			};
			cfgSessionToolGates.listenChanges(session, settingsChange => reconcileGatedTools({ settingsChange }));
			// `find.enabled: auto` follows the judge role; a role change only touches
			// the prompt when it actually adds or removes `find`.
			cfgModelRoles.listenChanges(session, settingsChange =>
				reconcileGatedTools({ refreshPrompt: false, settingsChange }),
			);
			// A judge rejecting the account withdraws `find` (and its hints) once no native judge is left.
			session.addDisposer(onJudgeRejection(modelRegistry, () => void reconcileGatedTools({ refreshPrompt: false })));
		}
		// Any other setting a tool definition renders (`tools.maxTimeout` in the `bash` and
		// `eval` descriptions, `task.enableEffort` in the `task` schema) starts no rebuild of
		// its own; on a bound prompt its change is held as the ones above are when it alters
		// what an active tool declares.
		everySetting().listenChanges(session, async settingsChange => {
			try {
				await session.holdToolDeclarationChange(settingsChange);
			} catch (error) {
				session.emitNotice("error", `Failed to hold a tool definition change: ${error}`);
			}
		});
		// Backfill the resumed advisor spend without blocking startup: the scan
		// runs after the session is live, so `--resume` no longer scales with the
		// advisor transcript size (issue #9553). A session that held no entry ran no
		// turn, so no advisor transcript of it exists for a refresh to bring in: the
		// index this launch loaded for its directory is complete for the session's own
		// subdirectory, and the scan reads it as it stands. A session with entries
		// refreshes that subdirectory: its previous process may have written advisor
		// transcripts after this launch loaded it (while this launch waited for that process's lease).
		session.beginInitialAdvisorCostRestore({ refresh: sessionHadEntries });
		// Lines already seen follow the live context on their own (`getContextMessages`); a new session file starts over.
		if (spotlightExperiment) {
			session.registerSessionChangeCallback(() => spotlightExperiment.onSessionChange());
			spotlightExperiment.client.onCredentialMissing = () =>
				session.emitNotice("warning", NO_CREDENTIAL_NOTICE, SPOTLIGHT_NOTICE_SOURCE);
			spotlightExperiment.client.onAccessDenied = reason =>
				session.emitNotice("warning", accessDeniedNotice(reason), SPOTLIGHT_NOTICE_SOURCE);
		}
		// Extension factories normally register tools before session construction,
		// but Pi-compatible extensions may discover them asynchronously from a
		// session_start handler. Install those late registrations into the live
		// registry and serialize activation so no update can overwrite a sibling.
		const scheduledToolRegistrations = new WeakMap<RegisteredTool, Promise<void>>();
		// Newly enabled sources can register tools while joining or replaying session_start. Their activations belong
		// to that settings edit too, without attributing an unrelated concurrent registration to the edit.
		const extensionRegistrationSettingsChange = new AsyncLocalStorage<readonly SettingChange[]>();
		// `settingsChange`: the settings edit that started the registration (an extension-sources edit that resumed the
		// extension), which holds the reapply on a bound prompt.
		const scheduleToolRegistration = (
			registered: RegisteredTool,
			{ signal, settingsChange }: { signal?: AbortSignal } & SettingsChangeOptions = {},
		): Promise<void> => {
			const scheduled = scheduledToolRegistrations.get(registered);
			if (scheduled) return scheduled;
			const activationSignal = signal ?? AbortSignal.timeout(EXTENSION_HANDLER_TIMEOUT_MS);

			const [wrapped] = wrapRegisteredTools([registered], extensionRunner);
			if (!wrapped) return Promise.resolve();
			const name = registered.definition.name;
			const liveTool = new ExtensionToolWrapper(wrapToolWithMetaNotice(wrapped), extensionRunner);
			// Capture ordinary extension precedence while the listener observes this exact registration.
			// A later same-name registration may replace the extension map before serialized activation runs.
			const isEffectiveRegistrant = extensionRunner.getRegisteredTool(name) === registered;
			const activation = session.runToolRegistryMutation(async () => {
				activationSignal.throwIfAborted();
				const existingTool = toolRegistry.get(name);
				const previousExtensionMcpTool = session.getExtensionMCPTool(name);
				const wasMcpManagerTool = session.hasMCPManagerTool(name);
				if (existingTool) {
					// RPC host tools and SDK custom tools retain their startup precedence when an
					// extension registers the same name later.
					if (session.hasRpcHostTool(name) || sdkCustomToolNames.has(name)) return;
					// Put the replacement first so same-origin MCP re-registration keeps it. Distinct MCP origins still
					// use the stable winner; ordinary tool collisions retain the extension runner's last-wins precedence.
					const competingTools = deduplicateMCPToolsByName([liveTool, existingTool]);
					if (competingTools.length === 1) {
						if (competingTools[0] !== liveTool) return;
					} else if (!isEffectiveRegistrant) {
						return;
					}
				} else if (!isEffectiveRegistrant) {
					return;
				}

				const enabled = session.getEnabledToolNames();
				const alreadyEnabled = enabled.includes(name);
				const explicitlyRequested = explicitlyRequestedToolNameSet?.has(name) === true;
				const mounted = session.getMountedToolCommandNames();
				const wasBuiltIn = builtInRegistryToolNames.has(name);
				// Restricted callers own the active list: an admitted late tool joins the
				// registry but activates only when named or already enabled.
				const activates = !restrictToolNames || explicitlyRequested || alreadyEnabled;
				toolRegistry.set(name, liveTool);
				builtInRegistryToolNames.delete(name);
				session.setToolBuiltIn(name, false);
				session.setExtensionMCPTool(name, liveTool);
				try {
					if ((registered.definition.defaultInactive || registered.definition.hidden) && !explicitlyRequested) {
						if (!alreadyEnabled) return;
						await session.setActiveToolPresentation(
							enabled.filter(enabledName => enabledName !== name),
							mounted.filter(mountedName => mountedName !== name),
							existingTool !== undefined,
							activationSignal,
							{ settingsChange },
						);
						return;
					}
					// Re-registration refreshes the implementation, but it must not reverse an
					// explicit setActiveTools() decision that disabled the previous definition.
					if ((existingTool && !alreadyEnabled) || !activates) return;
					const shouldMount =
						!explicitlyRequested &&
						toolSession.toolCommands !== undefined &&
						commandHostAvailable() &&
						enabled.includes("bash") &&
						isMountableAsToolCommand(liveTool);
					const nextMounted = shouldMount
						? mounted.includes(name)
							? mounted
							: [...mounted, name]
						: mounted.filter(mountedName => mountedName !== name);
					await session.setActiveToolPresentation(
						alreadyEnabled ? enabled : [...enabled, name],
						nextMounted,
						existingTool !== undefined,
						activationSignal,
						{ settingsChange },
					);
				} catch (error) {
					if (existingTool) {
						toolRegistry.set(name, existingTool);
					} else {
						toolRegistry.delete(name);
					}
					if (wasBuiltIn) builtInRegistryToolNames.add(name);
					session.setToolBuiltIn(name, wasBuiltIn);
					session.setExtensionMCPTool(name, previousExtensionMcpTool);
					session.setMCPManagerTool(name, wasMcpManagerTool);
					throw error;
				}
			}, activationSignal);
			scheduledToolRegistrations.set(registered, activation);
			return activation;
		};
		if (admitsExtensionTools) {
			const unsubscribeToolRegistrations = extensionRunner.onToolRegistered((registered, signal) =>
				scheduleToolRegistration(registered, {
					signal,
					settingsChange: extensionRegistrationSettingsChange.getStore(),
				}),
			);
			disposeCallbacks.add(unsubscribeToolRegistrations);

			// Close the construction race: a background registration can land after
			// the initial snapshot but before the live listener above is attached.
			for (const registered of extensionRunner.getAllRegisteredTools()) {
				if (!initialRegisteredTools.has(registered)) {
					await scheduleToolRegistration(registered);
				}
			}
		}
		if (agentKind === "main") {
			// Live skills/commands discovery settings: rediscover skills and file slash
			// commands, rebuild the prompt (held on a bound prompt), and notify command pickers (TUI/RPC/ACP).
			// `disabledProviders` gates provider sources.
			cfgSkillsAndCommandsDiscovery.listenChanges(session, settingsChange =>
				session.refreshSkillsAndCommands({ settingsChange }),
			);
			// Project scope: extensions and file custom tools follow the session cwd (`/move`,
			// cross-project resume) and the live `extensions` / `disabledExtensions` settings.
			// A governed extension whose source leaves the rediscovered set is suspended
			// (handlers, commands, tools, renderers, shortcuts, file fallbacks), a returning
			// source resumes, and a newly enabled source is imported and joins the live runner.
			// Modules are never unloaded. Governed = discoverable, from any cwd this session
			// was scoped to, with every `extensions` entry seen this session and nothing
			// disabled; caller-preloaded and inline extensions are never touched. Custom tools
			// load as one generation per cwd and only the session cwd's generation is active.
			let extensionReconcile: Promise<void> = Promise.resolve();
			const seenConfiguredExtensions = new Set(buildSessionExtensionRoots().configured);
			const governedExtensionsByScope = new Map<string, Set<string>>();
			// Sources already imported or attempted (startup failures were reported then);
			// deferred sources load through the session's deferred loader instead.
			const attemptedExtensionPaths = new Set(
				[
					...forwardableExtensionPaths.map(entry => entry.path),
					...deferredExtensionPaths.map(entry => entry.path),
					...extensionsResult.errors.map(failure => failure.path),
				].map(extensionPath => resolvePath(extensionPath, cwd)),
			);
			const discoverGovernedExtensions = async (
				roots: EffectiveExtensionRoots,
				scopeCwd: string,
			): Promise<Set<string>> => {
				const governedPaths = await discoverExtensionPaths(
					[...roots.explicit, ...seenConfiguredExtensions],
					scopeCwd,
					[],
				);
				return new Set(governedPaths.map(entry => resolvePath(entry.path, scopeCwd)));
			};
			const loadCustomToolGeneration = async (
				scopeCwd: string,
				scopeKey: string,
				roots: EffectiveExtensionRoots,
			): Promise<Extension | undefined> => {
				const paths = await discoverCustomToolPaths([], scopeCwd, agentDir, {
					ambient: roots.mode !== "explicit-only",
					extensionRoots: roots,
				});
				const loaded = await loadCustomTools(
					paths,
					scopeCwd,
					builtInToolNames,
					action => queueResolveHandler(toolSession, action),
					{ localProtocolOptions, mcpManager },
				);
				for (const { path: toolPath, error } of loaded.errors) {
					logger.error("Custom tool load failed", { path: toolPath, error });
				}
				const factory = createFileCustomToolsExtension(loaded.tools);
				const extension = factory
					? await loadExtensionFromFactory(
							factory,
							scopeCwd,
							eventBus,
							extensionsResult.runtime,
							customToolsSourceId(scopeKey),
						)
					: undefined;
				customToolGenerations.set(scopeKey, { extension, paths });
				return extension;
			};
			/** Republish the active extension and custom-tool sources children inherit. */
			const syncForwardedSources = (scopeKey: string): void => {
				const suspendedSources = new Set<string>();
				for (const extension of extensionRunner.getLoadedExtensions()) {
					if (!extensionRunner.isExtensionSuspended(extension.resolvedPath)) continue;
					suspendedSources.add(extension.path);
					suspendedSources.add(extension.resolvedPath);
				}
				extensionPaths.splice(
					0,
					extensionPaths.length,
					...forwardableExtensionPaths.filter(
						entry => !suspendedSources.has(entry.path) && !suspendedSources.has(resolvePath(entry.path, cwd)),
					),
				);
				extensionsResult.preparedExtensions?.splice(
					0,
					extensionsResult.preparedExtensions.length,
					...[...forwardablePreparedExtensions.values()].filter(
						prepared => !suspendedSources.has(prepared.resolvedPath),
					),
				);
				const generation = customToolGenerations.get(scopeKey);
				if (generation) toolSession.customToolPaths = generation.paths;
			};
			// `settingsChange` is the edit: activations and suspensions join its held prompt rebuild, so a tool the
			// bound prompt still declares keeps the definition its last request sent until the change is released.
			const reconcileProjectScope = async (settingsChange?: readonly SettingChange[]): Promise<void> => {
				// Startup-deferred sources join first so a cwd change suspends them like the rest.
				await session.loadDeferredExtensions();
				const cwdNow = sessionManager.getCwd();
				const scopeKey = path.resolve(cwdNow);
				const roots = buildSessionExtensionRoots();
				const added: Extension[] = [];
				let governed: Set<string> | undefined;
				let enabled: Set<string> | undefined;
				// Explicit-only sessions (`--no-extensions`, trusted allowlists) ignore discovery and both settings.
				if (roots.mode !== "explicit-only") {
					for (const configured of roots.configured) seenConfiguredExtensions.add(configured);
					resetCapabilities();
					const startupScopeKey = path.resolve(cwd);
					const [scopeGoverned, startupGoverned, enabledPaths] = await Promise.all([
						discoverGovernedExtensions(roots, cwdNow),
						governedExtensionsByScope.has(startupScopeKey) || startupScopeKey === scopeKey
							? undefined
							: discoverGovernedExtensions(roots, cwd),
						discoverSessionExtensionPaths({ extensionRoots: () => roots }, cwdNow, settings),
					]);
					governedExtensionsByScope.set(scopeKey, scopeGoverned);
					if (startupGoverned) governedExtensionsByScope.set(startupScopeKey, startupGoverned);
					governed = new Set([...governedExtensionsByScope.values()].flatMap(scope => [...scope]));
					const enabledEntries = new Map(
						enabledPaths.map(entry => [resolvePath(entry.path, cwdNow), entry] as const),
					);
					enabled = new Set(enabledEntries.keys());
					const loadedPaths = new Set(
						extensionRunner.getLoadedExtensions().map(extension => extension.resolvedPath),
					);
					const unloaded = [...enabledEntries]
						.filter(
							([extensionPath]) =>
								!loadedPaths.has(extensionPath) && !attemptedExtensionPaths.has(extensionPath),
						)
						.map(([extensionPath, entry]) => ({ path: extensionPath, scope: entry.scope }));
					if (unloaded.length > 0) {
						for (const entry of unloaded) attemptedExtensionPaths.add(entry.path);
						const runtime = extensionsResult.runtime;
						const loaded = await loadExtensions(unloaded, cwdNow, eventBus, runtime);
						for (const { path: extensionPath, error } of loaded.errors) {
							logger.error("Failed to load extension", { path: extensionPath, error });
						}
						for (const message of formatExtensionLoadNotifications(loaded.errors)) {
							session.emitNotice("warning", message, "extensions");
						}
						for (const { name, config, sourceId } of runtime.pendingProviderRegistrations.splice(0)) {
							modelRegistry.registerProvider(name, config, sourceId);
						}
						for (const prepared of loaded.preparedExtensions ?? []) {
							forwardablePreparedExtensions.set(prepared.resolvedPath, prepared);
						}
						forwardableExtensionPaths.push(...boundExtensionPaths(loaded));
						added.push(...loaded.extensions);
						// Tools, commands and handlers join the live session; shortcuts, renderers,
						// link schemes and composer shapes are wired into the UI only at startup.
						const needsRestart = loaded.extensions
							.filter(
								extension =>
									extension.shortcuts.size > 0 ||
									extension.composerShapes.size > 0 ||
									extension.assistantTextRenderers.length > 0 ||
									extension.assistantThinkingRenderers.length > 0 ||
									extension.linkSchemes.length > 0 ||
									extension.messageRenderers.size > 0,
							)
							.map(extension => extension.path);
						if (needsRestart.length > 0) {
							session.emitNotice(
								"warning",
								`Loaded extensions that register shortcuts or renderers; restart omp to enable those parts: ${needsRestart.join(", ")}`,
								"extensions",
							);
						}
					}
				}
				if (!restrictToolNames && !customToolGenerations.has(scopeKey)) {
					const generation = await loadCustomToolGeneration(cwdNow, scopeKey, roots);
					if (generation) added.push(generation);
				}
				if (session.isDisposed) return;
				// Join before suspending so a tool both scopes define swaps implementations in
				// place and keeps its selection instead of being dropped and re-added.
				if (settingsChange) {
					await extensionRegistrationSettingsChange.run(settingsChange, () =>
						extensionRunner.addExtensions(added),
					);
				} else {
					await extensionRunner.addExtensions(added);
				}
				const activeGeneration = customToolGenerations.get(scopeKey)?.extension;
				const generations = new Set<Extension>();
				for (const { extension } of customToolGenerations.values()) if (extension) generations.add(extension);
				const { suspended, resumed } = extensionRunner.setSuspendedExtensions(extension =>
					generations.has(extension)
						? extension !== activeGeneration
						: governed !== undefined &&
							enabled !== undefined &&
							governed.has(extension.resolvedPath) &&
							!enabled.has(extension.resolvedPath),
				);
				syncForwardedSources(scopeKey);
				if (restrictToolNames) return;
				const suspendedToolNames = new Set(suspended.flatMap(extension => [...extension.tools.keys()]));
				const resumedToolNames = new Set(resumed.flatMap(extension => [...extension.tools.keys()]));
				for (const name of new Set([...suspendedToolNames, ...resumedToolNames])) {
					// RPC host, SDK custom, and MCP manager tools keep precedence over extension tools.
					if (session.hasRpcHostTool(name) || sdkCustomToolNames.has(name) || session.hasMCPManagerTool(name)) {
						continue;
					}
					const effective = extensionRunner.getRegisteredTool(name);
					if (effective) {
						// Re-run activation for the surviving registrant, bypassing the once-per-tool cache.
						scheduledToolRegistrations.delete(effective);
						await scheduleToolRegistration(effective, { settingsChange });
						continue;
					}
					if (!suspendedToolNames.has(name)) continue;
					await session.runToolRegistryMutation(async () => {
						const enabledTools = session.getEnabledToolNames();
						const mounted = session.getMountedToolCommandNames();
						const native = nativeToolsByName.get(name);
						session.setExtensionMCPTool(name, undefined);
						if (native) {
							// The suspended extension overrode a built-in: restore the native tool.
							toolRegistry.set(name, new ExtensionToolWrapper(native, extensionRunner));
							builtInRegistryToolNames.add(name);
							session.setToolBuiltIn(name, true);
							await session.setActiveToolPresentation(enabledTools, mounted, true, undefined, {
								settingsChange,
							});
							return;
						}
						toolRegistry.delete(name);
						await session.setActiveToolPresentation(
							enabledTools.filter(enabledName => enabledName !== name),
							mounted.filter(mountedName => mountedName !== name),
							false,
							undefined,
							{ settingsChange },
						);
					});
				}
			};
			const queueProjectScopeReconcile = (settingsChange?: readonly SettingChange[]): Promise<void> => {
				const next = extensionReconcile.catch(() => {}).then(() => reconcileProjectScope(settingsChange));
				extensionReconcile = next;
				return next;
			};
			// The skill rediscovery takes the change in, so a bound prompt holds the skill list it finds (a `skill:`
			// entry in `disabledExtensions` hides that skill) as it holds any other settings change.
			cfgExtensionSources.listenChanges(session, settingsChange =>
				queueProjectScopeReconcile(settingsChange).then(() => session.refreshSkillsAndCommands({ settingsChange })),
			);
			session.setProjectScopeRefresher(async () => {
				await refreshAgentDiscovery(sessionManager.getCwd(), buildSessionExtensionRoots());
				await queueProjectScopeReconcile();
				if (!reloadOwnedMcpServers || session.isDisposed) return;
				// Servers reconnect in the background; turns wait for them, bounded, like startup.
				session.setPendingMCPDiscovery(
					session.reloadMCPServers().then(
						() => {},
						error => {
							logger.error("MCP reload after cwd change failed", {
								error: error instanceof Error ? error.message : String(error),
							});
						},
					),
				);
			});
		}
		session.yieldQueue.register<McpNotificationEntry>("mcp-notification", {
			build: buildMcpNotificationBatchMessage,
		});
		session.yieldQueue.register<DeferredDiagnosticsEntry>(LSP_LATE_DIAGNOSTIC_MESSAGE_TYPE, {
			build: buildLateDiagnosticsBatchMessage,
			isStale: entry => entry.isStale(),
		});

		// Attach the live session to the pre-registered ref so peers can route IRC
		// messages here. Refresh sessionFile in case it was unavailable at pre-register
		// time. The dispose wrapper below unregisters on teardown (unless parked).
		// Two startups can reuse one parked ref, so the attach requires it to hold no
		// session yet: the later one must not replace the session the earlier attached.
		if (
			!registeredAgentRef ||
			!agentRegistry.attachSession(
				resolvedAgentId,
				session,
				sessionManager.getSessionFile() ?? null,
				registeredAgentRef,
				true,
			) ||
			!agentRegistry.setStatus(resolvedAgentId, "running", registeredAgentRef)
		) {
			throw new Error(`Agent "${resolvedAgentId}" was replaced during session initialization.`);
		}
		hasRegistered = true;
		// A live agent does not stay on the journal it was built on: `switchSession`
		// (the resume picker, the extension API, RPC `switch_session`, an ACP load)
		// hands it another transcript, `newSession` and `/fork` start one, `/move`
		// relocates it, and a write that finds the file owned elsewhere goes to a
		// sibling. The ref's `sessionFile` is how the rest of the process tells
		// which journal this agent runs: the roster scan binds a transcript's name
		// to the session found on it, and `AgentRegistry.get` keeps that binding
		// only while the target still runs that file. Left at the file of
		// construction it would both hide the agent under the name of the
		// transcript it just adopted and keep the name of the one it left pointing
		// at it. Follow the manager, which reports every one of those paths.
		session.addDisposer(
			sessionManager.onLocationChanged(() => {
				if (session.isDisposed) return;
				agentRegistry.attachSession(resolvedAgentId, session, sessionManager.getSessionFile() ?? null, session);
			}),
		);
		// MCP notification bridge cleanup — assigned when the bridge is wired below,
		// invoked from the dispose wrapper AND registered as a postmortem so both
		// explicit-dispose (SDK embedders that reuse the process across sessions) and
		// process-exit paths tear the listener down. Nulled after use so the closure
		// graph (`extensionRunner`, `session`) can be GC'd instead of retained by the
		// process-global postmortem list.
		let unsubscribeMcpNotifications: (() => void) | undefined;
		let unregisterMcpPostmortem: (() => void) | undefined;

		{
			const originalDispose = session.dispose.bind(session);
			let processClientsReleased = false;
			session.dispose = async (disposeOptions?: AgentSessionDisposeOptions) => {
				// The process exit is the dispose of a session that binds process state and does not say it
				// stops ({@link AgentSessionDisposeOptions.ownedJobsEnd}); only it tears process-wide state down.
				// Every other end (a helper session's, an ACP session's close, a failed start) leaves that
				// state to the sessions the process goes on serving.
				const processExit = bindsProcessState && disposeOptions?.ownedJobsEnd !== "stop";
				try {
					// Reject new session work (eval starts) the moment disposal
					// begins — the lifecycle await below opens an async gap before
					// AgentSession.dispose() would otherwise set its guards. No step
					// before `originalDispose` may skip it: each logs its failure and goes on.
					try {
						session.beginDispose();
					} catch (error) {
						logger.warn("Session dispose: beginDispose failed", { error: String(error) });
					}
					await lspSession.dispose();
					// Hand the process snapshots back before the teardown below disconnects this session's own MCP
					// manager (`AgentSession.dispose`): a caller that names no session must not reach it in between.
					processSnapshots?.release();
					// Subagent disposal must NOT touch the global lifecycle.
					if (agentKind === "main") {
						const vibeRegistry = VibeSessionRegistry.global();
						const vibeParentSession = {
							getAgentId: () => resolvedAgentId,
							getSessionId: () => sessionManager.getSessionId(),
							getSessionFile: () => sessionManager.getSessionFile() ?? null,
							sessionManager,
							asyncJobManager: scopedAsyncJobManager,
							settings,
							getRequestedModelPatterns,
						};
						// The teardown stops the workers' turns and their own jobs: a vibe turn the
						// parent's teardown interrupts is not resumed (`docs/vibe-mode.md`).
						try {
							await vibeRegistry.suspendScope(vibeRegistry.ownerScope(vibeParentSession), scopedAsyncJobManager);
						} catch (error) {
							logger.warn("Session dispose: suspending vibe workers failed", { error: String(error) });
						}
						if (processExit) {
							// The process exit tears the global agent lifecycle down (park timers, adopted
							// subagent sessions, revivers) while shared resources (kernels, MCP, LSP) are
							// still live. Adopted agents end as this dispose says.
							try {
								await AgentLifecycleManager.global().dispose({ ownedJobsEnd: disposeOptions?.ownedJobsEnd });
							} catch (error) {
								logger.warn("Session dispose: agent lifecycle teardown failed", { error: String(error) });
							}
						}
					}
					try {
						await originalDispose(disposeOptions);
					} finally {
						if (agentKind === "main" && !processExit) {
							// The process goes on. Once the session's turn and its own jobs have stopped (and a
							// subagent whose run they ended has finalized), release every agent under it, one
							// still running too; the lifecycle and every other session's agents go on.
							try {
								await AgentLifecycleManager.global().releaseUnder(resolvedAgentId, {
									ownedJobsEnd: disposeOptions?.ownedJobsEnd ?? "stop",
								});
							} catch (error) {
								logger.warn("Session dispose: releasing the session's agents failed", {
									agentId: resolvedAgentId,
									error: String(error),
								});
							}
						}
					}
				} finally {
					// The tiny-model client and the Mnemopi embedding client are process singletons shared by every
					// session: dropping their connections fails every request still in flight. Only the process exit
					// drops them, once (a repeat dispose must not cancel requests other sessions made since), and
					// after the session's own dispose, whose memory consolidation may still embed.
					if (processExit && !processClientsReleased) {
						processClientsReleased = true;
						try {
							await shutdownTinyTitleClient();
						} catch (error) {
							logger.warn("Session dispose: tiny-model client shutdown failed", { error: String(error) });
						}
						try {
							await shutdownMnemopiEmbedClient();
						} catch (error) {
							logger.warn("Session dispose: Mnemopi embedding client shutdown failed", { error: String(error) });
						}
					}
					unregisterUnlessParked();
					unsubscribeCredentialDisabled();
					unbindSessionEffects?.();
					restoreProviderToggles?.();
					unsubscribeMcpNotifications?.();
					unregisterMcpPostmortem?.();
					try {
						for (const callback of disposeCallbacks) callback();
					} finally {
						disposeCallbacks.clear();
						await releaseDsmReferences(toolSession);
					}
					// Drop refs so the process-global postmortem list doesn't retain
					// the bridge closure past explicit dispose.
					unsubscribeMcpNotifications = undefined;
					unregisterMcpPostmortem = undefined;
				}
			};
		}

		const prewarmModel = session.model;
		if (prewarmModel?.api === "openai-codex-responses") {
			// `.api` equality doesn't narrow the generic; the guard makes this cast sound.
			const codexModel = prewarmModel as Model<"openai-codex-responses">;
			if (
				!agentPauseGate.paused &&
				isOpenAICodexWebSocketPreferred(codexModel, { preferWebsockets: session.preferWebsockets })
			) {
				void (async () => {
					try {
						// Resolve as the first request will, tier included, so the
						// prewarmed socket belongs to the account that request lands on.
						const serviceTier = session.effectiveServiceTier(codexModel);
						const codexPrewarmApiKey = await resolveApiKeyOnce(
							withRequestServiceTier(
								// `getApiKey` returns a value-or-promise union; unwrap it first.
								options.getApiKey
									? await options.getApiKey(codexModel)
									: modelRegistry.resolver(codexModel, providerSessionId),
								serviceTier,
							),
						);
						if (!codexPrewarmApiKey) return;
						// Load the transport only for an actual Codex prewarm, not unrelated session setup.
						const { prewarmOpenAICodexResponses } =
							await import("@oh-my-pi/pi-ai/providers/openai-codex-responses");
						await logger.time("prewarmOpenAICodexResponses", prewarmOpenAICodexResponses, codexModel, {
							apiKey: codexPrewarmApiKey,
							sessionId: providerSessionId,
							preferWebsockets: session.preferWebsockets,
							providerSessionState: session.providerSessionState,
							captureResponseHeaders: extensionRunner.hasHandlers("after_provider_response"),
							serviceTier,
							beforeDispatch: codexPrewarmHold,
						});
					} catch (error) {
						const errorMessage = error instanceof Error ? error.message : String(error);
						logger.debug("Codex websocket prewarm failed", {
							error: errorMessage,
							provider: codexModel.provider,
							model: codexModel.id,
						});
					}
				})();
			}
		}

		// Broker-shared language servers (see lsp/mux/protocol.ts). The mode is
		// process state read on every client cold start, so only a session that binds
		// process state holds it, until disposed. A subagent or helper session (usually
		// enableLsp=false) must not switch the parent's later cold starts to private
		// servers. Re-applied live on `lsp.shared` changes; running clients keep
		// their transport until they exit or idle out.
		if (bindsProcessState) {
			const sharedLsp = holdSharedLsp(enableLsp && cfgLspShared.get(settings));
			disposeCallbacks.add(sharedLsp.release);
			if (enableLsp) {
				cfgLspShared.listen(session, shared => sharedLsp.set(shared));
			}
		}
		// Re-applied live on `mcp.shared` changes; attached servers stay where they
		// are until they are reconnected.
		if (sharedMcp && enableMCP) cfgMcpShared.listen(session, shared => sharedMcp.set(shared));

		// Start LSP warmup in the background so startup does not block on language server initialization.
		// With `lsp.lazy` (the default) the warmup is skipped: recognized servers are still discovered and
		// surfaced in the UI as "available", but cold-start on first use — the lsp tool or an edit/write
		// touching a matching file type — through `getOrCreateClient`.
		// Print/script invocations (`hasUI=false`) skip it regardless: they don't render the warmup status
		// indicator AND typically finish before LSP servers would have stabilized — warming them just spends
		// CPU parsing big `initialize` responses concurrently with the LLM stream consumer, jittering
		// perceived latency.
		// Turning `lsp.lazy` off mid-session kicks off the same warmup once.
		// `lsp.enabled: false` skips discovery and warmup entirely; `lspServers` stays undefined.
		let lspServers: CreateAgentSessionResult["lspServers"];
		if (enableLsp && cfgLspEnabled.get(settings) && options.hasUI) {
			const lspSourcePolicy = cfgOperatorLspSources.get(settings);
			const startupLspServers = discoverStartupLspServers(
				cwd,
				lspSourcePolicy,
				cfgLspLazy.get(settings) ? "available" : "connecting",
			);
			lspServers = startupLspServers;
			let lspWarmupStarted = false;
			const startLspWarmup = () => {
				if (lspWarmupStarted || startupLspServers.length === 0) return;
				lspWarmupStarted = true;
				for (const server of startupLspServers) server.status = "connecting";
				void (async () => {
					try {
						const result = await logger.time("warmupLspServers", warmupLspServers, cwd, lspSourcePolicy);
						const serversByName = new Map(result.servers.map(server => [server.name, server] as const));
						for (const server of startupLspServers) {
							const next = serversByName.get(server.name);
							if (!next) continue;
							server.status = next.status;
							server.fileTypes = next.fileTypes;
							server.error = next.error;
						}
						const event: LspStartupEvent = {
							type: "completed",
							servers: result.servers,
						};
						if (!cfgStartupQuiet.get(settings)) eventBus.emit(LSP_STARTUP_EVENT_CHANNEL, event);
					} catch (error) {
						const errorMessage = error instanceof Error ? error.message : String(error);
						logger.warn("LSP server warmup failed", { cwd, error: errorMessage });
						for (const server of startupLspServers) {
							server.status = "error";
							server.error = errorMessage;
						}
						const event: LspStartupEvent = {
							type: "failed",
							error: errorMessage,
						};
						if (!cfgStartupQuiet.get(settings)) eventBus.emit(LSP_STARTUP_EVENT_CHANNEL, event);
					}
				})();
			};
			if (cfgLspLazy.get(settings)) {
				cfgLspLazy.listen(session, lazy => {
					if (!lazy) startLspWarmup();
				});
			} else {
				startLspWarmup();
			}
		}

		const startMemoryBackend = async () => {
			const memoryBackend = await resolveMemoryBackend(settings);
			await memoryBackend.start({
				session,
				settings,
				modelRegistry,
				agentDir,
				taskDepth,
				parentHindsightSessionState: options.parentHindsightSessionState,
				parentMnemopiSessionState: options.parentMnemopiSessionState,
			});
		};
		// Skill mutations the auto-learn capture reports, batched into one notice per run: the capture
		// is detached from the UI, so without this a mint writes to disk with nothing visible.
		const skillMutations: string[] = [];
		let skillNoticeTimer: NodeJS.Timeout | undefined;
		const scheduleSkillNotice = () => {
			clearTimeout(skillNoticeTimer);
			// A short debounce collects the mutations of one capture turn before the single notice.
			skillNoticeTimer = setTimeout(() => {
				skillNoticeTimer = undefined;
				if (skillMutations.length === 0) return;
				const summary = skillMutations.splice(0);
				session.emitNotice("info", `${summary.join(", ")}.`, "auto-learn");
			}, 200);
		};

		const runAutoLearnCapture = createAutoLearnCaptureRunner({
			sourceAgent: agent,
			settings,
			primaryPromptCacheKey: model => session.getPromptCacheKeyForModel(model),
			captureTools: () =>
				AUTO_LEARN_TOOL_NAMES.map(name => session.getToolByName(name)).filter(
					(tool): tool is AgentTool => tool !== undefined,
				),
			onPayload,
			onResponse,
			// A stopped capture spent requests nobody saw; say why it ended.
			onCaptureStopped: stop => {
				const message =
					stop.reason === "turn-limit"
						? `Auto-learn capture stopped after ${stop.turns} model requests (autolearn.maxTurns).`
						: `Auto-learn capture stopped: it repeated ${stop.toolName} ${stop.count} times.`;
				session.emitNotice("info", message, "auto-learn");
			},
			// Auto-learn mints run on the detached capture agent, so their tool cards never reach the
			// UI. Surface the mutation as a session notice, the same out-of-band signal the TUI shows
			// for a background condition.
			onSkillMutated: mutation => {
				// One capture can mint several skills; collect them and announce once, so the single
				// status line lists every mutation instead of collapsing to the last.
				const verb =
					mutation.action === "create" ? "Created" : mutation.action === "update" ? "Updated" : "Deleted";
				skillMutations.push(`${verb} "${mutation.name}"`);
				scheduleSkillNotice();
			},
			routeHook: request => session.chooseReplayRoute(request),
			createAgent: captureOptions => {
				const captureModel = captureOptions.initialState?.model;
				const captureSessionId = captureOptions.sessionId;
				if (!captureModel || !captureSessionId) throw new Error("Auto-learn capture identity is incomplete");
				return new Agent({
					...captureOptions,
					cwd: sessionManager.getCwd(),
					cwdResolver: () => sessionManager.getCwd(),
					convertToLlm: convertToLlmFinal,
					transformContext: async messages => wrapSteeringForModel(restoreLeftOutTurns(messages)),
					// The capture uses the primary's chain, reminder placements and count-clamp image drops to match its
					// cached prompt. Its own forced count drops and byte-clamp drops stay out of the session's record.
					transformProviderContext: createTransformProviderContext(
						new DateCwdReminderInjector({
							...createSessionDateCwdReminderJournal(sessionManager),
							record: () => {},
						}),
						mainImageClamp.sideRequestClamp(),
					),
					temperature: agent.temperature,
					topP: agent.topP,
					topK: agent.topK,
					minP: agent.minP,
					presencePenalty: agent.presencePenalty,
					repetitionPenalty: agent.repetitionPenalty,
					serviceTierResolver: agent.serviceTierResolver,
					hideThinkingSummary: agent.hideThinkingSummary,
					maxRetryDelayMs: agent.maxRetryDelayMs,
					getToolContext: toolCall => toolContextStore.getContext(toolCall),
					streamFn: primaryStreamFn,
					transformToolCallArguments,
					prepareToolExecutionArguments,
					transformToolResult,
					sanitizeToolText,
					// No fallback resolver: only `learn`/`manage_skill` execute here (the rest are refused
					// copies), and the primary's resolver could reach main-session MCP tools.
					intentTracing: agent.intentTracing,
					intentDescription: agent.intentDescription,
					pruneToolDescriptions: agent.pruneToolDescriptions,
					dialect: resolveDialect(cfgToolsFormat.get(session.requestSettings), captureModel),
					abortOnFabricatedToolResult: cfgToolsAbortOnFabricatedResult.get(settings),
					appendOnlyContext: shouldEnableAppendOnlyContext(
						cfgProviderAppendOnlyContext.get(settings),
						captureModel,
					)
						? new AppendOnlyContextManager()
						: undefined,
				});
			},
		});

		// Auto-learn can immediately trigger a private capture after the first real
		// stop. When it is enabled at startup and a memory backend is selected,
		// install that backend's per-session state first so the capture turn's
		// `learn` tool observes the same initialized state as normal memory tools.
		// Other sessions keep memory startup in the background to preserve the
		// existing startup profile.
		//
		// The controller is installed for every top-level session and gates each
		// stop on the live `autolearn.enabled`, so enabling or disabling it
		// mid-session takes effect at the next stop; the tool registry reconciles
		// `learn`/`manage_skill` on the same setting, and captures resolve those
		// tools per run. The subscription lives for the session's lifetime; the
		// reference is intentionally discarded (the listener retains it).
		if (!restrictToolNames) {
			if (cfgAutolearnEnabled.get(settings) && taskDepth === 0) {
				await logger.time("startMemoryStartupTask", startMemoryBackend);
			} else {
				void logger.time("startMemoryStartupTask", startMemoryBackend);
			}
			if (taskDepth === 0) {
				new AutoLearnController({
					session,
					settings,
					capture: content => session.runAutolearnCapture(signal => runAutoLearnCapture(content, signal)),
				});
			}
		}

		// MCP manager wiring has two ownership models:
		//   * Single-slot callbacks (tools/prompts/resources changed) — exactly one
		//     owner per manager. When reusing a parent's manager (subagent path,
		//     see task/executor.ts), the parent already owns these slots so we
		//     MUST NOT overwrite them. Guarded by `!options.mcpManager`.
		//   * Notification listener — multi-listener by design. Every session with
		//     an MCP manager (fresh OR reused) needs its own bridge to its own
		//     `extensionRunner` so extensions loaded in that session receive frames.
		//     Guarded only by `mcpManager` (see the second `if` below).
		if (ownedMcpManager) {
			const ownedManager = ownedMcpManager;
			ownedMcpManager.setOnToolsChanged(async tools => {
				try {
					await session.refreshMCPTools(tools);
				} catch (error) {
					logger.warn("MCP tool refresh failed", {
						error: error instanceof Error ? error.message : String(error),
					});
				}
			});
			// Wire prompt refresh → rebuild MCP prompt slash commands
			ownedMcpManager.setOnPromptsChanged(serverName => {
				const promptCommands = buildMCPPromptCommands(ownedManager);
				session.setMCPPromptCommands(promptCommands);
				logger.debug("MCP prompt commands refreshed", { path: `mcp:${serverName}` });
			});
			const notificationDebounceTimers = new Map<string, Timer>();
			const clearDebounceTimers = () => {
				for (const timer of notificationDebounceTimers.values()) clearTimeout(timer);
				notificationDebounceTimers.clear();
			};
			// Cancel on dispose: the process-global postmortem list would otherwise pin
			// this closure's scope (and with it the whole session) forever.
			const unregisterDebounceCleanup = postmortem.register("mcp-notification-cleanup", clearDebounceTimers);
			disposeCallbacks.add(() => {
				clearDebounceTimers();
				unregisterDebounceCleanup();
			});
			ownedMcpManager.setOnResourcesChanged((serverName, uri) => {
				logger.debug("MCP resources changed", { path: `mcp:${serverName}`, uri });
				if (!cfgMcpNotifications.get(settings)) return;
				const debounceMs = cfgMcpNotificationDebounceMs.get(settings);
				const key = `${serverName}:${uri}`;
				const existing = notificationDebounceTimers.get(key);
				if (existing) clearTimeout(existing);
				notificationDebounceTimers.set(
					key,
					setTimeout(() => {
						notificationDebounceTimers.delete(key);
						// Re-check: user may have disabled notifications during the debounce window
						if (!cfgMcpNotifications.get(settings)) return;
						session.yieldQueue.enqueue<McpNotificationEntry>("mcp-notification", { serverName, uri });
					}, debounceMs),
				);
			});
			// Live resource subscribe/unsubscribe as `mcp.notifications` flips.
			cfgMcpNotifications.listen(session, enabled => ownedManager.setNotificationsEnabled(enabled));
		}

		if (mcpManager) {
			// Bridge server-initiated notifications to this session's extension
			// handlers. Multi-listener registration: fresh-manager and reused-manager
			// sessions both install their own listener here, so a subagent's
			// extensions get frames even though the parent owns the single-slot
			// tool/prompt/resource callbacks above. MCPManager fires known
			// list/update refreshes internally, then invokes all registered
			// listeners with (server, method, params) for every frame (including
			// server-custom methods). Two-layer buffering protects the startup
			// race: MCPManager buffers frames received before the first
			// `addNotificationListener` subscriber (drains here); ExtensionRunner
			// buffers frames received before `initialize()` and drains them on
			// init. Both drop-oldest under pressure at cap 100.
			unsubscribeMcpNotifications = mcpManager.addNotificationListener((server, method, params) => {
				void extensionRunner.emitMcpNotification({ server, method, params });
			});
			// postmortem.register returns a cancel function; capture it so explicit
			// session.dispose can remove this from the global list (see finally above).
			unregisterMcpPostmortem = postmortem.register("mcp-notification-listener-cleanup", () =>
				unsubscribeMcpNotifications?.(),
			);
		}

		if (ownedMcpManager) {
			// The owning session keeps project `.mcp.json` servers in step with
			// `mcp.enableProjectConfig` without a `/mcp reload`.
			const ownedMCPManager = ownedMcpManager;
			const owningSession = session;
			cfgMcpEnableProjectConfig.listen(owningSession, async enabled => {
				if (owningSession.isDisposed) return;
				await ownedMCPManager.reconcileProjectConfig(enabled);
				if (owningSession.isDisposed) return;
				await owningSession.refreshMCPTools(ownedMCPManager.getTools());
			});
		}

		if (ownedMcpManager && !deferMCPDiscoveryForUI) {
			const currentMcpManagerTools = ownedMcpManager.getTools();
			let sameMcpManagerTools = currentMcpManagerTools.length === initialMcpManagerTools.length;
			for (let i = 0; sameMcpManagerTools && i < currentMcpManagerTools.length; i++) {
				sameMcpManagerTools = currentMcpManagerTools[i] === initialMcpManagerTools[i];
			}
			if (!sameMcpManagerTools) {
				await session.refreshMCPTools(currentMcpManagerTools);
			}
		}

		if (deferredExtensionPaths.length > 0) {
			const forwardedPreparedExtensions = extensionsResult.preparedExtensions ?? [];
			const runtime = extensionsResult.runtime;
			session.setDeferredExtensionLoader(async () => {
				const loaded = await logger.time(
					"loadDeferredExtensions",
					loadExtensions,
					[...deferredExtensionPaths],
					cwd,
					eventBus,
					runtime,
				);
				const storage = settings.getStorage();
				if (storage) await recordStartupVerdicts(storage, loaded.extensions);
				for (const { path, error } of loaded.errors) logger.error("Failed to load extension", { path, error });
				for (const message of formatExtensionLoadNotifications(loaded.errors)) {
					session.emitNotice("warning", message, "extensions");
				}
				if (session.isDisposed) return;
				// Providers queue until the runner is initialized; drain them as session creation does.
				for (const { name, config, sourceId } of runtime.pendingProviderRegistrations.splice(0)) {
					modelRegistry.registerProvider(name, config, sourceId);
				}
				const deferredPrepared = loaded.preparedExtensions ?? [];
				const deferredPaths = boundExtensionPaths(loaded);
				forwardedPreparedExtensions.push(...deferredPrepared);
				extensionPaths.push(...deferredPaths);
				for (const prepared of deferredPrepared) forwardablePreparedExtensions.set(prepared.resolvedPath, prepared);
				forwardableExtensionPaths.push(...deferredPaths);
				await extensionRunner.sends.withHeld(async () => {
					await extensionRunner.addExtensions(loaded.extensions);
					await session.discoverStartupSkillPaths(loaded.extensions);
				});
			});
		}
		if (startDeferredMCPDiscovery) {
			const startDiscovery = startDeferredMCPDiscovery.bind(undefined, session);
			session.setPendingMCPDiscovery(options.deferInteractiveStartupWork ? startDiscovery : startDiscovery());
		}

		startupCleanup.move();
		return {
			session,
			extensionsResult,
			setToolUIContext,
			mcpManager: ownedMcpManager ?? (mcpManager instanceof MCPManager ? mcpManager : undefined),
			modelFallbackMessage,
			lspServers,
			startBackgroundModelDiscovery: startRuntimeDiscovery,
			hydrateDeferredModelCaches: fullStartupModelCaches === undefined ? hydrateFullStartupModelCaches : undefined,
			startDeferredInteractiveWork: options.deferInteractiveStartupWork
				? () => {
						if (session.isDisposed) return;
						session.startPendingMCPDiscovery();
						if (session.model) {
							prefetchCredentialUsage(session.model, options.providerSessionId ?? sessionManager.getSessionId());
						}
					}
				: undefined,
			eventBus,
			subagentEventBus,
		};
	} catch (error) {
		// A failed start hands the process snapshots back before its teardown disconnects its own MCP manager.
		processSnapshots?.release();
		try {
			await lspSession.dispose();
			if (hasSession) {
				// A failed start ends the session, not the process ({@link AgentSessionDisposeOptions.ownedJobsEnd}).
				await session.dispose({ ownedJobsEnd: "stop" });
				if (hasRegistered) unregisterUnlessParked();
			} else {
				if (hasRegistered) unregisterUnlessParked();
				if (asyncJobManager) {
					if (AsyncJobManager.instance() === asyncJobManager) {
						AsyncJobManager.setInstance(undefined);
					}
					await asyncJobManager.dispose({ timeoutMs: 3_000 });
				}
				await releaseComputerSessionsForOwner(evalKernelOwnerId);
				await disposeKernelSessionsByOwner(evalKernelOwnerId);
				await disposeVmContextsByOwner(evalKernelOwnerId);
				if (ownsAuthStorage) authStorage.close();
			}
		} catch (cleanupError) {
			logger.warn("Failed to clean up createAgentSession resources after startup error", {
				error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
			});
		}
		throw error;
	}
}
