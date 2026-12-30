/**
 * Subagent execution.
 *
 * Runs each subagent on its home thread (a pooled worker when worker mode is on, see
 * `../thread/services/executor`; else the calling thread) and forwards AgentEvents for
 * progress tracking.
 */

import * as fs from "node:fs/promises";
import path from "node:path";
import type { AgentEvent, AgentIdentity, AgentMessage, AgentTelemetryConfig } from "@oh-my-pi/pi-agent-core";
import { AgentBusyError, eventOrderOf, recordHandoff, resolveTelemetry } from "@oh-my-pi/pi-agent-core";
import type { Api, AssistantMessage, Model, ServiceTierByFamily, Usage } from "@oh-my-pi/pi-ai";
import { errorDisplayText } from "@oh-my-pi/pi-ai/error";
import { isCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import {
	countNewlines,
	isRecord,
	logger,
	popLoopPhase,
	postmortem,
	prompt,
	pushLoopPhase,
	sanitizeText,
	untilAborted,
} from "@oh-my-pi/pi-utils";
import {
	ASYNC_JOB_MANAGER_SHUTDOWN_REASON,
	AsyncJobCancelledError,
	AsyncJobError,
	type AsyncJobManagerApi,
	type AsyncJobRegistrationRef,
	type AsyncJobRunResult,
	NO_OWNER_CONVERSATION,
} from "../async";
import type { Rule } from "../capability/rule";
import type { EffectiveExtensionRoots } from "../capability/types";
import { ModelRegistry } from "../config/model-registry";
import { formatModelSelectorValue } from "@oh-my-pi/pi-tui/overlays/model-selector";
import {
	previewLine,
	replaceTabs,
	shortenToolArgumentPaths,
	TRUNCATE_LENGTHS,
} from "@oh-my-pi/pi-tui/render/render-utils";
import { type EditMode, getEditInputPaths } from "@oh-my-pi/pi-tui/tools/edit";
import {
	disabledProviderIds,
	enabledProviderModels,
	formatModelStringWithRouting,
	formatUnauthenticatedNamedModelsError,
	isSameServingRoute,
	type RequestedModelRoute,
	type RequestedModelRouting,
	resolveAgentAdvisorRolePattern,
	resolveAgentAdvisorSelection,
	resolveAgentPrewalkPattern,
	resolveConfiguredModelPatterns,
	resolveExplicitModelRole,
	resolveModelOverride,
	type ModelOverrideAuthResolution,
	resolveModelOverrideWithAuthFallback,
	resolveSpawnModelIdentity,
} from "../config/model-resolver";
import type { PromptTemplate } from "../config/prompt-templates";
import { resolveAgentServiceTierOverride, type ServiceTierInheritSettingValue } from "../config/service-tier";
import type { CompactionThresholdPair } from "../config/compaction-threshold";
import { type OAuthAccountPools, SessionAccountPoolScope } from "../config/account-pools";
import { Settings } from "../config/settings";

import type { EvalToolDescriptor } from "../eval/types";
import type { ToolPathWithSource } from "../extensibility/custom-tools";
import type { CustomTool } from "../extensibility/custom-tools/types";
import {
	type ExtensionPathEntry,
	type PreparedExtension,
	type PreparedExtensionInput,
	toExtensionPathEntry,
} from "../extensibility/extensions/types";
import { buildSkillPromptMessage, type Skill } from "../extensibility/skills";
import type { HindsightSessionStateApi } from "../hindsight/state";
import type { LocalProtocolOptions } from "../internal-urls";
import { ircBusReads, isInstanceChangedRefusal, wakeRelaySender } from "../irc/bus";
import {
	admissionOf,
	conversationOf,
	type OwnerConversation,
	REFUSED_REPORT_RESENDS,
	sendUnconfirmedOwnerReport,
} from "../irc/owner-report";
import type { IrcDeliveryReceipt, IrcSessionName } from "@oh-my-pi/pi-tui/tools/irc";
import type { MCPManagerApi, MCPToolGrant, MCPToolScope } from "../mcp/manager";
import type { MnemopiSessionStateApi } from "../mnemopi/state";
import subagentAsyncPendingTemplate from "../prompts/system/subagent-async-pending.md" with { type: "text" };
import submitReminderTemplate from "../prompts/system/subagent-yield-reminder.md" with { type: "text" };
import taskBudgetNoticeTemplate from "../prompts/tools/task-budget-notice.md" with { type: "text" };
import {
	type AdoptedReviver,
	AgentIdOwnedError,
	AgentLifecycleManager,
	type AgentReviveState,
	reclaimWaitText,
	spawnIdRefusal,
} from "../registry/agent-lifecycle";
import {
	AgentRegistry,
	type AgentRegistryApi,
	OUTPUT_FILE_EXTENSION,
	refInstanceId,
	SESSION_FILE_EXTENSION,
} from "../registry/agent-registry";
import { type CreateAgentSessionOptions, discoverAuthStorage } from "../sdk";
import { type SessionStoreMask, settingsStoreMask, storeMaskingOf } from "../secrets/session-store-mask";
import {
	type AgentSession,
	type AgentSessionEvent,
	isOwnRunEvent,
	type Prewalk,
	PromptDroppedError,
	type PromptOptions,
} from "../session/agent-session";
import { type AgentSessionHandle, isLocalAgentSession } from "../session/agent-session-handle";
import type { AgentSessionDisposeOptions } from "../session/agent-session-types";
import { type ArtifactManagerApi, writeArtifact } from "../session/artifacts";
import { ASYNC_RESULT_MESSAGE_TYPE } from "../session/async-job-delivery";
import type { AuthStorage } from "../session/auth-storage";
import { type CostCapRefusal, CostCapError, type CostGateApi } from "../session/cost-gate";
import {
	INTERRUPTED_TURN_ERROR,
	ownedJobsAbortReason,
	type RestoreSkippedCalls,
	type TurnAbortKind,
	turnAbortKind,
} from "../session/exit-diagnostics";
import { SKILL_PROMPT_MESSAGE_TYPE } from "../session/messages";
import { SessionManager, type SessionPersistenceView } from "../session/session-manager";
import { maskStoredData } from "../session/session-entry-mask";
import { artifactKey, defaultSessionStorage, type SessionStorage } from "../session/session-storage";
import { sessionMessagePersistenceKey } from "../session/turn-persistence";
import { truncateTail } from "@oh-my-pi/pi-tui/tools/streaming-output";
import {
	AUTO_THINKING,
	assertModelSupportsEffortCeiling,
	type ConfiguredThinkingLevel,
	clampThinkingLevelToCeiling,
	prewalkWouldBeNoop,
	resolveTaskEffortLevel,
	type TaskEffort,
} from "@oh-my-pi/pi-tui/thinking";
import type { ContextFileEntry, ToolSession } from "../tools";
import { resolveEvalBackends } from "../tools/eval-backends";
import { isIrcEnabled } from "../irc/messaging";
import { normalizeSchema } from "../tools/jtd-to-json-schema";
import { buildOutputValidator, summarizeValidationFailure } from "../tools/output-schema-validator";
import { ToolAbortError } from "../tools/tool-errors";
import { resetYieldTurnState } from "../tools/yield";
import { type EventBus, emitSubagentFrame } from "../utils/event-bus";
import { trackLateCleanup } from "../utils/late-cleanup";
import { isMainThread } from "../thread/identity";
import { runFollowUpTurnOnHome, runSubprocessPlaced } from "../thread/executor-routing";
import { fromWireSignal, toWireSignal } from "../thread/services/async-jobs-protocol";
import { existingSubagentWorkerPool, subagentWorkerPool } from "../thread/subagent-worker";
import { buildNamedToolChoice } from "../utils/tool-choice";
import type { WorkspaceTree } from "../workspace-tree";
import { isCompletionProbeEnabled, startCompletionProbe } from "./completion-probe";
import { appendToolResult, createTaskWidgetInputs, TOOLS_SOURCE_LABEL } from "./widget-inputs";
import { TextTap } from "../job-widgets/text-tap";
import { TOOLS_SOURCE_ID } from "../job-widgets/types";
import { attributeSubagentError } from "./error-attribution";
import { generateTaskLabel } from "./label";
import { resolveAgentPrewalkDefault } from "./prewalk";
import { isReadOnlyAgent } from "./read-only-policy";
import { formatTaskResultSummary } from "./result-summary";
import { errorClassOf, errorTextOf, logSubagentRunDeath, newSubagentLaunchToken } from "./run-death";
import { subprocessToolRegistry } from "./subprocess-tool-registry";
import {
	evalToolDescriptor,
	SPAWN_LIVE_INPUT_NAMES,
	type SpawnSpecInputs,
	type SubagentSpawnSpec,
	spawnSpecFromSpawn,
} from "./spawn-spec";
import { reviveWarmSubagent, type WarmReviveCache, type WarmReviveState, warmReviveState } from "./subagent-revive";
import {
	buildSubagentSession,
	perCallDispatchAssertion,
	type SubagentBuildModel,
	type SubagentLaunchInputs,
	type SubagentLiveInputs,
	spawnerLiveInputs,
} from "./subagent-session-options";
import {
	captureSubagentSettings,
	compactionThresholdSettings,
	createSubagentSettings,
	inheritedSubagentServiceTiers,
	kRootCompactionThresholds,
	type RootCompactionThresholds,
	type SubagentChainSettings,
	type SubagentOverlayOverrides,
	storedSpawnSettings,
	withoutCredentialSettings,
} from "./subagent-settings";
import type { WorkPoolYieldItem } from "./workpool-yield";
import {
	type AgentDefinition,
	MAX_OUTPUT_BYTES,
	MAX_OUTPUT_LINES,
	type SubagentLifecycleEvent,
	TASK_SUBAGENT_EVENT_CHANNEL,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "./types";
import type { PreparedSeanceSession } from "./seance";
import {
	type AgentProgress,
	type SingleResult,
	type StructuredSubagentOutput,
	type StructuredSubagentSchemaMode,
	type StructuredSubagentSchemaSource,
	type TaskToolDetails,
	type YieldItem,
} from "@oh-my-pi/pi-tui/tools/task";
import { yieldSectionShapes } from "./yield-assembly";
import { assertPerCallModelApproved, PerCallModelError, type PerCallModelGrants } from "./model-approval";
import { assembleYieldResult } from "@oh-my-pi/pi-tui/tools/task-yield-assembly";
import {
	cfgTaskPrewalk,
	cfgTaskAgentPrewalk,
	cfgTaskMaxEffort,
	cfgTaskSoftRequestBudgetNotice,
	cfgTaskSoftRequestBudget,
	cfgTaskAgentSoftRequestBudget,
	cfgTaskAgentIdleTtlMs,
	cfgTaskMaxRuntimeMs,
	cfgTaskMaxRecursionDepth,
	cfgTaskAgentAdvisor,
	cfgTaskNamedModelFallback,
} from "./settings";
import { cfgRetryFallbackChains } from "../session/settings";
import { cfgDisabledProviders } from "../config/model-settings";
import { getRetryFallbackRole, installRetryFallbackRole } from "../session/retry-fallback-chains";

export type { YieldItem } from "@oh-my-pi/pi-tui/tools/task";
export { collectIrcPeerRoster, type IrcPeerRosterData, type IrcPeerRosterRow } from "./subagent-session-options";
export {
	compactionThresholdSettings,
	createSubagentSettings,
	type RootCompactionThresholds,
} from "./subagent-settings";

const TASK_ABORT_CLEANUP_GRACE_MS = 10_000;

/**
 * Soft per-agent request budgets (assistant requests per run). Crossing the
 * budget injects a wrap-up steering notice (`task.softRequestBudgetNotice`,
 * on by default). At 1.5x the budget the free-running turn is stopped and the
 * agent is driven to one forced final `yield` so partial findings come back
 * as a real report; only if it still refuses to yield within
 * {@link BUDGET_STOP_GRACE_REQUESTS} more requests is the run hard-aborted.
 * Entries are ceilings, not fixed values: the `default` key applies to agents
 * without an explicit entry, and the `task.softRequestBudget` setting can only
 * lower an agent's budget, never raise it above its bundled entry (0 disables
 * the guard entirely). An agent's `task.agentSoftRequestBudget` entry replaces
 * both.
 */
export const SOFT_REQUEST_BUDGET: Record<string, number> = {
	scout: 100,
	sonic: 100,
	default: 200,
};

/**
 * Resolves the effective soft request budget for an agent. Its exact-name
 * `task.agentSoftRequestBudget` entry wins as given (0 disables its guard).
 * Otherwise the configured `task.softRequestBudget` and the agent's bundled
 * entry are both upper bounds, so the tighter one wins; a configured budget of
 * 0 disables the guard regardless of the bundled entry.
 */
export function resolveSoftRequestBudget(
	agentName: string,
	configuredBudget: number,
	agentBudgets: Readonly<Record<string, number | null>> = {},
): number {
	const agentBudget = agentBudgets[agentName];
	if (typeof agentBudget === "number") return agentBudget;
	const normalized = Math.max(0, Math.trunc(configuredBudget));
	if (normalized === 0) return 0;
	return Math.min(normalized, SOFT_REQUEST_BUDGET[agentName] ?? normalized);
}

/** `agentName`'s soft request budget and notice switch from `settings`: every run, wake, revival and workpool turn. */
export function softRequestBudgetFor(
	agentName: string,
	settings: Settings,
): { softRequestBudget: number; softRequestBudgetNotice: boolean } {
	return {
		softRequestBudget: resolveSoftRequestBudget(
			agentName,
			Number(cfgTaskSoftRequestBudget.get(settings)) || 0,
			cfgTaskAgentSoftRequestBudget.get(settings),
		),
		softRequestBudgetNotice: cfgTaskSoftRequestBudgetNotice.get(settings),
	};
}

/** Extra requests allowed after a budget stop for the forced yield to land before the run is hard-aborted. */
export const BUDGET_STOP_GRACE_REQUESTS = 5;

/** The result text of a launch cancelled before its subagent started. */
export const CANCELLED_BEFORE_START = "Cancelled before start";

/** Steering notice injected when a subagent crosses its soft request budget. */
export function buildBudgetNotice(requests: number, budget: number): string {
	return prompt.render(taskBudgetNoticeTemplate, { requests, budget, stopThreshold: Math.ceil(budget * 1.5) });
}

/** Flatten whitespace and clip salvage text for the cancelled-child summary line. */
function formatSalvageSnippet(text: string, maxLength = 500): string {
	const flattened = text.replace(/\s+/g, " ").trim();
	return flattened.length > maxLength ? `${flattened.slice(0, maxLength - 1)}…` : flattened;
}

/** Agent event types to forward for progress tracking. */
const agentEventTypes = new Set<AgentEvent["type"]>([
	"agent_start",
	"agent_end",
	"turn_start",
	"turn_end",
	"message_start",
	"message_update",
	"message_end",
	"tool_execution_start",
	"tool_execution_update",
	"tool_execution_end",
]);

const isAgentEvent = (event: AgentSessionEvent): event is AgentEvent =>
	agentEventTypes.has(event.type as AgentEvent["type"]);

function normalizeModelPatterns(value: string | string[] | undefined): string[] {
	if (!value) return [];
	if (Array.isArray(value)) {
		return value.map(entry => entry.trim()).filter(Boolean);
	}
	return value
		.split(",")
		.map(entry => entry.trim())
		.filter(Boolean);
}

/** Session-scoped role owning subagent `id`'s retry fallback chain; cold revival reinstalls it under this name. */
export function subagentRetryFallbackRole(id: string): string {
	return `subagent:${id}`;
}

interface SubagentRetryFallbackCandidate {
	model: Model<Api>;
	selector: string;
}

function resolveSubagentRetryFallbackCandidates(
	modelPatterns: string[],
	modelRegistry: ModelRegistry,
	settings: Settings,
): SubagentRetryFallbackCandidate[] {
	const candidates: SubagentRetryFallbackCandidate[] = [];
	const seen = new Set<string>();
	const disabledProviders = new Set(cfgDisabledProviders.get(settings));
	for (const pattern of modelPatterns) {
		const resolved = resolveModelOverride([pattern], modelRegistry, settings);
		if (!resolved.model) continue;
		if (disabledProviders.has(resolved.model.provider)) continue;
		const selector = resolved.explicitThinkingLevel
			? formatModelSelectorValue(formatModelStringWithRouting(resolved.model), resolved.thinkingLevel)
			: formatModelStringWithRouting(resolved.model);
		if (seen.has(selector)) continue;
		seen.add(selector);
		candidates.push({ model: resolved.model, selector });
	}
	return candidates;
}

interface SubagentRetryFallback {
	chain: string[];
	fromParent?: true;
}

/**
 * Use the parent's routed list after the child model, including an empty
 * suffix. When no route matches, a single selector takes the configured
 * alias or default fallback entries.
 */
function resolveSubagentInheritedRetryFallbackChain(args: {
	settings: Settings;
	modelRegistry: ModelRegistry;
	role: string | undefined;
	configuredPatterns: string[];
	model: Model<Api> | undefined;
	parentRoutes?: readonly RequestedModelRoute[];
}): SubagentRetryFallback | undefined {
	const { settings, modelRegistry, role, configuredPatterns, model, parentRoutes } = args;
	const disabledProviders = new Set(cfgDisabledProviders.get(settings));
	const requestedSelector = configuredPatterns[0];
	if (parentRoutes && requestedSelector) {
		// A deferred startup still asks for its first selector. Match it in the
		// child's catalog before moving any inherited routes into the startup list.
		const current =
			model ??
			resolveModelOverride([requestedSelector], modelRegistry, settings).model ??
			resolveSpawnModelIdentity(requestedSelector, modelRegistry);
		if (current) {
			const identity = formatModelStringWithRouting(current);
			const currentIndex = parentRoutes.findIndex(route => route.identity === identity);
			const start =
				currentIndex >= 0
					? currentIndex
					: parentRoutes.findIndex(
							route =>
								route.identity === requestedSelector &&
								route.provider === current.provider &&
								route.modelId === current.id,
						);
			if (start >= 0) {
				const chain = parentRoutes
					.slice(start + 1)
					.filter(route => !disabledProviders.has(route.provider))
					.map(route => route.selector);
				return { chain, fromParent: true };
			}
		}
	}
	if (configuredPatterns.length !== 1) return undefined;
	const configuredChains = cfgRetryFallbackChains.get(settings);
	const fallbackChain = (role !== undefined ? configuredChains?.[role] : undefined) ?? configuredChains?.default;
	if (!Array.isArray(fallbackChain) || !fallbackChain.every(entry => typeof entry === "string")) {
		return undefined;
	}
	return {
		chain: fallbackChain.filter(entry => {
			const resolved = resolveModelOverride([entry], modelRegistry, settings);
			return !resolved.model || !disabledProviders.has(resolved.model.provider);
		}),
	};
}

function installSubagentRetryFallbackChain(args: {
	settings: Settings;
	id: string;
	candidates: SubagentRetryFallbackCandidate[];
	fallback?: SubagentRetryFallback;
	model: Model<Api> | undefined;
}): string | undefined {
	const { settings, id, candidates, fallback, model } = args;
	if (!model || candidates.length === 0) return undefined;

	const identity = formatModelStringWithRouting(model);
	const selectedIndex = candidates.findIndex(candidate => formatModelStringWithRouting(candidate.model) === identity);
	if (selectedIndex < 0) return undefined;
	const fallbackSelectors = candidates.slice(selectedIndex + 1).map(candidate => candidate.selector);
	const fallbackChain = fallback?.fromParent || fallbackSelectors.length === 0 ? fallback?.chain : fallbackSelectors;
	if (!Array.isArray(fallbackChain) || !fallbackChain.every(entry => typeof entry === "string")) {
		return undefined;
	}

	const role = subagentRetryFallbackRole(id);
	installRetryFallbackRole(settings, role, { primary: candidates[selectedIndex].selector, chain: fallbackChain });
	return role;
}

/** Options for subagent execution */
export interface ExecutorOptions {
	cwd: string;
	/** Cost gate of the parent session tree; the subagent's requests count toward it. */
	costGate?: CostGateApi;
	/** Additional workspace directories to seed on the subagent session (multi-root). */
	additionalDirectories?: string[];
	/** Exact provider credential resolver inherited from the parent session. */
	getApiKey?: CreateAgentSessionOptions["getApiKey"];
	/** Parent session's manager; the child and its revived turns use this exact delivery scope. */
	asyncJobManager?: AsyncJobManagerApi;
	/** Parent session whose stored credential affinities seed the child session. */
	credentialSourceSessionId?: string;
	worktree?: string;
	agent: AgentDefinition;
	task: string;
	assignment?: string;
	preparedSession?: PreparedSeanceSession;
	/** Shared background from the task call (`task.batch`), rendered into the subagent's system prompt. */
	context?: string;
	/**
	 * The session's active overall plan, handed off so subagents spawned during
	 * plan execution share the same plan context as the main agent. Omitted when
	 * the session did not start with a plan (or while plan mode is still active).
	 */
	planReference?: { path: string; content: string };
	/** Pre-set UI label (e.g. eval bridge label). When absent, a tiny-model label is generated from the assignment. */
	description?: string;
	index: number;
	id: string;
	/**
	 * Session-instance id the spawn's session starts with, fixed by its launch before it started
	 * (`session/session-instance.ts`); omitted, the session's creation fixes it.
	 */
	agentInstanceId?: string;
	/**
	 * Token of the launch reservation of {@link id} the caller holds (the isolation runner's; see
	 * {@link AgentRegistryApi.reserveLaunch}). The run confirms it instead of reserving the id, and leaves its release
	 * to the caller.
	 */
	launchReservation?: string;
	/**
	 * Token of the death watch the thread that placed this run holds ({@link watchSubagentRunDeath}):
	 * the run's death line carries it, so the placing thread knows this launch was already named.
	 */
	launchToken?: string;
	parentToolCallId?: string;
	/**
	 * The parent's top-level tool call this spawn was requested under: the `task` call, or the
	 * `eval` call whose cell made it (a bridged `tool.task`, `agent()`, a work pool's worker).
	 * Recorded in the child's `session_init` so `omp --restore` can tell which cut-off call
	 * started a subagent it relaunches.
	 */
	spawnCallId?: string;
	/**
	 * Spawn runs as a detached background job (parent turn not blocked on it).
	 * Rides the subagent lifecycle/progress payloads so HUD-style surfaces can
	 * skip spawns the transcript already renders inline. See
	 * {@link SubagentLifecyclePayload.detached}.
	 */
	detached?: boolean;
	modelOverride?: string | string[];
	/** Explicit pre-expansion model role alias selected for this run. */
	modelRole?: string;
	/** {@link modelOverride} is the parent session's model: no request, override or agent definition named one. */
	modelInherited?: true;
	/** The parent's ordered model routes and the policy that bounds their use. */
	inheritedModelRouting?: RequestedModelRouting;
	/** Extension routing note for the chosen model; surfaced as `resolvedModelRoute`. */
	modelRoute?: string;
	/**
	 * Active model selector of the parent session, used as an auth-aware fallback
	 * if the resolved subagent model has no working credentials. See #985.
	 */
	parentActiveModelPattern?: string;
	/** Set for a per-call `model`; every model the child sends to must stay approved by these grants. */
	perCallModelGrants?: PerCallModelGrants;
	thinkingLevel?: ConfiguredThinkingLevel;
	/** Caller-requested coarse effort (`lo`/`med`/`hi`); maps onto the resolved model's supported thinking range and wins over {@link thinkingLevel}. */
	effort?: TaskEffort;
	/** Caller's description of how open-ended the work is; rides the initial prompt into the child's `auto` thinking classifier. */
	solutionSpace?: string;
	/**
	 * `false` = the child has no `yield` tool and its final assistant message is
	 * the result (`task.structured` off); callers then supply no {@link outputSchema}.
	 * Default `true`.
	 */
	structured?: boolean;
	/** Schema used to validate the final structured completion. */
	outputSchema?: unknown;
	/** Enforcement policy for {@link outputSchema}; defaults to legacy permissive behavior. */
	outputSchemaMode?: StructuredSubagentSchemaMode;
	/** Origin of the selected schema, preserved in {@link SingleResult.structuredOutput}. */
	outputSchemaSource?: StructuredSubagentSchemaSource;
	/**
	 * Caller supplied a schema that supersedes the agent's native output prompt.
	 * Eval `agent(..., schema=...)` sets this so built-in agents ignore stale yield labels.
	 */
	outputSchemaOverridesAgent?: boolean;
	/** Parent task recursion depth (0 = top-level, 1 = first child, etc.) */
	taskDepth?: number;
	/**
	 * Override the `task.maxRuntimeMs` wall-clock cap for this run. When provided
	 * it wins over the settings value; `0` disables the per-subagent wall-clock
	 * limit entirely. Used by the eval `agent()` bridge, whose parent cell
	 * watchdog is already suspended for the call's duration.
	 */
	maxRuntimeMs?: number;
	/** Include IRC only when the invocation policy permits collaboration. */
	enableIrc?: boolean;
	enableLsp?: boolean;
	/**
	 * Enable MCP capabilities for this child. `false` suppresses both inherited
	 * MCP proxy tools and session MCP discovery; it never consults the
	 * process-global MCP manager. Defaults to `true`.
	 */
	enableMCP?: boolean;
	/** Kernel-defined tools explicitly exposed by the parent eval session. */
	customTools?: CustomTool[];
	/**
	 * Descriptors of the eval tools in {@link customTools}, as plain data for the spawn spec. Set where
	 * the tools cross into a worker as views; a spawn on the creating thread looks them up instead.
	 */
	customToolDescriptors?: EvalToolDescriptor[];
	/** Workpool items accepted by the child yield tool during this turn. */
	workPoolYieldItems?: WorkPoolYieldItem[];
	/**
	 * Limit the child to its explicit host tool names and the required yield
	 * tool, suppressing discovered and always-included capabilities.
	 */
	restrictToolNames?: boolean;
	signal?: AbortSignal;
	onProgress?: (progress: AgentProgress) => void;
	/** Receives each tool call the subagent finishes, with its result text; feeds the task job's widget. */
	onToolResult?: (result: SubagentToolResult) => void;
	/**
	 * Runs each time the lifecycle parks the finished subagent: the run lets go of the widget text it kept
	 * while the agent was live (`AdoptOptions.onPark` in `registry/agent-lifecycle.ts`).
	 */
	onPark?: () => void;
	/**
	 * Epochs (ms, `Date.now()`) bracketing the concurrency-semaphore wait:
	 * `invokedAt` is stamped at the spawn boundary before `acquire()`,
	 * `acquiredAt` immediately after. {@link runSubprocess} reports true queue
	 * wait (`acquiredAt - invokedAt`) and pre-run setup (`startTime - acquiredAt`)
	 * separately in the launch-timing debug log. Undefined for callers that
	 * bypass the semaphore path.
	 */
	invokedAt?: number;
	acquiredAt?: number;
	sessionFile?: string | null;
	/**
	 * Storage the child's transcript is opened in, read from, and revived from:
	 * the parent session's (`sessionTreeStorage` in session/session-storage.ts). Omitted: the
	 * default session storage.
	 */
	sessionStorage?: SessionStorage;
	persistArtifacts?: boolean;
	artifactsDir?: string;
	/**
	 * Whether `<artifactsDir>/<id>.jsonl` is a path this spawn's caller made for a transcript that starts now: this
	 * spawn's own allocation from `AgentOutputManager`, which took every id already in that directory, so no
	 * session is stored there. The child's session then opens without reading that path and without waiting for
	 * its header to be stored (`SessionManager.open`'s `fresh`). A caller that names an id of its own (a direct
	 * `runSubprocess`, a revive, an id another spawn allocated) leaves it unset, and the child's session opens as
	 * it always has.
	 *
	 * The child's header is then as durable as its first entry: a flush or a close that resolves has stored both,
	 * while a `process.exit()`, a signal or a crash in the milliseconds before the first write lands loses the
	 * header and any entry recorded with it. The executor's own run flushes, so a subagent that ran at all keeps
	 * its transcript; one whose process dies inside that window leaves none, where it would have left a
	 * header-only transcript before.
	 */
	newTranscript?: boolean;
	eventBus?: EventBus;
	subagentEventBus?: EventBus;
	contextFiles?: ContextFileEntry[];
	noContextFiles?: boolean;
	skills?: readonly Skill[];
	promptTemplates?: PromptTemplate[];
	workspaceTree?: WorkspaceTree;
	/** Parent-discovered rules, forwarded to skip rule discovery in the subagent. */
	rules?: Rule[];
	/**
	 * Parent session's live extension-root policy. Forwarded separately from
	 * `preloadedExtensionPaths`, which only controls extension module loading.
	 */
	extensionRoots?: () => EffectiveExtensionRoots;
	/**
	 * Parent's discovered extension source paths, each with its scope; a bare path is read as `explicit`. Forwarded
	 * to skip the extension FS scan in the subagent; the subagent then re-binds each
	 * extension against its own `ExtensionAPI` (cwd, eventBus, runtime).
	 */
	preloadedExtensionPaths?: (string | ExtensionPathEntry)[];
	/** Parent-imported extension factories rebound to the child runtime; one with no `scope` is read as `explicit`. */
	preloadedPreparedExtensions?: readonly PreparedExtensionInput[];
	/**
	 * Parent's discovered custom-tool source paths. Forwarded to skip the
	 * `.omp/tools/` FS scan in the subagent; the subagent then re-binds each
	 * tool against its own `CustomToolAPI` (cwd, exec, pushPendingAction, UI).
	 */
	preloadedCustomToolPaths?: ToolPathWithSource[];
	mcpManager?: MCPManagerApi;
	/** The spawning session's view of {@link mcpManager}; the child's view starts from it. */
	mcpToolScope?: MCPToolScope;
	/** User-authorized model agents available to this child and its descendants. */
	inheritedSessionAgents?: CreateAgentSessionOptions["inheritedSessionAgents"];
	authStorage?: AuthStorage;
	modelRegistry?: ModelRegistry;
	settings?: Settings;
	/**
	 * Parent session's live per-family service tiers, the source of truth for a
	 * subagent whose `tier.subagent` is `"inherit"`. `null` = the parent
	 * explicitly has no tier (e.g. `/fast off`); omitted = no live session, so
	 * inherit falls back to the subagent's configured `tier.*` settings.
	 */
	parentServiceTier?: ServiceTierByFamily | null;
	/**
	 * Exact-name `task.agentServiceTierOverrides` entry that task/eval dispatch
	 * resolved for this agent, applied after model resolution. Spawns that keep
	 * `tier.subagent` (Vibe workers) omit it.
	 */
	serviceTierOverride?: ServiceTierInheritSettingValue;
	/** Exact-name `task.agentCompactionThresholdOverrides` pair selected by dispatch. */
	compactionThresholdOverride?: CompactionThresholdPair;
	/** Exact-name `task.agentAccountPools` entry selected by dispatch; see `CreateAgentSessionOptions.oauthAccountPools`. */
	oauthAccountPools?: OAuthAccountPools;
	/** Override local:// protocol options so subagent shares parent's local:// root */
	localProtocolOptions?: LocalProtocolOptions;
	/**
	 * Parent session's ArtifactManager. Subagent adopts it so artifact IDs are
	 * unique across the whole agent tree and all artifacts land in the parent's
	 * artifacts directory (no per-subagent subdir).
	 */
	parentArtifactManager?: ArtifactManagerApi;
	parentHindsightSessionState?: HindsightSessionStateApi;
	parentMnemopiSessionState?: MnemopiSessionStateApi;
	/**
	 * Parent agent's OpenTelemetry configuration. When defined, the subagent's
	 * loop is started with the same tracer/hooks but its own agent identity
	 * stamped, so its `invoke_agent` / `chat` / `execute_tool` spans appear as
	 * a sub-tree under the parent's active `execute_tool task` span. A
	 * `handoff` span is emitted on dispatch to mark the parent → subagent
	 * transition explicitly.
	 */
	parentTelemetry?: AgentTelemetryConfig;
	/**
	 * Skill names to autoload via sendCustomMessage before the first prompt.
	 * Names, not resolved `Skill` objects: the child's `resources_discover`
	 * (post-`session_start`) can replace a same-named inherited skill or
	 * contribute one the parent never had, so resolution must happen against
	 * `session.skills` *after* startup discovery, not in the spawner.
	 */
	autoloadSkillNames?: string[];
	/**
	 * Merge the child session's own `resources_discover` skill contributions
	 * into a supplied `skills` snapshot. Internal spawners forwarding a parent
	 * snapshot for perf set this true; direct SDK callers default to false so
	 * a deliberately curated snapshot stays fixed (released semantics).
	 */
	mergeDiscoveredSkillPaths?: boolean;
	/**
	 * Skills to autoload via sendCustomMessage before the first prompt.
	 * Released SDK surface (predates {@link autoloadSkillNames}); each entry
	 * is re-resolved by name against `session.skills` after startup
	 * `resources_discover`, falling back to the provided object when the
	 * session has no skill of that name — so SDK callers can still inject
	 * skills the session never discovered.
	 */
	autoloadSkills?: Skill[];
	/**
	 * Registry id of the spawning agent, recorded as this subagent's parent.
	 * Forwarded verbatim to the SDK; the executor never derives it (the spawner
	 * passes its own `getAgentId()`).
	 */
	parentAgentId?: string;
	/**
	 * The conversation of the spawning agent that spawned this subagent, read from that conversation's own session
	 * at spawn. A wake turn counts it as an asker of the subagent's reports for as long as it holds the parent's
	 * name ({@link IrcWakeTurnMonitorOptions.spawner}).
	 */
	spawner?: OwnerConversation;
	/**
	 * Id of the main session whose subagent tree this spawn joins: the spawning session's own when it is the main
	 * one, else the root it was spawned under. Recorded on the agent's registry record (`history.rootSessionId`), where
	 * the status line's subagent cost finds it, and handed to its session for its own spawns. Absent: nothing is
	 * recorded, and the agent's transcript places it.
	 */
	rootSessionId?: string;
	/** Same-type siblings share a cache route without sharing conversation state. */
	parentPromptCacheKey?: string;
	/**
	 * Keep the finished subagent addressable in the registry for IRC/revival.
	 * Defaults to true. Eval bridge agents are programmatic one-shot helpers and
	 * set this false so disposal unregisters them instead of leaving idle peers.
	 */
	keepAlive?: boolean;
	/**
	 * Internal ownership handoff for cleanup that outlives the visible Task result. It may be called again
	 * (`runIsolatedSubprocess` hands on a release of the agent that goes on after its run's end too); each completion
	 * ends only after the ones before it, so waiting for the last one waits for every one handed on.
	 */
	onCleanupDeferred?: (completion: Promise<void>) => void;
	/**
	 * Releases resources retained for a kept-alive agent when its lifecycle ends. The run's own
	 * `finalizeSubagentLifecycle` calls it, and awaits it when it adopts nothing, before the run's end goes
	 * on; the agent lifecycle may call it while that end still runs. A hook for a resource that end still
	 * uses holds its work until the end is done (`releaseAfterRunEnd`).
	 */
	onRelease?: () => Promise<void>;
	/**
	 * Takes over releasing the run's IRC wake hold (see `AgentSession.holdIrcWakes`),
	 * for a caller that must finish with the agent's workspace before a held
	 * message wakes a turn in it. Without it the hold ends once the result is published.
	 */
	deferIrcWakeRelease?: (release: () => void) => void;
	/** Internal cleanup grace override for deterministic lifecycle tests. */
	cleanupGraceMs?: number;
}

/**
 * {@link ExecutorOptions} as {@link runSubprocess} passes them on, to a worker or to this thread's build: each
 * extension input is its entry, with its scope (see {@link toExtensionPathEntry}).
 */
export interface SubagentRunOptions extends Omit<
	ExecutorOptions,
	"preloadedExtensionPaths" | "preloadedPreparedExtensions"
> {
	preloadedExtensionPaths?: ExtensionPathEntry[];
	preloadedPreparedExtensions?: readonly PreparedExtension[];
}

function parseStringifiedJson(value: unknown): unknown {
	if (typeof value !== "string") return value;
	const trimmed = value.trim();
	if (!trimmed) return value;
	if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return value;
	try {
		return JSON.parse(trimmed);
	} catch {
		return value;
	}
}

function previewOffendingData(value: unknown, maxLength = 500): string {
	let serialized: string;
	try {
		serialized = JSON.stringify(value) ?? "null";
	} catch {
		serialized = String(value);
	}
	return serialized.length > maxLength ? `${serialized.slice(0, maxLength)}…` : serialized;
}

function tryParseJsonOutput(text: string): unknown | undefined {
	const trimmed = text.trim();
	if (!trimmed) return undefined;
	try {
		return JSON.parse(trimmed);
	} catch {
		return undefined;
	}
}

function extractCompletionData(parsed: unknown): unknown {
	if (!parsed || typeof parsed !== "object") return parsed;
	const record = parsed as Record<string, unknown>;
	if ("data" in record) {
		return record.data;
	}
	return parsed;
}

function resolveFallbackCompletion(rawOutput: string, outputSchema: unknown): { data: unknown } | null {
	const parsed = tryParseJsonOutput(rawOutput);
	if (parsed === undefined) return null;
	const candidate = parseStringifiedJson(extractCompletionData(parsed));
	if (candidate === undefined) return null;
	const { validator, error } = buildOutputValidator(outputSchema);
	if (error) return null;
	if (validator && !validator.validate(candidate).success) return null;
	return { data: candidate };
}

interface FinalizeSubprocessOutputArgs {
	rawOutput: string;
	exitCode: number;
	stderr: string;
	doneAborted: boolean;
	signalAborted: boolean;
	yieldItems?: YieldItem[];
	outputSchema: unknown;
	outputSchemaMode?: StructuredSubagentSchemaMode;
	outputSchemaSource?: StructuredSubagentSchemaSource;
	lastAssistantText?: string;
	/** The structured result protocol was not submitted. */
	missingYield?: "initial" | "wake";
	/** `false` = no `yield` tool: `rawOutput` is the final assistant message, returned verbatim. Default `true`. */
	structured?: boolean;
}

interface FinalizeSubprocessOutputResult {
	rawOutput: string;
	exitCode: number;
	stderr: string;
	abortedViaYield: boolean;
	hasYield: boolean;
	missingYield?: "initial" | "wake";
	structuredOutput?: StructuredSubagentOutput;
}
export const SUBAGENT_WARNING_SCHEMA_OVERRIDDEN =
	"SYSTEM WARNING: Subagent exhausted schema-retry budget; result was accepted despite failing the output schema.";
export const SUBAGENT_WARNING_NULL_YIELD = "SYSTEM WARNING: Subagent called yield with null data.";
export const SUBAGENT_WARNING_MISSING_YIELD =
	"SYSTEM WARNING: Subagent exited without calling yield tool after 3 reminders.";
export const SUBAGENT_WARNING_MISSING_YIELD_WAKE = "SYSTEM WARNING: Structured subagent replied without calling yield.";
export const SUBAGENT_WARNING_EMPTY_MESSAGE = "SYSTEM WARNING: Subagent ended without a final message.";

/** Build a schema_violation outcome — surfaced as a non-zero exit so callers treat it as a failure. */
function buildSchemaViolationOutcome(
	failure: { message: string; missingRequired: string[] },
	data: unknown,
): { rawOutput: string; stderr: string; exitCode: number } {
	const missing = failure.missingRequired;
	const headline =
		missing.length > 0
			? `schema_violation: missing required fields: ${missing.join(", ")}`
			: `schema_violation: ${failure.message}`;
	const payload = {
		error: "schema_violation",
		message: failure.message,
		missingRequired: missing,
		data: previewOffendingData(data),
	};
	let rawOutput: string;
	try {
		rawOutput = JSON.stringify(payload, null, 2);
	} catch {
		rawOutput = `{"error":"schema_violation","message":${JSON.stringify(headline)}}`;
	}
	return { rawOutput, stderr: headline, exitCode: 1 };
}

export function finalizeSubprocessOutput(args: FinalizeSubprocessOutputArgs): FinalizeSubprocessOutputResult {
	let { rawOutput, exitCode, stderr } = args;
	const { yieldItems, doneAborted, signalAborted, outputSchema, lastAssistantText } = args;
	const missingYieldWarning =
		args.missingYield === "wake" ? SUBAGENT_WARNING_MISSING_YIELD_WAKE : SUBAGENT_WARNING_MISSING_YIELD;
	const mode = args.outputSchemaMode ?? "permissive";
	const source = args.outputSchemaSource ?? (outputSchema === undefined ? "none" : "session");
	const includeStructuredOutput = source !== "none";
	let structuredOutput: StructuredSubagentOutput | undefined;
	let abortedViaYield = false;
	let resultMissingYield: "initial" | "wake" | undefined;
	const hasYield = Array.isArray(yieldItems) && yieldItems.length > 0;
	const hadFailureBeforeYield = exitCode !== 0 && stderr.trim().length > 0;

	if (hasYield) {
		const lastYield = yieldItems[yieldItems.length - 1];
		if (lastYield?.status === "aborted") {
			abortedViaYield = true;
			exitCode = 0;
			stderr = lastYield.error || "Subagent aborted task";
			try {
				rawOutput = JSON.stringify({ aborted: true, error: lastYield.error }, null, 2);
			} catch {
				rawOutput = `{"aborted":true,"error":"${lastYield.error || "Unknown error"}"}`;
			}
		} else {
			const assembled = assembleYieldResult(yieldItems, lastAssistantText, yieldSectionShapes(outputSchema));
			if (!assembled || assembled.missingData) {
				rawOutput = rawOutput ? `${SUBAGENT_WARNING_NULL_YIELD}\n\n${rawOutput}` : SUBAGENT_WARNING_NULL_YIELD;
				if (includeStructuredOutput) {
					structuredOutput = { source, mode, status: "invalid", error: SUBAGENT_WARNING_NULL_YIELD };
				}
				// Strict mode promises a schema violation fails the run, not a
				// warning-decorated success (exitCode 0); build the same
				// non-zero-exit outcome the validated-data path uses below so
				// async job delivery marks the job failed instead of completed.
				if (mode === "strict" && includeStructuredOutput) {
					const { validator } = buildOutputValidator(outputSchema);
					const outcome = buildSchemaViolationOutcome(
						{ message: SUBAGENT_WARNING_NULL_YIELD, missingRequired: [...(validator?.requiredFields ?? [])] },
						undefined,
					);
					rawOutput = outcome.rawOutput;
					stderr = outcome.stderr;
					exitCode = outcome.exitCode;
				}
			} else {
				const { validator, error: schemaError, normalized } = buildOutputValidator(outputSchema);
				const submittedData = assembled.rawText ? assembled.data : parseStringifiedJson(assembled.data ?? null);
				const completeData =
					mode === "strict" ? (validator?.normalize(submittedData) ?? submittedData) : submittedData;
				const validation = validator?.validate(completeData);
				const failure =
					validation && !validation.success
						? summarizeValidationFailure(validation, completeData, validator?.requiredFields ?? [])
						: assembled.schemaOverridden
							? { message: SUBAGENT_WARNING_SCHEMA_OVERRIDDEN, missingRequired: [] }
							: schemaError
								? { message: `invalid output schema: ${schemaError}`, missingRequired: [] }
								: undefined;
				if (includeStructuredOutput) {
					structuredOutput =
						schemaError || normalized === undefined
							? {
									source,
									mode,
									status: "unavailable",
									data: completeData,
									error: schemaError ? `invalid output schema: ${schemaError}` : undefined,
								}
							: failure
								? { source, mode, status: "invalid", data: completeData, error: failure.message }
								: { source, mode, status: "valid", data: completeData };
				}
				const mustReject =
					failure !== undefined && (mode === "strict" || (!assembled.schemaOverridden && !schemaError));
				if (mustReject && failure) {
					const outcome = buildSchemaViolationOutcome(failure, completeData);
					rawOutput = outcome.rawOutput;
					stderr = outcome.stderr;
					exitCode = outcome.exitCode;
				} else {
					try {
						rawOutput =
							assembled.rawText && typeof completeData === "string"
								? completeData
								: (JSON.stringify(completeData, null, 2) ?? "null");
					} catch (err) {
						const errorMessage = err instanceof Error ? err.message : String(err);
						rawOutput = `{"error":"Failed to serialize yield data: ${errorMessage}"}`;
					}
					if (!hadFailureBeforeYield) {
						exitCode = 0;
						stderr = assembled.schemaOverridden
							? SUBAGENT_WARNING_SCHEMA_OVERRIDDEN
							: (structuredOutput?.error ?? "");
					} else if (!stderr) {
						stderr = "Subagent failed after yielding a result.";
					}
				}
			}
		}
	} else if (args.structured === false) {
		// The final assistant message is the result verbatim; only an empty one fails.
		if (exitCode === 0 && !rawOutput.trim()) {
			rawOutput = SUBAGENT_WARNING_EMPTY_MESSAGE;
			stderr = SUBAGENT_WARNING_EMPTY_MESSAGE;
			exitCode = 1;
		}
	} else {
		const allowFallback = exitCode === 0 && !doneAborted && !signalAborted;
		const { normalized: normalizedSchema, error: schemaError } = normalizeSchema(outputSchema);
		const hasOutputSchema = normalizedSchema !== undefined && !schemaError;
		const fallback = allowFallback ? resolveFallbackCompletion(rawOutput, outputSchema) : null;
		if (fallback) {
			const { validator } = buildOutputValidator(outputSchema);
			const completeData = parseStringifiedJson(fallback.data ?? null);
			const result = validator?.validate(completeData) ?? { success: true as const };
			if (!result.success) {
				const summary = summarizeValidationFailure(result, completeData, validator?.requiredFields ?? []);
				if (includeStructuredOutput) {
					structuredOutput = { source, mode, status: "invalid", data: completeData, error: summary.message };
				}
				const outcome = buildSchemaViolationOutcome(summary, completeData);
				rawOutput = outcome.rawOutput;
				stderr = outcome.stderr;
				exitCode = outcome.exitCode;
			} else {
				if (includeStructuredOutput) {
					structuredOutput = {
						source,
						mode,
						status: "valid",
						data: completeData,
					};
				}
				try {
					rawOutput = JSON.stringify(completeData, null, 2) ?? "null";
				} catch (err) {
					const errorMessage = err instanceof Error ? err.message : String(err);
					rawOutput = `{"error":"Failed to serialize fallback completion: ${errorMessage}"}`;
				}
				exitCode = 0;
				stderr = "";
			}
		} else if (!hasOutputSchema && allowFallback && rawOutput.trim().length > 0) {
			resultMissingYield = args.missingYield ?? "initial";
			rawOutput = `${missingYieldWarning}\n\n${rawOutput}`;
			stderr = missingYieldWarning;
		} else if (exitCode === 0) {
			const hasRawOutput = rawOutput.trim().length > 0;
			resultMissingYield = args.missingYield ?? "initial";
			rawOutput = rawOutput ? `${missingYieldWarning}\n\n${rawOutput}` : missingYieldWarning;
			if (hasOutputSchema || !hasRawOutput) {
				exitCode = 1;
				stderr = missingYieldWarning;
			}
		}
	}

	return {
		rawOutput,
		exitCode,
		stderr,
		abortedViaYield,
		hasYield,
		missingYield: resultMissingYield,
		structuredOutput,
	};
}

function formatToolArgsPreview(value: string, key: string): { value: string; key: string } {
	const safe = shortenToolArgumentPaths(replaceTabs(sanitizeText(value)), key);
	return { value: previewLine(safe, TRUNCATE_LENGTHS.CONTENT), key };
}

/**
 * Extract bounded display arguments after path and terminal sanitation. The key names which argument
 * was chosen so the renderer can shorten home paths in path-valued arguments without rewriting a
 * literal search pattern.
 */
function extractToolArgsPreview(
	args: Record<string, unknown>,
	toolName: string,
	editMode?: EditMode,
): { value: string; key: string } | undefined {
	// Priority order for preview
	const previewKeys = ["command", "file_path", "path", "pattern", "query", "url", "task", "prompt"];
	const isEdit = toolName === "edit" || toolName === "apply_patch";
	if (isEdit && typeof args.input === "string") {
		const paths = getEditInputPaths(args.input, editMode);
		if (paths.length > 0) return formatToolArgsPreview(paths.join(", "), "path");
	}
	const compoundEdits = args.edits;
	if (isEdit && Array.isArray(compoundEdits)) {
		const paths = new Set<string>();
		if (typeof args.path === "string" && args.path) paths.add(args.path);
		for (const edit of compoundEdits) {
			if (!isRecord(edit)) continue;
			if (typeof edit.path === "string" && edit.path) paths.add(edit.path);
			if (typeof edit.rename === "string" && edit.rename) paths.add(edit.rename);
		}
		if (paths.size > 0) return formatToolArgsPreview([...paths].join(", "), "path");
	}
	for (const key of previewKeys) {
		if (typeof args[key] === "string" && args[key]) {
			return formatToolArgsPreview(args[key] as string, key);
		}
	}
	return undefined;
}

function getNumberField(record: Record<string, unknown>, key: string): number | undefined {
	if (!Object.hasOwn(record, key)) return undefined;
	const value = record[key];
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function firstNumberField(record: Record<string, unknown>, keys: string[]): number | undefined {
	for (const key of keys) {
		const value = getNumberField(record, key);
		if (value !== undefined) return value;
	}
	return undefined;
}

/**
 * Tokens for progress display: input + output + cacheWrite per turn.
 *
 * Deliberately excludes cacheRead. With prompt caching, cacheRead in each turn
 * equals the full cached context (potentially hundreds of KB), so summing it
 * across all turns produces a cumulative total that is N×context_size — far
 * larger than the context window and misleading as a "work done" metric.
 * cacheWrite is kept because each byte is written once, not repeated per turn.
 * The cost segment handles billing; dedicated cache_read/cache_write segments
 * handle cache-specific monitoring.
 */
function getUsageTokens(usage: unknown): number {
	if (!usage || typeof usage !== "object") return 0;
	const record = usage as Record<string, unknown>;

	const input = firstNumberField(record, ["input", "input_tokens", "inputTokens"]) ?? 0;
	const output = firstNumberField(record, ["output", "output_tokens", "outputTokens"]) ?? 0;
	const cacheWrite = firstNumberField(record, ["cacheWrite", "cache_write", "cacheWriteTokens"]) ?? 0;
	const computed = input + output + cacheWrite;
	if (computed > 0) return computed;
	// Fallback for providers that only surface a pre-summed total without individual
	// field breakdown. This total includes cacheRead, but returning it is still better
	// than silently showing 0 for those providers.
	return firstNumberField(record, ["totalTokens", "total_tokens"]) ?? 0;
}

/**
 * Create proxy tools that reuse the parent's MCP connections, as `scope` sees them.
 *
 * Each proxy delegates to the current source `MCPTool`/`DeferredMCPTool` rather
 * than rebuilding a raw `tools/call` request, so the Task/subagent path shares
 * the source tool's authoritative outbound boundary: harness-intent (`i`)
 * stripping, optional-placeholder pruning, local-URL resolution, reconnect
 * retry, abort handling, and result/provider metadata. The source tool is
 * re-resolved on every call by raw MCP server/tool metadata (not the normalized
 * display name), so a reconnect that swaps the instance in `getTools()` is
 * always honored. The source transport owns the configured MCP deadline,
 * including timeout=0; a second Task deadline would silently cap longer calls.
 * The proxy only races caller cancellation around source execution.
 *
 * `rebinding` returns the session's MCP tool rebind still to land, if any (see
 * {@link followMCPTools}): a call can grant its session tools, and its result
 * can name them (a lazy loader's), so a proxy returns only once its session's
 * tool set holds them and the model's next request offers them. The wait ends
 * early, with the call's result, when the call aborts or the session is disposed.
 */
export function createMCPProxyTools(
	mcpManager: MCPManagerApi,
	scope: MCPToolScope,
	rebinding?: () => Promise<void> | undefined,
): CustomTool[] {
	return mcpManager.getTools(scope).map(tool => {
		const serverName = tool.mcpServerName ?? "";
		const mcpToolName = tool.mcpToolName ?? "";
		return {
			name: tool.name,
			label: tool.label ?? tool.name,
			description: tool.description ?? "",
			parameters: tool.parameters,
			strict: tool.strict,
			mcpServerName: serverName,
			mcpToolName,
			execute: async (toolCallId, params, onUpdate, ctx, signal) => {
				if (signal?.aborted) {
					throw new ToolAbortError();
				}
				// Re-resolve by raw MCP metadata so a reconnect that replaced the
				// source instance is picked up; the display name alone is not enough.
				const source = mcpManager
					.getTools(scope)
					.find(t => t.mcpServerName === serverName && t.mcpToolName === mcpToolName);
				if (!source?.execute) {
					return {
						content: [{ type: "text" as const, text: `MCP error: tool ${mcpToolName} no longer available` }],
						details: { serverName, mcpToolName, isError: true },
					};
				}
				// Provider tool-call IDs are unique only within one agent run. Use a
				// cross-worker invocation token for both tracking and observation so a
				// sibling's identical provider ID cannot replace this call's attribution.
				// The proxy's caller still sees the original provider ID; MCP tools use
				// this internal value only to find their observer's scope.
				const invocationId = `${toolCallId}:${crypto.randomUUID()}`;
				const release = mcpManager.trackToolCall(scope, invocationId);
				try {
					const result = await untilAborted(signal, source.execute(invocationId, params, onUpdate, ctx, signal));
					// The call's grant notified the follower before the call returned, so its rebind is already pending.
					// An abort ends only this wait: the call finished, so its result stands.
					const rebind = rebinding?.();
					if (rebind) await untilAborted(signal, rebind).catch(() => {});
					return result;
				} catch (error) {
					if (error instanceof ToolAbortError) {
						throw error;
					}
					if (signal?.aborted) {
						throw new ToolAbortError();
					}
					return {
						content: [
							{
								type: "text" as const,
								text: `MCP error: ${error instanceof Error ? error.message : String(error)}`,
							},
						],
						details: { serverName, mcpToolName, isError: true },
					};
				} finally {
					release();
				}
			},
		};
	});
}

/** Session surface {@link followMCPTools} drives: the child's MCP rebind plus its teardown hook. */
export type MCPToolFollowerSession = Pick<AgentSession, "refreshMCPTools" | "addDisposer">;

/** Subscription created by {@link followMCPTools}; bind it to the session the proxies went into. */
export interface MCPToolFollower {
	/** The child's view of the manager; sessions it spawns start from it. */
	readonly scope: MCPToolScope;
	/** Mint the child's proxy tools from its own view of the manager. */
	proxyTools(): CustomTool[];
	/**
	 * Attach the created session; replays any change seen since subscribing, then follows later ones.
	 * The session's dispose ends pending rebind waits and, when this follower opened the view, closes it and hands
	 * its grants to {@link MCPToolView.onClose}.
	 */
	bind(session: MCPToolFollowerSession): void;
	/**
	 * Drop the subscription, release rebind waiters, and, when this follower opened the view, close it unbound
	 * without handing over grants.
	 */
	dispose(): void;
}

/** Which view of the shared manager a child session gets. */
export interface MCPToolView {
	/** The child session's id: a revived session reopens the view it had. */
	scope: MCPToolScope;
	/** View a newly opened one starts from: the spawning session's (default: the owner's). */
	seed?: MCPToolScope;
	/**
	 * The view's grants when its session last closed, from the agent's registry record: a revive opens
	 * the view with no seed and grants exactly these back, since they hold what the seed gave it too.
	 * Absent, the view opens from {@link seed}.
	 */
	grants?: readonly MCPToolGrant[];
	/** Receives the view's grants when the bound session is disposed and the view closes. */
	onClose?: (grants: readonly MCPToolGrant[]) => void;
}

/**
 * {@link MCPToolView.onClose} of a session with a registry record: keeps the closed view's grants on
 * record `id` as `history.mcpToolGrants`, where its revive reads them back. Built at module scope, so
 * the hook holds nothing but `id`.
 */
export function recordMCPToolGrants(id: string): (grants: readonly MCPToolGrant[]) => void {
	return grants => {
		AgentRegistry.global().setHistory(id, { mcpToolGrants: grants });
	};
}

/**
 * Give a child session its own view of the parent's shared manager and keep
 * its MCP proxy tools in step with it. A child gets a spawn-time
 * {@link MCPToolFollower.proxyTools} snapshot and never owns the manager's
 * single-slot tool callback, so without this a `/mcp reload` — or a server
 * added, removed, or reconnected later — only reaches the owning session and
 * every live subagent keeps its stale set. Tools another session's calls make
 * a server add stay out of this view (see {@link MCPManagerApi.getTools}).
 *
 * Subscribe BEFORE building the child's proxies: a change landing while the
 * session is still being created is recorded and replayed on {@link
 * MCPToolFollower.bind}, so no window exists where an update is lost. Bursts
 * (a reload re-placing every server) coalesce into one rebind per tick.
 *
 * `reservedNames` are the child's explicitly supplied tool names (e.g.
 * kernel-defined `mcp__…` tools): `createAgentSession` drops same-named proxies
 * so those tools win, and every rebind must keep dropping them, or the first
 * reload would replace the child's own tool with the MCP capability.
 *
 * The view lives as long as the session: its dispose closes it, so the manager
 * keeps nothing of a parked subagent, and its grants go to the record its revive reads.
 * Only the follower that opened the view closes it: a second holder of the scope
 * (a launch refused for the id whose session that is) leaves the view of the
 * session using it.
 */
export function followMCPTools(
	mcpManager: MCPManagerApi,
	view: MCPToolView,
	reservedNames?: ReadonlySet<string>,
): MCPToolFollower {
	const { scope, grants, onClose } = view;
	let opened: boolean;
	if (grants) {
		opened = mcpManager.openToolScope(scope, null);
		mcpManager.grantToolScope(scope, grants);
	} else {
		opened = mcpManager.openToolScope(scope, view.seed);
	}
	let session: MCPToolFollowerSession | undefined;
	let pending = false;
	let scheduled = false;
	const stopped = new AbortController();
	/** The latest rebind scheduled; settles once the session's tool set holds the proxies it minted, or at the stop. */
	let rebind: Promise<void> | undefined;
	const rebinding = (): Promise<void> | undefined => rebind;
	const flush = async (): Promise<void> => {
		scheduled = false;
		if (!session || !pending) return;
		pending = false;
		const proxies = createMCPProxyTools(mcpManager, scope, rebinding);
		const tools = reservedNames?.size ? proxies.filter(tool => !reservedNames.has(tool.name)) : proxies;
		await session.refreshMCPTools(tools);
	};
	const schedule = (): void => {
		if (scheduled) return;
		scheduled = true;
		// Refreshes run in order. Use a removable abort listener so disposal can wake pending calls
		// without retaining every refresh that already finished.
		rebind = untilAborted(stopped.signal, Promise.resolve().then(flush)).catch(error => {
			if (!stopped.signal.aborted) {
				logger.warn("Subagent MCP tool refresh failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		});
	};
	const unsubscribe = mcpManager.addToolsChangedListener(() => {
		pending = true;
		if (session) schedule();
	});
	const stop = (): void => {
		unsubscribe();
		session = undefined;
		stopped.abort();
	};
	return {
		scope,
		proxyTools: () => createMCPProxyTools(mcpManager, scope, rebinding),
		bind(next) {
			session = next;
			next.addDisposer(() => {
				stop();
				if (!opened) return;
				const closed = mcpManager.closeToolScope(scope);
				onClose?.(closed);
			});
			if (pending) schedule();
		},
		dispose() {
			stop();
			if (opened) mcpManager.closeToolScope(scope);
		},
	};
}

export type AbortReason = "signal" | "shutdown" | "terminate" | "timeout" | "budget";

/** A tool call a subagent finished, as {@link ExecutorOptions.onToolResult} reports it. */
export interface SubagentToolResult {
	tool: string;
	/** Intent the model attached to the call, when it carried one. */
	intent?: string;
	/** The result's text parts, joined by newlines; empty when it had none. */
	text: string;
	isError: boolean;
}

const MAX_YIELD_TOOL_ERRORS = 6;

/** Inputs for the run monitor driving one subagent assignment. */
interface RunMonitorArgs {
	index: number;
	id: string;
	agent: AgentDefinition;
	task: string;
	assignment?: string;
	description?: string;
	/** Parent model registry for tiny-model label generation; absent → skip labeling. */
	modelRegistry?: ModelRegistry;
	/** Parent settings for tiny-model label generation. */
	settings?: Settings;
	modelOverride?: string | string[];
	/** Explicit pre-expansion model role alias selected for this run. */
	modelRole?: string;
	/** Extension routing note for the chosen model. */
	modelRoute?: string;
	signal?: AbortSignal;
	onProgress?: (progress: AgentProgress) => void;
	/** See {@link ExecutorOptions.onToolResult}. */
	onToolResult?: (result: SubagentToolResult) => void;
	eventBus?: EventBus;
	subagentEventBus?: EventBus;
	parentToolCallId?: string;
	detached?: boolean;
	sessionFile?: string;
	/** Soft assistant-request budget; 0 disables the guard. */
	softRequestBudget: number;
	/** Whether crossing the soft budget injects a wrap-up steering notice. */
	softRequestBudgetNotice: boolean;
	/** Wall-clock cap in ms; 0 disables the timer. */
	maxRuntimeMs: number;
	/** Whether to periodically ask the agent for a completion estimate; see {@link isCompletionProbeEnabled}. */
	completionProbe: boolean;
	/** Fires each time a terminal `yield` is recorded for this run. */
	onYieldAccepted?: () => void;
	/**
	 * Whether an event's run (its `AgentEventOrder.run`, read by {@link isOwnRunEvent}) is one this
	 * monitor serves. A monitor is subscribed to a session, not to a run, and a wake turn's monitor
	 * stays subscribed through the post-turn settle: a drive that takes the session during it
	 * reaches this monitor too, and its replies are that drive's, not this turn's. Left out, every
	 * run the monitor is subscribed for is its own, which is what a monitor that owns the session for
	 * its whole drive wants.
	 */
	ownsRun?: (run: number) => boolean;
	/**
	 * Whether the run holds its id, so its progress may reach what is keyed by the id: the roster's activity and the
	 * observers' progress frames. A launch that waits to learn whether a parked agent's id is free holds only a
	 * reservation: those are that agent's, or the agent's that resumed meanwhile. `onProgress` gets every update either
	 * way. Left out, the run holds its id.
	 */
	holdsId?: () => boolean;
}

/**
 * The run-monitoring core of {@link runSubprocess}: progress tracking, event
 * processing, abort/budget machinery, usage accumulation, and output capture
 * for one assignment run.
 */
interface SubagentRunMonitor {
	readonly progress: AgentProgress;
	/** Fires when the run was asked to stop (caller signal, timeout, budget, terminate). */
	readonly abortSignal: AbortSignal;
	readonly accumulatedUsage: Usage;
	hasUsage(): boolean;
	yieldCalled(): boolean;
	/**
	 * How many yields this monitor has recorded as the result, ever: a later reset of {@link yieldCalled} (an async
	 * result that supersedes the yield) does not take one back.
	 */
	yieldsRecorded(): number;
	/**
	 * Latch or clear the reminder ladder's forced final `yield`. While set, the
	 * next accepted `yield` is terminal even when it carries incremental
	 * section labels, so a model pinned to `yield` by `toolChoice` cannot
	 * satisfy the pin forever without ending the run.
	 */
	markFinalYieldForced(forced: boolean): void;
	/** Epoch ms when the run's terminal `yield` was recorded; undefined while none is latched. */
	yieldAcceptedAt(): number | undefined;
	runtimeLimitExceeded(): boolean;
	/** True once the soft-budget stop fired: the free-running turn was aborted and the run is being driven to a forced final yield. */
	budgetStopRequested(): boolean;
	/** Resolves when the budget-stop session abort has settled (immediately when no stop fired). */
	waitForBudgetStop(): Promise<void>;
	/** True once the wrap-up steering notice has been delivered to the child at the 1x budget crossing, regardless of what happens afterward. */
	budgetNoticeDelivered(): boolean;
	/** The soft assistant-request budget in effect for this run; 0 when the guard is disabled. */
	readonly softRequestBudget: number;
	/**
	 * True when a recorded yield was invalidated by a later async-result
	 * injection and no fresh yield has landed since: the yield payload
	 * predates background job outcomes the model was shown.
	 */
	yieldInvalidatedByAsync(): boolean;
	/**
	 * True once a terminal yield with pending owner async work stopped the
	 * free-running turn (recoverable, like a budget stop) instead of
	 * terminating the run. Cleared when {@link waitForYieldTurnStop} settles.
	 */
	yieldTurnStopRequested(): boolean;
	/** Resolves when the yield turn-stop session abort has settled (immediately when none fired). */
	waitForYieldTurnStop(): Promise<void>;
	/** The abort kind for this run, when an abort was requested. */
	abortKind(): AbortReason | undefined;
	/**
	 * The reason the run's own jobs (its eval `agent()` handles, its workpool batches) are
	 * cancelled with when the run ends, which their subagents read ({@link turnAbortKind}): the
	 * manager's shutdown reason when the run was shut down, a cut-off when its caller cut it off
	 * (its parent's process exit), and a stop for every other end (a stop, a kill, its own limit,
	 * a finished run).
	 */
	ownedJobsAbortReason(): unknown;
	terminalError(): string | undefined;
	/** True when the abort carries a precise external reason (signal / wall-clock / budget). */
	hasExplicitAbortReason(): boolean;
	/** Whether the (attempted) abort counts as a cancelled run rather than an internal failure. */
	isAbortedRun(): boolean;
	requestAbort(reason: AbortReason): void;
	failWithError(message: string): void;
	abortActiveSession(): Promise<void>;
	waitForActiveSessionAbort(): Promise<void>;
	resolveSignalAbortReason(): string;
	resolveAbortReasonText(): string;
	setActiveSession(session: AgentSession | null): void;
	/** Return and clear the active session reference. */
	takeActiveSession(): AgentSession | null;
	/** Subscribe the monitor to a session's events. Returns the unsubscribe function. */
	attach(session: AgentSession): () => void;
	/** Best-effort capture of the last assistant text for cancelled-run salvage. */
	captureSalvage(session: AgentSession): void;
	lastAssistantSalvageText(): string | undefined;
	/**
	 * Text of the last assistant turn that read as a report — prose, with no
	 * further work started. Source for `yield`'s data-less finalize.
	 */
	lastReportTurnText(): string | undefined;
	/**
	 * How many report turns this monitor has seen end their reply with `stop`, ever: answers a message-result run
	 * delivers ({@link lastReportTurnText}). Later work that clears the report text does not take one back.
	 */
	answersGiven(): number;
	/**
	 * As {@link lastReportTurnText}, of the last request that was not cut off by an error, an abort or the output
	 * bound: a retry or a resend goes on from an error or an abort, so its partial text is not the answer and neither
	 * is a local call the run never made, and the report a finished request already gave still stands. A cut-off
	 * request that carries work the provider already ran clears it: that work happened, so the prose before it is
	 * stale. The output bound does not always end in a successor, so a truncated reply's text stands as the answer
	 * when no finished request gave one.
	 */
	lastValidReportTurnText(): string | undefined;
	/** Whether any assistant message ended while this monitor was attached. */
	sawAssistantMessage(): boolean;
	/**
	 * The last reply of a run this monitor owns: an assistant `message_end` seen while it was
	 * attached, external replies left out. A fresh monitor serves each drive and each wake turn, so a
	 * reply an earlier one produced is never this one's, whatever the session's own reader answers
	 * after a prune, a retention or a transcript rebuild changes what it returns.
	 */
	lastOwnReply(): AssistantMessage | undefined;
	/** Final raw output: end-of-run assistant text when available, else accumulated chunks. */
	rawOutput(): string;
	scheduleProgress(flush?: boolean): void;
	/** Stop processing events and clear listeners/timers. Call once the run settled. */
	finish(): void;
}

/**
 * True when `message` is the session-injected async-result follow-up
 * ({@link ASYNC_RESULT_MESSAGE_TYPE}): the transcript-ordered signal that a
 * background job outcome landed after whatever the model said before it.
 */
function isAsyncResultInjection(message: AgentMessage | undefined): boolean {
	return message?.role === "custom" && message.customType === ASYNC_RESULT_MESSAGE_TYPE;
}

function createSubagentRunMonitor(args: RunMonitorArgs): SubagentRunMonitor {
	const {
		index,
		id,
		agent,
		task,
		assignment,
		signal,
		onProgress,
		softRequestBudget,
		softRequestBudgetNotice,
		maxRuntimeMs,
		completionProbe,
		ownsRun = () => true,
		holdsId = () => true,
	} = args;
	const startTime = Date.now();

	const progress: AgentProgress = {
		index,
		id,
		agent: agent.name,
		agentSource: agent.source,
		status: "running",
		task,
		assignment,
		description: args.description,
		lastIntent: undefined,
		recentTools: [],
		recentOutput: [],
		toolCount: 0,
		requests: 0,
		tokens: 0,
		cost: 0,
		durationMs: 0,
		modelOverride: args.modelOverride,
		modelRole: args.modelRole,
		resolvedModelRoute: args.modelRoute,
	};

	const outputChunks: string[] = [];
	const finalOutputChunks: string[] = [];
	const RECENT_OUTPUT_TAIL_BYTES = 8 * 1024;
	let recentOutputTail = "";
	let recentOutputDirty = false;
	let resolved = false;
	let abortSent = false;
	let abortReason: AbortReason | undefined;
	let runtimeLimitExceeded = false;
	const listenerController = new AbortController();
	const listenerSignal = listenerController.signal;
	const abortController = new AbortController();
	const abortSignal = abortController.signal;
	let activeSession: AgentSession | null = null;
	let completionProbeStarted = false;
	let yieldCalled = false;
	let yieldCallPending = false;
	/**
	 * A `yield` awaiting validation suppresses the soft-budget check for its
	 * own turn (#5006). The check is deferred, not dropped: every turn that
	 * carries a yield latches {@link yieldCallPending}, so dropping it lets a
	 * run of yield-only turns bypass the budget entirely.
	 */
	let budgetCheckDeferred = false;
	/** True while the reminder ladder's forced final `yield` is outstanding. */
	let finalYieldForced = false;
	let yieldInvalidatedByAsync = false;
	/** Epoch ms the current terminal yield was recorded; cleared when it is invalidated. */
	let yieldAcceptedAt: number | undefined;
	let yieldTurnStopRequested = false;
	let yieldTurnStopPromise: Promise<void> | null = null;

	// Accumulate usage incrementally from message_end events (no memory for streaming events)
	const accumulatedUsage: Usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		reasoningTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	let hasUsage = false;
	let budgetSteerSent = false;
	let budgetLimitExceeded = false;
	let budgetStopRequested = false;
	let budgetStopAbortPromise: Promise<void> | undefined;
	let terminalError: string | undefined;
	let consecutiveYieldToolErrors = 0;
	let lastAssistantSalvageText: string | undefined;
	let lastOwnReply: AssistantMessage | undefined;
	// The latest prose that can describe completed work. Locally runnable work
	// invalidates it; after tools Cursor already ran server-side, only text
	// following the last such call qualifies. A text-less yield turn may still
	// finalize the preceding report.
	let lastReportTurnText: string | undefined;
	// Answers given, ever: report turns whose reply ended with `stop`. Only grows.
	let answersGiven = 0;
	// Yields recorded as the result, ever. Only grows.
	let yieldsRecorded = 0;
	// The same, of the last request that ended without an error or an abort (see `lastValidReportTurnText`).
	let lastValidReportTurnText: string | undefined;
	let sawAssistantMessage = false;
	let activeSessionAbortPromise: Promise<void> | undefined;
	/**
	 * Whether the caller's abort (its signal's reason) cuts the subagent's turn off,
	 * so `omp --restore` goes on with it, instead of stopping it. A sync run's signal
	 * is its parent's turn (from adoption on, for a run launched while the call
	 * streamed), and the subagent follows the parent ({@link turnAbortKind}): any stop
	 * of the parent's turn (the user's, `/new`, the parent's own budget or time limit)
	 * stops it too, as does the discard of a launch nobody adopted, and the parent's
	 * process exit, dispose or shutdown cuts it off, as does the platform's unmarked
	 * abort reason, which says neither. A detached run's signal is its job's, and the
	 * owner's cancel of the job stops it.
	 */
	let callerCutOff = false;

	/**
	 * How the run ends, for its session and its own jobs: `shutdown` when the run was shut
	 * down, a cut-off when its caller cut it off ({@link callerCutOff}), and a stop for every
	 * other end (a kill, its own budget or time limit, a finished run).
	 */
	const runEndKind = (): "shutdown" | TurnAbortKind =>
		abortReason === "shutdown" ? "shutdown" : abortReason === "signal" && callerCutOff ? "cutOff" : "stop";

	const abortActiveSession = (): Promise<void> => {
		const session = activeSession;
		if (!session) return Promise.resolve();
		// A process shutdown cuts the turn off instead of stopping it: label it as
		// interrupted so `omp --restore` (and `/restart`) goes on with it. A caller's
		// abort that is not a stop cuts it off too ({@link callerCutOff}). The rest
		// (a kill, this run's own budget or time limit) stop it.
		const endKind = runEndKind();
		const options =
			endKind === "shutdown"
				? { reason: INTERRUPTED_TURN_ERROR }
				: endKind === "cutOff"
					? { cutOff: true }
					: undefined;
		activeSessionAbortPromise ??= session.abort(options).catch(error => {
			logger.debug("Subagent session abort cleanup failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		});
		return activeSessionAbortPromise;
	};

	const waitForActiveSessionAbort = async (): Promise<void> => {
		if (activeSessionAbortPromise) await activeSessionAbortPromise;
	};

	const requestAbort = (reason: AbortReason) => {
		if (abortSent) {
			// Shutdown supersedes every resumable abort: a process teardown that
			// races a budget, timeout, or caller abort must still follow the
			// shutdown release path (dispose + unregister, restorable from disk)
			// instead of the resumable path, which would leave the subagent
			// adopted and alive past AgentLifecycleManager.dispose(). A committed
			// `terminate` keeps its outcome, and shutdown is never downgraded
			// back to signal.
			if (reason === "shutdown" && abortReason !== "terminate") {
				abortReason = "shutdown";
			} else if (
				reason === "signal" &&
				abortReason !== "signal" &&
				abortReason !== "timeout" &&
				abortReason !== "shutdown"
			) {
				abortReason = "signal";
			}
			return;
		}
		if (resolved) return;
		// Limit flags must stay below the abortSent/resolved guards, next to the
		// abortReason they mirror. The wall-clock timer can fire during teardown —
		// after a budget hard-abort or a committed yield has already settled the
		// run — and resolveAbortReasonText/finalizeRunResult read these flags
		// (not abortReason), so a post-commitment timeout must not set them or it
		// rewrites the real outcome (budget kill mislabeled, completed yield tagged
		// aborted).
		if (reason === "timeout") {
			runtimeLimitExceeded = true;
		}
		if (reason === "budget") {
			budgetLimitExceeded = true;
		}
		abortSent = true;
		abortReason = reason;
		abortController.abort();
		void abortActiveSession();
	};

	// Soft-budget stop: cancel the free-running turn WITHOUT aborting the
	// monitor, so driveSessionToResult can still drive one forced final report.
	// Deliberately not routed through abortActiveSession(): that memoizes its
	// promise, and a later hard abort (grace exhausted) must be able to abort
	// the session again.
	const requestBudgetStop = () => {
		if (budgetStopRequested || abortSent || resolved) return;
		budgetStopRequested = true;
		const session = activeSession;
		budgetStopAbortPromise = session
			? session.abort().catch(error => {
					logger.debug("Subagent budget-stop abort failed", {
						error: error instanceof Error ? error.message : String(error),
					});
				})
			: Promise.resolve();
	};

	const failWithError = (message: string) => {
		terminalError ??= message;
		requestAbort("terminate");
	};
	// Yield turn-stop: a terminal yield recorded while owner async work is
	// still pending is a scheduling pause, not run completion. Stop the
	// free-running turn exactly like a budget stop (session abort, monitor
	// signal untouched) so driveSessionToResult's quiescence barrier can settle
	// the jobs, fold their results in, and demand a fresh yield. Terminating
	// here instead would abort the run signal and make the barrier
	// unreachable, completing the run with a payload that predates the job
	// outcomes.
	const requestYieldTurnStop = () => {
		if (yieldTurnStopRequested || abortSent || resolved) return;
		yieldTurnStopRequested = true;
		const session = activeSession;
		yieldTurnStopPromise = session
			? session.abort().catch(error => {
					logger.debug("Subagent yield turn-stop abort failed", {
						error: error instanceof Error ? error.message : String(error),
					});
				})
			: Promise.resolve();
	};

	/** Owner async work that can still re-wake the run (quiescence barrier predicate). */
	const sessionHasPendingAsyncWork = (): boolean => activeSession?.hasPendingAsyncWork?.() ?? false;

	// Handle abort signal
	if (signal) {
		signal.addEventListener(
			"abort",
			() => {
				if (resolved) return;
				if (signal.reason === ASYNC_JOB_MANAGER_SHUTDOWN_REASON) {
					requestAbort("shutdown");
					return;
				}
				callerCutOff = args.detached !== true && turnAbortKind(signal.reason) === "cutOff";
				requestAbort("signal");
			},
			{ once: true, signal: listenerSignal },
		);
	}

	// Wall-clock hard limit. Defense-in-depth for the case where a provider stream
	// hang escapes the inference-layer watchdog (see openai-completions
	// `isOpenAICompletionsProgressChunk`). Disabled by default; set
	// `task.maxRuntimeMs > 0` to cap each subagent's lifetime.
	let runtimeTimeoutId: NodeJS.Timeout | undefined;
	if (maxRuntimeMs > 0) {
		runtimeTimeoutId = setTimeout(() => {
			if (!resolved) {
				logger.warn("Subagent runtime limit exceeded; aborting", {
					id,
					agent: agent.name,
					maxRuntimeMs,
				});
				requestAbort("timeout");
			}
		}, maxRuntimeMs);
	}

	const resolveSignalAbortReason = (): string => {
		if (signal?.reason === ASYNC_JOB_MANAGER_SHUTDOWN_REASON) return "Async job manager shutdown";
		const reason = signal?.reason;
		if (reason instanceof Error) {
			const message = reason.message.trim();
			if (message.length > 0) return message;
		} else if (typeof reason === "string") {
			const message = reason.trim();
			if (message.length > 0) return message;
		}
		return "Cancelled by caller";
	};
	const resolveAbortReasonText = (): string => {
		if (runtimeLimitExceeded) {
			return `Subagent runtime limit exceeded (task.maxRuntimeMs=${maxRuntimeMs})`;
		}
		if (budgetLimitExceeded) {
			return `Soft request budget exceeded (${progress.requests} requests; budget ${softRequestBudget}) — agent did not yield when force-stopped`;
		}
		if (budgetStopRequested) {
			return `Soft request budget exceeded (${progress.requests} requests; budget ${softRequestBudget})`;
		}
		return resolveSignalAbortReason();
	};
	const PROGRESS_COALESCE_MS = 150;
	let lastProgressEmitMs = 0;
	let progressTimeoutId: NodeJS.Timeout | null = null;

	// Recompute progress.recentOutput from the capped tail. Deferred: text_delta
	// appends only extend the tail and mark it dirty; the (up to 8KB) split/filter
	// runs synchronously here, immediately before the ONLY places the progress
	// object is snapshotted ({...progress} for onProgress and the eventBus
	// progress channel, both inside emitProgressNow — including the
	// scheduleProgress(flush) finalize/error/cancel paths). Observers therefore
	// always see exact state; no staleness beyond the existing 150ms coalescing.
	const refreshRecentOutput = () => {
		if (!recentOutputDirty) return;
		recentOutputDirty = false;
		const tail =
			recentOutputTail.length > RECENT_OUTPUT_TAIL_BYTES
				? recentOutputTail.slice(-RECENT_OUTPUT_TAIL_BYTES)
				: recentOutputTail;
		const filtered = tail.split("\n").filter(line => line.trim());
		progress.recentOutput = filtered.slice(-8).reverse();
	};

	const emitProgressNow = () => {
		refreshRecentOutput();
		progress.durationMs = Date.now() - startTime;
		onProgress?.({ ...progress });
		// While the run does not hold its id, what is keyed by it is its holder's.
		const holds = holdsId();
		const activityGist =
			progress.lastIntent ?? (progress.currentTool ? `running ${progress.currentTool}` : undefined);
		if (activityGist && holds) AgentRegistry.global().setActivity(id, activityGist);
		const progressPayload = {
			index,
			agent: agent.name,
			agentSource: agent.source,
			task,
			parentToolCallId: args.parentToolCallId,
			detached: args.detached,
			assignment,
			progress: { ...progress },
			sessionFile: args.sessionFile,
		};
		if (holds)
			emitSubagentFrame(args.eventBus, args.subagentEventBus, TASK_SUBAGENT_PROGRESS_CHANNEL, progressPayload);
		lastProgressEmitMs = Date.now();
	};

	const scheduleProgress = (flush = false) => {
		if (flush) {
			if (progressTimeoutId) {
				clearTimeout(progressTimeoutId);
				progressTimeoutId = null;
			}
			emitProgressNow();
			return;
		}
		const now = Date.now();
		const elapsed = now - lastProgressEmitMs;
		if (lastProgressEmitMs === 0 || elapsed >= PROGRESS_COALESCE_MS) {
			if (progressTimeoutId) {
				clearTimeout(progressTimeoutId);
				progressTimeoutId = null;
			}
			emitProgressNow();
			return;
		}
		if (progressTimeoutId) return;
		progressTimeoutId = setTimeout(() => {
			progressTimeoutId = null;
			emitProgressNow();
		}, PROGRESS_COALESCE_MS - elapsed);
	};

	// The task wire schema carries no description: when the caller didn't pre-set
	// a UI label (e.g. the eval bridge's `label`), compress the assignment into a
	// tiny-model one-sentence label off the spawn's critical path. Best-effort —
	// a late label still lands via the finalize-time reads of `progress.description`;
	// failures just leave the label unset. A label that resolves before the session
	// is live (its agent registered) sends no frame of its own: the run's next frame
	// carries it.
	const labelSource = assignment?.trim();
	if (!args.description && args.modelRegistry && args.settings && labelSource) {
		generateTaskLabel(labelSource, args.modelRegistry, args.settings, id, abortSignal)
			.then(label => {
				if (!label || abortSignal.aborted || progress.description) return;
				progress.description = label;
				if (!resolved && activeSession) scheduleProgress();
			})
			.catch(err => {
				logger.debug("Subagent label generation failed", {
					id,
					error: err instanceof Error ? err.message : String(err),
				});
			});
	}

	const getMessageContent = (message: unknown): unknown => {
		if (!isRecord(message) || !("content" in message)) {
			return undefined;
		}
		return message.content;
	};

	const getMessageUsage = (message: unknown): unknown => {
		if (!isRecord(message) || !("usage" in message)) {
			return undefined;
		}
		return message.usage;
	};

	// Hysteresis: let the tail grow to 2x the cap before trimming, so the
	// 8KB slice copy runs once per ~8KB of output instead of on every token
	// once the cap is reached. refreshRecentOutput() re-applies the exact cap.
	const trimRecentOutputTail = () => {
		if (recentOutputTail.length > RECENT_OUTPUT_TAIL_BYTES * 2) {
			recentOutputTail = recentOutputTail.slice(-RECENT_OUTPUT_TAIL_BYTES);
		}
	};

	const appendRecentOutputTail = (text: string) => {
		if (!text) return;
		recentOutputTail += text;
		trimRecentOutputTail();
		// O(chunk) hot path: this runs on every text_delta token (hundreds/
		// thousands per second while streaming). Line reconstruction is deferred
		// to refreshRecentOutput() at the emit boundary.
		recentOutputDirty = true;
	};

	const replaceRecentOutputFromContent = (content: unknown[]) => {
		recentOutputTail = "";
		for (const block of content) {
			if (!block || typeof block !== "object") continue;
			const record = block as { type?: unknown; text?: unknown };
			if (record.type !== "text" || typeof record.text !== "string") continue;
			if (!record.text) continue;
			recentOutputTail += record.text;
			trimRecentOutputTail();
		}
		recentOutputDirty = true;
	};

	const resetRecentOutput = () => {
		recentOutputTail = "";
		recentOutputDirty = false;
		progress.recentOutput = [];
	};

	const emitSubagentEvent = (event: AgentSessionEvent) => {
		const payload = { id, event };
		emitSubagentFrame(args.eventBus, args.subagentEventBus, TASK_SUBAGENT_EVENT_CHANNEL, payload);
	};

	const recordExtractedToolData = (toolName: string, data: unknown): void => {
		progress.extractedToolData = progress.extractedToolData || {};
		const existing = progress.extractedToolData[toolName] || [];
		existing.push(data);
		progress.extractedToolData[toolName] = existing;
		if (toolName === "yield") {
			const item = isRecord(data) ? data : undefined;
			const incremental = Array.isArray(item?.type) && item.type.length > 0;
			// A forced final yield ends the run. Once the reminder ladder has
			// pinned `toolChoice` to `yield`, an incremental section satisfies
			// the pin without terminating the run, so re-prompting loops
			// forever: take the section as the final report it was asked for.
			yieldCalled = !incremental || finalYieldForced || item?.complete === true || item?.status === "aborted";
			yieldCallPending = false;
			if (yieldCalled) {
				yieldInvalidatedByAsync = false;
				yieldsRecorded++;
				yieldAcceptedAt = Date.now();
				// Submitted: the remaining work is finalization (or waiting on owned
				// async jobs), so stop showing the last stale self-estimate.
				if (completionProbe) progress.completionPercent = 99;
				args.onYieldAccepted?.();
			}
		}
	};

	/**
	 * Tool calls in flight, by call id. Sibling calls run concurrently, so one call ending must not
	 * blank or relabel another that is still running: the live row shows the newest started call, and
	 * when that call ends it falls back to the oldest one still running.
	 */
	const activeTools = new Map<
		string,
		{ tool: string; args?: string; argsKey?: string; intent?: string; startMs: number }
	>();
	let visibleToolCallId: string | undefined;
	// Providers that run the tool loop server-side (Cursor) execute tools while
	// the assistant message is still streaming. Each such tool result feeds
	// another model step that never surfaces as its own message, so it counts
	// as a request; otherwise one message could run hundreds of steps unbudgeted.
	// Parallel calls of one step count separately: Cursor's stream does not mark
	// step boundaries, so such a turn reaches its budget early.
	let assistantStreaming = false;

	/**
	 * Soft request budget: steer at the budget, stop the free-running turn at
	 * 1.5x, and hard-abort {@link BUDGET_STOP_GRACE_REQUESTS} requests later if
	 * the forced final yield never lands.
	 */
	const evaluateSoftRequestBudget = () => {
		if (softRequestBudget <= 0 || abortSent) return;
		const stopThreshold = softRequestBudget * 1.5;
		if (budgetStopRequested) {
			// Grace window after the stop: the forced yield needs a request or
			// two; a child that keeps burning requests instead of yielding is
			// hard-aborted.
			if (progress.requests >= stopThreshold + BUDGET_STOP_GRACE_REQUESTS) {
				requestAbort("budget");
			}
			return;
		}
		if (progress.requests >= stopThreshold) {
			requestBudgetStop();
			return;
		}
		if (!softRequestBudgetNotice || budgetSteerSent || progress.requests < softRequestBudget) return;
		budgetSteerSent = true;
		const steerSession = activeSession;
		if (!steerSession) return;
		// Build the notice now (the count at crossing time), but send behind an
		// async boundary: a synchronously-throwing send must never take down
		// event processing (which escalates to terminate).
		const notice = buildBudgetNotice(progress.requests, softRequestBudget);
		void Promise.resolve()
			.then(() => steerSession.sendUserMessage(notice, { deliverAs: "steer", attribution: "agent" }))
			.catch(err => {
				logger.warn("Subagent budget steer failed", {
					error: err instanceof Error ? err.message : String(err),
				});
			});
	};

	/**
	 * Whether an assistant event carries a reply of a run this monitor serves. Two bounds, both on
	 * where the event stands among the agent's runs ({@link eventOrderOf}): an external event speaks
	 * for no run at all, and a run outside {@link RunMonitorArgs.ownsRun} is another drive's. An
	 * event no agent stamped is the session's own and counts as this monitor's, as it always has.
	 */
	const isOwnReplyEvent = (event: AgentEvent): boolean => isOwnRunEvent(eventOrderOf(event), ownsRun);

	const processEvent = (event: AgentEvent) => {
		if (resolved) return;
		const now = Date.now();
		let flushProgress = false;

		switch (event.type) {
			case "message_start":
				if (event.message?.role === "assistant") {
					assistantStreaming = true;
					resetRecentOutput();
				}
				// An async-result follow-up injected after a recorded yield
				// supersedes that yield: its payload predates the job outcome the
				// model is now being shown. Un-latch so the quiescence barrier's
				// reminder ladder demands a fresh yield. Guarded on the run signal:
				// once the run is completing, late injections must not destabilize
				// the settled classification.
				if (yieldCalled && !abortSignal.aborted && isAsyncResultInjection(event.message)) {
					yieldCalled = false;
					yieldInvalidatedByAsync = true;
					yieldAcceptedAt = undefined;
				}
				break;

			case "tool_execution_start": {
				// A tool call of a run this monitor does not serve is another drive's work, not
				// this turn's: it belongs in neither this turn's tool tap nor its progress.
				if (!isOwnReplyEvent(event)) break;
				progress.toolCount++;
				progress.currentTool = event.toolName;
				let startArgs: Record<string, unknown> = {};
				if ("toolArgs" in event && isRecord(event.toolArgs)) {
					startArgs = event.toolArgs;
				} else if (isRecord(event.args)) {
					startArgs = event.args;
				}
				const editMode =
					event.toolName === "apply_patch"
						? "apply_patch"
						: ((activeSession?.getToolByName(event.toolName) as { mode?: EditMode } | undefined)?.mode ??
							undefined);
				const preview = extractToolArgsPreview(startArgs, event.toolName, editMode);
				progress.currentToolArgs = preview?.value;
				progress.currentToolArgsKey = preview?.key;
				progress.currentToolStartMs = now;
				const intent = event.intent?.trim() || undefined;
				// Per call: intent-optional tools (e.g. MCP) start without one, and
				// `lastIntent` would otherwise label them with the previous call's.
				progress.currentToolIntent = intent;
				activeTools.set(event.toolCallId, {
					tool: event.toolName,
					args: preview?.value,
					argsKey: preview?.key,
					intent,
					startMs: now,
				});
				visibleToolCallId = event.toolCallId;
				// A fast tool may finish before the coalesced update fires.
				// Publish both lifecycle edges rather than dropping its start.
				flushProgress = true;
				if (intent) {
					progress.lastIntent = intent;
				}
				if (event.toolName === "yield" && !yieldCalled) {
					yieldCallPending = true;
				}
				// Reset any prior in-flight task snapshot so we don't show stale
				// nested progress when the agent enters a fresh `task` call.
				if (event.toolName === "task") {
					progress.inflightTaskDetails = undefined;
				}
				break;
			}

			case "tool_execution_end": {
				// Another drive's tool result, its `yield` included: not this turn's work, and not
				// a reason to end this turn's run.
				if (!isOwnReplyEvent(event)) break;
				const finished = activeTools.get(event.toolCallId);
				activeTools.delete(event.toolCallId);
				if (finished) {
					progress.recentTools.unshift({
						tool: finished.tool,
						args: finished.args ?? "",
						argsKey: finished.argsKey,
						intent: finished.intent,
						isError: event.isError,
						endMs: now,
					});
					// Keep only last 5
					if (progress.recentTools.length > 5) {
						progress.recentTools.pop();
					}
				}
				if (args.onToolResult) {
					const content: unknown = isRecord(event.result) ? event.result.content : undefined;
					const text = Array.isArray(content)
						? content
								.flatMap(part =>
									isRecord(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : [],
								)
								.join("\n")
						: "";
					args.onToolResult({
						tool: event.toolName,
						intent: finished?.intent,
						text,
						isError: event.isError === true,
					});
				}
				if (visibleToolCallId === event.toolCallId) {
					const remaining = activeTools.entries().next().value;
					visibleToolCallId = remaining?.[0];
					const visible = remaining?.[1];
					progress.currentTool = visible?.tool;
					progress.currentToolArgs = visible?.args;
					progress.currentToolArgsKey = visible?.argsKey;
					progress.currentToolIntent = visible?.intent;
					progress.currentToolStartMs = visible?.startMs;
				}
				// The finalized TaskToolDetails will be captured below into
				// `extractedToolData.task`; drop the in-flight snapshot so the
				// renderer doesn't double-count it against the final entry.
				if (event.toolName === "task") {
					progress.inflightTaskDetails = undefined;
				}

				// Check for registered subagent tool handler
				const handler = subprocessToolRegistry.getHandler(event.toolName);
				const eventRecord: unknown = event;
				const eventArgs = isRecord(eventRecord) && isRecord(eventRecord.args) ? eventRecord.args : {};
				let endsRun = false;
				if (handler) {
					// Extract data using handler
					if (handler.extractData) {
						const data = handler.extractData({
							toolName: event.toolName,
							toolCallId: event.toolCallId,
							args: eventArgs,
							result: event.result,
							isError: event.isError,
						});
						if (data !== undefined) {
							recordExtractedToolData(event.toolName, data);
						}
					}

					if (event.toolName === "yield") {
						yieldCallPending = false;
						if (budgetCheckDeferred) {
							budgetCheckDeferred = false;
							// The yield validated without ending the run: the turn
							// that submitted it still counts against the budget.
							if (!yieldCalled) evaluateSoftRequestBudget();
						}
					}

					// Check if the handler wants to terminate the session. A forced
					// final yield terminates too: it was accepted as terminal above,
					// and leaving the turn running would let the pinned model answer
					// with another incremental section instead of finishing.
					const wantsTerminate =
						handler.shouldTerminate?.({
							toolName: event.toolName,
							toolCallId: event.toolCallId,
							args: eventArgs,
							result: event.result,
							isError: event.isError,
						}) === true;
					const forcedFinalYield = event.toolName === "yield" && finalYieldForced && yieldCalled;
					endsRun = wantsTerminate || forcedFinalYield;
					if (endsRun) {
						if (event.toolName === "yield" && sessionHasPendingAsyncWork()) {
							// Terminal yield with owner jobs still pending: park the
							// run behind the quiescence barrier instead of completing
							// it (see requestYieldTurnStop).
							requestYieldTurnStop();
						} else {
							requestAbort("terminate");
						}
					}
				}
				if (event.toolName === "yield") {
					if (event.isError && !abortSent) {
						consecutiveYieldToolErrors++;
						let yieldErrorText = "";
						const resultContent = event.result?.content;
						if (Array.isArray(resultContent)) {
							const textParts: string[] = [];
							for (const block of resultContent) {
								if (
									block &&
									typeof block === "object" &&
									"type" in block &&
									block.type === "text" &&
									"text" in block &&
									typeof block.text === "string"
								) {
									textParts.push(block.text);
								}
							}
							yieldErrorText = textParts.join("\n").trim();
						}
						if (consecutiveYieldToolErrors >= MAX_YIELD_TOOL_ERRORS) {
							const suffix = yieldErrorText ? ` Last yield error: ${yieldErrorText}` : "";
							failWithError(
								`Subagent submitted invalid yield results ${consecutiveYieldToolErrors} times; stopping to avoid an infinite submit loop.${suffix}`,
							);
						}
					} else if (!event.isError) {
						consecutiveYieldToolErrors = 0;
					}
				}
				flushProgress = true;
				if (assistantStreaming && !endsRun) {
					progress.requests += 1;
					// A sibling yield still validating may be the run's terminal
					// report; checking now could abort the response before it lands.
					if (yieldCallPending) budgetCheckDeferred = true;
					else evaluateSoftRequestBudget();
				}
				break;
			}

			case "tool_execution_update": {
				if (!isOwnReplyEvent(event)) break;
				// Surface nested-subagent progress mid-flight. The child task
				// tool emits incremental `onUpdate` calls carrying its current
				// `TaskToolDetails` (results + progress); we stash the latest
				// snapshot so the parent UI can render the in-flight subtree
				// without waiting for the call to finish.
				if (event.toolName === "task") {
					const partial = (event as { partialResult?: { details?: unknown } }).partialResult;
					const details = partial && typeof partial === "object" ? partial.details : undefined;
					if (details && typeof details === "object" && "results" in (details as TaskToolDetails)) {
						progress.inflightTaskDetails = details as TaskToolDetails;
						flushProgress = true;
					}
				}
				break;
			}

			case "message_update": {
				if (event.message?.role !== "assistant") break;
				// A reply from outside the task's runs, or from a run this monitor does not serve, is
				// no output of the task.
				if (!isOwnReplyEvent(event)) break;
				const assistantEvent = (
					event as AgentEvent & {
						assistantMessageEvent?: { type?: string; delta?: string };
					}
				).assistantMessageEvent;
				if (assistantEvent?.type === "text_delta" && typeof assistantEvent.delta === "string") {
					appendRecentOutputTail(assistantEvent.delta);
					break;
				}
				if (assistantEvent && assistantEvent.type !== "text_delta") {
					break;
				}
				const updateContent =
					getMessageContent(event.message) || (event as AgentEvent & { content?: unknown }).content;
				if (updateContent && Array.isArray(updateContent)) {
					replaceRecentOutputFromContent(updateContent);
				}
				break;
			}

			case "message_end": {
				// Extract text from assistant and toolResult messages (not user prompts)
				const role = event.message?.role;
				// A reply of a run this monitor does not serve is the session's newest run reply now, and the
				// salvage reads the session: it is refused there ({@link refuseReply}).
				if (role === "assistant" && !isOwnReplyEvent(event)) refuseReply(event.message);
				// A reply from outside the task's runs, or from a run this monitor does not serve, is no
				// answer, report, request or output of the task.
				if (role === "assistant" && isOwnReplyEvent(event)) {
					assistantStreaming = false;
					sawAssistantMessage = true;
					lastOwnReply = event.message as AssistantMessage;
					progress.requests += 1;
					const eventContent = isRecord(event) && "content" in event ? event.content : undefined;
					const messageContent = getMessageContent(event.message) || eventContent;
					if (messageContent && Array.isArray(messageContent)) {
						const turnText: string[] = [];
						let startedMoreWork = false;
						let completedServerWork = false;
						for (const block of messageContent) {
							if (!isRecord(block)) continue;
							if (block.type === "text" && typeof block.text === "string") {
								outputChunks.push(block.text);
								if (block.text) turnText.push(block.text);
								continue;
							}
							if (block.type !== "toolCall" || typeof block.name !== "string") continue;
							if (block.name === "yield") {
								if (!yieldCalled) {
									yieldCallPending = true;
									flushProgress = true;
								}
								continue;
							}
							if (isCursorExecResolved(block)) completedServerWork = true;
							else startedMoreWork = true;
							turnText.length = 0;
						}
						// Locally runnable calls make all prose in or before this turn
						// mid-work narration. Cursor exec-resolved calls already ran, so
						// text after the last one is a report; without such text, prior
						// prose predates that work and is invalidated.
						const text = turnText.join("\n");
						const decided = startedMoreWork || completedServerWork || text.trim().length > 0;
						if (decided) {
							lastReportTurnText = !startedMoreWork && text.trim().length > 0 ? text : undefined;
							const stopReason = isRecord(event.message) ? event.message.stopReason : undefined;
							if (lastReportTurnText !== undefined && stopReason === "stop") answersGiven++;
							// A retry or a resend goes on from a request an error or an abort cut off, so that
							// request's partial text never replaces the report a finished request already gave,
							// and neither does a local call the run never made. Work the provider already ran
							// did happen, cut-off stream or not, so the prose before it is stale.
							const cutOff = stopReason === "error" || stopReason === "aborted" || stopReason === "length";
							if (!cutOff) {
								lastValidReportTurnText = lastReportTurnText;
							} else if (completedServerWork) {
								lastValidReportTurnText = undefined;
							} else if (stopReason === "length" && lastValidReportTurnText === undefined) {
								// The output bound does not always end in a successor: where the window is still
								// open and the truncated text is a real deliverable, the session keeps the turn
								// and schedules nothing (session/session-maintenance.ts, "keeping truncated
								// turn"), since neither more room nor a retry would change the answer. That text
								// is then the only answer there is, so it stands; a finished request's report
								// still wins over it, and a call the run never made is still no answer.
								lastValidReportTurnText = lastReportTurnText;
							}
						}
					}
					// A yield awaiting validation suppresses the budget check for
					// its own turn (#5006). Defer it rather than drop it: every
					// yield turn latches the pending flag, so dropping the check
					// lets a run of yield-only turns never account for a request.
					if (yieldCallPending) budgetCheckDeferred = true;
					else evaluateSoftRequestBudget();
				}
				// Extract and accumulate usage (prefer message.usage, fallback to event.usage)
				const eventUsage = isRecord(event) && "usage" in event ? event.usage : undefined;
				const messageUsage = getMessageUsage(event.message) || eventUsage;
				// Another drive's request was not made for this turn, so its tokens and cost are not
				// this turn's to report.
				if (isRecord(messageUsage) && isOwnReplyEvent(event)) {
					// Only count assistant messages (not tool results, etc.)
					if (role === "assistant") {
						const costRecord = isRecord(messageUsage.cost) ? messageUsage.cost : undefined;
						hasUsage = true;
						accumulatedUsage.input += getNumberField(messageUsage, "input") ?? 0;
						accumulatedUsage.output += getNumberField(messageUsage, "output") ?? 0;
						accumulatedUsage.cacheRead += getNumberField(messageUsage, "cacheRead") ?? 0;
						accumulatedUsage.cacheWrite += getNumberField(messageUsage, "cacheWrite") ?? 0;
						accumulatedUsage.totalTokens += getNumberField(messageUsage, "totalTokens") ?? 0;
						accumulatedUsage.reasoningTokens =
							(accumulatedUsage.reasoningTokens ?? 0) + (getNumberField(messageUsage, "reasoningTokens") ?? 0);
						if (costRecord) {
							accumulatedUsage.cost.input += getNumberField(costRecord, "input") ?? 0;
							accumulatedUsage.cost.output += getNumberField(costRecord, "output") ?? 0;
							accumulatedUsage.cost.cacheRead += getNumberField(costRecord, "cacheRead") ?? 0;
							accumulatedUsage.cost.cacheWrite += getNumberField(costRecord, "cacheWrite") ?? 0;
							accumulatedUsage.cost.total += getNumberField(costRecord, "total") ?? 0;
							progress.cost = accumulatedUsage.cost.total;
						}
					}
					// Accumulate tokens for progress display
					progress.tokens += getUsageTokens(messageUsage);
					// Track latest per-turn context size so the UI can show
					// "current context", not just cumulative billing volume.
					if (role === "assistant") {
						const perTurnTotal = getNumberField(messageUsage, "totalTokens");
						if (perTurnTotal !== undefined && perTurnTotal > 0) {
							progress.contextTokens = perTurnTotal;
						}
					}
				}
				break;
			}

			case "agent_end":
				// Extract final content from assistant messages only (not user prompts)
				if (event.messages && Array.isArray(event.messages)) {
					for (const msg of event.messages) {
						if ((msg as { role?: string })?.role !== "assistant") continue;
						const messageContent = getMessageContent(msg);
						if (messageContent && Array.isArray(messageContent)) {
							for (const block of messageContent) {
								if (block.type === "text" && block.text) {
									finalOutputChunks.push(block.text);
								}
							}
						}
					}
				}
				flushProgress = true;
				break;
		}

		scheduleProgress(flushProgress);
	};

	const publishAdvisorState = (session: AgentSession | null): void => {
		// A runtime can attach after startup when model discovery finishes.
		// Retain this run's advised state through teardown for settled badges.
		if (!progress.advisor && session?.isAdvisorActive() === true) {
			progress.advisor = true;
			scheduleProgress(true);
		}
	};

	/**
	 * The replies that are not this run's work: {@link captureSalvage} hands none of them over as this run's
	 * last activity.
	 *
	 * First, what the session held when this monitor took it over: the work of drives and wake turns that
	 * had already ended. That is every reply the session held then, not only the one its reader answered
	 * with: a tree navigation, a context rebuild or a reload during this run makes any of them the session's
	 * newest run reply again, an older one or one on another branch as readily as the last, and hands it
	 * back as a copy. So each is kept by its object and by the identity stored with it
	 * ({@link sessionMessagePersistenceKey}, which every copy of it keeps), from the transcript and from
	 * every branch of the session's tree, and whether a terminal failure was retained in front of them.
	 *
	 * Then every reply of a run this monitor does not serve ({@link RunMonitorArgs.ownsRun}), as it ends: a
	 * wake turn's monitor stays subscribed through the post-turn settle, where a follow-up drive can take
	 * the session, and that drive's replies are the session's newest run replies when the turn's salvage
	 * reads them. They are that drive's work, kept the same way.
	 */
	let retainedAtStart: AssistantMessage | undefined;
	const refusedReplies = new WeakSet<AgentMessage>();
	const refusedReplyKeys = new Set<string>();
	/**
	 * Whether the boundary listed every reply the session can hand back. A session manager that read its
	 * session from the newest compaction on refuses to list its entries, so the replies before the cut and
	 * on other branches stay unknown here.
	 */
	let repliesListedAtStart = true;
	/** The session the boundary listed the replies of: a switch to another one brings back replies it never listed. */
	let sessionIdAtStart: string | undefined;
	let replyAtStartTaken = false;
	/** The session manager's readers the boundary uses. A session built for a test or a host may carry none of them. */
	type BoundaryManager = Partial<Pick<SessionManager, "getEntries" | "getSessionId" | "isHistoryLoaded">> | undefined;
	const refuseReply = (message: AgentMessage | undefined): void => {
		if (message?.role !== "assistant") return;
		refusedReplies.add(message);
		// A reply with no timestamp has no stored identity, only its object.
		if (typeof message.timestamp !== "number") return;
		const key = sessionMessagePersistenceKey(message);
		if (key !== undefined) refusedReplyKeys.add(key);
	};
	/** Whether `reply` is, or is a copy of, a reply that is not this run's work. */
	const isRefusedReply = (reply: AssistantMessage): boolean => {
		if (refusedReplies.has(reply)) return true;
		if (typeof reply.timestamp !== "number") return false;
		const key = sessionMessagePersistenceKey(reply);
		return key !== undefined && refusedReplyKeys.has(key);
	};
	/** Record the boundary once, the first time this monitor is given its session. */
	const takeReplyBoundary = (session: AgentSession): void => {
		if (replyAtStartTaken) return;
		replyAtStartTaken = true;
		try {
			refuseReply(session.getLastAssistantMessage({ runsOnly: true }));
			retainedAtStart = session.retainedTerminalFailure;
		} catch {
			// A partial session may not implement the readers; the salvage read below fails the same way.
		}
		try {
			// A session built for a test or a host may carry no transcript or tree of its own.
			for (const message of session.messages ?? []) refuseReply(message);
			for (const message of session.state?.messages ?? []) refuseReply(message);
			const manager: BoundaryManager = session.sessionManager;
			sessionIdAtStart = manager?.getSessionId?.();
			if (manager?.isHistoryLoaded?.() === false) {
				repliesListedAtStart = false;
			} else if (manager?.getEntries) {
				for (const entry of manager.getEntries()) {
					if (entry.type === "message") refuseReply(entry.message);
				}
			}
		} catch {
			repliesListedAtStart = false;
		}
	};

	const attach = (session: AgentSession): (() => void) => {
		takeReplyBoundary(session);
		// The session owns attribution: it knows which model produced its output
		// and withholds an armed-but-unproven fallback. Re-deriving that here from
		// the event stream got it wrong twice over — the stream also carries
		// advisor turns running on a different model, and a routing switch was
		// read as evidence the target had served.
		const publishServingModel = (): void => {
			const serving = session.servingModel;
			if (!serving) return;
			// A model swap moves the window the usage gauge divides by. Without
			// this the Agent Hub kept the startup model's window while labelling
			// the row with the fallback that replaced it. Models with no declared
			// window keep the last known one rather than blanking the gauge.
			const contextWindow =
				serving.contextWindow && serving.contextWindow > 0 ? serving.contextWindow : progress.contextWindow;
			if (
				serving.selector === progress.resolvedModel &&
				serving.modelIdentity === progress.resolvedModelIdentity &&
				serving.thinkingLevel === progress.resolvedThinkingLevel &&
				(progress.resolvedModelIsFallback ?? false) === serving.isFallback &&
				contextWindow === progress.contextWindow
			) {
				return;
			}
			progress.resolvedModel = serving.selector;
			progress.resolvedModelIdentity = serving.modelIdentity;
			progress.resolvedThinkingLevel = serving.thinkingLevel;
			progress.resolvedModelIsFallback = serving.isFallback;
			progress.contextWindow = contextWindow;
			scheduleProgress(true);
		};
		// Every reply the agent ends, of a run this monitor does not serve, is refused as it ends, read from the agent
		// itself: the session holds a reply's `message_end` back from its subscribers while a manual compaction or a
		// transition holds its events, and its restore puts the reply back into the transcript the salvage reads.
		const unsubscribeAgent = session.agent?.subscribe?.(event => {
			if (event.type === "message_end" && event.message.role === "assistant" && !isOwnReplyEvent(event)) {
				refuseReply(event.message);
			}
		});
		const unsubscribeSession = session.subscribe(event => {
			emitSubagentEvent(event);
			publishAdvisorState(session);
			publishServingModel();
			if (event.type === "auto_retry_start") {
				progress.retryState = {
					attempt: event.attempt,
					maxAttempts: event.maxAttempts,
					delayMs: event.delayMs,
					errorMessage: event.errorMessage,
					startedAtMs: Date.now(),
				};
				progress.retryFailure = undefined;
				scheduleProgress(true);
				return;
			}
			if (event.type === "auto_retry_end") {
				const attempt = progress.retryState?.attempt ?? event.attempt;
				progress.retryState = undefined;
				if (!event.success) {
					progress.retryFailure = {
						attempt,
						errorMessage: event.finalError ?? "Auto-retry failed",
						kind: event.kind,
						resetAtMs: event.resetAtMs,
					};
				}
				scheduleProgress(true);
				return;
			}
			if (isAgentEvent(event)) {
				// Breadcrumb the synchronous subagent event handling so the loop
				// watchdog can attribute any block to this in-process subagent.
				pushLoopPhase(`subagent:${id}`);
				try {
					processEvent(event);
				} catch (err) {
					logger.error("Subagent event processing failed", {
						error: err instanceof Error ? err.message : String(err),
					});
					requestAbort("terminate");
				} finally {
					popLoopPhase();
				}
			}
		});
		return () => {
			unsubscribeAgent?.();
			unsubscribeSession();
		};
	};

	const captureSalvage = (session: AgentSession): void => {
		// Best-effort salvage: capture the last assistant text so cancelled/aborted children can
		// surface "last activity" instead of "(no output)". It reads the session rather than the
		// monitor's own replies, and has to: it runs exactly where the monitor saw no reply of its
		// own, and the text it is after — a woken child's turn, the half-written answer an abort cut
		// off before its `message_end` — reaches a reader through the session and through nothing
		// else. Reading the monitor here instead leaves a woken child's relay empty.
		//
		// What the session's reader must not hand over is work from before this monitor took the
		// session: a cancelled drive whose runs send no request adds no reply, so the transcript
		// still ends with the one the drive before it produced, and that is the earlier drive's last
		// activity, not this drive's; and a tree navigation, a rebuild or a reload in the drive's prompt
		// makes any older reply the newest again. The bounds below are what tells them apart.
		try {
			// Runs only: a reply from outside the agent's runs is no run's last activity, and as the
			// transcript's newest it would stand in front of the reply the boundary refuses.
			const last = session.getLastAssistantMessage({ runsOnly: true });
			// A reply the session held when the boundary was taken, or a reply of another drive's run, by
			// the identity stored with it: an earlier drive's reply reads exactly like one of this drive's,
			// and a context rebuilt meanwhile hands it back as a copy, which a comparison of objects took for
			// a new reply. A reply of this drive whose identity one of them shares is refused with it:
			// nothing tells whose it is, and a collision must never pick a run.
			if (!last || isRefusedReply(last)) return;
			// A terminal failure the session had retained when the boundary was taken stands in
			// front of the transcript's own last reply, so the boundary never saw the reply it is
			// meant to refuse here. A run's start clears that retention, and the reader then falls
			// back to a reply from before this monitor, which nothing here tells from this run's own
			// work: salvage nothing rather than the drive before this one.
			if (retainedAtStart !== undefined) return;
			// Where the boundary could not list every reply the session can hand back, a reply it did not
			// list is not known to be new: the session manager read its session from the newest compaction
			// on, or this run moved the session to another session file. The object this monitor saw its own
			// run end with is this run's all the same.
			const manager: BoundaryManager = session.sessionManager;
			const listed = repliesListedAtStart && manager?.getSessionId?.() === sessionIdAtStart;
			if (!listed && last !== lastOwnReply) return;
			const lastContent = last.content;
			if (Array.isArray(lastContent)) {
				const text = lastContent
					.map(block => (block.type === "text" && typeof block.text === "string" ? block.text : ""))
					.filter(Boolean)
					.join("\n");
				if (text.trim()) {
					lastAssistantSalvageText = text;
				}
			}
		} catch {
			// Salvage is best-effort; partial sessions may not implement it
		}
	};

	return {
		progress,
		abortSignal,
		accumulatedUsage,
		hasUsage: () => hasUsage,
		yieldCalled: () => yieldCalled,
		yieldsRecorded: () => yieldsRecorded,
		markFinalYieldForced: (forced: boolean) => {
			finalYieldForced = forced;
		},
		yieldAcceptedAt: () => yieldAcceptedAt,
		runtimeLimitExceeded: () => runtimeLimitExceeded,
		terminalError: () => terminalError,
		hasExplicitAbortReason: () =>
			abortReason === "signal" ||
			abortReason === "shutdown" ||
			runtimeLimitExceeded ||
			budgetLimitExceeded ||
			budgetStopRequested,
		budgetStopRequested: () => budgetStopRequested,
		budgetNoticeDelivered: () => budgetSteerSent,
		softRequestBudget,
		waitForBudgetStop: () => budgetStopAbortPromise ?? Promise.resolve(),
		yieldInvalidatedByAsync: () => yieldInvalidatedByAsync,
		yieldTurnStopRequested: () => yieldTurnStopRequested,
		waitForYieldTurnStop: async () => {
			const pending = yieldTurnStopPromise;
			if (!pending) {
				yieldTurnStopRequested = false;
				return;
			}
			try {
				await pending;
			} finally {
				// Clear only after the abort settled so the idempotence gate in
				// requestYieldTurnStop stays closed while it is in flight.
				if (yieldTurnStopPromise === pending) {
					yieldTurnStopPromise = null;
					yieldTurnStopRequested = false;
				}
			}
		},
		// A soft stop that never escalated still identifies as a budget abort so
		// the lifecycle can park the agent as resumable instead of killing it.
		abortKind: () => abortReason ?? (budgetStopRequested ? "budget" : undefined),
		ownedJobsAbortReason: () => ownedJobsAbortReason(runEndKind()),
		isAbortedRun: () =>
			abortReason === "signal" ||
			abortReason === "shutdown" ||
			runtimeLimitExceeded ||
			budgetLimitExceeded ||
			abortReason === undefined,
		requestAbort,
		failWithError,
		abortActiveSession,
		waitForActiveSessionAbort,
		resolveSignalAbortReason,
		resolveAbortReasonText,
		setActiveSession: session => {
			activeSession = session;
			if (session) takeReplyBoundary(session);
			publishAdvisorState(session);
			if (session && completionProbe && !completionProbeStarted) {
				completionProbeStarted = true;
				startCompletionProbe({
					session: () => activeSession,
					signal: AbortSignal.any([listenerSignal, abortSignal]),
					onEstimate: (estimate, cost) => {
						if (resolved) return;
						// A probe in flight when the yield landed must not pull the bar back from 99%
						// or relabel the finished run with a stale step.
						if (!yieldCalled) {
							progress.completionPercent = estimate.percent;
							if (estimate.stage !== undefined) progress.stage = estimate.stage;
						}
						if (estimate.watch !== undefined) progress.watch = estimate.watch;
						progress.cost += cost;
						scheduleProgress(true);
					},
				});
			}
		},
		takeActiveSession: () => {
			const session = activeSession;
			activeSession = null;
			return session;
		},
		attach,
		captureSalvage,
		lastOwnReply: () => lastOwnReply,
		lastAssistantSalvageText: () => lastAssistantSalvageText,
		lastReportTurnText: () => lastReportTurnText,
		answersGiven: () => answersGiven,
		lastValidReportTurnText: () => lastValidReportTurnText,
		sawAssistantMessage: () => sawAssistantMessage,
		rawOutput: () => (finalOutputChunks.length > 0 ? finalOutputChunks.join("") : outputChunks.join("")),
		scheduleProgress,
		finish: () => {
			resolved = true;
			listenerController.abort();
			if (runtimeTimeoutId !== undefined) {
				clearTimeout(runtimeTimeoutId);
				runtimeTimeoutId = undefined;
			}
			if (progressTimeoutId) {
				clearTimeout(progressTimeoutId);
				progressTimeoutId = null;
			}
		},
	};
}

interface DriveOutcome {
	exitCode: number;
	error?: string;
	/** The error object the drive caught, when it caught one: a provider reports its failure as text. */
	failure?: unknown;
	aborted: boolean;
	abortReasonText?: string;
}

/**
 * Whether a settled drive handed over its final result — an accepted `yield`,
 * or for a message-result run a clean finish on a non-empty report turn — so
 * the caller can mark the registry ref accepted.
 */
function resultDelivered(outcome: DriveOutcome, monitor: SubagentRunMonitor, structured: boolean): boolean {
	if (structured) return monitor.yieldCalled();
	return outcome.exitCode === 0 && !outcome.aborted && monitor.lastReportTurnText() !== undefined;
}

const MAX_YIELD_RETRIES = 3;
const MAX_PROMPT_DISPATCH_ATTEMPTS = 4;
const PROMPT_DISPATCH_IDLE_TIMEOUT_MS = 5_000;

class PromptDispatchError extends Error {}

/** Failures no retry, reminder or notice turn can recover: they end the run. */
function endsRun(err: unknown): boolean {
	return err instanceof PromptDispatchError || err instanceof CostCapError;
}

/**
 * Drive one assignment through a live session: send the prompt (with `restore`,
 * go on with the turn the previous process left unfinished instead:
 * {@link AgentSession.restoreInterruptedTurn}), wait for idle,
 * remind the agent to `yield` (up to {@link MAX_YIELD_RETRIES} times), then
 * classify the terminal assistant state. A soft-budget stop short-circuits the
 * reminder ladder into a single forced final yield so partial findings still
 * come back as a real report. Without a `yield` tool (`structured: false`) an
 * idle turn already ended on the final message, so only a budget stop prompts
 * again: one tool-less wrap-up turn.
 */
async function driveSessionToResult(
	session: AgentSession,
	monitor: SubagentRunMonitor,
	task: string,
	options: {
		/** Open-endedness description forwarded to the session's `auto` thinking classifier. */
		solutionSpace?: string;
		/** `false` = no `yield` tool; the final assistant message is the result. Default `true`. */
		structured?: boolean;
		/**
		 * Invoked when the initial prompt loses a prompt race (AgentBusyError) before
		 * retrying. Lets the caller restore a safe contract and detach its monitor
		 * while backing off. Absent, the busy error keeps the old path.
		 */
		onPromptBusy?: () => Promise<void>;
		/** Go on with the interrupted turn instead of sending `task`, which only labels the run. */
		restore?: boolean;
		/** With {@link restore}: the cut-off calls not to run again, each with the subagents it started ({@link RestoreSkippedCalls}). */
		restoreSkipped?: RestoreSkippedCalls;
	} = {},
): Promise<DriveOutcome> {
	const { solutionSpace, onPromptBusy, restore, restoreSkipped } = options;
	const structured = options.structured !== false;
	const abortSignal = monitor.abortSignal;
	let exitCode = 0;
	let error: string | undefined;
	/** The error object this drive caught, when it caught one; see {@link DriveOutcome.failure}. */
	let failure: unknown;
	let aborted = false;
	let abortReasonText: string | undefined;
	// Cost-cap refusals are terminal: no retry or reminder can be sent until the cap is raised.
	const refusalBefore = session.costCapRefusal;
	const costCapRefusal = (): CostCapRefusal | undefined => {
		const refusal = session.costCapRefusal;
		return refusal !== refusalBefore ? refusal : undefined;
	};
	const checkAbort = () => {
		if (abortSignal.aborted) {
			aborted = monitor.isAbortedRun();
			if (aborted) {
				abortReasonText ??= monitor.resolveAbortReasonText();
			}
			exitCode = 1;
			throw new ToolAbortError();
		}
	};
	const awaitAbortable = async <T>(promise: Promise<T>): Promise<T> => {
		checkAbort();
		const { promise: abortPromise, reject } = Promise.withResolvers<never>();
		const onAbort = () => {
			try {
				checkAbort();
			} catch (err) {
				reject(err);
			}
		};
		abortSignal.addEventListener("abort", onAbort, { once: true });
		try {
			return await Promise.race([promise, abortPromise]);
		} finally {
			abortSignal.removeEventListener("abort", onAbort);
		}
	};
	/**
	 * Send a headless prompt, retrying pre-provider drops (`PromptDroppedError`).
	 * Local slash commands are disabled so an assignment always reaches the
	 * model. `forceFinalYield` arms the monitor's forced-final latch only while
	 * an attempt dispatches, so another turn's incremental `yield` during drop
	 * recovery stays incremental.
	 */
	const dispatchPrompt = async (
		text: string,
		promptOptions: PromptOptions,
		label: string,
		{ forceFinalYield = false }: { forceFinalYield?: boolean } = {},
	): Promise<void> => {
		for (let attempt = 1; attempt <= MAX_PROMPT_DISPATCH_ATTEMPTS; attempt++) {
			if (forceFinalYield) monitor.markFinalYieldForced(true);
			try {
				await awaitAbortable(session.prompt(text, { ...promptOptions, runCommands: false, throwOnDrop: true }));
				return;
			} catch (err) {
				if (!(err instanceof PromptDroppedError)) throw err;
			}
			const refusal = costCapRefusal();
			if (refusal) throw new CostCapError(refusal);
			if (forceFinalYield) monitor.markFinalYieldForced(false);
			if (attempt === MAX_PROMPT_DISPATCH_ATTEMPTS) {
				throw new PromptDispatchError(`${label} dropped before provider dispatch after ${attempt} attempts`);
			}
			const deadline = AbortSignal.timeout(PROMPT_DISPATCH_IDLE_TIMEOUT_MS);
			try {
				await untilAborted(AbortSignal.any([abortSignal, deadline]), () => session.waitForIdle());
			} catch (err) {
				checkAbort();
				if (deadline.aborted) {
					throw new PromptDispatchError(`${label} dropped before provider dispatch; session did not become idle`);
				}
				throw err;
			}
			await untilAborted(abortSignal, () => Bun.sleep(250 * 2 ** (attempt - 1)));
		}
	};

	// A run whose route hook let no request go out leaves its stop here; one recorded before this drive is not its.
	const routeStopAtStart = session.lastRouteStop;
	// So does a retry this drive's task could not run past; one left before this drive is not its. Until this drive
	// delivered (a yield, or a message-result answer, given during it), it is the task's outcome while it comes after the
	// newest reply that arrived (the session orders them); once it delivered, a later failure does not take the result
	// back. Delivery is latched for the drive: a later reset of the yield or the report text does not undo it.
	const retryFailureAtStart = session.unresolvedRetryFailure;
	const deliveriesAtStart = structured ? monitor.yieldsRecorded() : monitor.answersGiven();
	const driveDelivered = () => (structured ? monitor.yieldsRecorded() : monitor.answersGiven()) > deliveriesAtStart;
	const taskRetryFailure = () => {
		const failure = session.unresolvedRetryFailure;
		return failure !== retryFailureAtStart ? failure : undefined;
	};
	/** Why the kept failure stopped the run, when `reply` is that failure: the terminal reason a parent reads. */
	const keptFailureReason = (reply: { role: string } | undefined): string | undefined => {
		const failure = session.unresolvedRetryFailure;
		if (!failure?.reason || !reply) return undefined;
		return failure.error === reply || session.isNewestReplyOf(failure) ? failure.reason : undefined;
	};
	const outrankingRetryFailure = () => {
		if (driveDelivered()) return undefined;
		const failure = taskRetryFailure();
		return failure && session.retryFailureOutranks(failure) ? failure : undefined;
	};
	// A terminal outcome the session synthesised for this drive and retained without a reply of its
	// own: maintenance that gives up on a turn records one that way, so no `message_end` carries it
	// and the monitor's last reply is still the turn it gave up on. A run's start clears the record,
	// so one that differs from what the drive began with was retained during this drive and is its
	// own; one that is still the record the drive began with belongs to the drive before it, which
	// is the case a silent drive sees. This is the session's own record, like the route stop and the
	// kept failure beside it, not a message a context rebuild replaces.
	const retainedFailureAtStart = session.retainedTerminalFailure;
	const retainedTaskFailure = () => {
		const retained = session.retainedTerminalFailure;
		return retained !== retainedFailureAtStart ? retained : undefined;
	};
	// The reply of a run this drive owns, and nothing else. The monitor serving this drive saw its
	// `message_end` while attached here, so a reply an earlier drive produced is never one, whatever
	// the session's own reader answers: that reader also returns a reply pruned from the transcript
	// and retained for post-settle readers, and it stops returning it at the next run's start, so a
	// drive whose runs send no request can watch its answer change from one earlier drive's reply to
	// another's without producing any. Excluding the one reply a drive began with cannot see that;
	// owning the replies can. A reply from outside the agent's runs never reaches the monitor either.
	//
	// The exception is the same one as before: the newest reply that arrived is part of a kept failure
	// from after this drive delivered (that failure's own reply, or the reply its retry's own run ended
	// with before sending anything), which is not the task's and decides no reminder, barrier or
	// result. Every reader of the task's last reply reads it through this.
	const lastTaskReply = () => {
		const last = retainedTaskFailure() ?? monitor.lastOwnReply();
		if (!last || !driveDelivered()) return last;
		const failure = taskRetryFailure();
		return failure && session.isNewestReplyOf(failure) ? undefined : last;
	};

	try {
		try {
			// An IRC wake may own the session when this turn dispatches. Its prompt
			// wins the race and this prompt throws AgentBusyError; back off through
			// the caller hook and retry. Bounded so a wedged worker still resolves
			// instead of hanging the batch.
			let promptAttempts = 0;
			for (;;) {
				try {
					if (restore) await awaitAbortable(session.restoreInterruptedTurn(restoreSkipped));
					else await dispatchPrompt(task, { attribution: "agent", solutionSpace }, "initial prompt");
					break;
				} catch (error) {
					promptAttempts++;
					if (!(error instanceof AgentBusyError) || promptAttempts >= 3 || !onPromptBusy) throw error;
					await onPromptBusy();
				}
			}
			await awaitAbortable(session.waitForIdle());
		} catch (err) {
			// A budget stop or a yield turn-stop (terminal yield parked behind
			// the async quiescence barrier) cancels the free-running turn by
			// aborting the session, which can surface here as a rejected
			// prompt. Swallow it and drive the barrier/forced final yield
			// below; real caller/timeout aborts (monitor signal) and genuine
			// failures keep the old path.
			const recoverableStop = monitor.budgetStopRequested() || monitor.yieldTurnStopRequested();
			if (!recoverableStop || abortSignal.aborted || endsRun(err)) throw err;
		}

		// The forced final turn must answer through `yield`, or with no tools at all.
		const reminderToolChoice = structured ? buildNamedToolChoice("yield", session.model) : "none";

		const runYieldLadder = async (): Promise<void> => {
			let retryCount = 0;
			let retriesForced = false;
			while (!monitor.yieldCalled() && retryCount < MAX_YIELD_RETRIES && !abortSignal.aborted) {
				// A budget stop collapses the reminder ladder to a single forced
				// final yield: wait for the stop's session abort to settle, then
				// prompt once with the wrap-up reminder + named tool choice.
				const budgetStop = monitor.budgetStopRequested();
				if (!structured && !budgetStop) break;
				if (budgetStop) {
					retryCount = MAX_YIELD_RETRIES - 1;
					await monitor.waitForBudgetStop();
					if (monitor.yieldCalled() || abortSignal.aborted) break;
				}
				// Skip reminders when the model returned a terminal error (e.g.
				// rate-limit cap hit, auth failure), or when this task's retry of
				// an error could not run. Re-prompting would just hit the same
				// wall, multiplying the failure noise without any chance of
				// producing a yield.
				const lastBeforeReminder = lastTaskReply();
				if (lastBeforeReminder?.stopReason === "error" || outrankingRetryFailure()) break;
				// A turn waiting on owner work is a scheduling pause. The outer
				// barrier settles that work before a reminder counts against it.
				if (!budgetStop && session.hasPendingAsyncWork()) break;
				try {
					retryCount++;
					const reminder = prompt.render(submitReminderTemplate, {
						retryCount,
						maxRetries: MAX_YIELD_RETRIES,
						budgetStop,
						structured,
					});

					const isFinalRetry = retryCount >= MAX_YIELD_RETRIES;
					// Last chance: the next accepted yield ends the run, incremental
					// or not, so the pinned model cannot answer the pin forever.
					// Armed for this prompt's turn only — the quiescence barrier's
					// later notice turn may legitimately submit more sections.
					retriesForced = isFinalRetry;
					await dispatchPrompt(
						reminder,
						{
							attribution: "agent",
							synthetic: true,
							...(isFinalRetry && reminderToolChoice ? { toolChoice: reminderToolChoice } : {}),
						},
						"yield reminder",
						{ forceFinalYield: isFinalRetry },
					);
					await awaitAbortable(session.waitForIdle());
				} catch (err) {
					if (endsRun(err)) throw err;
					if (abortSignal.aborted || err instanceof ToolAbortError) {
						// Benign control-flow exit — user cancel (^C) or compaction aborting
						// pending operations both surface here as ToolAbortError. The outer
						// catch and finally already mark the run aborted; logging at ERROR
						// would spam operator dashboards with non-failures.
						logger.debug("Subagent prompt aborted");
					} else {
						logger.error("Subagent prompt failed", {
							error: err instanceof Error ? err.message : String(err),
						});
					}
				} finally {
					if (retriesForced) {
						retriesForced = false;
						monitor.markFinalYieldForced(false);
					}
				}
			}
		};

		// Yield ladder + quiescence barrier (structured concurrency), one
		// loop: a turn without a yield first settles pending owner work, then
		// spends reminders only after there is nothing left to wait for.
		// A yield also waits for quiescence; each delivered result supersedes
		// the previous yield and demands a fresh one.
		//
		// A final yield with owner background jobs still running or
		// undelivered is a scheduling pause, not run completion — the monitor
		// parks such a yield with a recoverable turn-stop instead of
		// terminating the run. Jobs are settled and their results folded into
		// the run as async-result follow-up turns; each delivered result
		// supersedes the yield it postdates, so the reminder ladder re-runs
		// to demand a fresh yield that accounts for it. Only a yield with no
		// pending owner work left is terminal — the isolation runner captures
		// and destroys the worktree right after this run resolves, so no
		// owner job that could still re-wake the session may outlive it.
		// Suppressed (acknowledged / wait-watched) jobs never re-wake the run
		// and are reaped at teardown.
		//
		// Before blocking on running jobs after a yield, tell the model ONCE
		// what it is waiting on so it can stand by or cancel the job. A turn
		// without a yield settles its pending jobs without an extra notice.
		// Runs that exhaust the ladder with no pending work, or hit a terminal
		// model error, skip the barrier; teardown reaps their jobs.
		let asyncPendingNoticeSent = false;
		while (!abortSignal.aborted) {
			if (!monitor.yieldCalled()) {
				await runYieldLadder();
				if (
					!monitor.yieldCalled() &&
					(monitor.budgetStopRequested() ||
						lastTaskReply()?.stopReason === "error" ||
						outrankingRetryFailure() ||
						!session.hasPendingAsyncWork())
				)
					break;
			}
			// Let the parked yield's turn-stop session abort settle before
			// prompting again (mirrors waitForBudgetStop).
			await awaitAbortable(monitor.waitForYieldTurnStop());
			if (!session.hasPendingAsyncWork()) {
				if (monitor.yieldCalled()) break;
				continue;
			}
			if (!monitor.yieldCalled()) {
				await awaitAbortable(session.settleAsyncWork());
				continue;
			}
			if (!asyncPendingNoticeSent) {
				asyncPendingNoticeSent = true;
				const running = session.getAsyncJobSnapshot()?.running ?? [];
				if (running.length > 0) {
					const jobs = running.map(job => `${job.id}${job.label ? ` (${job.label})` : ""}`).join(", ");
					const notice = prompt.render(subagentAsyncPendingTemplate, {
						count: running.length,
						multiple: running.length > 1,
						jobs,
					});
					try {
						await dispatchPrompt(notice, { attribution: "agent", synthetic: true }, "async-pending notice");
						await awaitAbortable(session.waitForIdle());
					} catch (err) {
						if (abortSignal.aborted || err instanceof ToolAbortError || endsRun(err)) throw err;
						// Other notice-turn failures leave the pending jobs to settle passively.
						logger.warn("Subagent async-pending notice failed", {
							error: err instanceof Error ? err.message : String(err),
						});
					}
					// Re-evaluate: the notice turn may have cancelled, watched, or
					// absorbed the jobs — or already re-yielded.
					continue;
				}
			}
			await awaitAbortable(session.settleAsyncWork());
			// Results delivered during the settle invalidated the recorded
			// yield: the next iteration's ladder demands a fresh one.
		}

		if (!monitor.yieldCalled()) {
			await awaitAbortable(session.waitForIdle());
		}

		// A retry that could not run (no route took it, its run could not start, its continuation was skipped) took the
		// task's failed request out of the transcript. Until this drive delivered, while that kept failure comes after the
		// newest reply that arrived, it is the outcome in both result modes, whatever the transcript's last reply is (an
		// earlier task's answer, an older abort or tool call): that reply decides nothing.
		const retryFailure = outrankingRetryFailure();
		// Once the drive delivered, a later kept failure is not the outcome, nor is the reply its retry's own run ended with
		// before sending anything (part of that failure): the delivered result stands.
		const taskReply = lastTaskReply();
		const outcomeReply = retryFailure ? undefined : taskReply;
		if (outcomeReply) {
			if (outcomeReply.stopReason === "aborted") {
				if (!monitor.yieldCalled() || monitor.runtimeLimitExceeded()) {
					aborted = monitor.isAbortedRun();
					if (aborted) {
						// A real caller signal or the wall-clock timer carries a precise
						// reason (signal.reason / "runtime limit exceeded"). An internal
						// turn abort does NOT — prefer the assistant message's own
						// errorMessage ("Request was aborted" or a specific stream error)
						// over the misleading "Cancelled by caller".
						abortReasonText ??= monitor.hasExplicitAbortReason()
							? monitor.resolveAbortReasonText()
							: outcomeReply.errorMessage?.trim() || monitor.resolveAbortReasonText();
					}
					exitCode = 1;
				}
			} else if (outcomeReply.stopReason === "error") {
				exitCode = 1;
				// Why the run stopped rides with the kept failure (a wait budget reached, a route that refused it).
				// A reply that IS that failure must carry it too, or the parent reads the provider error alone and
				// cannot tell a child the gateway held from one that broke on its work (review of this commit, P2).
				const keptReason = keptFailureReason(outcomeReply);
				const attributedReply = attributeSubagentError(errorDisplayText(outcomeReply), outcomeReply);
				error ??= keptReason ? `${attributedReply}\n${keptReason}` : attributedReply;
			}
		}

		// A budget-stopped run that still produced no result (no yield, or no
		// clean final message) is a budget abort: surface the precise reason
		// instead of a generic missing-result failure. A message-result drive
		// that gave its answer during the drive delivered, whatever came after.
		const delivered = structured ? monitor.yieldCalled() : driveDelivered() || outcomeReply?.stopReason === "stop";
		if (!delivered && monitor.budgetStopRequested() && !aborted) {
			aborted = true;
			abortReasonText ??= monitor.resolveAbortReasonText();
			exitCode = 1;
		}

		// The cap refused a request mid-run (the loop stops before the model call
		// without throwing): its message is why the run produced no result.
		const refusal = costCapRefusal();
		if (!delivered && refusal && !aborted) {
			exitCode = 1;
			error ??= refusal.message;
		}

		// The kept failure, with why its retry could not run (a route stop, a usage refusal, a walk that found no route,
		// how the retry's own run ended before it sent anything).
		if (retryFailure && !aborted) {
			exitCode = 1;
			const attributed = attributeSubagentError(errorDisplayText(retryFailure.error), retryFailure.error);
			error ??= retryFailure.reason ? `${attributed}\n${retryFailure.reason}` : attributed;
		}

		// No route could serve the run (every route cooling past the wait bound, or none that holds the context):
		// the stop names the route, its cause and its deadline, which is why the run produced no result.
		const routeStop = session.lastRouteStop;
		if (!delivered && routeStop !== undefined && routeStop !== routeStopAtStart && !aborted) {
			exitCode = 1;
			error ??= routeStop.reason;
		}

		// A recorded yield that async-result deliveries superseded and the
		// model never refreshed is stale: fail the run instead of letting the
		// parent act on a payload that predates the background job outcomes
		// the model was shown. The stale payload still ships through
		// finalizeSubprocessOutput's failed-after-yield path (exit 1 + stderr,
		// output preserved as salvage).
		if (monitor.yieldInvalidatedByAsync() && !abortSignal.aborted) {
			exitCode = 1;
			error ??=
				"Background job results arrived after the subagent's last yield; it did not submit a refreshed yield covering them.";
		}
	} catch (err) {
		if (abortSignal.aborted && monitor.yieldCalled() && !monitor.runtimeLimitExceeded()) {
			exitCode = 0;
		} else {
			exitCode = 1;
			if (!abortSignal.aborted) {
				// Kept as the object too: the parent's death line names the error's class.
				failure = err;
				// A cost-cap refusal is a reason for the parent, not a crash to diagnose.
				error =
					err instanceof CostCapError
						? err.message
						: err instanceof Error
							? err.stack || err.message
							: String(err);
			}
		}
	} finally {
		error ??= monitor.terminalError();
		if (abortSignal.aborted && (!monitor.yieldCalled() || monitor.runtimeLimitExceeded())) {
			aborted = monitor.isAbortedRun();
			if (aborted) {
				abortReasonText ??= monitor.resolveAbortReasonText();
			}
			if (exitCode === 0) exitCode = 1;
		}
	}

	return { exitCode, error, failure, aborted, abortReasonText };
}

function truncateResultOutput(
	rawOutput: string,
	missingYield: SingleResult["missingYield"],
): { content: string; truncated: boolean } {
	if (!missingYield) {
		const { content, truncated } = truncateTail(rawOutput, {
			maxBytes: MAX_OUTPUT_BYTES,
			maxLines: MAX_OUTPUT_LINES,
		});
		return { content, truncated: Boolean(truncated) };
	}
	const warning = missingYield === "wake" ? SUBAGENT_WARNING_MISSING_YIELD_WAKE : SUBAGENT_WARNING_MISSING_YIELD;
	const prefix = `${warning}\n\n`;
	const { content, truncated } = truncateTail(rawOutput.slice(prefix.length), {
		maxBytes: MAX_OUTPUT_BYTES - Buffer.byteLength(prefix),
		maxLines: MAX_OUTPUT_LINES - 2,
	});
	return { content: `${prefix}${content}`, truncated: Boolean(truncated) };
}

interface FinalizeRunArgs {
	monitor: SubagentRunMonitor;
	/**
	 * The run's outcome. `refused`: this launch never held the id (another agent holds it, or the launch ended while it
	 * waited to learn whether the id is free), so it changes nothing keyed by it. `failedUnheld`: such a launch ended
	 * on an error of its own, neither a refusal nor a cancel (the check whether the id is free threw), which its
	 * caller gets and its death line records.
	 */
	done: {
		exitCode: number;
		error?: string;
		aborted?: boolean;
		abortReason?: string;
		durationMs: number;
		refused?: boolean;
		failedUnheld?: boolean;
	};
	index: number;
	id: string;
	agent: AgentDefinition;
	task: string;
	assignment?: string;
	modelOverride?: string | string[];
	/** Explicit pre-expansion model role alias selected for this run. */
	modelRole?: string;
	/** `false` = no `yield` tool: the run's last report turn is the result verbatim. Default `true`. */
	structured?: boolean;
	outputSchema?: unknown;
	outputSchemaMode?: StructuredSubagentSchemaMode;
	outputSchemaSource?: StructuredSubagentSchemaSource;
	/** The structured result protocol was not submitted. */
	missingYield?: "initial" | "wake";
	/**
	 * Output to finalize in place of the monitor's accumulated text. A structured
	 * wake passes its final report turn, so narration set aside before later
	 * tool calls never reaches the parent.
	 */
	rawOutput?: string;
	signal?: AbortSignal;
	artifactsDir?: string;
	eventBus?: EventBus;
	subagentEventBus?: EventBus;
	parentToolCallId?: string;
	detached?: boolean;
	/**
	 * This finalize is a revival/wake or explicit follow-up turn, not the initial
	 * run. Structured turns only republish a real `yield`; message-result turns
	 * republish successful, non-empty reports only when the parent or the user
	 * requested the turn. These follow-up message results exclude peer replies
	 * and cancelled turns; the initial run is unaffected.
	 */
	followUpTurn?: boolean;
	publishMessageResult?: boolean;
	sessionFile?: string;
	initialSessionFile?: string;
	startTime: number;
	/**
	 * Settings whose `secrets.maskSessionStore` masks the `<id>.md` and `<id>.json` written here, and
	 * whose agent dir's secrets.yml the mask holds: the run's settings on the first run, the live
	 * subagent session's on a later turn.
	 */
	storeMaskSettings: Settings;
	/** The parent session's cwd, whose project secrets the mask holds. */
	storeMaskCwd: string;
}

/**
 * Turn a settled run into a {@link SingleResult}: resolve the yield payload via
 * {@link finalizeSubprocessOutput}, salvage cancelled-run output, write the
 * `<id>.md` output artifact, flush final progress, and emit the lifecycle end
 * event.
 */
async function finalizeRunResult(args: FinalizeRunArgs): Promise<SingleResult> {
	const { monitor, done, index, id, agent, task, assignment, signal, modelOverride, modelRole } = args;
	const progress = monitor.progress;
	let exitCode = done.exitCode;
	let stderr = done.error ?? "";

	// A structured run finalizes from its yield (falling back to the run's
	// output, or the caller's final report turn); a message-result run is
	// exactly its final report turn, never the narration of earlier turns.
	const structured = args.structured !== false;
	let rawOutput = args.rawOutput ?? (structured ? monitor.rawOutput() : (monitor.lastReportTurnText() ?? ""));
	const yieldItems = progress.extractedToolData?.yield as YieldItem[] | undefined;
	// Breadcrumb the synchronous yield-payload shaping (O(rawOutput)) so a block
	// here is attributed to this subagent rather than logged as "unknown".
	pushLoopPhase(`subagent:${id}`);
	let finalized: FinalizeSubprocessOutputResult;
	try {
		finalized = finalizeSubprocessOutput({
			rawOutput,
			exitCode,
			stderr,
			doneAborted: Boolean(done.aborted),
			signalAborted: Boolean(signal?.aborted),
			yieldItems,
			outputSchema: args.outputSchema,
			outputSchemaMode: args.outputSchemaMode,
			outputSchemaSource: args.outputSchemaSource,
			lastAssistantText: monitor.lastReportTurnText(),
			missingYield: args.missingYield,
			structured,
		});
	} finally {
		popLoopPhase();
	}
	rawOutput = finalized.rawOutput;
	exitCode = finalized.exitCode;
	stderr = finalized.stderr;
	// Salvage for cancelled/aborted children that produced no completed output:
	// surface the last assistant text + stats instead of "(no output)" so the
	// parent doesn't redo work the child already finished.
	const salvageText = monitor.lastAssistantSalvageText();
	if (
		(done.aborted || signal?.aborted || monitor.runtimeLimitExceeded()) &&
		!rawOutput.trim() &&
		salvageText !== undefined
	) {
		rawOutput = `[cancelled after ${progress.requests} req, ${progress.tokens} tok — last activity: "${formatSalvageSnippet(salvageText)}"]`;
	}
	const lastYield = yieldItems?.[yieldItems.length - 1];
	const yieldAbortReason = lastYield?.status === "aborted" ? lastYield.error || "Subagent aborted task" : undefined;
	const { abortedViaYield, hasYield } = finalized;
	const { content: truncatedOutput, truncated } = truncateResultOutput(rawOutput, finalized.missingYield);

	// Write output artifact (input and jsonl already written in real-time).
	// Compute output metadata for agent:// URL integration.
	//
	// Structured follow-ups need a real yield so conversational wakes cannot
	// replace the accepted artifact with a missing-yield warning (issue #9518).
	// Message-result agents publish successful reports the parent or the user
	// asked for, not conversational replies to peers or cancelled follow-ups.
	let outputMeta: { lineCount: number; charCount: number } | undefined;
	let outputPath: string | undefined;
	const hasMessageResult =
		args.publishMessageResult &&
		!structured &&
		exitCode === 0 &&
		!done.aborted &&
		!signal?.aborted &&
		!monitor.runtimeLimitExceeded() &&
		rawOutput.trim().length > 0;
	// A launch that never held its id writes no `<id>.md` or `<id>.json`: they are the owner's.
	if (args.artifactsDir && !done.refused && (!args.followUpTurn || hasYield || hasMessageResult)) {
		const candidatePath = path.join(args.artifactsDir, `${id}${OUTPUT_FILE_EXTENSION}`);
		// `agent://<id>` serves these files: they hold markers, the returned result keeps the values. A
		// mask that cannot be built fails this write, and so the sidecar's, and nothing else.
		let mask: SessionStoreMask | null = null;
		try {
			mask = settingsStoreMask(args.storeMaskSettings, args.storeMaskCwd);
			const storedOutput = mask?.maskText(rawOutput) ?? rawOutput;
			await writeArtifact(candidatePath, storedOutput);
			outputPath = candidatePath;
			outputMeta = {
				lineCount: countNewlines(storedOutput) + 1,
				charCount: storedOutput.length,
			};
		} catch (error) {
			logger.warn("Failed to persist subagent output artifact", {
				agentId: id,
				path: candidatePath,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		const structured = finalized.structuredOutput;
		const sidecarPath = path.join(args.artifactsDir, `${id}.json`);
		if (outputPath && structured && Object.hasOwn(structured, "data")) {
			try {
				const serialized = JSON.stringify(maskStoredData(structured.data, mask), null, 2);
				// `structured.data === undefined` (an own "data" key holding
				// `undefined`) makes JSON.stringify return `undefined` too —
				// neither a write nor a removal, which would leave a stale
				// sidecar from an earlier turn answering agent://<id>/<field>
				// with superseded data (PR #10625 review).
				if (serialized !== undefined) await writeArtifact(sidecarPath, `${serialized}\n`);
				else await fs.rm(sidecarPath, { force: true });
			} catch (error) {
				logger.warn("Failed to persist subagent structured output sidecar", {
					agentId: id,
					path: sidecarPath,
					error: error instanceof Error ? error.message : String(error),
				});
				// A stale sidecar from an earlier turn must not outlive this
				// turn's <id>.md just because the replacement write failed —
				// agent://<id>/<field> would keep answering with superseded data.
				try {
					await fs.rm(sidecarPath, { force: true });
				} catch (rmError) {
					logger.warn("Failed to drop stale subagent structured output sidecar", {
						agentId: id,
						path: sidecarPath,
						error: rmError instanceof Error ? rmError.message : String(rmError),
					});
				}
			}
		} else if (outputPath) {
			// This turn republished <id>.md; a stale sidecar from an earlier
			// turn would keep answering agent://<id>/<field> with the
			// superseded payload, so it must not outlive its <id>.md.
			try {
				await fs.rm(sidecarPath, { force: true });
			} catch (error) {
				logger.warn("Failed to drop stale subagent structured output sidecar", {
					agentId: id,
					path: sidecarPath,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	// Update final progress. A wall-clock timeout always wins: if the runtime
	// limit fired we report aborted/failed regardless of whether a yield landed
	// while we were tearing the session down. The yield data is still surfaced
	// to the caller via `progress.extractedToolData`, but the exit status must
	// reflect the timeout so on-call doesn't mistake a stuck run for success.
	const runtimeLimitExceeded = monitor.runtimeLimitExceeded();
	if (runtimeLimitExceeded && exitCode === 0) {
		exitCode = 1;
	}
	const wasAborted =
		runtimeLimitExceeded || Boolean(done.aborted) || abortedViaYield || (!hasYield && Boolean(signal?.aborted));
	const finalAbortReason = wasAborted
		? runtimeLimitExceeded
			? monitor.resolveAbortReasonText()
			: done.aborted
				? (done.abortReason ?? monitor.resolveAbortReasonText())
				: abortedViaYield
					? yieldAbortReason
					: signal?.aborted
						? monitor.resolveSignalAbortReason()
						: monitor.resolveAbortReasonText()
		: undefined;
	progress.status = wasAborted ? "aborted" : exitCode === 0 ? "completed" : "failed";
	// A launch that never held its id sends no frame under it: the observers' row for the id is the owner's. The
	// refused call's caller gets the refusal through the result.
	if (!done.refused) monitor.scheduleProgress(true);

	if (!done.refused) {
		// Emit lifecycle end event after finalization so yield status is reflected
		const settledPayload: SubagentLifecycleEvent = {
			id,
			agent: agent.name,
			parentToolCallId: args.parentToolCallId,
			detached: args.detached,
			agentSource: agent.source,
			description: progress.description,
			status: progress.status as "completed" | "failed" | "aborted",
			sessionFile: args.sessionFile,
			initialSessionFile: args.initialSessionFile,
			index,
		};
		emitSubagentFrame(args.eventBus, args.subagentEventBus, TASK_SUBAGENT_LIFECYCLE_CHANNEL, settledPayload);
	}

	// A run that crossed its soft request budget — the wrap-up notice was
	// delivered, or the run was force-stopped into a forced final yield — may
	// still finish as a normal "completed" result when the child cooperates.
	// Surface that regardless of final status, so the parent isn't left
	// thinking a budget-driven wrap-up was an ordinary completion.
	const budgetCrossed = monitor.budgetNoticeDelivered() || monitor.budgetStopRequested();

	return {
		index,
		id,
		agent: agent.name,
		agentSource: agent.source,
		task,
		assignment,
		description: progress.description,
		lastIntent: progress.lastIntent,
		exitCode,
		output: truncatedOutput,
		stderr,
		truncated: Boolean(truncated),
		...(finalized.missingYield ? { missingYield: finalized.missingYield } : {}),
		...(finalized.structuredOutput ? { structuredOutput: finalized.structuredOutput } : {}),
		durationMs: Date.now() - args.startTime,
		tokens: progress.tokens,
		requests: progress.requests,
		contextTokens: progress.contextTokens,
		contextWindow: progress.contextWindow,
		modelOverride,
		modelRole,
		resolvedModel: progress.resolvedModel,
		resolvedModelIdentity: progress.resolvedModelIdentity,
		resolvedThinkingLevel: progress.resolvedThinkingLevel,
		resolvedModelIsFallback: progress.resolvedModelIsFallback,
		resolvedModelRoute: progress.resolvedModelRoute,
		advisor: progress.advisor,
		error: exitCode !== 0 && stderr ? stderr : undefined,
		aborted: wasAborted,
		abortReason: finalAbortReason,
		budgetCrossed: budgetCrossed ? true : undefined,
		softRequestBudget: budgetCrossed ? monitor.softRequestBudget : undefined,
		usage: monitor.hasUsage() ? monitor.accumulatedUsage : undefined,
		outputPath,
		extractedToolData: progress.extractedToolData,
		retryFailure: progress.retryFailure,
		outputMeta,
	};
}

/** Inputs for {@link attachIrcWakeTurnMonitor}. */
export interface IrcWakeTurnMonitorOptions {
	/** Registry id of the kept-alive subagent whose undriven turns are monitored. */
	id: string;
	index?: number;
	agent: AgentDefinition;
	description?: string;
	modelOverride?: string | string[];
	/** Explicit pre-expansion model role alias selected for this run. */
	modelRole?: string;
	eventBus?: EventBus;
	subagentEventBus?: EventBus;
	parentToolCallId?: string;
	/** Fallback session file when the registry ref carries none. */
	sessionFile?: string;
	maxRuntimeMs?: number;
	/**
	 * Whether a turn the owner's own message woke asks for completion estimates
	 * (see {@link isCompletionProbeEnabled}); a peer-woken turn never does.
	 */
	completionProbe?: boolean;
	softRequestBudget?: number;
	softRequestBudgetNotice?: boolean;
	/** `false` = the session has no `yield` tool; see {@link ExecutorOptions.structured}. */
	structured?: boolean;
	outputSchema?: unknown;
	outputSchemaMode?: StructuredSubagentSchemaMode;
	outputSchemaSource?: StructuredSubagentSchemaSource;
	artifactsDir?: string;
	/** The parent session's cwd, whose secrets mask the `<id>.md` and `<id>.json` a turn rewrites. */
	storeMaskCwd: string;
	/**
	 * The parent conversation that spawned the agent, read from that conversation's own session at spawn. A wake
	 * turn counts it as an asker of the agent's report while it holds the parent's name. The spawn spec stores it,
	 * so a revive of the same record keeps it; once the parent has left that conversation (`/new`, a switch), a
	 * report no conversation of the turn asked for goes to the parent by IRC, marked.
	 */
	spawner?: OwnerConversation;
}

/** Sender + message id of one `irc:incoming` record that woke a turn. */
interface WakeSource {
	from: string;
	messageId?: string;
	/**
	 * Session-instance id the sender's message came from (the record's `fromInstance`): the relay answers that
	 * instance only. Undefined on a record without it, or for a waker no record names.
	 */
	fromInstance?: string;
	/**
	 * Whether the bus read {@link fromInstance} from the sender's name as the message entered it, instead of the
	 * send stamping it where it started (`IrcMessage.fromInstanceGuessed`): the relay still answers it, but it
	 * names no owner conversation that asked.
	 */
	instanceGuessed?: boolean;
	/** The sender's session id and title, as its send captured them with {@link fromInstance}. */
	fromSession?: IrcSessionName;
}

/** The wakers of a turn, one per sender session instance: the relay answers each once ({@link wakeAsks} keeps all). */
function wakeSources(records: AgentMessage[], selfId: string): WakeSource[] {
	const sources: WakeSource[] = [];
	for (const source of wakeAsks(records, selfId)) {
		// Two agents that held one name in turn are two wakers, each owed its own answer.
		if (sources.some(known => known.from === source.from && known.fromInstance === source.fromInstance)) continue;
		sources.push(source);
	}
	return sources;
}

/**
 * Every record that asked a turn for an answer, in order, one per record: a sender instance's records stay apart, so
 * an owner binding reads where each of them asked ({@link wakeSources} collapses them for the relay).
 */
function wakeAsks(records: AgentMessage[], selfId: string): WakeSource[] {
	const sources: WakeSource[] = [];
	for (const record of records) {
		if (record.role !== "custom") continue;
		const details = record.details && typeof record.details === "object" ? record.details : undefined;
		const from = details ? Reflect.get(details, "from") : undefined;
		if (typeof from !== "string" || from === selfId) continue;
		const instance = details ? Reflect.get(details, "fromInstance") : undefined;
		const fromInstance = typeof instance === "string" ? instance : undefined;
		const fromSession = details ? ircSessionName(Reflect.get(details, "fromSession")) : undefined;
		// Automated wake-turn relays are answers, not wake sources: relaying one
		// back would ping-pong two idle peers forever. A broadcast leg is not one
		// either: it asks no one in particular, so relaying every woken peer's
		// turn back would flood the broadcaster with "not for me" replies.
		// A progress note promises a later answer and asks nothing back.
		if (
			details &&
			(Reflect.get(details, "wakeRelay") === true ||
				Reflect.get(details, "broadcast") === true ||
				Reflect.get(details, "progress") === true)
		)
			continue;
		const messageId = details ? Reflect.get(details, "id") : undefined;
		sources.push({
			from,
			messageId: typeof messageId === "string" ? messageId : undefined,
			...(fromInstance !== undefined ? { fromInstance } : {}),
			...(details && Reflect.get(details, "fromInstanceGuessed") === true ? { instanceGuessed: true } : {}),
			...(fromSession ? { fromSession } : {}),
		});
	}
	return sources;
}

/** A record's `fromSession` when it has the shape a send stamps ({@link IrcSessionName}), its entry included. */
function ircSessionName(value: unknown): IrcSessionName | undefined {
	if (!isRecord(value) || typeof value.sessionId !== "string" || !value.sessionId) return undefined;
	return {
		sessionId: value.sessionId,
		...(typeof value.title === "string" && value.title ? { title: value.title } : {}),
		...(typeof value.entryId === "string" && value.entryId ? { entryId: value.entryId } : {}),
		...(value.beforeFirstEntry === true && !value.entryId ? { beforeFirstEntry: true as const } : {}),
	};
}

/**
 * Hand a woken subagent's turn output to whoever woke it, when the subagent
 * did not answer them itself. A re-`yield` delivers the `<task-result>`
 * envelope (the artifact was just rewritten, so it carries the `agent://`
 * pointer); a plain turn delivers its final assistant text. Without this, a
 * recipients without a dedicated messaging tool can still answer a sender;
 * otherwise their re-yield silently
 * updates the artifact nobody is told to re-read.
 */
async function relayWakeTurnOutput(args: {
	id: string;
	records: AgentMessage[];
	turnStartTime: number;
	/**
	 * What this turn's own runs sent `peer`, and queued for it still in delivery, to its session instance
	 * `toInstance` when given, read in one step ({@link IrcBusReads.repliesSince}).
	 */
	repliesTo: (peer: string, toInstance?: string) => TurnReplies;
	yielded: boolean;
	result: SingleResult | undefined;
	turnText: string;
	/** Short, attributed peer-visible error text (no stack) when the turn died on an error. */
	error: string | undefined;
	/** Whether the turn was aborted (runtime limit, cancellation, hard abort). */
	aborted: boolean;
	/** Reason text for an aborted turn, from {@link SubagentRunMonitor.resolveAbortReasonText}. */
	abortReason: string | undefined;
	/**
	 * The route stop the turn's own last run ended with, when that stop is the turn's outcome: each relay carries it
	 * as {@link IrcMessage.routeStop}, the stop typed apart from the reply text.
	 */
	routeStop: string | undefined;
	/** A {@link finalizeRunResult} throw, so the waiter is notified instead of stranded. */
	finalizeError: unknown;
	/**
	 * The owner, when this turn's report reaches it on the owner's own route (its wake job, or the marked report
	 * by IRC): its records are answered there, not relayed.
	 */
	ownerReportedId: string | undefined;
	/** Session-instance id of the woken session, read when its turn started: the relay's sender. */
	fromInstance: string | undefined;
	deferReply: (reply: Promise<void>) => void;
}): Promise<void> {
	const bus = ircBusReads();
	const sendToWaker = wakeRelaySender();
	const sources = wakeSources(args.records, args.id);
	if (sources.length === 0) return;
	const failed = wakeTurnFailed(args);
	for (const source of sources) {
		if (source.from === args.ownerReportedId) continue;
		// The relay answers the session instance the waker's message came from. A record that does not say which
		// one names nobody for sure: nothing is sent.
		if (source.fromInstance === undefined) {
			logger.warn("IRC wake-turn relay not sent: the waking message names no sender instance", {
				from: args.id,
				to: source.from,
			});
			continue;
		}
		// Every reply this agent queued for the waker goes out before the relay, whatever run queued it: one sender's
		// messages to one recipient keep their order. Read before the snapshot: a reply that leaves the queue between
		// the two reads is in the snapshot's `sent`, never in neither.
		const pending = bus.pendingReplyDeliveries(args.id, source.from, args.turnStartTime);
		// Only a message of this turn's runs to the waker's own instance answered it: one to a later holder of its
		// name did not. Sent and queued are read together, so a reply delivered between them is not lost from both.
		// Whether a queued reply is this turn's answer is the snapshot's `queued`: a reply another drive queued is
		// that drive's, and "unchecked" means it could not be checked.
		const replies = args.repliesTo(source.from, source.fromInstance);
		if (replies.sent && !failed) continue;
		// Only a failed relay says a message is still queued, as before; that it could not be checked is said either way.
		const messagePending = replies.queued === "unchecked" ? "unchecked" : failed && replies.queued;
		const body = buildWakeRelayBody({ ...args, alreadyMessaged: replies.sent, messagePending });
		if (!body) continue;
		/** One delivery of the relay; `sequence` is its reservation when it waited for this agent's queued replies. */
		const deliver = (sequence?: number): Promise<IrcDeliveryReceipt> =>
			sendToWaker({
				from: args.id,
				to: source.from,
				body,
				replyTo: source.messageId,
				wakeRelay: true,
				...(args.routeStop !== undefined ? { routeStop: args.routeStop } : {}),
				sequence,
				...(args.fromInstance !== undefined ? { fromInstance: args.fromInstance } : {}),
				...(source.fromInstance !== undefined ? { toInstance: source.fromInstance } : {}),
			});
		// A waker that was changing conversation (`/new`, a switch, a branch) refused the relay and the bus kept nothing.
		// It goes again once that change ends, as an owner report does, but only while the waker is still the
		// conversation that asked: a change that committed left a conversation this relay does not answer.
		const resend = async (first: IrcDeliveryReceipt, sequence?: number): Promise<void> => {
			let receipt = first;
			for (let resends = 0; receipt.outcome === "failed"; resends++) {
				if (resends >= REFUSED_REPORT_RESENDS || !isInstanceChangedRefusal(receipt)) {
					logger.warn("IRC wake-turn relay failed", {
						from: args.id,
						to: source.from,
						error: receipt.error,
						resends,
					});
					return;
				}
				await admissionOf(receipt.to);
				if (refInstanceId(AgentRegistry.global().get(receipt.to)) !== source.fromInstance) {
					logger.debug("IRC wake-turn relay not sent again: the waker left the conversation that asked", {
						from: args.id,
						to: source.from,
					});
					return;
				}
				receipt = await deliver(sequence);
			}
		};
		// The relay goes at once only when nothing this agent sent the waker is still queued, by either read.
		if (failed || (pending.length === 0 && replies.queued !== true)) {
			const receipt = await deliver();
			// Sent again apart from this loop: the next waker's relay does not wait for this waker's change to end.
			if (receipt.outcome === "failed") {
				args.deferReply(
					resend(receipt).catch(error => {
						logger.warn("IRC wake-turn relay threw", { id: args.id, to: source.from, error: String(error) });
					}),
				);
			}
			continue;
		}
		// Set below, before the fallback reads it: its first step awaits.
		const order: { sequence?: number } = {};
		const fallback = (async () => {
			let waits = pending;
			for (;;) {
				await Promise.all(waits);
				const now = args.repliesTo(source.from, source.fromInstance);
				if (now.sent) return;
				// A reply of this turn queued after the first read: wait for it too, then ask again.
				if (now.queued !== true) break;
				waits = bus.pendingReplyDeliveries(args.id, source.from, args.turnStartTime);
				if (waits.length === 0) break;
			}
			await resend(await deliver(order.sequence), order.sequence);
		})().catch(error => {
			logger.warn("IRC wake-turn relay threw", { id: args.id, to: source.from, error: String(error) });
		});
		// Keep reply waits open between the explicit send settling and the fallback's receipt.
		order.sequence = bus.trackQueuedSend(args.id, [source.from], fallback, { wakeRelay: true });
		args.deferReply(fallback);
	}
}

/**
 * What a wake turn's own runs sent a peer, and queued for it still in delivery ({@link IrcBusReads.repliesSince}).
 * `"unchecked"`: the queue could not be read (a main thread older than this worker); a queued reply then counts as
 * no answer, and what the waker is told says it could not be checked.
 */
interface TurnReplies {
	sent: boolean;
	queued: boolean | "unchecked";
}

/** Whether a wake turn died on an error, a cancellation, or a finalization throw instead of completing. */
function wakeTurnFailed(outcome: { error: string | undefined; aborted: boolean; finalizeError: unknown }): boolean {
	return outcome.error !== undefined || outcome.aborted || outcome.finalizeError !== undefined;
}

/** The distinct, non-empty reasons, one per line. */
function joinReasons(reasons: ReadonlyArray<string | undefined>): string {
	return [
		...new Set(reasons.filter((reason): reason is string => reason !== undefined && reason.trim().length > 0)),
	].join("\n");
}

/** `text` closed as a sentence: a reason that already ends one (a route stop's does) gets no second period. */
function asSentence(text: string): string {
	const trimmed = text.trimEnd();
	return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/**
 * Body for a wake-turn relay, distinguishing the terminal outcomes a waiter
 * would otherwise see as the same generic "stopped without replying" note:
 * a real answer (yield summary or turn text), a provider failure carrying the
 * attributed `[provider/model] <error>`, a cancellation with its reason, a
 * finalization throw, a completed turn whose only output was an IRC message
 * (`alreadyMessaged`, reached from the parent-owned wake job), or a turn that
 * ran and produced nothing. A turn that yielded an artifact before failing is
 * reported via that artifact's summary rather than contradicted with a "no
 * output" claim; on a failed turn, an `alreadyMessaged` waker is told the
 * earlier message was not the answer. Every
 * non-answer notice carries a `history://<id>` pointer so the peer can inspect
 * the transcript. Exported for a focused contract test of the yielded-failure
 * branch, which the observer seam cannot drive.
 */
export function buildWakeRelayBody(args: {
	id: string;
	yielded: boolean;
	result: SingleResult | undefined;
	turnText: string;
	error: string | undefined;
	aborted: boolean;
	abortReason: string | undefined;
	finalizeError: unknown;
	alreadyMessaged: boolean;
	/** Whether a message from this turn is still queued; `"unchecked"`: that could not be checked. */
	messagePending?: boolean | "unchecked";
}): string {
	const transcript = `See history://${args.id} for details.`;
	// Computed once, above the completed/failed split: a turn that yielded an
	// artifact before failing must be reported, never contradicted.
	const summary =
		args.yielded && args.result?.outputPath
			? formatTaskResultSummary(args.result, { totalDurationMs: args.result.durationMs })
			: undefined;

	const headline = args.error
		? `Wake turn failed: ${asSentence(args.error)}`
		: args.aborted
			? `Wake turn was cancelled${args.abortReason?.trim() ? `: ${args.abortReason.trim()}` : ""}.`
			: undefined;
	if (headline) {
		if (summary) {
			return `${headline} A result was recorded before the turn ended:\n\n${summary}\n\n${transcript}`;
		}
		const unchecked = args.messagePending === "unchecked";
		const context =
			args.messagePending === true
				? "A message from this turn is still queued."
				: `${
						args.alreadyMessaged
							? "You received a message earlier in this turn, but that was not the answer and nothing further was sent."
							: "No answer was produced."
					}${unchecked ? " Whether a message from this turn is still queued could not be checked." : ""}`;
		return `${headline} ${context} ${transcript}`;
	}

	// Peer relays filter already-messaged completed turns upstream; parent-owned
	// wake jobs still need an accurate completion when IRC was the only output.
	const answer = summary ?? args.turnText.trim();
	if (answer) return answer;
	if (args.finalizeError) {
		const message = args.finalizeError instanceof Error ? args.finalizeError.message : String(args.finalizeError);
		return `Wake turn failed to finalize: ${message}. No answer was produced. ${transcript}`;
	}
	if (args.messagePending === true) {
		return `Wake turn completed; ${args.id} queued a message during this turn. ${transcript}`;
	}
	if (args.alreadyMessaged) {
		return `Wake turn completed; ${args.id} sent a message during this turn. ${transcript}`;
	}
	if (args.messagePending === "unchecked") {
		return `Wake turn produced no output, and whether ${args.id} queued a message during this turn could not be checked. ${transcript}`;
	}
	return `Wake turn produced no output. ${transcript}`;
}

/** Extracts display text from an IRC/aside record's content, shared by the custom-role and
 *  user-role branches below (both fields share the same string | text-part-array shape). */
function extractIrcRecordText(content: string | ReadonlyArray<{ type: string; text?: string }>): string {
	if (typeof content === "string") return content;
	return content
		.filter(part => part.type === "text")
		.map(part => part.text ?? "")
		.join("\n");
}

/**
 * Bracket a kept-alive subagent's undriven turns — autonomous IRC wakes,
 * focused-session prompts and bare queued/async continuations — with a task
 * run monitor so RPC/collab subscribers see lifecycle/progress frames and
 * accepted results rewrite the artifact. Shared by the live executor reviver
 * and the persisted cold-revive path; the observer finishes after the session
 * has flushed its post-prompt settle (see {@link AgentSession.setIrcWakeTurnObserver}).
 *
 * The turn's output reaches the parent as an async job when its message woke
 * the turn, its mid-turn request was consumed, the turn yielded, or a user
 * prompt completed a message result, and the other waking peers via
 * {@link relayWakeTurnOutput}; the relay is registered as a pending reply on
 * the session up front so a `send await:true` waiter holds its "stopped
 * without replying" verdict until the relay has been delivered.
 */
export function attachIrcWakeTurnMonitor(session: AgentSession, options: IrcWakeTurnMonitorOptions): void {
	const { id, agent } = options;
	const index = options.index ?? 0;
	const maxRuntimeMs = options.maxRuntimeMs ?? 0;
	const softRequestBudget = options.softRequestBudget ?? 0;
	const softRequestBudgetNotice = options.softRequestBudgetNotice ?? softRequestBudget > 0;
	session.setIrcWakeTurnObserver((records, turn) => {
		// Autonomous IRC wake turns reuse the session's YieldTool just like
		// runSubagentFollowUpTurn; clear the prior run's incremental-section flag
		// and retry counters so this wake turn's guards see only its own state.
		resetYieldTurnState(session.getToolByName("yield"));
		const ircTask =
			records
				.map(record => {
					if (record.role === "custom") {
						const body =
							record.details && typeof record.details === "object"
								? Reflect.get(record.details, "message")
								: undefined;
						if (typeof body === "string") return body;
						return extractIrcRecordText(record.content);
					}
					// User prompts: typed text, or the synthetic `.`/`c` continue directive.
					if (record.role === "user" || record.role === "developer") return extractIrcRecordText(record.content);
					return "";
				})
				.filter(Boolean)
				.join("\n\n") || "IRC follow-up";
		const turnStartTime = Date.now();
		// The session instance this turn answers from, read now: the relay's sender.
		const wokenInstance = session.instanceId;
		const relay = Promise.withResolvers<void>();
		session.trackIrcReply(relay.promise);
		const sessionFile = AgentRegistry.global().get(id)?.sessionFile ?? options.sessionFile ?? undefined;
		// The owner gets this turn's report when its message woke the turn, its mid-turn request was consumed, the
		// turn yielded, or a message result was written (`ownerDue` below). The report goes to the owner
		// conversation that asked for it, bound by session instance, through an owner-routed job: ordinary
		// async-result delivery, and what its `wait` blocks on. A parent wake owns the whole turn; a mid-turn parent
		// request owns it only after its steer is consumed; otherwise only an accepted yield registers a job, before
		// the ref goes idle. When two conversations of the owner asked, the report is for the one that holds the
		// owner's name as the turn settles: a later asker's consumed steer rebinds the job to it. When the
		// conversation that holds the owner's name did not ask, no job is registered and the report goes to the
		// owner's name by IRC, marked as one whose conversation could not be confirmed.
		const registry = AgentRegistry.global();
		const ownerId = registry.get(id)?.parentId;
		// The owner conversations that asked for this turn's report, by session instance, and every ask of each, oldest
		// first, captured where it was made: the spawn of the agent, each message that woke the turn, and each steer
		// that joined it. A conversation keeps all of its asks: a leaf move back past one leaves the others it holds.
		// A message or a steer that named no conversation adds none, nor does an instance the bus read from the
		// owner's name as the message entered it (`instanceGuessed`): that is whoever held the name then.
		const askers = new Map<string, OwnerConversation[]>();
		const addAsk = (ask: OwnerConversation): void => {
			const asks = askers.get(ask.instanceId);
			if (asks) asks.push(ask);
			else askers.set(ask.instanceId, [ask]);
		};
		if (options.spawner) addAsk(options.spawner);
		const ownerSources = wakeSources(records, id).filter(source => source.from === ownerId);
		const namedAsker = (source: WakeSource | undefined): string | undefined =>
			source?.instanceGuessed ? undefined : source?.fromInstance;
		// Every ask of the owner's records, also two of one conversation that the relay answers once: each names where
		// in that conversation it asked, and an ask whose entry was not read exempts none of them.
		for (const source of wakeAsks(records, id)) {
			const instance = source.from === ownerId ? namedAsker(source) : undefined;
			if (instance !== undefined) addAsk({ instanceId: instance, ...source.fromSession });
		}
		const ownerWoken = ownerSources.length > 0;
		// Whether the branch of the conversation `instanceId` names still holds each entry its asks were made at, read
		// as the turn settles from that conversation's session when it is homed on another thread: its handle answers
		// only by a call there (`readHoldsEntry`). A session homed on this thread is read at once ({@link newestHeldAsk}).
		let askHolds: { instanceId: string; held: ReadonlyMap<string, boolean> } | undefined;
		const readAskHolds = (): Promise<typeof askHolds> | undefined => {
			const holder = ownerId === undefined ? undefined : registry.get(ownerId);
			const instanceId = refInstanceId(holder);
			const session = holder?.session;
			const asks = instanceId === undefined ? undefined : askers.get(instanceId);
			if (instanceId === undefined || !asks || !session?.readHoldsEntry || session.holdsEntry) return undefined;
			const readHoldsEntry = session.readHoldsEntry.bind(session);
			const held = new Map<string, boolean>();
			const entries = new Set(asks.flatMap(ask => (ask.entryId === undefined ? [] : [ask.entryId])));
			const reads = [...entries].map(async entryId => {
				try {
					held.set(entryId, await readHoldsEntry(entryId));
				} catch (error) {
					// Not read: the ask counts as held, as an entry the session cannot place does.
					logger.warn("IRC wake-turn owner branch read failed", {
						id,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			});
			return Promise.all(reads).then(() => ({ instanceId, held }));
		};
		// The newest ask of the conversation `instanceId` names that its branch still holds, read from `session`, which
		// runs it: the ask a report for that conversation answers. An ask that named no entry, and an entry the session
		// cannot place or whose read failed, count as held. None when the leaf moved back past every ask of that
		// conversation: only then does it count as moved back past the turn that asked.
		const newestHeldAsk = (
			instanceId: string,
			session: AgentSessionHandle | null | undefined,
		): OwnerConversation | undefined => {
			const read = askHolds?.instanceId === instanceId ? askHolds.held : undefined;
			return askers
				.get(instanceId)
				?.findLast(
					({ entryId }) =>
						entryId === undefined || (read?.get(entryId) ?? session?.holdsEntry?.(entryId)) !== false,
				);
		};
		// The latest owner request of the turn, which a marked report answers and names: its record's message,
		// then a consumed steer. Without one, the report no owner message asked for is the spawning conversation's.
		const lastOwnerSource = ownerSources.at(-1);
		const lastAsker = namedAsker(lastOwnerSource);
		let ownerRequest: { conversation: OwnerConversation | undefined; messageId?: string } | undefined =
			lastOwnerSource && {
				conversation: lastAsker === undefined ? undefined : askers.get(lastAsker)?.at(-1),
				messageId: lastOwnerSource.messageId,
			};
		/**
		 * The conversation a report that cannot reach the one it is for names: at the newest of its asks still on its
		 * branch while it holds the owner's name, else at its newest ask.
		 */
		const reportedConversation = (): OwnerConversation | undefined => {
			const asked = ownerRequest ? ownerRequest.conversation : options.spawner;
			const holder = asked === undefined || ownerId === undefined ? undefined : registry.get(ownerId);
			const held =
				asked && refInstanceId(holder) === asked.instanceId
					? newestHeldAsk(asked.instanceId, holder?.session)
					: undefined;
			return held ?? asked;
		};
		// Cancelling the job cancels the turn it stands for.
		const jobCancel = new AbortController();
		// The turn's finished tool calls, which the job's widget reads like a first run's.
		const tools = new TextTap(TOOLS_SOURCE_ID, TOOLS_SOURCE_LABEL);
		let reportJobProgress: ((progress: AgentProgress) => void) | undefined;
		let wakeJob:
			| {
					ownerId: string;
					ownerInstanceId: string;
					/** The entry the bound conversation asked at ({@link OwnerConversation.entryId}), when named. */
					entryId: string | undefined;
					/** Every entry it asked at when more than one ({@link OwnerConversation.askedAt}), one per line. */
					askedAt: string;
					/** The job's registration, which a rebind names; unset when the manager did not read it back. */
					ref: AsyncJobRegistrationRef | undefined;
					outcome: PromiseWithResolvers<AsyncJobRunResult>;
			  }
			| undefined;
		// The binding a report of this turn takes now, or none. A report goes to the conversation that holds the
		// owner's name only when that conversation asked (it is among `askers`), bound to its instance, never to
		// whichever holds the name when the result is delivered. An owner name no record holds has no conversation
		// to receive a wrong result: its job is bound to none ({@link NO_OWNER_CONVERSATION}), so a session that
		// takes the name later never takes it as its own.
		const ownerBinding = (): { ownerInstanceId: string; ownerConversation?: OwnerConversation } | undefined => {
			if (!ownerId) return undefined;
			const holder = registry.get(ownerId);
			if (!holder) {
				const ownerConversation = reportedConversation();
				return { ownerInstanceId: NO_OWNER_CONVERSATION, ...(ownerConversation ? { ownerConversation } : {}) };
			}
			// The report answers the newest ask of the conversation that holds the name still on its branch. A leaf move
			// to before the message that started an asking turn leaves that ask; one back past every ask removes the
			// asker, and the report is not its own. (A session homed on another thread is read as the turn settles, and
			// its delivery sink checks the bound ask where it runs.)
			const current = refInstanceId(holder);
			const asker = current === undefined ? undefined : newestHeldAsk(current, holder.session);
			if (current === undefined || !asker) return undefined;
			// Every entry that conversation asked at, when it asked from more than one: the job stays its while its
			// branch holds any of them (`holdsAnAsk`), so a leaf move after the turn settled that leaves the newest ask
			// but keeps an older one does not take the report from it. An ask made at the root, before any entry of its
			// branch (`beforeFirstEntry`: a new session, or a leaf reset to the root), is on every branch of its
			// conversation: with one, the job stays that conversation's wherever its leaf moves, so the binding names no
			// entry at all (neither `entryId` nor `askedAt`), and `holdsAnAsk` holds. An ask that names no entry for
			// another reason (its leaf was not read) says nowhere it was made: it exempts no other ask, and the binding
			// names the entries of the asks that named one.
			const own = askers.get(current) ?? [];
			const askedFromTheStart = own.some(ask => ask.beforeFirstEntry === true);
			const entries = [...new Set(own.flatMap(ask => (ask.entryId === undefined ? [] : [ask.entryId])))];
			const asks = !askedFromTheStart && entries.length > 1 ? { askedAt: entries } : {};
			// What the asker's capture did not name, the holder's session names, read while it runs that instance; the
			// entry stays the asker's own, never the one the holder is at now: it names where the ask was made. An asker
			// whose entry was not read is bound at the newest entry an ask of its conversation named.
			const { entryId: askedEntry, beforeFirstEntry: _start, ...asked } = asker;
			const boundEntry = askedFromTheStart ? undefined : (askedEntry ?? entries.at(-1));
			const entry = boundEntry === undefined ? {} : { entryId: boundEntry };
			const start = askedFromTheStart ? { beforeFirstEntry: true as const } : {};
			if (asker.sessionId) {
				return { ownerInstanceId: current, ownerConversation: { ...asked, ...entry, ...asks, ...start } };
			}
			const {
				entryId: _now,
				beforeFirstEntry: _nowStart,
				...named
			} = conversationOf(holder.session, current) ?? asker;
			return { ownerInstanceId: current, ownerConversation: { ...named, ...entry, ...asks, ...start } };
		};
		const registerWakeJob = (): void => {
			if (wakeJob) return;
			const manager = session.asyncJobManager;
			const binding = ownerBinding();
			if (!ownerId || !manager || !binding) return;
			const { ownerInstanceId, ownerConversation } = binding;
			const outcome = Promise.withResolvers<AsyncJobRunResult>();
			try {
				const jobId = manager.register(
					"task",
					id,
					({ signal, reportProgress }) => {
						signal.addEventListener("abort", () => jobCancel.abort(signal.reason), { once: true });
						// The progress record is what `wait` reads the turn's stage and estimate from.
						reportJobProgress = progress => {
							void reportProgress(`Running background task ${id}...`, { progress: [progress] });
						};
						return untilAborted(signal, outcome.promise);
					},
					{
						id,
						agentId: id,
						ownerId,
						ownerInstanceId,
						...(ownerConversation ? { ownerConversation } : {}),
						widgetInputs: createTaskWidgetInputs({
							manager,
							agentId: id,
							tools: () => tools,
							progress: turnMonitor.progress,
						}),
					},
				);
				const registration = manager.getJob(jobId)?.registration;
				wakeJob = {
					ownerId,
					ownerInstanceId,
					entryId: ownerConversation?.entryId,
					askedAt: ownerConversation?.askedAt?.join("\n") ?? "",
					ref: registration === undefined ? undefined : { id: jobId, registration },
					outcome,
				};
			} catch (error) {
				logger.warn("IRC wake-turn job registration failed", {
					id,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		};
		// A job bound before another asker took the owner's name goes to that asker, which holds the name now
		// (`ownerBinding` binds only a conversation that asked): the report is for the asker that holds the name when
		// the turn settles. So does one bound before the same conversation asked again from another entry: the
		// report answers the newest ask still on that conversation's branch, so a job bound to an ask the leaf then
		// moved back past goes, as the turn settles, to an older ask the branch still holds. Its row and its queued
		// deliveries are rebound where the manager keeps them (on main for a worker), so the conversation bound before,
		// or none, never takes it. With no asker under the name, the job keeps its binding: a conversation that asked
		// is never unbound for one that did not.
		const rebindWakeJob = (): void => {
			const manager = session.asyncJobManager;
			if (!wakeJob?.ref || !manager) return;
			const binding = ownerBinding();
			if (!binding || binding.ownerInstanceId === NO_OWNER_CONVERSATION) return;
			const entryId = binding.ownerConversation?.entryId;
			const askedAt = binding.ownerConversation?.askedAt?.join("\n") ?? "";
			if (
				binding.ownerInstanceId === wakeJob.ownerInstanceId &&
				entryId === wakeJob.entryId &&
				askedAt === wakeJob.askedAt
			) {
				return;
			}
			try {
				const rebound = manager.rebindOwnerConversation(wakeJob.ref, binding);
				if (rebound) {
					wakeJob.ownerInstanceId = binding.ownerInstanceId;
					wakeJob.entryId = entryId;
					wakeJob.askedAt = askedAt;
				}
			} catch (error) {
				logger.warn("IRC wake-turn job rebind failed", {
					id,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		};
		const turnMonitor = createSubagentRunMonitor({
			index,
			id,
			agent,
			task: ircTask,
			description: options.description,
			modelOverride: options.modelOverride,
			modelRole: options.modelRole,
			eventBus: options.eventBus,
			subagentEventBus: options.subagentEventBus,
			parentToolCallId: options.parentToolCallId,
			detached: true,
			sessionFile,
			softRequestBudget,
			softRequestBudgetNotice,
			maxRuntimeMs,
			// A peer's message gets a short answer, too short to probe; the owner's message is an
			// assignment the owner waits on.
			completionProbe: ownerWoken && options.completionProbe === true,
			signal: jobCancel.signal,
			onProgress: progress => reportJobProgress?.(progress),
			onToolResult: result => appendToolResult(tools, result),
			onYieldAccepted: registerWakeJob,
			// This monitor stays subscribed through the turn's post-turn settle, where a follow-up
			// drive can take the session: only the runs of this turn answer the peers that woke it.
			ownsRun: turn?.ownsRun,
		});

		const startedPayload = {
			id,
			agent: agent.name,
			parentToolCallId: options.parentToolCallId,
			detached: true,
			agentSource: agent.source,
			description: options.description,
			status: "started",
			sessionFile,
			index,
		} as const;
		emitSubagentFrame(options.eventBus, options.subagentEventBus, TASK_SUBAGENT_LIFECYCLE_CHANNEL, startedPayload);

		turnMonitor.setActiveSession(session);
		const unsubscribeTurn = turnMonitor.attach(session);
		if (ownerWoken) registerWakeJob();
		// Only a message_end from the agent loop proves the queued parent steer
		// entered this turn. Receipt alone cannot claim a peer's earlier answer.
		let ownerPrompted = false;
		const unsubscribeParentSteer = session.subscribe(event => {
			if (event.type !== "message_end" || !session.isParentIrcSteer(event.message)) return;
			// A steer another drive consumed entered that drive's run, not this turn's: it makes the
			// parent the owner of that drive's answer, never of this turn's reply.
			if (!isOwnRunEvent(eventOrderOf(event), turn?.ownsRun)) return;
			ownerPrompted = true;
			// The steer's conversation, as its send captured it, asked for this turn's report.
			const instance = session.parentIrcSteerInstance(event.message);
			const conversation =
				instance === undefined
					? undefined
					: { instanceId: instance, ...session.parentIrcSteerSession?.(event.message) };
			if (conversation) addAsk(conversation);
			ownerRequest = { conversation };
			// A job bound before this steer goes to the steering conversation when it holds the owner's name.
			if (wakeJob) rebindWakeJob();
			else registerWakeJob();
		});
		// A focused-session user prompt is the operator driving this agent (#14428):
		// like a parent follow-up, its message-result reply is the agent's new result.
		const userPrompted = records.some(record =>
			record.role === "user" ? record.attribution === "user" : record.role === "developer" && record.userInitiated,
		);
		// The relay below asks what this agent sent each waker during the turn
		// once the turn's owned work has settled. The idle TTL can park the agent
		// before then, and the bus forgets a parked agent's marks: without the
		// hold the relay sends a waker the answer it already has, and revives it
		// when it is parked.
		const bus = ircBusReads();
		const releaseSentMarks = bus.holdSentMarks(id);
		// What this turn's own runs sent `peer`, and queued for it still in delivery, with `toInstance` to that
		// session instance of `peer` only: one read of the bus (`repliesSince`), so a reply delivered while the
		// turn's end is processed counts once, as sent or as queued, and never falls between two reads. `queued`
		// is "unchecked" when the queue could not be read: a main thread older than this worker serves no such
		// read, and then only the sent half is asked, as that main can answer it; a queued reply counts as no answer.
		const repliesTo = (peer: string, toInstance?: string): TurnReplies => {
			const own = (run: number): boolean => isOwnRunEvent({ run }, turn?.ownsRun);
			try {
				const runs = bus.repliesSince(id, peer, turnStartTime, session.instanceKey, toInstance);
				return { sent: runs.sent.some(own), queued: runs.queued.some(own) };
			} catch (error) {
				logger.warn("IRC reply query unavailable; queued replies of the wake turn cannot be checked", {
					id,
					error: error instanceof Error ? error.message : String(error),
				});
				try {
					return {
						sent: bus.sentRunsSince(id, peer, turnStartTime, session.instanceKey, toInstance).some(own),
						queued: "unchecked",
					};
				} catch {
					return { sent: false, queued: "unchecked" };
				}
			}
		};
		return async (turnError, end) => {
			unsubscribeTurn();
			unsubscribeParentSteer();
			// The wake turn is this run, and its drive has ended, whatever the
			// outcome: while the turn's end is processed below, the idle ref is
			// not a subagent between two turns of a run a host can still reach.
			AgentRegistry.global().markRunEnded(id, session);
			const activeSession = turnMonitor.takeActiveSession();
			if (activeSession) turnMonitor.captureSalvage(activeSession);
			// The wake turn's own reply, from the monitor attached to it: a reply an earlier drive or
			// an earlier wake left in the transcript is not this turn's answer and not its failure. The
			// monitor reads every run of the turn's own recovery, so a retry that never reached a
			// provider leaves the failed reply before it standing, alongside the route stop.
			const lastAssistant = turnMonitor.lastOwnReply();
			const yielded = turnMonitor.yieldCalled();
			const runtimeLimitExceeded = turnMonitor.runtimeLimitExceeded();
			const budgetExceeded = turnMonitor.abortKind() === "budget";
			// A stop, not a limit: the agent's user, an abort or the parent stopped the turn,
			// or its recovery before the next request.
			const cancelled =
				!yielded &&
				!runtimeLimitExceeded &&
				!budgetExceeded &&
				(end?.cancelled !== undefined || lastAssistant?.stopReason === "aborted");
			const aborted = runtimeLimitExceeded || budgetExceeded || cancelled;
			// Two error lanes. `error` carries full diagnostics (a thrown turn
			// error's stack) for `done.error`, logs, and lifecycle. `errorForPeer`
			// carries only the short, attributed message: a stack trace injected
			// into another agent's model context is noise, not signal.
			// The wake relay reports the same two things a first run's result does: the provider's own error and,
			// when the session kept one, why the run stopped (review of this commit, P2 — the relay sent the 429
			// and `No answer was produced.` while the session held the wait-budget reason).
			const wakeFailure = session.unresolvedRetryFailure;
			const wakeReason =
				wakeFailure?.reason &&
				lastAssistant &&
				(wakeFailure.error === lastAssistant || session.isNewestReplyOf(wakeFailure))
					? wakeFailure.reason
					: undefined;
			const attributedWake =
				!cancelled && lastAssistant?.stopReason === "error"
					? attributeSubagentError(errorDisplayText(lastAssistant), lastAssistant)
					: undefined;
			// A route stop fails the turn on its own. The other refusals say why the
			// turn's recovery went no further, so they only add to a failure. Each reason is
			// one line, given once: the session's retry reason can repeat the route stop or a refusal.
			// The stop is the one the turn's own last run ended with, as the session recorded it for that run
			// (`end`). `session.lastRouteStop` is the session's: a drive before the wake, or one that took the
			// session during this turn's settle, can have left it there.
			const routeStop = !aborted && !yielded ? end?.routeStop : undefined;
			const refusals = !aborted && !yielded ? (end?.refusals ?? []) : [];
			const providerReasons = attributedWake === undefined ? [] : [attributedWake, wakeReason];
			const failure =
				providerReasons.length > 0 || routeStop
					? joinReasons([...providerReasons, routeStop, ...refusals])
					: undefined;
			const thrown = !aborted && failure === undefined && !yielded ? turnError : undefined;
			const error =
				failure ??
				(thrown instanceof Error
					? thrown.stack || thrown.message
					: thrown === undefined
						? undefined
						: String(thrown));
			const errorForPeer =
				failure ?? (thrown instanceof Error ? thrown.message : thrown === undefined ? undefined : String(thrown));
			turnMonitor.finish();
			if (yielded) {
				// Acceptance boundary for an autonomous wake turn (#11079): the
				// turn's terminal yield is settled, so terminalize the ref here
				// even when the run-state mirror never delivers `idle`.
				AgentRegistry.global().markResultAccepted(id, session, turnMonitor.yieldAcceptedAt());
			}
			// The monitor's report of the last request that finished: not narration it discarded
			// before a tool call, and not what a request an error or an abort cut off left behind,
			// whether that was partial text or a tool call the run never made. An earlier report
			// stands when a later run of the turn writes nothing. A turn that ended on a route stop
			// sent no request after the stop and takes no salvaged text: what the session's last reply
			// holds then can be the result of a run before the turn, and the turn's outcome is the stop.
			const report = turnMonitor.lastValidReportTurnText();
			const turnText =
				report ??
				(routeStop !== undefined || turnMonitor.sawAssistantMessage()
					? undefined
					: turnMonitor.lastAssistantSalvageText()) ??
				"";
			// The parent owns this turn when its message woke the agent or its
			// queued steer entered the turn a peer started.
			const parentStructuredWake = (ownerWoken || ownerPrompted) && options.structured !== false;
			const abortReason = aborted
				? ((turnMonitor.hasExplicitAbortReason()
						? undefined
						: (end?.cancelled ??
							(lastAssistant?.stopReason === "aborted" ? errorDisplayText(lastAssistant) : undefined))) ??
					turnMonitor.resolveAbortReasonText())
				: undefined;
			let result: SingleResult | undefined;
			let finalizeError: unknown;
			try {
				result = await finalizeRunResult({
					monitor: turnMonitor,
					done: {
						exitCode: aborted || error ? 1 : 0,
						error,
						aborted,
						abortReason,
						durationMs: Date.now() - turnStartTime,
					},
					index,
					id,
					agent,
					task: ircTask,
					modelOverride: options.modelOverride,
					modelRole: options.modelRole,
					structured: options.structured,
					outputSchema: options.outputSchema,
					outputSchemaMode: options.outputSchemaMode,
					outputSchemaSource: options.outputSchemaSource,
					missingYield: parentStructuredWake ? "wake" : undefined,
					rawOutput: turnText,
					artifactsDir: options.artifactsDir,
					eventBus: options.eventBus,
					subagentEventBus: options.subagentEventBus,
					parentToolCallId: options.parentToolCallId,
					detached: true,
					followUpTurn: true,
					publishMessageResult: ownerWoken || ownerPrompted || userPrompted,
					// A cancelled wake job must not replace the accepted result.
					signal: jobCancel.signal,
					sessionFile,
					startTime: turnStartTime,
					// The live session's settings read through to the parent's.
					storeMaskSettings: session.settings,
					storeMaskCwd: options.storeMaskCwd,
				});
			} catch (caught) {
				finalizeError = caught;
				logger.warn("IRC subagent turn finalization failed", {
					id,
					error: caught instanceof Error ? caught.message : String(caught),
				});
			} finally {
				// A focused-user or parent prompt answered as a message result: the agent's new result.
				const messageResult =
					(userPrompted || ownerPrompted) && options.structured === false && result?.outputPath !== undefined;
				// The owner is due this turn's report when its message woke the turn, its steer joined it, the turn
				// yielded, or a message result was written; it gets it on its own route when the session has the
				// owner-routed job manager: by the turn's wake job, or by one marked IRC message.
				const ownerManager = session.asyncJobManager;
				const ownerDue =
					ownerId !== undefined &&
					ownerManager !== undefined &&
					(ownerWoken || ownerPrompted || yielded || messageResult);
				// A session homed on another thread tells which asks its branch holds by a call there: read before the
				// report is bound below. (One on this thread is read as each binding is made.)
				const askHoldsRead = readAskHolds();
				if (askHoldsRead) askHolds = await askHoldsRead;
				// A report no job carries yet takes one when the owner rule binds it now (a message result is
				// published below instead, without reserving an execution slot).
				if (ownerDue && !wakeJob && !messageResult) registerWakeJob();
				// A job registered earlier goes to the asker that holds the owner's name as the turn settles, at the
				// newest of its asks still on its branch.
				else rebindWakeJob();
				// `agentOutputPublished` tells the delivery whether this turn wrote `<id>.md`: a turn that neither
				// yielded nor produced a message result leaves the previous turn's output there, which
				// `agent://<id>` must not be offered for.
				const outputPublished = result?.outputPath !== undefined;
				// The conversation the report is for: the wake job's, else the one whose request the turn answers.
				const reportInstance = wakeJob?.ownerInstanceId ?? ownerRequest?.conversation?.instanceId;
				// Whatever the outcome, the owner's report carries it: the yield result, the failure that
				// superseded it, or a structured parent wake's finalized missing-yield warning.
				let ownerReport:
					| { text: string; settle: (job: PromiseWithResolvers<AsyncJobRunResult>) => void }
					| undefined;
				if (result && (yielded || messageResult || parentStructuredWake)) {
					const finished = result;
					const text = formatTaskResultSummary(finished, { totalDurationMs: finished.durationMs });
					const structured = finished.structuredOutput;
					// A cancellation the parent did not make still reaches it: the job settles as
					// cancelled and delivers why. A job the parent cancelled is already settled.
					ownerReport = {
						text,
						settle: job => {
							if (finished.aborted || finished.exitCode !== 0 || finished.error !== undefined) {
								job.reject(
									cancelled
										? new AsyncJobCancelledError(text, structured)
										: new AsyncJobError(text, structured),
								);
							} else {
								job.resolve({
									text,
									agentOutputPublished: outputPublished,
									...(structured ? { structured } : {}),
								});
							}
						},
					};
				} else if (yielded) {
					const message = finalizeError instanceof Error ? finalizeError.message : String(finalizeError);
					const text = `Wake turn of ${id} failed to finalize: ${message}`;
					ownerReport = { text, settle: job => job.reject(new Error(text)) };
				} else if (wakeJob || ownerDue) {
					const outcome = { error: errorForPeer, aborted, finalizeError };
					// A send of a run this turn owns, to the owner conversation the report is for: a reply another
					// drive sent the parent, or one sent to a later holder of its name, is not this turn's answer. A
					// report for no known conversation (the owner held none, or its request named none) is answered by
					// no message: an unknown instance would otherwise match every conversation of the owner's name. A
					// reply this turn queued and the bus has not delivered yet is an answer too; one that could not be
					// checked is not.
					const replies: TurnReplies =
						ownerId !== undefined && reportInstance !== undefined && reportInstance !== NO_OWNER_CONVERSATION
							? repliesTo(ownerId, reportInstance)
							: { sent: false, queued: false };
					const alreadyMessaged = replies.sent;
					const messagePending = replies.queued;
					if (!wakeTurnFailed(outcome) && !turnText.trim() && !alreadyMessaged && messagePending !== true) {
						outcome.error = joinReasons(["The subagent returned no report", ...refusals]);
					}
					const text = buildWakeRelayBody({
						...outcome,
						id,
						yielded,
						result,
						turnText,
						abortReason,
						alreadyMessaged,
						messagePending,
					});
					ownerReport = {
						text,
						settle: job => {
							if (cancelled) job.reject(new AsyncJobCancelledError(text));
							else if (wakeTurnFailed(outcome)) job.reject(new Error(text));
							else job.resolve({ text, agentOutputPublished: outputPublished });
						},
					};
				}
				if (wakeJob && ownerReport) {
					ownerReport.settle(wakeJob.outcome);
				} else if (ownerDue && ownerReport && ownerId !== undefined && ownerManager !== undefined) {
					// No job carries the report. A message result the owner rule binds is published to that
					// conversation; any other report goes to the owner's name by IRC, marked as one whose
					// conversation could not be confirmed: never to another conversation as its result.
					const binding = messageResult ? ownerBinding() : undefined;
					let published = false;
					if (binding) {
						try {
							ownerManager.publishCompleted(
								"task",
								id,
								{ text: ownerReport.text },
								{
									id,
									agentId: id,
									ownerId,
									ownerInstanceId: binding.ownerInstanceId,
									...(binding.ownerConversation ? { ownerConversation: binding.ownerConversation } : {}),
								},
							);
							published = true;
						} catch (error) {
							logger.warn("User-resumed subagent result delivery failed", {
								id,
								error: error instanceof Error ? error.message : String(error),
							});
						}
					}
					if (!published) {
						const conversation = reportedConversation();
						await sendUnconfirmedOwnerReport(id, ownerId, ownerReport.text, {
							...(conversation ? { conversation } : {}),
							...(ownerRequest?.messageId !== undefined ? { replyTo: ownerRequest.messageId } : {}),
							...(wokenInstance !== undefined ? { fromInstance: wokenInstance } : {}),
						});
					}
				}
				const deferredReplies: Promise<void>[] = [];
				// Unconditional: a failed, cancelled, empty, or even un-finalized
				// wake turn must still tell whoever woke it, or a `send await:true`
				// waiter mistakes a dead peer for a healthy-but-silent one.
				try {
					await relayWakeTurnOutput({
						id,
						records,
						turnStartTime,
						repliesTo,
						yielded,
						result,
						turnText,
						error: errorForPeer,
						aborted,
						abortReason,
						routeStop,
						finalizeError,
						ownerReportedId: wakeJob || ownerDue ? ownerId : undefined,
						fromInstance: wokenInstance,
						deferReply: reply => {
							deferredReplies.push(reply);
						},
					});
				} catch (relayError) {
					logger.warn("IRC wake-turn relay threw", {
						id,
						error: relayError instanceof Error ? relayError.message : String(relayError),
					});
				} finally {
					const finishRelay = () => {
						try {
							releaseSentMarks();
						} finally {
							relay.resolve();
						}
					};
					if (deferredReplies.length === 0) finishRelay();
					else {
						void Promise.allSettled(deferredReplies)
							.then(finishRelay)
							.catch(error =>
								logger.warn("IRC wake-turn send marks release failed", { id, error: String(error) }),
							);
					}
				}
			}
		};
	});
}

/**
 * Settle a subagent's registry lifecycle after a run: unregister for one-shot
 * helpers, idle + lifecycle adoption for kept-alive agents. An aborted run
 * (caller cancel, user interrupt, wall-clock timeout, soft budget) only stops
 * the run: a kept-alive, revivable agent stays interrogable and resumable
 * (IRC wake / revival) from its transcript. Terminal teardown is reserved for
 * explicit kills and agents nothing can revive.
 */
export async function finalizeSubagentLifecycle(args: {
	id: string;
	session: AgentSession;
	aborted: boolean;
	/** Which watchdog (if any) requested the abort; `shutdown` releases instead of adopting. */
	abortKind?: AbortReason;
	keepAlive: boolean;
	isolated: boolean;
	agentIdleTtlMs: number;
	/** Warm reviver the lifecycle keeps while the agent stays adopted; `null` when it cannot be revived warm. */
	reviveSession: AdoptedReviver | null;
	cleanupDeadlineAt?: number;
	onCleanupDeferred?: (completion: Promise<void>) => void;
	onRelease?: () => Promise<void>;
	/** See {@link ExecutorOptions.onPark}; handed to the lifecycle with the adoption. */
	onPark?: () => void;
}): Promise<void> {
	const registry = AgentRegistry.global();
	const ref = registry.get(args.id);
	const ownsRef = Boolean(ref && ref.session === args.session);
	const cleanupDeadlineAt = args.cleanupDeadlineAt ?? Date.now() + 5000;
	const disposeSession = async (options?: AgentSessionDisposeOptions): Promise<void> => {
		// On a graceful finish (e.g. a `yield`) the advisor's review of the final
		// turn was enqueued at turn end but may still be draining. Give it a
		// chance to land in the transcript before the runtime is torn down —
		// mirroring print mode's headless drain — bounded by the shared cleanup
		// deadline. Hard aborts skip this to keep kill teardown fast.
		if (!args.aborted) {
			args.session.prepareForHeadlessAdvisorDrain();
			await args.session.waitForAdvisorCatchup(Math.max(0, cleanupDeadlineAt - Date.now()));
		}
		const disposal = args.session.dispose(options);
		const remainingMs = Math.max(0, cleanupDeadlineAt - Date.now());
		try {
			await untilAborted(AbortSignal.timeout(remainingMs), () => disposal);
		} catch (error) {
			if (Date.now() >= cleanupDeadlineAt) {
				args.onCleanupDeferred?.(disposal);
				return;
			}
			// Described through the total reader: a disposal rejection whose own `message` throws must
			// not end a run its cleanup had already finished, nor be reported in place of it.
			logger.warn("Subagent session cleanup failed", { id: args.id, error: errorTextOf(error) });
		}
	};
	const releaseOwnedResources = async (): Promise<void> => {
		try {
			await args.onRelease?.();
		} catch (error) {
			logger.warn("Subagent lifecycle resource cleanup failed", { id: args.id, error: String(error) });
		}
	};
	// What only a live agent needs (see {@link ExecutorOptions.onPark}), let go of on every path that ends the
	// run without an adoption: no park will come for an agent nothing adopted, and with the run over nothing
	// can read the text it kept while it ran. The lifecycle fires the same hook when an adopted agent parks.
	const letGoOfLiveState = (): void => {
		const failed = (error: unknown): void => {
			logger.warn("Subagent lifecycle park hook failed", { id: args.id, error: String(error) });
		};
		try {
			// A hook of a session on another thread answers over its RPC link, which may already have closed:
			// then the call rejects instead of throwing, and nothing else would read that rejection.
			void Promise.resolve(args.onPark?.() as unknown).catch(failed);
		} catch (error) {
			failed(error);
		}
	};

	// An aborted run leaves a consistent session with its transcript on disk, so
	// a kept-alive agent with a reviver stays resumable like a finished one.
	// Manager shutdown also preserves the transcript, but disposes and unregisters
	// the process-local session (restorable as parked); its exit is recorded as a
	// process exit, so `omp --restore` goes on with the turn the shutdown cut off.
	// An explicit kill (Agent Hub, RPC `cancel_subagent`, collab, vibe) publishes
	// the `aborted` tombstone before the run observes its abort, and stays terminal.
	// The run's end already reaped the session's own jobs with its end kind (the monitor's
	// `ownedJobsAbortReason`). Each dispose below stops any job the session started after
	// that reap, except that a shutdown cuts it off.
	const stopDispose: AgentSessionDisposeOptions = { ownedJobsEnd: "stop" };
	const resumableAbort =
		args.abortKind !== "shutdown" && args.keepAlive && args.reviveSession !== null && ref?.status !== "aborted";
	if (args.aborted && !resumableAbort) {
		const shutdownDispose: AgentSessionDisposeOptions | undefined =
			args.abortKind === "shutdown" ? { reason: postmortem.Reason.EXIT, ownedJobsEnd: "shutdown" } : undefined;
		if (ref && ownsRef) {
			if (shutdownDispose) {
				try {
					await AgentLifecycleManager.global().release(args.id, ref, { dispose: shutdownDispose });
				} catch (error) {
					logger.warn("runSubagent: failed to release session during manager shutdown", {
						id: args.id,
						error: String(error),
					});
					await disposeSession(shutdownDispose);
					registry.unregister(args.id, ref);
				}
			} else {
				// Route hard kills through the lifecycle owner so the terminal
				// decision is durable and a restart cannot rediscover the transcript
				// as a revivable parked agent.
				try {
					await AgentLifecycleManager.global().release(args.id, ref, { tombstone: true });
				} catch (error) {
					logger.warn("runSubagent: failed to persist kill tombstone", { id: args.id, error: String(error) });
					registry.setStatus(args.id, "aborted", ref);
					registry.detachSession(args.id, ref);
					await disposeSession(stopDispose);
				}
			}
		} else {
			await disposeSession(shutdownDispose ?? stopDispose);
		}
		letGoOfLiveState();
		await releaseOwnedResources();
		return;
	}

	if (!args.keepAlive) {
		// One-shot helper: dispose and unregister. No IRC, no revival.
		await disposeSession(stopDispose);
		if (ref && ownsRef) registry.unregister(args.id, ref);
		letGoOfLiveState();
		await releaseOwnedResources();
		return;
	}

	// Keep-alive: finished and failed subagents both stay interrogable.
	// The lifecycle manager owns idle-TTL parking + revival from here on.
	if (!ref || !ownsRef || !registry.setStatus(args.id, "idle", ref)) {
		await disposeSession(stopDispose);
		letGoOfLiveState();
		await releaseOwnedResources();
		return;
	}
	AgentLifecycleManager.global().adopt(
		args.id,
		{
			idleTtlMs: args.agentIdleTtlMs,
			revive: args.reviveSession ?? undefined,
			onRelease: args.onRelease,
			onPark: args.onPark,
		},
		ref,
	);
}

/** Options for {@link runSubagentFollowUpTurn}. */
export interface FollowUpTurnOptions {
	/** Registry id of the (live or parked) subagent to continue. */
	id: string;
	/** Agent definition the session was originally spawned with (drives progress labels + finalize). */
	agent: AgentDefinition;
	/** The follow-up message; sent as the turn's user prompt (with {@link restore}, only the run's label). */
	message: string;
	/**
	 * Go on with the turn the previous process left unfinished instead of sending
	 * `message` (`omp --restore`: {@link AgentSession.restoreInterruptedTurn}).
	 */
	restore?: boolean;
	/** The journal selected by restore; a reused registry id must not wake a different session. */
	expectedSessionFile?: string;
	/**
	 * With {@link restore}: the cut-off calls of the interrupted turn that started subagents, each
	 * with their ids ({@link RestoreSkippedCalls}); the turn does not run those calls again.
	 */
	restoreSkipped?: RestoreSkippedCalls;
	index?: number;
	description?: string;
	/** Explicit pre-expansion model role alias retained from the original run. */
	modelRole?: string;
	/** Structured-output state retained from the original invocation; see {@link ExecutorOptions.structured}. */
	structured?: boolean;
	outputSchema?: unknown;
	outputSchemaMode?: StructuredSubagentSchemaMode;
	outputSchemaSource?: StructuredSubagentSchemaSource;
	signal?: AbortSignal;
	onProgress?: (progress: AgentProgress) => void;
	eventBus?: EventBus;
	subagentEventBus?: EventBus;
	parentToolCallId?: string;
	/**
	 * When set, a turn that yields or completes a successful, non-empty message
	 * result when requested by the parent (re)writes `<artifactsDir>/<id>.md` so
	 * `agent://<id>` tracks the latest completion. Structured turns without a
	 * yield and failed, empty, or cancelled message-result turns leave the
	 * existing artifact intact.
	 */
	artifactsDir?: string;
	/** The parent session's cwd, whose secrets mask the `<id>.md` and `<id>.json` a turn rewrites. */
	storeMaskCwd: string;
	/** Wall-clock cap in ms for this turn; 0 disables. */
	maxRuntimeMs?: number;
	/** Periodically ask for a completion estimate during this turn; see {@link isCompletionProbeEnabled}. */
	completionProbe?: boolean;
	softRequestBudget?: number;
	softRequestBudgetNotice?: boolean;
	/** Workpool items accepted by the child yield tool during this turn. */
	workPoolYieldItems?: WorkPoolYieldItem[];
}

/**
 * Revive `id` and return its session for a follow-up turn. Follow-up turns run
 * on the subagent's home thread, where its live session is the local
 * {@link AgentSession}.
 */
async function ensureLocalLive(id: string, expectedSessionFile?: string): Promise<AgentSession> {
	const session = await AgentLifecycleManager.global().ensureLive(
		id,
		expectedSessionFile === undefined ? undefined : { expectedSessionFile },
	);
	if (!isLocalAgentSession(session)) {
		throw new Error(`Subagent ${id} is homed on another thread; its follow-up turn must run there.`);
	}
	return session;
}

/**
 * Continue a previously spawned (keep-alive) subagent with one more monitored
 * turn: revive it if parked, send `message` as a real prompt (or, with
 * `restore`, go on with its interrupted turn), drive it to
 * `yield`, and finalize a {@link SingleResult} exactly like a first run.
 *
 * The session's full conversation history is retained (live session, or JSONL
 * replay through the lifecycle reviver), so the turn sees all prior context.
 * Unlike {@link runSubprocess}, the session is NOT torn down afterwards — it
 * stays adopted by the {@link AgentLifecycleManager} (idle → TTL park →
 * revive), and an aborted turn only aborts the in-flight turn.
 *
 * The turn runs on the session's home thread: a session homed on another thread
 * (a worker-homed child seen from main, or any non-local one seen from a worker)
 * is routed there.
 */
export async function runSubagentFollowUpTurn(options: FollowUpTurnOptions): Promise<SingleResult> {
	const startTime = Date.now();
	const session = await AgentLifecycleManager.global().ensureLive(
		options.id,
		options.expectedSessionFile === undefined ? undefined : { expectedSessionFile: options.expectedSessionFile },
	);
	if (!isLocalAgentSession(session)) return runFollowUpTurnOnHome(session, withWireSignal(options));
	// A turn of a main-homed session loads the main thread like a placed run.
	const endMainRun = isMainThread() ? existingSubagentWorkerPool()?.beginMainRun() : undefined;
	try {
		// Main also runs here the follow-ups a worker routes through it, their signal in its wire form.
		return await driveFollowUpTurn(withLocalSignal(options), session, startTime);
	} finally {
		endMainRun?.();
	}
}

/**
 * {@link runSubagentFollowUpTurn} on the session's home thread, where its live session is
 * the local {@link AgentSession}. Entry point of follow-up turns routed into a worker.
 */
export async function runFollowUpTurnOnThisThread(options: FollowUpTurnOptions): Promise<SingleResult> {
	const startTime = Date.now();
	return driveFollowUpTurn(
		withLocalSignal(options),
		await ensureLocalLive(options.id, options.expectedSessionFile),
		startTime,
	);
}

/** The follow-up turn itself, on `live`, the subagent's revived local session. */
async function driveFollowUpTurn(
	options: FollowUpTurnOptions,
	live: AgentSession,
	startTime: number,
): Promise<SingleResult> {
	const { id, agent, message, signal } = options;
	const index = options.index ?? 0;
	let session = live;
	// Acquire turn ownership before mutating the shared yield contract: installing
	// pooled items under a running ordinary wake would reject its in-flight tool
	// calls. The check-to-install section below has no await, so once idle is
	// observed no wake dispatch can interleave before the synchronous mutation.
	// Bounded: a worker that never settles fails its batch instead of installing
	// under the active turn or hanging the pool.
	let ownershipWaits = 0;
	const acquireOwnership = async (): Promise<void> => {
		while (session.isStreaming && ownershipWaits < 3) {
			ownershipWaits++;
			if (signal) {
				await untilAborted(signal, () => session.waitForIdle());
			} else {
				await session.waitForIdle();
			}
		}
		if (session.isStreaming) {
			throw new Error(
				`Subagent ${id} stayed busy through 3 ownership waits; refusing to install the pooled yield contract under an active turn`,
			);
		}
	};
	await acquireOwnership();
	// Revalidate until the worker survives an install round-trip unchanged: the
	// waits/rebuild above can outlast the idle TTL, letting park() detach this
	// instance mid-install. Each observed replacement means another full park
	// cycle, so reinstall on the fresh session (a revival restores only the last persisted contract) and check
	// again; genuine churn fails fast instead of driving a stale instance, and
	// a released worker throws instead of driving a corpse. A replacement may
	// already be streaming a wake, so ownership is reacquired every round.
	for (let acquireAttempts = 0; ; acquireAttempts++) {
		if (
			options.expectedSessionFile !== undefined &&
			session.sessionManager.getSessionFile() !== options.expectedSessionFile
		) {
			throw new Error(`Subagent "${id}" no longer runs the journal selected by restore.`);
		}
		await session.setWorkPoolYieldItems(options.workPoolYieldItems ?? []);
		const live = await ensureLocalLive(id, options.expectedSessionFile);
		if (live === session) break;
		if (acquireAttempts >= 2) {
			throw new Error(
				`Subagent ${id} was replaced during every install attempt; refusing to drive a stale worker session`,
			);
		}
		session = live;
		await acquireOwnership();
	}
	// A kept-alive session reuses its YieldTool across turns; clear the prior
	// run's incremental-section flag and retry counters so this turn's guards
	// evaluate against its own state, not stale accumulators.
	resetYieldTurnState(session.getToolByName("yield"));
	const ref = AgentRegistry.global().get(id);
	const sessionFile = ref?.sessionFile ?? undefined;
	const softRequestBudget = options.softRequestBudget ?? 0;
	const softRequestBudgetNotice = options.softRequestBudgetNotice ?? softRequestBudget > 0;

	const monitor = createSubagentRunMonitor({
		index,
		id,
		agent,
		task: message,
		description: options.description,
		modelRole: options.modelRole,
		signal,
		onProgress: options.onProgress,
		eventBus: options.eventBus,
		subagentEventBus: options.subagentEventBus,
		parentToolCallId: options.parentToolCallId,
		detached: true,
		sessionFile,
		softRequestBudget,
		softRequestBudgetNotice,
		maxRuntimeMs: options.maxRuntimeMs ?? 0,
		completionProbe: options.completionProbe ?? false,
	});

	const startedPayload = {
		id,
		agent: agent.name,
		parentToolCallId: options.parentToolCallId,
		detached: true,
		agentSource: agent.source,
		description: options.description,
		status: "started",
		sessionFile,
		index,
	} as const;
	// The ref still carries the previous run's milestones (its ended drive, its
	// acceptance) until this run's first turn starts: drop them before the
	// started frame lists the run, so a host can reach it in between.
	AgentRegistry.global().startRun(id, session);
	emitSubagentFrame(options.eventBus, options.subagentEventBus, TASK_SUBAGENT_LIFECYCLE_CHANNEL, startedPayload);

	monitor.setActiveSession(session);
	// The batch monitor attaches per attempt; the hook below detaches before each
	// backoff and reattaches for the retry, so the teardown always releases the
	// current attempt — including when the drive rejects and no winning attempt
	// was ever assigned.
	let outcome: DriveOutcome;
	// An IRC wake may own the session when this turn dispatches. drive retries the
	// initial prompt through this hook: detach first so the wake turn's `yield`
	// neither marks this batch yielded nor leaks into its result, restore the
	// ordinary contract so the wake cannot consume pooled items, wait it out,
	// then reinstall and reattach for the retry.
	let attemptUnsubscribe = monitor.attach(session);
	const structured = options.structured !== false;
	// As in a first run: this turn's monitor would take a wake turn's answer
	// (or its `yield`) as this turn's result, so non-parent wakes wait for it.
	const releaseIrcWakes = session.holdIrcWakes();
	try {
		try {
			outcome = await driveSessionToResult(session, monitor, message, {
				structured,
				restore: options.restore,
				restoreSkipped: options.restoreSkipped,
				onPromptBusy: async () => {
					attemptUnsubscribe();
					logger.debug("Subagent follow-up lost the prompt race to an IRC wake; backing off", { id });
					await session.setWorkPoolYieldItems([]);
					if (signal) {
						await untilAborted(signal, () => session.waitForIdle());
					} else {
						await session.waitForIdle();
					}
					resetYieldTurnState(session.getToolByName("yield"));
					await session.setWorkPoolYieldItems(options.workPoolYieldItems ?? []);
					attemptUnsubscribe = monitor.attach(session);
				},
			});
			if (resultDelivered(outcome, monitor, structured)) {
				// A follow-up turn's accepted result is the run's final result too:
				// terminalize the ref here, not just on the initial run (#11079).
				AgentRegistry.global().markResultAccepted(id, session, monitor.yieldAcceptedAt());
			}
		} finally {
			// Every outcome ends the run's drive, a thrown one included.
			AgentRegistry.global().markRunEnded(id, session);
			try {
				await untilAborted(AbortSignal.timeout(5000), () => monitor.waitForActiveSessionAbort());
			} catch {
				// Ignore abort cleanup timeouts; the session stays adopted either way.
			}
			attemptUnsubscribe();
			const active = monitor.takeActiveSession();
			if (active) monitor.captureSalvage(active);
			monitor.finish();
		}

		return await finalizeRunResult({
			monitor,
			done: { ...outcome, abortReason: outcome.abortReasonText, durationMs: Date.now() - startTime },
			index,
			id,
			agent,
			task: message,
			modelRole: options.modelRole,
			structured,
			outputSchema: options.outputSchema,
			outputSchemaMode: options.outputSchemaMode,
			outputSchemaSource: options.outputSchemaSource,
			signal,
			artifactsDir: options.artifactsDir,
			eventBus: options.eventBus,
			subagentEventBus: options.subagentEventBus,
			parentToolCallId: options.parentToolCallId,
			detached: true,
			followUpTurn: true,
			publishMessageResult: true,
			sessionFile,
			startTime,
			// The live session's settings read through to the parent's.
			storeMaskSettings: session.settings,
			storeMaskCwd: options.storeMaskCwd,
		});
	} finally {
		releaseIrcWakes();
	}
}

/**
 * Descriptors of the spawn's custom tools for its spawn spec: those carried in with the options
 * when the tools crossed into a worker, else those recorded on this thread. A tool with neither is
 * left out of the spec, so a revive from the spec cannot build it again.
 */
function spawnSpecCustomTools(id: string, options: ExecutorOptions): EvalToolDescriptor[] {
	const descriptors: EvalToolDescriptor[] = [];
	for (const tool of options.customTools ?? []) {
		const descriptor =
			options.customToolDescriptors?.find(carried => carried.name === tool.name) ?? evalToolDescriptor(tool);
		if (descriptor) {
			descriptors.push(descriptor);
		} else {
			logger.warn("Subagent custom tool has no eval descriptor; its spawn spec leaves it out", {
				id,
				tool: tool.name,
			});
		}
	}
	return descriptors;
}

/**
 * Runs `before_agent_start` once on a revived subagent's rebuilt extensions, as soon as the revive binds them. Its wake
 * turns fire the hook too (`reason: "wake"`), but only as each turn starts, so a revive that starts no turn (one that
 * only focuses the subagent) would leave a tool an extension registers from it, as it did at the parked session's first
 * prompt, missing until a turn does. The result is dropped: the transcript already holds what the parked session's
 * turns added.
 */
export async function replayRevivedAgentStart(session: AgentSession): Promise<void> {
	await session.extensionRunner?.emitBeforeAgentStart("", undefined, session.baseSystemPrompt, "revive");
}

/** Whether `entry` names its scope; see {@link toExtensionPathEntry}. */
function isScopedPath(entry: string | ExtensionPathEntry): entry is ExtensionPathEntry {
	return typeof entry !== "string" && entry.scope !== undefined;
}

/** Whether `prepared` names its scope; see {@link toExtensionPathEntry}. */
function isScopedPrepared(prepared: PreparedExtensionInput): prepared is PreparedExtension {
	return prepared.scope !== undefined;
}

/**
 * `options` with each extension input as its entry (see {@link toExtensionPathEntry}): a bare path, or a prepared
 * extension with no scope, is `explicit`. A list whose entries all name their scope passes as is, uncopied.
 */
function withExtensionEntries(options: ExecutorOptions): SubagentRunOptions {
	const { preloadedExtensionPaths: paths, preloadedPreparedExtensions: prepared } = options;
	return {
		...options,
		preloadedExtensionPaths:
			!paths || paths.every(isScopedPath) ? paths : paths.map(entry => toExtensionPathEntry(entry)),
		preloadedPreparedExtensions:
			!prepared || prepared.every(isScopedPrepared) ? prepared : prepared.map(entry => toExtensionPathEntry(entry)),
	};
}

/**
 * Run a single agent. On the main thread with worker mode on, the pool places the whole run
 * on this thread or in a pooled subagent worker (the child session is homed where it runs),
 * by how many subagents run at once; otherwise — worker mode off, or already inside a
 * worker, so nested spawns stay in their worker — it runs on this thread. Worker mode is
 * read from `options.settings`; a call without settings runs here. The extension inputs are
 * normalized first, so the worker, the spawn spec and a revive read each entry's scope.
 */
export async function runSubprocess(options: ExecutorOptions): Promise<SingleResult> {
	const run = withExtensionEntries(options);
	const pool = isMainThread() && run.settings ? subagentWorkerPool(run.settings, run.sessionStorage) : undefined;
	return pool ? runSubprocessPlaced(pool, run, runSubprocessOnThisThread) : runSubprocessOnThisThread(run);
}

/** A routed {@link runSubprocess} call as it crosses into a worker. */
export interface SubagentRunRequest {
	/** The caller's options, after `bridgeIntegrationOptions`. */
	readonly options: SubagentRunOptions;
	/** Root compaction thresholds tagged on `options.settings` (a symbol property, which never crosses). */
	readonly rootThresholds: RootCompactionThresholds | undefined;
}

/** Package `options` for a worker, carrying what the settings' symbol tag holds explicitly. */
export function subagentRunRequest(options: SubagentRunOptions): SubagentRunRequest {
	const settings: SubagentChainSettings | undefined = options.settings;
	return { options: withWireSignal(options), rootThresholds: settings?.[kRootCompactionThresholds] };
}

/** Worker entry of a routed run: re-tag the settings mirror, then run here. */
export function runSubagentRunRequest(request: SubagentRunRequest): Promise<SingleResult> {
	const settings: SubagentChainSettings | undefined = request.options.settings;
	if (settings && request.rootThresholds) settings[kRootCompactionThresholds] = request.rootThresholds;
	return runSubprocessOnThisThread(withLocalSignal(request.options));
}

/**
 * `options` as they cross to another thread: their signal aborts there with the wire form
 * of its reason ({@link toWireSignal}). A symbol cannot cross, and the job manager's
 * shutdown reason, which cuts a run off, would otherwise arrive as text, which stops it.
 */
function withWireSignal<T extends { signal?: AbortSignal }>(options: T): T {
	return options.signal ? { ...options, signal: toWireSignal(options.signal) } : options;
}

/** `options` as they arrive from another thread: their signal's reason back from its wire form ({@link fromWireSignal}). */
function withLocalSignal<T extends { signal?: AbortSignal }>(options: T): T {
	return options.signal ? { ...options, signal: fromWireSignal(options.signal) } : options;
}

/**
 * What one call of a run's death reporter knows. Discriminated on the stage so a `teardown` failure
 * cannot be reported without saying what its caller held: the field is the only thing that tells a
 * lost run from a run whose caller had its result before its cleanup failed, and a path that forgot
 * it would be counted as a loss. A run that never reached its drive or died in it carries neither.
 */
type RunDeathCause = {
	/** The error object, when the failure arrived as one; its class and message are read by the reporter. */
	failure: unknown;
	/** The failure's text when it arrived without an object, as a provider's does. */
	text?: string;
} & (
	| { stage: "setup" | "drive"; missingYield?: SingleResult["missingYield"] }
	| {
			stage: "teardown";
			/** Whether the caller already held this run's result; see {@link SubagentRunDeath.callerHeldResult}. */
			callerHeldResult: boolean;
	  }
);

/**
 * Run a single agent on the calling thread: create the child session here, drive and
 * monitor it, and finalize its lifecycle. {@link runSubprocess} routes here.
 */
async function runSubprocessOnThisThread(options: SubagentRunOptions): Promise<SingleResult> {
	const {
		cwd,
		agent,
		task,
		assignment,
		index,
		id,
		worktree,
		modelOverride,
		modelRole,
		thinkingLevel,
		outputSchema,
		enableLsp,
		signal,
		onProgress,
	} = options;
	const preparedSession = options.preparedSession;
	const cleanupGraceMs = options.cleanupGraceMs ?? TASK_ABORT_CLEANUP_GRACE_MS;
	const structured = options.structured !== false;
	const startTime = Date.now();
	// Set by the session's onFirstChatDispatch hook the first time the agent
	// loop dispatches a chat request to the provider — the launch-complete boundary.
	let firstChatDispatchAt: number | undefined;

	// Check if already aborted
	if (signal?.aborted) {
		return {
			index,
			id,
			agent: agent.name,
			agentSource: agent.source,
			task,
			assignment,
			description: options.description,
			exitCode: 1,
			output: "",
			stderr: CANCELLED_BEFORE_START,
			truncated: false,
			durationMs: 0,
			tokens: 0,
			requests: 0,
			modelOverride,
			modelRole,
			error: CANCELLED_BEFORE_START,
			aborted: true,
			abortReason: CANCELLED_BEFORE_START,
		};
	}

	// Set up artifact paths and write input file upfront if artifacts dir provided. The child's key keeps the
	// spelling of the parent's artifacts directory, on a store that keeps keys as given, so the child stays in the
	// parent's own stored tree (`path.join` would file a `./` or `nested/..` parent's child under another key's).
	let subtaskSessionFile: string | undefined;
	if (options.artifactsDir) {
		subtaskSessionFile = artifactKey(
			options.sessionStorage ?? defaultSessionStorage(),
			options.artifactsDir,
			`${id}${SESSION_FILE_EXTENSION}`,
		);
	}

	const settings = options.settings ?? Settings.isolated();
	// The output files go to the parent's artifacts directory, so the parent's secrets mask them.
	const storeMaskCwd = options.settings?.getCwd() ?? cwd;
	// Per-agent advisor: the agent definition's `advisor` frontmatter or the
	// `task.agentAdvisor` settings override (agent name → "on"/"off"/model
	// pattern) pairs the spawned session with an advisor. Subagents default to
	// no advisor (createSubagentSettings forces `advisor.enabled` off); an
	// explicit model pattern is expanded against this owner's roles (a nested
	// spawn's owner is its parent subagent) and lands on the child's
	// `modelRoles.advisor`. The expanded pattern is also what the session
	// contract persists, so cold revival under root settings reuses it.
	const advisorSelection = preparedSession
		? undefined
		: resolveAgentAdvisorSelection({
				settingsOverride: cfgTaskAgentAdvisor.get(settings)[agent.name],
				agentAdvisor: agent.advisor,
			});
	const advisorRolePattern = advisorSelection?.model
		? resolveAgentAdvisorRolePattern(advisorSelection.model, settings)
		: undefined;
	const overrides: SubagentOverlayOverrides = { ...compactionThresholdSettings(options.compactionThresholdOverride) };
	if (agent.readSummarize === false) overrides["read.summarize.enabled"] = false;
	// Isolated runs must not expose roots outside the worktree.
	if (worktree !== undefined) overrides["workspace.additionalDirectories"] = [];
	if (advisorSelection) overrides["advisor.enabled"] = true;
	if (advisorRolePattern) overrides.modelRoles = { ...settings.getModelRoles(), advisor: advisorRolePattern };
	const subagentSettings = createSubagentSettings(settings, overrides, options.parentServiceTier);
	const maxRecursionDepth = cfgTaskMaxRecursionDepth.get(settings);
	const maxRuntimeMs = Math.max(0, Math.trunc(Number(options.maxRuntimeMs ?? cfgTaskMaxRuntimeMs.get(settings)) || 0));
	// TTL before an adopted idle subagent is parked by the lifecycle manager.
	// <= 0 disables parking (the session stays live until process teardown).
	const agentIdleTtlMs = Math.trunc(Number(cfgTaskAgentIdleTtlMs.get(settings)) || 0);
	const { softRequestBudget, softRequestBudgetNotice } = softRequestBudgetFor(agent.name, settings);
	const parentDepth = options.taskDepth ?? 0;
	const childDepth = parentDepth + 1;
	const restrictToolNames = options.restrictToolNames === true || preparedSession !== undefined;
	const atMaxDepth = maxRecursionDepth >= 0 && childDepth >= maxRecursionDepth;

	// Add tools if specified. Unstructured runs never get `yield`, even when
	// the frontmatter lists it.
	let toolNames: string[] | undefined;
	if (agent.tools) {
		toolNames = structured ? agent.tools : agent.tools.filter(name => name !== "yield");
		// Auto-include task tool if spawns defined but task not in tools
		if (agent.spawns !== undefined && !toolNames.includes("task") && !atMaxDepth) {
			toolNames = [...toolNames, "task"];
		}
	}

	if (atMaxDepth && toolNames?.includes("task")) {
		toolNames = toolNames.filter(name => name !== "task");
	}
	if (toolNames?.includes("exec")) {
		const backends = resolveEvalBackends({ settings } as ToolSession);
		const expanded = toolNames.filter(name => name !== "exec");
		if (backends.python || backends.js) expanded.push("eval");
		expanded.push("bash");
		toolNames = Array.from(new Set(expanded));
	}
	// Agents that can start background work (`task`, `bash`) need `wait` to block on it;
	// without it they `sleep`. Runs after `exec` expansion and the max-depth `task` strip.
	// `createTools` still drops it when no wake source (async/IRC/services) is enabled.
	// Restricted sessions own their explicit list and are never widened.
	if (
		toolNames &&
		!options.restrictToolNames &&
		!toolNames.includes("wait") &&
		(toolNames.includes("task") || toolNames.includes("bash"))
	) {
		toolNames = [...toolNames, "wait"];
	}
	// Inbound steering works without messaging; outbound peer coordination requires write.
	const ircEnabled =
		!preparedSession &&
		options.enableIrc !== false &&
		isIrcEnabled(subagentSettings, childDepth) &&
		(toolNames === undefined || toolNames.includes("write"));

	const inheritedModelRouting = options.modelInherited ? options.inheritedModelRouting : undefined;
	const inheritedRouteLimit = inheritedModelRouting?.exclusive || inheritedModelRouting?.disableModelFallback;
	// A bounded parent has already selected the allowed routes. Raw request
	// patterns may contain models the parent can no longer use.
	const modelPatterns =
		inheritedModelRouting && inheritedRouteLimit
			? inheritedModelRouting.routes.map((route, index) => (index === 0 ? route.identity : route.selector))
			: normalizeModelPatterns(modelOverride ?? agent.model);
	// Use the same startup and revive restriction for an inherited limit and
	// for a model the caller named with task.namedModelFallback off.
	const namedModelsOnly =
		inheritedRouteLimit === true ||
		(!cfgTaskNamedModelFallback.get(settings) &&
			modelPatterns.length > 0 &&
			!options.perCallModelGrants &&
			!options.modelInherited &&
			(modelRole ?? resolveExplicitModelRole(modelPatterns, subagentSettings)) === undefined);
	const sessionFile = subtaskSessionFile ?? null;
	const spawnsEnv = atMaxDepth
		? ""
		: agent.spawns === undefined
			? ""
			: agent.spawns === "*"
				? "*"
				: agent.spawns.join(",");

	const lspEnabled = enableLsp ?? true;
	const skipPythonPreflight = Array.isArray(toolNames) && !toolNames.includes("eval");

	/**
	 * Set while this launch does not hold its id: from its start until the wait for a parked agent that may hold the id
	 * finds the id free, and again when the id is refused (another agent holds it). A launch that ends then, a refused
	 * one or one cancelled during that wait, held at most its reservation: it changes nothing keyed by the id (the
	 * holder's jobs, roster activity, artifacts and record).
	 */
	let refused = true;
	const completionProbe = isCompletionProbeEnabled(settings, parentDepth);
	const monitor = createSubagentRunMonitor({
		index,
		id,
		agent,
		task,
		assignment,
		description: options.description,
		modelRegistry: options.modelRegistry,
		settings,
		modelOverride,
		modelRole,
		modelRoute: options.modelRoute,
		signal,
		onProgress,
		onToolResult: options.onToolResult,
		eventBus: options.eventBus,
		subagentEventBus: options.subagentEventBus,
		parentToolCallId: options.parentToolCallId,
		detached: options.detached,
		sessionFile: subtaskSessionFile,
		softRequestBudget,
		softRequestBudgetNotice,
		maxRuntimeMs,
		completionProbe,
		holdsId: () => !refused,
	});
	const progress = monitor.progress;
	let unsubscribe: (() => void) | null = null;
	// Until the run's result is final, an IRC message waits for its own wake
	// turn instead of one this run's monitor would take as the result.
	let releaseIrcWakes: (() => void) | undefined;
	let registryAbortUnsubscribe: (() => void) | null = null;
	let reviveSession: AgentReviveState<WarmReviveState> | null = null;
	let pendingSessionManager: Promise<SessionManager> | undefined;
	let openedSessionManager: SessionManager | undefined;
	let completedSessionFile = subtaskSessionFile;
	let untrackedSession: AgentSession | undefined;
	let pendingSessionDisposal: Promise<void> | undefined;
	const wakeOptions: IrcWakeTurnMonitorOptions = {
		id,
		index,
		agent,
		completionProbe,
		description: options.description,
		modelOverride,
		modelRole,
		eventBus: options.eventBus,
		subagentEventBus: options.subagentEventBus,
		parentToolCallId: options.parentToolCallId,
		maxRuntimeMs,
		softRequestBudget,
		softRequestBudgetNotice,
		structured,
		outputSchema,
		outputSchemaMode: options.outputSchemaMode,
		outputSchemaSource: options.outputSchemaSource,
		artifactsDir: options.artifactsDir,
		sessionFile: subtaskSessionFile,
		storeMaskCwd,
		...(options.spawner ? { spawner: options.spawner } : {}),
	};

	/**
	 * The launch reservation of `id` this run took, and the registry holding it (a caller's, `options.launchReservation`,
	 * stays the caller's to release). The run holds it until nothing of the run can still write or delete anything
	 * under the id: until its late cleanups settle, else to its end.
	 */
	let heldReservation: { registry: AgentRegistryApi; token: string } | undefined;
	/** Settles once every cleanup the run deferred past its deadline has settled; unset when it deferred none. */
	let lateCleanupsSettled: Promise<void> | undefined;
	/**
	 * The transcript this run opened, for the death line below: its session's id and file, and a weak
	 * handle to the manager, asked at the run's end for what the store holds then. Weak so that this
	 * closure, which the lifecycle's reviver keeps alive for a parked agent, pins no transcript (see
	 * test/agent-session-dispose-releases-memory.test.ts).
	 */
	let runTranscript:
		| { sessionId: string; sessionFile: string | undefined; manager: WeakRef<SessionManager> }
		| undefined;
	/**
	 * The transcript this run set out to open, from the moment it asks for it: the store it opens in
	 * and the key it opens. An open that rejects leaves this set and {@link runTranscript} unset, and
	 * the store is asked whether anything of the run is there.
	 */
	let plannedTranscript: { sessionFile: string | undefined; storage: SessionStorage } | undefined;
	/** What the run threw, when it died on a thrown error rather than on one its drive reported. */
	let failure: unknown;
	/** Whether the run reached its drive: a failure before it is its setup's, one after it the run's own. */
	let driveStarted = false;
	/**
	 * The launch this run's death lines belong to: the token of the watch the thread that placed it
	 * holds, else one of its own, so a counter can tell one launch's lines from another's on every
	 * route — a run placed in a worker, one the pool kept here, and one that reached
	 * {@link runSubprocess} with no pool at all.
	 */
	const launchToken = options.launchToken ?? newSubagentLaunchToken();
	/** Whether the caller holds this run's result now: an end that throws takes it back. */
	let callerGotResult = false;
	/**
	 * What the run's own end settled on, recorded before any of its cleanup could fail: whether it
	 * was aborted (its caller, its budget, its wall clock) and whether its launch was refused.
	 */
	let settledOutcome: { aborted: boolean; refused: boolean } | undefined;
	/**
	 * What the store holds of this run's transcript. Nothing here may throw: an instrument that
	 * replaces the failure it reports is worse than one that says nothing, so a store that cannot
	 * answer, or answers by throwing, reads `unknown`.
	 *
	 * A session that opened answers for itself. An open that rejected answers only `absent` or
	 * `unknown`: the write may have landed and lost its acknowledgement, so a rejected open never
	 * reads as a stored transcript. `absent` needs the store's own answer about its content, and
	 * there are two ways not to have one. A store that keeps an index answers from the index,
	 * which a write the backend took can be ahead of, so it reads `unknown`. A store that answers
	 * about its own content can still fail to look — no permission on the transcript's directory,
	 * an I/O fault — and `presenceSync` says so rather than reporting the key empty, because a
	 * lead told `absent` stops looking for a transcript that is there. A run that never asked for
	 * a transcript stored nothing.
	 */
	const transcriptView = (): SessionPersistenceView => {
		try {
			const opened = runTranscript?.manager.deref();
			if (opened) return opened.persistenceView();
			if (runTranscript) return "unknown";
			if (!plannedTranscript) {
				// The run never reached its transcript: it stored nothing, but a key it planned to open
				// may already hold one, and nothing here read the store.
				return subtaskSessionFile === undefined ? "absent" : "unknown";
			}
			const { sessionFile: planned, storage } = plannedTranscript;
			if (!planned) return "absent";
			// An indexed store (`isLoaded`) answers from its index and a deferring one may still be
			// publishing: neither can say the backend holds nothing.
			if (storage.isLoaded !== undefined || storage.defersSyncPublish) return "unknown";
			return storage.presenceSync(planned) === "absent" ? "absent" : "unknown";
		} catch {
			return "unknown";
		}
	};
	/**
	 * Name one end of this run in the parent's log; see {@link logSubagentRunDeath}. Each reporting
	 * site calls it once for its own fact, and nothing suppresses a later one: a flag saying "a line
	 * was already written" would have to know the write landed, and the logger swallows both a
	 * record its serializer refuses and a file it cannot open, so the flag would be a blind
	 * instrument choosing silence. A run whose drive failed and whose teardown then failed is named
	 * twice, which `stage` separates; two lines are a counting nuisance, none is the fault this line
	 * exists to prevent.
	 *
	 * Fail-safe in the other direction too: it never throws in place of the failure it reports.
	 */
	const reportRunDeath = (cause: RunDeathCause, durationMs: number): void => {
		try {
			// Described inside this guard and only through the total readers, never by asking the
			// thrown value anything here: a value that refuses `instanceof`, `message` or `name` would
			// otherwise cost this line, and the line is the record of last resort.
			const failed = cause.failure;
			const common = {
				id,
				agent: agent.name,
				// The transcript the run opened, else the one it planned: where a lead looks for it. A fresh open
				// whose first write met another session's transcript went on in a sibling under a new id, which its
				// manager names.
				sessionId: runTranscript?.manager.deref()?.getSessionId() ?? runTranscript?.sessionId,
				sessionFile:
					runTranscript?.manager.deref()?.getSessionFile() ?? runTranscript?.sessionFile ?? subtaskSessionFile,
				transcript: transcriptView(),
				errorClass: errorClassOf(failed),
				error: errorTextOf(failed, cause.text),
				launch: launchToken,
				durationMs,
			};
			// The stage decides the fields it owns, as SubagentRunDeath's type requires.
			logSubagentRunDeath(
				cause.stage === "teardown"
					? { ...common, stage: "teardown", callerHeldResult: cause.callerHeldResult }
					: { ...common, stage: cause.stage, missingYield: cause.missingYield },
			);
		} catch {
			// The run's own failure is what the caller must see, not this line's.
		}
	};

	const runSubagent = async (): Promise<FinalizeRunArgs["done"]> => {
		const sessionAbortController = new AbortController();
		const abortSignal = monitor.abortSignal;
		let exitCode = 0;
		let error: string | undefined;
		let aborted = false;
		let abortReasonText: string | undefined;
		let failedUnheld = false;
		const checkAbort = () => {
			if (abortSignal.aborted) {
				throw new ToolAbortError();
			}
		};
		const awaitAbortable = async <T>(promise: Promise<T>): Promise<T> => {
			checkAbort();
			const { promise: abortPromise, reject } = Promise.withResolvers<never>();
			const onAbort = () => {
				try {
					checkAbort();
				} catch (err) {
					reject(err);
				}
			};
			abortSignal.addEventListener("abort", onAbort, { once: true });
			try {
				return await Promise.race([promise, abortPromise]);
			} finally {
				abortSignal.removeEventListener("abort", onAbort);
			}
		};
		// Launch-latency phase marks (performance.now()); read by the debug log
		// emitted before this closure returns. Left undefined when setup throws
		// before reaching the phase, which itself localizes the cost.
		const perfStart = performance.now();
		let resolvedAt: number | undefined;
		let sessionOpenedAt: number | undefined;
		let sessionCreatedAt: number | undefined;
		let readyAt: number | undefined;

		try {
			checkAbort();
			// This launch is a fresh spawn (it passes `expectedAgentRef: null`). Its first step, before the transcript
			// opens or forks (opening a missing one writes it and claims a lease for a new session), reserves the id in
			// main's registry, or confirms the caller's reservation, and asks whether the id is free while it holds
			// that, so no second launch of the id passes in between. Session creation checks again.
			const registry = AgentRegistry.global();
			const reservation = registry.reserveLaunch(id, options.launchReservation);
			if (reservation === undefined) {
				refused = true;
				throw new AgentIdOwnedError(id);
			}
			if (options.launchReservation === undefined) heldReservation = { registry, token: reservation };
			// A parked agent may hold the id: its reviver factories have up to RECLAIM_FACTORY_ANSWER_BOUND_MS to say
			// whether it can come back. The run's progress names what it waits for from RECLAIM_WAIT_NOTICE_MS (the
			// roster entry stays the holder's), and a cancel ends the wait at once (the reservation goes in `finally`);
			// the reclaim sees the cancel and keeps the parked agent, and the launch, which never held the id, leaves
			// the holder's jobs, artifacts and record alone.
			let waitShown = false;
			const owned = await awaitAbortable(
				spawnIdRefusal(registry, id, {
					signal: abortSignal,
					onWait: wait => {
						waitShown = true;
						monitor.progress.lastIntent = reclaimWaitText(wait);
						monitor.scheduleProgress(true);
					},
				}),
			);
			if (waitShown) {
				monitor.progress.lastIntent = undefined;
				monitor.scheduleProgress(true);
			}
			if (owned) {
				refused = true;
				throw owned;
			}
			// The id is free and reserved for this launch: from here it holds it.
			refused = false;
			// Pin authStorage to modelRegistry.authStorage — mirrors the createAgentSession invariant.
			const registryFromParent = options.modelRegistry !== undefined;
			const modelRegistry =
				options.modelRegistry ??
				new ModelRegistry(options.authStorage ?? (await awaitAbortable(discoverAuthStorage())));
			const authStorage = modelRegistry.authStorage;
			if (options.authStorage && options.authStorage !== authStorage) {
				throw new Error(
					"options.authStorage and options.modelRegistry.authStorage must be the same instance when both are provided",
				);
			}
			checkAbort();
			if (!registryFromParent) {
				modelRegistry.refreshInBackground();
			} else {
				logger.debug("runSubagent: reusing parent modelRegistry; skipping refresh");
			}
			checkAbort();

			if (options.perCallModelGrants) {
				await awaitAbortable(modelRegistry.awaitBackgroundRefresh());
			}
			// The preflight decides whether the child's requested model can serve, so
			// it must ask under the accounts the child may use. An exact
			// `task.agentAccountPools` entry reaches the child's own session only in
			// createAgentSession; against the parent's registry a pooled provider the
			// parent happens to hold a key for would look available, dispatch would
			// hand over a concrete model with no chain fallback, and the child's
			// first prompt would fail its pooled key lookup instead of letting the
			// model's `retry.fallbackChains` entry decide. Restricting the spawn's
			// lookup id costs no extra probe: the same lookups resolve inside the
			// pool.
			const preflightPoolScope = options.oauthAccountPools
				? new SessionAccountPoolScope(authStorage, options.oauthAccountPools, id)
				: undefined;
			// The lease lifts when the preflight's own lookups are done, not when
			// this await returns: an abort resolves `awaitAbortable` while they are
			// still in flight, and a lookup after `release()` would restrict the
			// spawn id again under a lease no one holds, leaving it pooled for the
			// life of the process.
			// A model held to its own list never falls back to the parent's: the later entries are tried, and
			// when none has working credentials the spawn fails naming them.
			const preflight = resolveModelOverrideWithAuthFallback(
				modelPatterns,
				options.parentActiveModelPattern,
				preflightPoolScope?.registry(modelRegistry) ?? modelRegistry,
				settings,
				id,
				options.perCallModelGrants
					? { exactOnly: true }
					: namedModelsOnly
						? { allowParentFallback: false }
						: undefined,
			);
			if (preflightPoolScope) {
				void preflight.catch(() => {}).finally(() => preflightPoolScope.release());
			}
			const resolution: ModelOverrideAuthResolution = await awaitAbortable(preflight);
			if (resolution.unauthenticatedModels && resolution.unauthenticatedModels.length > 0) {
				throw new Error(formatUnauthenticatedNamedModelsError(resolution.unauthenticatedModels));
			}
			// A requested model without working credentials is left to
			// createAgentSession's deferred resolution, the one place that applies
			// the model's retry.fallbackChains entry (an empty chain refuses the
			// spawn) and marks whatever replaces it as a fallback. That holds whether
			// or not the parent's model could stand in for it.
			const { primaryAuthFailed, warning: modelResolutionWarning } = resolution;
			// A list makes its first model the requested one, with or without a key: a later entry (or the
			// parent's model) the preflight found working is a candidate of that request, which session creation
			// installs, not the request itself. The first entry names the model it resolves to among the models with
			// configured auth, else among every enabled model, as session creation resolves a list: a model with no
			// credential configured at all is still the requested one.
			const firstListed =
				modelPatterns.length > 1 && !options.perCallModelGrants
					? (resolveModelOverride([modelPatterns[0]], modelRegistry, settings).model ??
						(typeof modelRegistry.getAll === "function"
							? resolveModelOverride(
									[modelPatterns[0]],
									{
										getAvailable: () =>
											enabledProviderModels(modelRegistry.getAll(), disabledProviderIds(settings)),
									},
									settings,
								).model
							: undefined))
					: undefined;
			const servedByLaterEntry =
				firstListed !== undefined &&
				resolution.model !== undefined &&
				formatModelStringWithRouting(resolution.model) !== formatModelStringWithRouting(firstListed);
			const deferToList = primaryAuthFailed || servedByLaterEntry;
			const model = deferToList ? undefined : resolution.model;
			const resolvedThinkingLevel = deferToList ? undefined : resolution.thinkingLevel;
			const explicitThinkingLevel = !deferToList && resolution.explicitThinkingLevel;
			// Session creation resolves what dispatch could not: an explicit request
			// it found no model for, a named model held to its own list, any
			// requested model without credentials, or a list.
			const deferModelPatterns = !model && (modelOverride !== undefined || namedModelsOnly || deferToList);
			if (options.perCallModelGrants && !model) {
				throw new PerCallModelError(
					`Requested exact model ${JSON.stringify(modelPatterns)} is unavailable. Use an exact provider/model[:level] selector; do not substitute another model.`,
				);
			}
			if (modelResolutionWarning) {
				logger.warn("Subagent model resolution warning", {
					warning: modelResolutionWarning,
					requested: modelPatterns,
				});
			}
			// Preflight skips these checks while the registry is cold, so hold the model
			// a per-call child actually starts on to them before its session exists.
			if (options.perCallModelGrants && model) {
				assertPerCallModelApproved(model, options.perCallModelGrants, modelRegistry);
			}
			// The exact-name `task.agentServiceTierOverrides` entry dispatch resolved
			// for this agent. The session evaluates it against its final model —
			// including patterns only it can resolve — so a concrete tier lands on
			// exactly that model's family, and persists the result (even empty) so
			// hot and cold revival restore it instead of re-deriving `tier.subagent`.
			const serviceTierOverride = options.serviceTierOverride;
			const resolveServiceTierByFamily =
				serviceTierOverride === undefined
					? undefined
					: (resolvedModel: Model | undefined) =>
							resolveAgentServiceTierOverride(
								serviceTierOverride,
								resolvedModel,
								inheritedSubagentServiceTiers(settings, options.parentServiceTier),
							);
			const configuredModelPatterns = resolveConfiguredModelPatterns(modelPatterns, settings);
			const retryFallback: SubagentRetryFallback | undefined = namedModelsOnly
				? { chain: [] }
				: resolveSubagentInheritedRetryFallbackChain({
						settings: subagentSettings,
						modelRegistry,
						role: modelRole ?? resolveExplicitModelRole(modelPatterns, subagentSettings),
						configuredPatterns: configuredModelPatterns,
						model,
						parentRoutes: inheritedModelRouting?.routes,
					});
			// A Task's own effort can change how it reasons on the inherited routes, but cannot add routes.
			const holdRetryFallback = namedModelsOnly || retryFallback?.fromParent === true;
			const retryFallbackRole = installSubagentRetryFallbackChain({
				settings: subagentSettings,
				id,
				candidates: resolveSubagentRetryFallbackCandidates(modelPatterns, modelRegistry, subagentSettings),
				fallback: retryFallback,
				model,
			});
			if (retryFallbackRole) {
				logger.debug("Configured subagent runtime model fallback chain", {
					role: retryFallbackRole,
					requested: modelPatterns,
					installed: getRetryFallbackRole(subagentSettings, retryFallbackRole),
				});
			}
			if (model?.contextWindow && model.contextWindow > 0) {
				progress.contextWindow = model.contextWindow;
			}
			// Caller-requested coarse effort maps onto the resolved model's
			// supported range, then respects the operator-configured ceiling.
			// Undefined (no effort, or no controllable effort surface) falls
			// through to the normal selectors below. A model dispatch could not
			// resolve gets the effort mapped by session creation, onto the model
			// it settles on (`taskEffort`), never onto the generic ladder.
			// The ceiling outlives initial resolution: it rides into the session so
			// retry-fallback recovery can never clamp effort back up past it.
			// A per-call `model` is caller-chosen too, so its `:level` is held to the same
			// ceiling, and a model whose lowest effort is above it fails the spawn
			// exactly as an `effort` hint does.
			const spawnEffortCeiling =
				options.effort !== undefined || options.perCallModelGrants ? cfgTaskMaxEffort.get(settings) : undefined;
			if (model && spawnEffortCeiling) assertModelSupportsEffortCeiling(model, spawnEffortCeiling);
			const effortLevel =
				options.effort !== undefined && model
					? resolveTaskEffortLevel(model, options.effort, spawnEffortCeiling)
					: undefined;
			const explicitLevel =
				explicitThinkingLevel && resolvedThinkingLevel !== AUTO_THINKING
					? clampThinkingLevelToCeiling(model, resolvedThinkingLevel, spawnEffortCeiling)
					: resolvedThinkingLevel;
			if (model) {
				const displayLevel = effortLevel ?? (explicitThinkingLevel ? explicitLevel : undefined);
				progress.resolvedModelIdentity = formatModelStringWithRouting(model);
				progress.resolvedThinkingLevel = displayLevel;
				progress.resolvedModel =
					displayLevel !== undefined
						? formatModelSelectorValue(progress.resolvedModelIdentity, displayLevel)
						: progress.resolvedModelIdentity;
			}
			// Precedence: caller `effort` > explicit `:level` suffix on the resolved
			// model pattern > agent-definition default (e.g. task's `auto`) >
			// pattern-derived level.
			const effectiveThinkingLevel =
				effortLevel ?? (explicitThinkingLevel ? explicitLevel : (thinkingLevel ?? resolvedThinkingLevel));
			resolvedAt = performance.now();
			const effectiveCwd = worktree ?? cwd;
			const fork = preparedSession?.fork;
			if (fork && !subtaskSessionFile) {
				throw new Error("The prepared session fork requires a persisted child session file.");
			}
			const sessionStorage = options.sessionStorage ?? defaultSessionStorage();
			// From here the run has asked its store for a transcript: an open that rejects still has to
			// say what the store holds of it (see transcriptView).
			plannedTranscript = {
				sessionFile: fork || sessionFile ? subtaskSessionFile : undefined,
				storage: sessionStorage,
			};
			const sessionManagerPromise = fork
				? SessionManager.forkFrom(fork.sourceFile, effectiveCwd, undefined, sessionStorage, {
						seance: true,
						suppressBreadcrumb: true,
						sessionFile: subtaskSessionFile,
						resetInheritedCost: true,
						repairInterruptedTail: true,
						// Written before the subagent's session binds it: masked by the parent's setting and agent dir.
						storeMasking: storeMaskingOf(settings),
					})
				: sessionFile
					? SessionManager.open(sessionFile, undefined, sessionStorage, {
							initialCwd: effectiveCwd,
							parentSession: options.sessionFile ?? undefined,
							suppressBreadcrumb: true,
							fresh: options.newTranscript === true,
						})
					: Promise.resolve(SessionManager.inMemory(effectiveCwd));
			if (preparedSession) pendingSessionManager = sessionManagerPromise;
			// Setup below can fail before this promise's consumption boundary.
			// Observe rejection immediately while preserving it for the later await.
			sessionManagerPromise.catch(() => {});
			// Per-agent prewalk: the agent definition's `prewalk` frontmatter or the
			// `task.agentPrewalk` settings override hands the subagent off to a
			// fast/cheap target at its first edit/write — the same mechanism as the
			// session-level --prewalk. The bundled generic `task` agent has no
			// frontmatter default; the `task.prewalk` toggle (default off) arms it.
			// Resolution failures skip prewalk instead of failing the spawn. A per-call
			// worker never switches models, and a named model held to its own list
			// switches to no model outside it, so neither prewalks.
			const perCallModelGrants = options.perCallModelGrants;
			let prewalk: Prewalk | undefined;
			const prewalkPattern =
				preparedSession || perCallModelGrants || namedModelsOnly
					? undefined
					: resolveAgentPrewalkPattern({
							settingsOverride: cfgTaskAgentPrewalk.get(settings)[agent.name],
							agentPrewalk: resolveAgentPrewalkDefault(agent, cfgTaskPrewalk.get(settings)),
						});
			if (prewalkPattern) {
				await awaitAbortable(modelRegistry.awaitBackgroundRefresh());
				const resolvedPrewalk = resolveModelOverride([prewalkPattern], modelRegistry, settings);
				const target = resolvedPrewalk.model;
				if (!target || !modelRegistry.hasConfiguredAuth(target)) {
					logger.warn("Subagent prewalk target unavailable; skipping prewalk", {
						agent: agent.name,
						pattern: prewalkPattern,
						warning: resolvedPrewalk.warning,
					});
				} else if (
					model !== undefined &&
					isSameServingRoute(model, target) &&
					prewalkWouldBeNoop(model, effectiveThinkingLevel, target, resolvedPrewalk.thinkingLevel)
				) {
					// Same serving route (another API or upstream is a real hand-off) AND same effective thinking
					// level: switching would only inject the plan/checklist nudges for no gain — skip. An effort-only
					// delta on the same model still arms (it is a real cheapening hand-off).
					logger.debug("Subagent prewalk target matches starting model and thinking level; skipping prewalk", {
						agent: agent.name,
						pattern: prewalkPattern,
					});
				} else {
					prewalk = { target, thinkingLevel: resolvedPrewalk.thinkingLevel };
				}
			}

			const enableMCP = !restrictToolNames && (options.enableMCP ?? true);

			const subagentAgentIdentity: AgentIdentity = { id, name: agent.name, description: agent.description };
			if (options.parentTelemetry) {
				const parentTelemetryHandle = resolveTelemetry(
					options.parentTelemetry,
					options.parentTelemetry.conversationId,
				);
				recordHandoff(parentTelemetryHandle, {
					fromAgent: options.parentTelemetry.agent,
					toAgent: subagentAgentIdentity,
				});
			}
			// The spawner's objects: the live inputs of this build and of its warm revives.
			const live: SubagentLiveInputs = {
				...spawnerLiveInputs(options, subagentAgentIdentity),
				authStorage,
				modelRegistry,
				oauthAccountPools: options.oauthAccountPools,
				assertDispatchModel: perCallModelGrants
					? perCallDispatchAssertion(perCallModelGrants, modelRegistry, spawnEffortCeiling)
					: undefined,
				subagentEventBus: options.subagentEventBus,
				mcpManager: options.mcpManager,
				customTools: options.customTools,
				// The main session whose subagent tree the spawn joins, recorded on its registry record below.
				rootSessionId: options.rootSessionId,
				settingsParent: settings,
				eventBus: options.eventBus,
				storeMaskCwd,
				parentArtifactManager: preparedSession ? undefined : options.parentArtifactManager,
				// The spawner applied its process's policy to the values the spec stores.
				policy: {},
				seance: preparedSession ? { promptSuffix: preparedSession.promptSuffix } : undefined,
			};

			const { normalized: normalizedOutputSchema } = normalizeSchema(outputSchema);
			// What the spawn decided, as its spawn spec stores it: every build of this subagent, its
			// revives included, starts from it.
			const specInputs: SpawnSpecInputs = {
				options: {
					cwd: effectiveCwd,
					additionalDirectories: worktree !== undefined ? undefined : options.additionalDirectories,
					credentialSourceSessionId: options.credentialSourceSessionId,
					noContextFiles: options.noContextFiles,
					// Internal spawners (task/eval/vibe) forward the parent snapshot
					// for perf and set this true so discoverStartupSkillPaths still
					// merges the child's own resources_discover contributions
					// (session-tools.ts). Direct SDK callers of the exported
					// runSubprocess keep the released fixed-snapshot semantics:
					// default false, matching createAgentSession's own opt-in.
					mergeDiscoveredSkillPaths: options.mergeDiscoveredSkillPaths === true,
					enableLsp: lspEnabled,
					// Subagents are short-lived; never schedule background warm requests.
					cacheWarming: false,
					enableIrc: options.enableIrc,
					enableMCP,
					skipPythonPreflight,
					spawns: spawnsEnv,
					taskDepth: childDepth,
					agentId: id,
					agentName: agent.name,
					agentDisplayName: agent.name,
					parentAgentId: options.parentAgentId,
					parentTaskPrefix: id,
					toolNames,
					restrictToolNames,
					requireYieldTool: structured,
					outputSchema,
					outputSchemaMode: options.outputSchemaMode,
					thinkingLevel: effectiveThinkingLevel,
					thinkingLevelCeiling: spawnEffortCeiling,
				},
				prompt: {
					id,
					model: progress.resolvedModel,
					agentSystemPrompt: agent.systemPrompt,
					context: options.context?.trim() ?? "",
					planReference: options.planReference?.content ?? "",
					planReferencePath: options.planReference?.path ?? "",
					worktree: worktree ?? "",
					structured,
					outputSchema: normalizedOutputSchema,
					outputSchemaOverridesAgent: options.outputSchemaOverridesAgent === true,
					ircEnabled,
				},
				wake: wakeOptions,
				model: model ? formatModelStringWithRouting(model) : null,
				prewalk: prewalk && {
					target: formatModelStringWithRouting(prewalk.target),
					thinkingLevel: prewalk.thinkingLevel,
				},
				perCallModel: perCallModelGrants !== undefined,
				disableModelFallback: inheritedModelRouting?.disableModelFallback || undefined,
				disableServerSideFallback:
					inheritedModelRouting?.disableServerSideFallback ||
					(holdRetryFallback && inheritedModelRouting ? false : undefined),
				exclusiveRetryFallbackRole: holdRetryFallback ? subagentRetryFallbackRole(id) : undefined,
				keepTodo: prewalk !== undefined,
				settings: withoutCredentialSettings(captureSubagentSettings(subagentSettings)),
				mountedToolNames: [],
				customTools: spawnSpecCustomTools(id, options),
				liveInputs: SPAWN_LIVE_INPUT_NAMES.filter(name => live[name] !== undefined),
			};
			const spec = spawnSpecFromSpawn(specInputs);
			// The spawn's resolved model, or the patterns it left to the session's own resolution.
			const buildModel: SubagentBuildModel = deferModelPatterns
				? {
						kind: "deferred",
						// Keep the inherited order when the primary is known but has no usable key.
						modelPattern: retryFallback?.fromParent
							? [configuredModelPatterns[0], ...retryFallback.chain]
							: modelPatterns,
						// A model held to its own list is never replaced by the parent's.
						modelPatternAuthFallback: holdRetryFallback ? undefined : options.parentActiveModelPattern,
						modelPatternFallbackRole: subagentRetryFallbackRole(id),
						modelPatternDefaultFallbackChain: retryFallback?.chain,
					}
				: { kind: "model", model, thinkingLevel: effectiveThinkingLevel };
			// Where the spawn starts on no model, session creation maps its effort onto the model it settles on.
			const taskEffort = model ? undefined : options.effort;
			// What a warm revive holds besides the spec its transcript stores, for a kept-alive subagent with a session
			// file: its model is taken once the session exists, and the rest when the session is disposed. A seance
			// consult stores no spawn spec, so it revives cold, as a one-shot run is never revived.
			const cache: WarmReviveCache | undefined =
				sessionFile === null || options.keepAlive === false || preparedSession
					? undefined
					: {
							model: undefined,
							prewalkTarget: prewalk?.target,
							settingsWrites: undefined,
							pendingCacheCandidate: undefined,
						};

			const sessionManager = await awaitAbortable(sessionManagerPromise);
			if (preparedSession) openedSessionManager = sessionManager;
			sessionOpenedAt = performance.now();
			runTranscript = {
				sessionId: sessionManager.getSessionId(),
				sessionFile: sessionManager.getSessionFile(),
				manager: new WeakRef(sessionManager),
			};
			// A seance fork inherits the source's model roles; they describe the
			// source run, not this consult, so the consult still pins its own chain.
			const hasExistingModelRole = !preparedSession && sessionManager.getLastModelChangeRole() !== undefined;
			const pendingExtensionMessages: Array<Promise<unknown>> = [];
			// Writes the revival contract with the prompt the session sent; set once the session exists.
			let persistSessionInit: ((started: AgentSession) => void) | undefined;
			let spawnSystemPrompt: readonly string[] = [];
			const launch: SubagentLaunchInputs = {
				settings: subagentSettings,
				workPoolYieldItems: options.workPoolYieldItems ?? [],
				...(options.agentInstanceId ? { instanceId: options.agentInstanceId } : {}),
				// A revived session restores the tier history it persisted (including
				// tiers a provider rejected or an extension changed since spawn); only
				// the fresh spawn resolves the per-agent override.
				resolveServiceTierByFamily,
				onFirstChatDispatch: () => {
					firstChatDispatchAt ??= performance.now();
				},
				taskEffort,
				mcpToolScope: options.mcpToolScope,
				cache,
				settle: awaitAbortable,
				abandon: creation => {
					// Abort raced session startup. The session may still resolve later
					// holding live LSP/MCP child processes — dispose it when it does so
					// a cancelled subagent cannot leak them.
					const disposal = creation.then(created => created.session.dispose());
					if (preparedSession) {
						pendingSessionDisposal = disposal.then(
							() => {},
							() => {},
						);
					} else {
						void disposal.catch(() => {});
					}
				},
				created: created => {
					if (preparedSession) untrackedSession = created;
					// Stash the sibling family candidate once the child session exists,
					// independent of its initial model, so a later model change (retry
					// fallback, model switch) still finds it. Consumption is gated per
					// request by AgentSession.getPromptCacheKeyForModel; the first primary
					// request on an opted-in model persists it to the header so fork and
					// reopen keep it. An empty parent lineage derives no candidate:
					// ":<agent>" would coalesce every such parent onto one family.
					if (options.parentPromptCacheKey) {
						sessionManager.setTaskSiblingCandidate(`${options.parentPromptCacheKey}:${agent.name}`);
					}
					// The SDK records a new session's initial model as the default role.
					// Pin the child's own chain so a parent default sharing that model
					// cannot steal its fallback routing. Resumed history keeps its role.
					if (
						!hasExistingModelRole &&
						retryFallbackRole &&
						model &&
						created.model &&
						formatModelStringWithRouting(created.model) === formatModelStringWithRouting(model)
					) {
						sessionManager.appendModelChange(formatModelStringWithRouting(model), retryFallbackRole);
					}
					sessionCreatedAt = performance.now();
					monitor.setActiveSession(created);
					if (preparedSession) untrackedSession = undefined;
					if (options.rootSessionId !== undefined) {
						registry.setHistory(id, { rootSessionId: options.rootSessionId });
					}
					const runRef = registry.get(id);
					if (runRef) {
						// Agent Hub kills bypass this run's caller signal: lifecycle.release()
						// detaches the session and publishes an `aborted` tombstone directly.
						// Bridge that exact registry generation back into the monitor so the
						// prompt race and owning async task job settle promptly.
						registryAbortUnsubscribe = registry.onChange(event => {
							if (event.type === "status_changed" && event.ref === runRef && event.ref.status === "aborted") {
								monitor.requestAbort("signal");
							}
						});
						// Close the subscribe-after-read race with a kill that landed while
						// createAgentSession was returning.
						if (runRef.status === "aborted") monitor.requestAbort("signal");
					}
					if (cache) cache.model = created.model;
					// Emit lifecycle start event
					const started = {
						id,
						agent: agent.name,
						parentToolCallId: options.parentToolCallId,
						detached: options.detached,
						agentSource: agent.source,
						description: options.description,
						status: "started" as const,
						sessionFile: subtaskSessionFile,
						index,
					};
					emitSubagentFrame(options.eventBus, options.subagentEventBus, TASK_SUBAGENT_LIFECYCLE_CHANNEL, started);
				},
				beforeExtensions: async created => {
					if (options.workPoolYieldItems) {
						await awaitAbortable(created.setWorkPoolYieldItems(options.workPoolYieldItems));
					}
					const enabledSubagentTools = created.getEnabledToolNames();
					// The enabled set includes the synthetic write transport injected for
					// explicit tool lists that omitted write. `session_init.tools` is later
					// replayed as an explicit grant during cold revival, so persist write
					// only when the original agent contract granted it.
					const persistedSubagentTools =
						toolNames !== undefined && !toolNames.includes("write")
							? enabledSubagentTools.filter(name => name !== "write")
							: enabledSubagentTools;
					const mountedToolNames = created.getMountedXdevToolNames();
					// A per-call worker revives on its saved model and its configured thinking level (none on a
					// model without thinking), which the spec stores as its level too; so does a spawn whose
					// effort session creation mapped onto the model it settled on (`taskEffort`).
					const startedThinkingLevel =
						perCallModelGrants || taskEffort !== undefined
							? (created.configuredThinkingLevel() ?? null)
							: undefined;
					const perCallThinkingLevel = perCallModelGrants ? startedThinkingLevel : undefined;
					// The spec as the session started: its exact requested model (the route serving it is each run's
					// choice), the level of a per-call worker or of a spawn whose effort session creation mapped, the
					// overlay a deferred model resolution installed its retry-fallback role into, and the devices it
					// mounted.
					const requestedModel = created.requestedModel ?? created.model;
					const spawnSpec: SubagentSpawnSpec = {
						...spec,
						model: requestedModel ? formatModelStringWithRouting(requestedModel) : null,
						thinkingLevel: startedThinkingLevel === undefined ? spec.thinkingLevel : startedThinkingLevel,
						// Without the value of a credential setting: the transcript file stores what it is given.
						settings: storedSpawnSettings(subagentSettings),
						tools: { ...spec.tools, mountedToolNames },
					};
					// Persist the subagent's revival contract at spawn, before any extension
					// runs: `readPersistedAgentMetadata()` (registry/persisted-agents.ts) only
					// scans the first records of the session file, and a `session_start`
					// handler can append entries of its own. The session is an argument so
					// this closure does not capture `session`.
					persistSessionInit = started => {
						// Deferred model resolution installs this role inside createAgentSession,
						// so read it back from the settings both install paths write.
						const retryFallback = getRetryFallbackRole(subagentSettings, subagentRetryFallbackRole(id));
						started.sessionManager.appendSessionInit({
							// Blocks as sent; the session appends a newer session_init whenever a model call's base changes.
							systemPrompt: started.agent.state.systemPrompt,
							task,
							tools: persistedSubagentTools,
							mountedTools: mountedToolNames,
							agent: agent.name,
							modelRole: modelRole ?? resolveExplicitModelRole(modelOverride ?? agent.model, subagentSettings),
							// Cold revival restores this model. A model dispatch deferred is
							// known only once the session settled on it, and the monitor has
							// not published it yet.
							resolvedModel: progress.resolvedModel ?? started.servingModel?.selector,
							...(perCallModelGrants
								? {
										perCallModel: true,
										// Display selectors can conflate literal :level ids with effort,
										// so revival records each separately.
										perCallModelIdentity: formatModelStringWithRouting(started.model!),
										perCallThinkingLevel,
									}
								: {}),
							// Keep the route restriction even on a cold revive of a record without a spec.
							retryFallback:
								retryFallback && holdRetryFallback ? { ...retryFallback, exclusive: true } : retryFallback,
							readOnly: isReadOnlyAgent(agent),
							spawns: spawnsEnv,
							readSummarize: agent.readSummarize,
							advisor: advisorSelection ? (advisorRolePattern ?? "on") : undefined,
							compactionThreshold: options.compactionThresholdOverride,
							outputSchema,
							outputSchemaMode: options.outputSchemaMode,
							restrictToolNames: restrictToolNames || undefined,
							// Isolated runs are never revivable (worktree merged + cleaned):
							// stamp the contract so cold revival leaves them transcript-only
							// even when the workspace was retained for recovery.
							isolated: worktree !== undefined || undefined,
							spawnCallId: options.spawnCallId,
							// A seance consult keeps its own revive route and stores no spawn spec.
							spawnSpec: preparedSession ? undefined : spawnSpec,
						});
					};
					persistSessionInit(created);
					// The spec is in the transcript: a warm revive reads it back from there, so the parked subagent keeps
					// only its cache, its live inputs and the spec's digest. The digest masks the spec through the manager
					// that writes the transcript: the one this build opened, which the session it builds holds.
					if (cache) {
						reviveSession = {
							reviver: reviveWarmSubagent,
							state: warmReviveState(spawnSpec, sessionManager, sessionStorage, live, perCallModelGrants, cache),
						};
					}
					spawnSystemPrompt = [...created.agent.state.systemPrompt];
					abortSignal.addEventListener(
						"abort",
						() => {
							void monitor.abortActiveSession();
						},
						{ once: true, signal: sessionAbortController.signal },
					);
					// Defensive: if the wall-clock timer (or external signal) fired during
					// the awaited setup above, the listener registration races the dispatch
					// and may not observe the already-fired abort event. Mirror it manually.
					if (abortSignal.aborted) {
						void monitor.abortActiveSession();
					}
				},
				trackExtensionSend: send => {
					pendingExtensionMessages.push(send.catch(() => {}));
				},
				// `discoverStartupSkillPaths()` rebuilds `session.agent.state.systemPrompt`
				// when a `resources_discover` handler contributed a directory, and a
				// cold-revived session (persisted-revive.ts) replays the latest
				// `session_init` verbatim: append a newer one when discovery changed the
				// prompt. `initializeExtensions` runs this inside its startup hold, before
				// any held startup send dispatches, and passes the session in.
				afterStartupDiscovery: started => {
					const prompt = started.agent.state.systemPrompt;
					if (
						prompt.length === spawnSystemPrompt.length &&
						prompt.every((block, index) => block === spawnSystemPrompt[index])
					) {
						return;
					}
					persistSessionInit?.(started);
				},
			};
			const session = await buildSubagentSession({
				spec,
				live,
				sessionManager,
				storage: sessionStorage,
				model: buildModel,
				prewalkTarget: prewalk?.target,
				launch,
			});
			while (pendingExtensionMessages.length > 0) {
				await awaitAbortable(Promise.all(pendingExtensionMessages.splice(0)));
			}

			unsubscribe = monitor.attach(session);

			checkAbort();
			// Autoload skills via sendCustomMessage (same mechanic as /skill:<name>).
			// Resolved against `session.skills` only now — after the startup
			// `resources_discover` above — so a skill the child's extensions
			// replaced (merge precedence, session-tools.ts) or contributed anew
			// injects the child's file, not the parent's stale snapshot object.
			if (options.autoloadSkillNames?.length || options.autoloadSkills?.length) {
				const skillsByName = new Map(session.skills.map(skill => [skill.name, skill]));
				const toAutoload = new Map<string, Skill>();
				for (const name of options.autoloadSkillNames ?? []) {
					const skill = skillsByName.get(name);
					if (!skill) {
						logger.warn("Autoload skill not found in subagent session", { name });
						continue;
					}
					toAutoload.set(skill.name, skill);
				}
				// Released SDK option: session resolution wins (the child may have
				// replaced the skill), the caller's object is the fallback.
				for (const provided of options.autoloadSkills ?? []) {
					if (toAutoload.has(provided.name)) continue;
					toAutoload.set(provided.name, skillsByName.get(provided.name) ?? provided);
				}
				for (const skill of toAutoload.values()) {
					const { message, details } = await buildSkillPromptMessage(skill, { args: "" }, "autoload", session);
					await session.sendCustomMessage(
						{
							customType: SKILL_PROMPT_MESSAGE_TYPE,
							content: message,
							display: false,
							details: { name: details.name, path: details.path },
						},
						{ triggerTurn: false },
					);
				}
			}

			readyAt = performance.now();
			// The run's monitor would take a wake turn's answer (a message result's
			// last report turn, or a `yield`) as the run's result. Only a kept-alive
			// agent has wake turns left to answer held messages in.
			if (options.keepAlive !== false) releaseIrcWakes = session.holdIrcWakes();
			let outcome: DriveOutcome;
			// From here a failure is the run's own, not its setup's.
			driveStarted = true;
			try {
				outcome = await driveSessionToResult(session, monitor, task, {
					solutionSpace: options.solutionSpace,
					structured,
				});
				// Acceptance boundary (#11079): the run's final result is settled, so
				// stamp the lifecycle and terminalize a ref the run-state mirror left
				// `running` before the (possibly slow) cleanup below.
				if (resultDelivered(outcome, monitor, structured)) {
					AgentRegistry.global().markResultAccepted(id, session, monitor.yieldAcceptedAt());
				}
			} finally {
				// Every outcome ends the run's drive, a thrown one included: a failed
				// or resumable run stays idle and holds its session through the
				// cleanup below without being between two turns.
				AgentRegistry.global().markRunEnded(id, session);
			}
			exitCode = outcome.exitCode;
			error = outcome.error;
			// A failure the drive caught, when it caught an object: a provider's error reaches it as
			// text alone, and the death line then names no class (see SubagentRunDeath).
			if (outcome.failure !== undefined) failure = outcome.failure;
			aborted = outcome.aborted;
			abortReasonText = outcome.abortReasonText;
		} catch (err) {
			// Another agent holds the id: the reservation or session creation refused it before this launch wrote
			// anything keyed by it.
			if (err instanceof AgentIdOwnedError) refused = true;
			// The launch never held the id and ended on an error of its own, neither a refusal nor a cancel (the check
			// whether the id is free threw): it changes nothing keyed by the id, and reports the error and its death
			// line all the same.
			else if (refused && !abortSignal.aborted) failedUnheld = true;
			exitCode = 1;
			if (!abortSignal.aborted) {
				// Kept as the object, not only as its text: the death line names the error's class.
				failure = err;
				error = err instanceof Error ? err.stack || err.message : String(err);
			}
		} finally {
			const cleanupDeadlineAt = Date.now() + cleanupGraceMs;
			const cleanupChangeStatus =
				worktree === undefined
					? "This task was not isolated, so its changes may remain in the working directory."
					: "No isolated changes were applied.";
			const lateCleanups: Promise<void>[] = [];
			let deferredSessionShutdown: Promise<void> | undefined;
			const deferCleanup = (completion: Promise<void>): void => {
				lateCleanups.push(completion);
				// The run's terminal outcome (a successful `yield`, or a genuine
				// abort) is already settled; `aborted` reflects the authoritative
				// run status after the abort-signal reconciliation below. Late
				// cleanup (advisor drain, session disposal, owner-job reaping)
				// draining past the deadline is orthogonal — it MUST NOT downgrade
				// a non-aborted run to `aborted`, which discarded valid `agent()`
				// results (issue #9670). The deferred work still completes
				// asynchronously via `lateCleanups`/`onCleanupDeferred`.
				if (!aborted) return;
				exitCode = 1;
				abortReasonText = `cleanup exceeded ${cleanupGraceMs} ms`;
				error ??= `Task aborted. Cleanup did not finish within ${cleanupGraceMs} ms. ${cleanupChangeStatus}`;
			};
			if (abortSignal.aborted) {
				aborted = monitor.isAbortedRun();
				if (aborted) {
					abortReasonText ??= monitor.resolveAbortReasonText();
				}
				if (exitCode === 0) exitCode = 1;
			}
			// The run's own classification, settled before any of the cleanup below can fail: what the
			// end reports when that cleanup, or the building of the result, throws instead.
			settledOutcome = { aborted, refused };
			sessionAbortController.abort();
			const activeSessionAbort = monitor.waitForActiveSessionAbort();
			try {
				await untilAborted(
					AbortSignal.timeout(Math.max(0, cleanupDeadlineAt - Date.now())),
					() => activeSessionAbort,
				);
			} catch (cleanupError) {
				if (Date.now() >= cleanupDeadlineAt) {
					deferCleanup(activeSessionAbort);
				} else {
					logger.warn("Subagent abort cleanup failed", {
						id,
						error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
					});
				}
			}
			if (registryAbortUnsubscribe) {
				registryAbortUnsubscribe();
				registryAbortUnsubscribe = null;
			}
			if (unsubscribe) {
				try {
					unsubscribe();
				} catch {
					// Ignore unsubscribe errors
				}
				unsubscribe = null;
			}
			// The jobs owned by the id are its holder's when the launch never held it (refused, or ended while it waited
			// to learn whether the id is free): such a launch started none, so it reaps none.
			const jobManager = refused ? undefined : options.asyncJobManager;
			if (jobManager) {
				const reap = await jobManager.cancelAndReapOwnerJobs(id, cleanupDeadlineAt, monitor.ownedJobsAbortReason());
				if (!reap.settled) {
					deferCleanup(reap.completion);
					logger.warn("Subagent async job cleanup exceeded its deadline", {
						id,
						pendingJobIds: reap.pendingJobIds,
					});
				}
			}
			const session = monitor.takeActiveSession();
			if (session) {
				// A run that threw in its setup, before the drive that stamps its end,
				// ended there: stamped before the cleanup leaves the ref idle, so no host
				// reaches a run that failed and is only being cleaned up.
				if (readyAt === undefined) AgentRegistry.global().markRunEnded(id, session);
				monitor.captureSalvage(session);
				if (options.keepAlive !== false && (!preparedSession || readyAt !== undefined)) {
					attachIrcWakeTurnMonitor(session, wakeOptions);
				}
				await finalizeSubagentLifecycle({
					id,
					session,
					aborted,
					abortKind: monitor.abortKind(),
					keepAlive: options.keepAlive !== false && (!preparedSession || readyAt !== undefined),
					isolated: worktree !== undefined,
					agentIdleTtlMs,
					reviveSession,
					cleanupDeadlineAt,
					onRelease: options.onRelease,
					onPark: options.onPark,
					onCleanupDeferred: completion => {
						deferredSessionShutdown = completion;
						deferCleanup(completion);
					},
				});
				if (subtaskSessionFile) {
					const manager = session.sessionManager;
					if (options.newTranscript) {
						// Finalization can accept a yield even when the drive's provisional exit code is nonzero.
						// Let the first write and any recovery settle before publishing the transcript path.
						completedSessionFile = undefined;
						const flushing = manager.flush();
						const deadline = AbortSignal.timeout(Math.max(0, cleanupDeadlineAt - Date.now()));
						try {
							await untilAborted(deadline, () => flushing);
							completedSessionFile = manager.getSessionFile();
						} catch (error) {
							// Keep the launch reserved while a timed-out flush might still publish.
							if (deadline.aborted) lateCleanups.push(flushing.catch(() => undefined));
							logger.warn("Subagent transcript was unavailable at completion", { id, error: String(error) });
						}
					} else {
						completedSessionFile = manager.getSessionFile();
					}
				}
			}
			if (jobManager) {
				if (deferredSessionShutdown) {
					const finalReap = Promise.allSettled([deferredSessionShutdown]).then(async () => {
						const reap = await jobManager.cancelAndReapOwnerJobs(id, Date.now(), monitor.ownedJobsAbortReason());
						await reap.completion;
					});
					lateCleanups.push(finalReap);
				} else {
					const reap = await jobManager.cancelAndReapOwnerJobs(
						id,
						cleanupDeadlineAt,
						monitor.ownedJobsAbortReason(),
					);
					if (!reap.settled) {
						deferCleanup(reap.completion);
						logger.warn("Subagent async job cleanup exceeded its deadline after session shutdown", {
							id,
							pendingJobIds: reap.pendingJobIds,
						});
					}
				}
			}
			if (preparedSession && untrackedSession) {
				const incompleteSession = untrackedSession;
				untrackedSession = undefined;
				const disposal = Promise.resolve().then(() => incompleteSession.dispose());
				pendingSessionDisposal = disposal.then(
					() => {},
					() => {},
				);
				try {
					await untilAborted(AbortSignal.timeout(Math.max(0, cleanupDeadlineAt - Date.now())), () => disposal);
				} catch (cleanupError) {
					if (Date.now() >= cleanupDeadlineAt) {
						deferCleanup(disposal);
					} else {
						logger.warn("Incomplete subagent session disposal failed", {
							id,
							error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
						});
					}
				}
			}
			if (preparedSession && readyAt === undefined) {
				const removeFailedFork = (async () => {
					await pendingSessionDisposal;
					if (deferredSessionShutdown) await deferredSessionShutdown;
					let manager = openedSessionManager;
					if (!manager && pendingSessionManager) {
						manager = await pendingSessionManager.catch(() => undefined);
					}
					if (manager) {
						const ownedSessionFile = manager.getSessionFile();
						if (ownedSessionFile) await manager.dropSession(ownedSessionFile);
					}
				})().catch(cleanupError => {
					logger.warn("Failed to remove incomplete prepared session fork", {
						id,
						sessionFile: openedSessionManager?.getSessionFile(),
						error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
					});
				});
				try {
					await untilAborted(
						AbortSignal.timeout(Math.max(0, cleanupDeadlineAt - Date.now())),
						() => removeFailedFork,
					);
				} catch (cleanupError) {
					if (Date.now() >= cleanupDeadlineAt) {
						deferCleanup(removeFailedFork);
					} else {
						logger.warn("Incomplete prepared session fork cleanup failed", {
							id,
							error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
						});
					}
				}
			}
			if (lateCleanups.length > 0) {
				const completion = Promise.allSettled(lateCleanups).then(() => {});
				lateCleanupsSettled = completion;
				trackLateCleanup(completion, { id, resource: "subagent" });
				options.onCleanupDeferred?.(completion);
			}
		}

		// Launch-latency breakdown (subagent invocation → first chat dispatch).
		// Phase deltas are performance.now() spans; the task-tool concurrency
		// brackets use the Date.now epochs captured by the spawn site
		// (invokedAt before acquire, acquiredAt after) so queue wait and
		// pre-run setup are reported apart.
		const span = (from: number | undefined, to: number | undefined): number | undefined =>
			from !== undefined && to !== undefined ? Math.round(to - from) : undefined;
		const queueMs =
			options.invokedAt !== undefined && options.acquiredAt !== undefined
				? Math.round(options.acquiredAt - options.invokedAt)
				: undefined;
		const preRunMs = options.acquiredAt !== undefined ? Math.round(startTime - options.acquiredAt) : undefined;
		const setupToFirstChatMs = span(perfStart, firstChatDispatchAt);
		const invokeToFirstChatMs =
			options.invokedAt !== undefined && setupToFirstChatMs !== undefined
				? Math.round(startTime - options.invokedAt) + setupToFirstChatMs
				: undefined;
		logger.debug("subagent launch timing", {
			id,
			agent: agent.name,
			queueMs,
			preRunMs,
			resolveMs: span(perfStart, resolvedAt),
			sessionOpenMs: span(resolvedAt, sessionOpenedAt),
			createSessionMs: span(sessionOpenedAt, sessionCreatedAt),
			readyMs: span(sessionCreatedAt, readyAt),
			promptToFirstChatMs: span(readyAt, firstChatDispatchAt),
			setupToFirstChatMs,
			invokeToFirstChatMs,
		});
		return {
			exitCode,
			error,
			aborted,
			abortReason: aborted ? abortReasonText : undefined,
			durationMs: Date.now() - startTime,
			refused,
			failedUnheld,
		};
	};

	/**
	 * The run ended with no result at all: building its result, its cleanups, or the release of its
	 * id threw, and the caller gets that error instead of a result, so nothing else names the
	 * subagent. Judged on the run's own classification, settled before any of that could fail
	 * ({@link settledOutcome}), together with the state of its signal now: a run its caller
	 * cancelled, one its request budget stopped, one cancelled while it was being cleaned up, and a
	 * launch refused for another agent's id stay what they are. A run that was never aborted and
	 * whose teardown threw is this run ending on an error, whether or not a result was built.
	 */
	const reportEndFailure = (endError: unknown, callerHeldResult: boolean): void => {
		if (settledOutcome?.refused === true) return;
		// The run's own outcome, and a cancellation by its caller that arrived while the end ran. Not
		// the monitor's signal: a drive that stopped itself (six invalid yields, a terminal error)
		// aborts that signal and is no cancellation — it is a run that produced no result, so a
		// teardown that then throws is its end failing. Both are plain reads that cannot throw in
		// place of the end's own error.
		if (settledOutcome?.aborted === true || signal?.aborted === true) return;
		reportRunDeath({ stage: "teardown", failure: endError, callerHeldResult }, Date.now() - startTime);
	};

	try {
		try {
			const done = await runSubagent();
			monitor.finish();
			const result = await finalizeRunResult({
				monitor,
				done,
				index,
				id,
				agent,
				task,
				assignment,
				modelOverride,
				modelRole,
				structured,
				outputSchema,
				outputSchemaMode: options.outputSchemaMode,
				outputSchemaSource: options.outputSchemaSource,
				signal,
				artifactsDir: options.artifactsDir,
				eventBus: options.eventBus,
				subagentEventBus: options.subagentEventBus,
				parentToolCallId: options.parentToolCallId,
				detached: options.detached,
				sessionFile: completedSessionFile,
				initialSessionFile: completedSessionFile !== subtaskSessionFile ? subtaskSessionFile : undefined,
				startTime,
				storeMaskSettings: settings,
				storeMaskCwd,
			});
			// Judged on the result the caller gets, not on the drive's own reading: the finalize above
			// settles a yield that async results invalidated, a schema the output broke, and a timer
			// that fired during teardown. A thrown error names its class; a provider's has its text. A launch that never
			// held its id has a death line only for an error of its own.
			if ((!done.refused || done.failedUnheld) && result.aborted !== true && result.error !== undefined) {
				reportRunDeath(
					{
						stage: driveStarted ? "drive" : "setup",
						failure,
						text: result.error,
						missingYield: result.missingYield,
					},
					result.durationMs,
				);
			}
			// A launch that never held its id records nothing on the agent that holds it.
			if (!done.refused) AgentRegistry.global().setHistory(id, { outputPath: result.outputPath });
			// Read by a deferred cleanup's own failure below, which lands after this: from here the
			// caller has the result, unless the end still throws and takes it back.
			callerGotResult = true;
			return result;
		} finally {
			// The result is published: messages held during the run get their own
			// turns, unless the caller still has work to finish first.
			if (releaseIrcWakes && options.deferIrcWakeRelease) options.deferIrcWakeRelease(releaseIrcWakes);
			else releaseIrcWakes?.();
			// The run's last step under the id, once its late cleanups settle: a second launch of it may start from there.
			const held = heldReservation;
			if (held) {
				const release = () => held.registry.releaseLaunch(id, held.token);
				// A release deferred behind late cleanups fails after the result: its rejection is
				// this run's end failing too, and belongs in the log rather than nowhere. What the
				// caller holds by then is read, not assumed: an end that threw took the result back.
				if (lateCleanupsSettled)
					void lateCleanupsSettled.then(release).catch(error => reportEndFailure(error, callerGotResult));
				else release();
			}
		}
	} catch (endError) {
		// Every way out of this end: the drive's own cleanups, the building of the result, the record
		// of the run's history, and the release of its id, which runs in the finally above.
		// Nothing reaches the caller but this error, whatever was built before it.
		callerGotResult = false;
		reportEndFailure(endError, false);
		throw endError;
	}
}
