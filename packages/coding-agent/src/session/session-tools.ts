import { AsyncLocalStorage } from "node:async_hooks";
import {
	type Agent,
	type AgentMessage,
	type AgentTool,
	type AgentToolContext,
	systemPromptHash,
	type WireTools,
	wireModelKey,
	wireToolsHash,
} from "@oh-my-pi/pi-agent-core";
import { type Model, toolWireSchema } from "@oh-my-pi/pi-ai";
import { isAppendOnlyModel } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { sameActiveTools } from "@oh-my-pi/pi-agent-core/wire-tools";
import {
	isRecord,
	isStringList,
	logger,
	prompt,
	stringProperty,
	structuredCloneJSON,
	untilAborted,
	VERSION,
} from "@oh-my-pi/pi-utils";
import { reset as resetCapabilities } from "../capability";
import type { EffectiveExtensionRoots } from "../capability/types";
import type { ModelRegistry } from "../config/model-registry";
import { formatModelString } from "../config/model-resolver";
import { cfgJudgmentAttemptTimeoutMs } from "../config/model-settings";
import {
	type AnySetting,
	lookup as lookupSetting,
	type SettingChange,
	settingValuesEqual,
} from "../config/registry";
import type { Settings } from "../config/settings";
import { realpathIfExists } from "../discovery/contained-path";
import { compareSkillOrder } from "../discovery/helpers";
import type { CustomTool, CustomToolContext } from "../extensibility/custom-tools/types";
import { clearPluginRootsAndCaches } from "../discovery/helpers";
import { CustomToolAdapter } from "../extensibility/custom-tools/wrapper";
import type {
	Extension,
	ExtensionRunner,
	SourceInfo,
	ToolApprovalRequestedEvent,
	ToolApprovalResolvedEvent,
	ToolInfo,
} from "../extensibility/extensions";
import { type EvalPreludeDefinition, evalPreludeSummary } from "../eval/preludes";
import { isEvalBridgeToolCallable } from "../eval/tool-bridge-policy";
import { ExtensionToolWrapper } from "../extensibility/extensions/wrapper";
import {
	isSkillListed,
	type LoadSkillsResult,
	loadSkills,
	loadSkillsFromDir,
	type Skill,
	type SkillWarning,
	withExplicitSkills,
} from "../extensibility/skills";
import { isEvalNamespaceTool } from "../mcp/eval-namespaces";
import { namespacedMCPToolNames } from "../mcp/namespaces";
import { deduplicateMCPToolsByName, resolveMCPToolAlias } from "../mcp/tool-bridge";
import {
	appendRecallBlock,
	type ConversationRecall,
	findDeliveredRecall,
	findDeliveredRecallChanges,
	type RecallChangesReport,
} from "../memory-backend/recall-entry";
import { resolveMemoryBackend } from "../memory-backend/resolve";
import { MEMORY_BACKEND_TOOL_NAMES } from "../memory-backend/tool-names";
import { invalidateToolSchemaMetadata, type SystemPromptSources } from "./context-usage";
import type { MemoryBackendStartOptions, MemoryPromptPreparation } from "../memory-backend/types";
import { publishedAgentDiscovery } from "../task/discovery-snapshots";
import { getPerCallModelAdvertisement, type PerCallModelAdvertisement } from "../task/model-approval";
import { cfgTaskDisabledAgents, perCallModelEnabled } from "../task/settings";
import { resolveSpawnPolicy, spawnableAgents } from "../task/spawn-policy";
import type { AgentDefinition } from "../task/types";
import evalPreludeNoticePrompt from "../prompts/system/eval-prelude-notice.md" with { type: "text" };
import instructionSectionNoticePrompt from "../prompts/system/instruction-section-notice.md" with { type: "text" };
import mcpInstructionsNoticePrompt from "../prompts/system/mcp-instructions-notice.md" with { type: "text" };
import perCallModelNoticePrompt from "../prompts/system/per-call-model-notice.md" with { type: "text" };
import sessionAgentNoticePrompt from "../prompts/system/session-agent-notice.md" with { type: "text" };
import heldToolRefusalPrompt from "../prompts/system/settings-held-tool-refusal.md" with { type: "text" };
import settingsNoticePrompt from "../prompts/system/settings-notice.md" with { type: "text" };
import skillNoticePrompt from "../prompts/system/skill-notice.md" with { type: "text" };
import systemPromptChangePrompt from "../prompts/system/system-prompt-change.md" with { type: "text" };
import taskAgentNoticePrompt from "../prompts/system/task-agent-notice.md" with { type: "text" };
import toolCommandMountNoticePrompt from "../prompts/system/tool-command-mount-notice.md" with { type: "text" };
import toolRosterNoticePrompt from "../prompts/system/tool-roster-notice.md" with { type: "text" };
import evalPreludeGuidePrompt from "../prompts/tools/eval-prelude-first-call.md" with { type: "text" };
import { type BuildSystemPromptResult, toolReadsSkillUris } from "../system-prompt";
import { isMCPToolName, normalizeToolNames, presentationOrder } from "../tools/builtin-names";
import {
	type ApprovalMode,
	approvalRestrictions,
	denyError,
	resolveApproval,
	resolveApprovalFromContext,
	restrictedFolderReason,
} from "../tools/approval";
import { getApprovalGrants } from "../tools/approval-cache";
import { wrapToolWithMetaNotice } from "../tools/output-meta";
import { expandTilde, isFilesystemSourcePath } from "../tools/path-utils";
import { supportsExternalThinking } from "../tools/think";
import { supportsVideoRead } from "../tools/video-read";
import { ToolAbortError, ToolError } from "../tools/tool-errors";
import { checkToolInterception, formatInterceptionDenyReason } from "../tools/tool-interceptor";
import {
	isMountableAsToolCommand,
	listUngroupedToolCommands,
	mountedMCPCommands,
	planToolCommandPromptDocs,
	type ToolCommandState,
	toolCommandDocsFor,
	toolCommandEntries,
	toolCommandHostAvailable,
} from "../tools/tool-commands";
import type { EditModeSetting } from "../edit/settings";
import { resolveEditMode } from "../utils/edit-mode";
import {
	extractPermissionLocations,
	getPermissionIntent,
	PERMISSION_OPTIONS,
	PERMISSION_OPTIONS_BY_ID,
	PERMISSION_REQUIRED_TOOLS,
} from "./acp-permission-gate";
import type { ClientBridge } from "./client-bridge";
import { requestPermissionWithSteering } from "./acp-permission-steering";
import { recordToolApprovalRequested, recordToolApprovalResolved } from "./tool-approval-records";
import { resolveToolWireName } from "../utils/tool-wire-name";
import { type CustomMessage, SYSTEM_PROMPT_NOTICE_MESSAGE_TYPE } from "./messages";
import type { ProcessSnapshotHold } from "./process-snapshots";
import {
	changedSections,
	HEADING_PATH_SEPARATOR,
	isPromptSectionKind,
	type PromptSectionChange,
	type PromptSectionRef,
	type PromptSectionSpan,
	promptSectionKey,
	promptSections,
} from "./prompt-sections";
import { SESSION_AGENT_NOTICE_TYPE } from "./queued-messages";
import type { SessionManager } from "./session-manager";
import { type HeldSettingRecord, isHeldSettingRecords } from "./stored-system-prompt";
import { carriesToolChanges, redefinableTools } from "@oh-my-pi/pi-ai/utils/tool-carry";
import { cfgApplyToolChangesImmediately } from "./context-settings";
import { cfgDisabledExtensions, cfgSkills, type SkillsSettings } from "../extensibility/settings";
import {
	cfgExternalThinking,
	cfgIncludeModelInPrompt,
	cfgInlineToolDescriptors,
	cfgSkillful,
	systemPromptTemplatePatterns,
} from "./settings";
import type { ModelInstruction } from "./model-instructions";
import { shouldInlineToolDescriptors } from "../config/inline-tool-descriptors-mode";
import { matchModelPattern } from "../utils/model-patterns";
import { resolveDelegationBias } from "@oh-my-pi/pi-catalog/compat/delegation";
import { cfgStartupQuiet } from "../modes/settings";
import {
	cfgSecurityEnabled,
	cfgToolInterceptorEnabled,
	cfgToolInterceptorRules,
	cfgToolsApproval,
	cfgToolsApprovalMode,
	cfgToolsCommandDocs,
	cfgToolsCommandInline,
	cfgToolsCommandNotices,
} from "../tools/settings";
import type { LocalProtocolOptions } from "../internal-urls";
import { SPECIAL_TOOL_NAMES, specialToolApplies } from "../tools/special-tools";

/**
 * Registered tools a mode may activate mid-session that `active` leaves out, for {@link Agent.setStandbyTools}:
 * goal mode activates `goal`, and declaring it only then re-writes Anthropic's cached prompt (issue #19826).
 * Applied when the session's agent is created and on every active-tool change.
 */
export function standbyTools(registry: ReadonlyMap<string, AgentTool>, active: readonly string[]): AgentTool[] {
	const goal = active.includes("goal") ? undefined : registry.get("goal");
	return goal ? [goal] : [];
}

/** Snapshot of the active turn-prompt override state for rolling back a withdrawn queued batch. */
export interface TurnSystemPromptSnapshot {
	readonly override: string[] | undefined;
	readonly lastOverride: { prompt: string[]; base: string[] } | undefined;
	readonly prepared: boolean;
	/** The prompt the turn asked for, which a prefix-bound model's sent head stands in for. */
	readonly turnPrompt: string[];
	/** The current model's head: a prefix-bound model's takes the override as its own bytes until it is sent. */
	readonly head: CommittedHead | undefined;
}

/** What a rolled-back session switch puts back beside the heads ({@link SessionTools.basePromptState}). */
export interface SessionToolsSnapshot {
	readonly systemPrompt: string[];
	readonly sources: SystemPromptSources | undefined;
	readonly turnPrompt: string[];
	readonly settingsRead: ReadonlyMap<AnySetting, unknown>;
	readonly surface: PromptSurface;
	readonly signature: string | undefined;
	readonly toolCommandNames: ReadonlySet<string>;
	readonly routedToolCommandNames: ReadonlySet<string>;
	readonly promptSkills: readonly Skill[];
	readonly hiddenSkillNames: ReadonlySet<string>;
	readonly restoredPromptHiddenSkillNames: ReadonlySet<string> | undefined;
	readonly evalBoundNames: ReadonlySet<string>;
	readonly transportDemotedNames: ReadonlySet<string>;
	readonly runtimeSelectedToolNames: ReadonlySet<string> | undefined;
	readonly rosterAdvertised: ToolRosterNoticeDetails;
	readonly mountDelta: { added: ReadonlySet<string>; removed: ReadonlySet<string> } | undefined;
	readonly stepNoticesDue: boolean;
	readonly toolSet: {
		readonly toolCommands: ToolCommandState | undefined;
		readonly enabled: ReadonlySet<string>;
		readonly mounted: readonly string[] | undefined;
		readonly registry: ReadonlyMap<string, AgentTool>;
		readonly builtIn: ReadonlySet<string>;
	};
}

/** Capabilities borrowed from the owning AgentSession. */
export interface SessionToolsHost {
	agent: Agent;
	sessionManager: SessionManager;
	settings: Settings;
	/** Session-local extension roots (explicit + mode + configured) for post-startup reloads. */
	effectiveExtensionRoots(): EffectiveExtensionRoots;
	modelRegistry: ModelRegistry;
	extensionRunner(): ExtensionRunner | undefined;
	clientBridge(): ClientBridge | undefined;
	agentKind(): "main" | "sub";
	/**
	 * The session's hold on the process-wide `skill://` snapshot, which its later skill lists go to; absent when it
	 * publishes none (a subagent, a helper session).
	 */
	readonly processSnapshots?: ProcessSnapshotHold;
	isDisposed(): boolean;
	/** Whether `toolName` belongs to an MCP server still in its startup connect (its mount is no mid-session change). */
	mcpStartupMount(toolName: string): boolean;
	isStreaming(): boolean;
	/**
	 * Aborts once per user steering-message arrival; the ACP permission gate
	 * races it against its elicit so a steer supersedes an open dialog.
	 */
	steeringArrivalSignal(): AbortSignal;
	/** Promotes every still-queued user steer in admission order; false when none is queued. */
	steeringArrivalPromote(): boolean;
	queuedMessageCount(): number;
	planModeEnabled(): boolean;
	/** The session's spawn policy (`spawns`): which agents it may spawn. */
	sessionSpawns(): string;
	model(): Model | undefined;
	memoryBackendSession(): MemoryBackendStartOptions["session"];
	/** Monotonic count of forced events (security, explicit rebuilds, mode changes, compaction); see {@link CommittedHead.foldedAtSeq}. */
	forcedSeq(): number;
	/**
	 * Whether a head folded at `foldedAtSeq` for `modelKey` may be replaced now without costing a
	 * warm cache: the transcript has no reply yet, the model's cache is cold, or a forced event
	 * happened since that fold.
	 */
	headFoldAllowed(modelKey: string, foldedAtSeq: number): boolean;
	/**
	 * The branch's current context epoch: the id of its latest compaction or reset entry, empty before the first.
	 * A prefix-bound model's head folds only in another epoch than its own ({@link CommittedHead.epoch}).
	 */
	contextEpoch(): string;
	/** Called after every fold; persists the head and clears an inherited cache key when its bytes changed. */
	onHeadFolded(fold: HeadFold): void;
	/** The newest head the branch persisted for `model` (see {@link PersistedHead}), if any. */
	persistedHead(model: Model): PersistedHead | undefined;
	clearMemoryPromotionSnapshot(): void;
	captureMemoryPromotionSnapshot(prompt: string[]): void;
	/** Installs the memory block advisor prompts carry; hosts without advisors omit it. */
	setAdvisorMemoryPrompt?(memoryPrompt: string | undefined): void;
	/**
	 * Records what the recall the memory backend adopted leaves the conversation carrying: `recall`, as a hidden
	 * `memory-recall` message or as the system prompt's own last block (undefined when the backend adopted none), and
	 * `changes`, the reports of what changed in a reused recall's memories it carries as hidden `memory-recall-changes`
	 * messages, oldest first (none for a fresh recall). Each request sends a hidden one again where its context lacks
	 * it, and each prompt build appends the block.
	 */
	adoptMemoryRecall(recall: ConversationRecall | undefined, changes: readonly RecallChangesReport[]): void;
	/** The recall the conversation carries ({@link adoptMemoryRecall}): the one it adopted from the transcript at start. */
	memoryRecall(): ConversationRecall | undefined;
	/**
	 * The scope the live memory backend's first-turn recall reads, as its records name it: a recall the branch records,
	 * or delivers hidden, under another scope is not the conversation's.
	 */
	memoryRecallScope(): string | undefined;
	emitNotice(level: "info" | "warning" | "error", message: string, source?: string): void;
	notifyCommandMetadataChanged(): void;
	localProtocolOptions(): LocalProtocolOptions;
	/** Live enabled eval preludes; candidates for the next base rebuild's advertised snapshot. */
	evalPreludes(): readonly EvalPreludeDefinition[];
	/** Live user-tagged model agents; candidates for the next base rebuild's advertised snapshot. */
	sessionAgents(): readonly AgentDefinition[];
	/** Runs a wait for the user's answer, such as an ACP client's permission request. */
	waitForUser<T>(dialog: () => Promise<T>): Promise<T>;
}

/** Registry delta applied by the SDK's settings-gated tool reconcile. */
export interface SettingsGatedToolDelta {
	/** Newly registered names: `builtIn` marks built-in factory provenance, `activate` joins the enabled set. */
	readonly added: readonly { readonly name: string; readonly builtIn: boolean; readonly activate: boolean }[];
	/** Names whose registry entries were removed. */
	readonly removed: readonly string[];
	/** Tool command state after following `tools.commands`; undefined while mounting is off. */
	readonly toolCommands: ToolCommandState | undefined;
	/** Settings read by each moved tool's gate, with the values that decided its reconcile. */
	readonly gates?: ReadonlyMap<string, ReadonlyMap<AnySetting, unknown>>;
}

/** Options of a tool reconcile a settings change may start. */
export interface SettingsChangeOptions {
	/** The changed settings that started it: the held-tool refusal names them with their earlier values. */
	settingsChange?: readonly SettingChange[];
}

/** Options for {@link SessionTools.refreshSkills}. */
export interface RefreshSkillsOptions {
	/**
	 * Re-emit `resources_discover` (reason `"reload"`) so extensions can contribute
	 * changed directories: `/reload-plugins`, a plugin enable/disable, and every
	 * `refreshSkillsAndCommands` (cwd change, extension-source edit).
	 */
	rediscover?: boolean;
}

/** A base prompt render: the prompt, and what goes with it when it commits. */
export interface SystemPromptBuild extends BuildSystemPromptResult {
	/** Each setting the render read from the session's own settings, with the value it read (`trackSettingsReads`). */
	readonly settingsRead?: ReadonlyMap<AnySetting, unknown>;
	/** Memory block for advisor prompts, published with this render's commit; absent leaves the advisors' block. */
	readonly advisorMemory?: { readonly prompt: string | undefined };
}

/**
 * Renders the base prompt for an active tool set. `toolCommands` is the tool command state
 * to render: the live state, or the committed head's roster when a fold
 * re-renders it. `hiddenSkillNames` is the visibility selected for this render.
 * Supplied by `sdk.ts`; called on every head render.
 */
export type SystemPromptRebuilder = (
	toolNames: string[],
	tools: Map<string, AgentTool>,
	toolCommands: ToolCommandState | undefined,
	hiddenSkillNames: ReadonlySet<string> | undefined,
) => Promise<SystemPromptBuild>;

/** Session-local skill visibility retained across a warm park/revive. */
export interface SkillVisibilitySnapshot {
	readonly hiddenNames: ReadonlySet<string>;
	/** May lag behind live visibility until the base prompt is rebuilt. */
	readonly promptHiddenNames: ReadonlySet<string>;
}

const NO_HIDDEN_SKILLS: ReadonlySet<string> = new Set();
/** A warm revival with no hides still holds the parked listing until its first model call. */
export const EMPTY_SKILL_VISIBILITY: SkillVisibilitySnapshot = {
	hiddenNames: NO_HIDDEN_SKILLS,
	promptHiddenNames: NO_HIDDEN_SKILLS,
};

interface SessionToolsOptions {
	autoApprove?: boolean;
	toolRegistry?: Map<string, AgentTool>;
	createVibeTools?: () => AgentTool[];
	/** Creates the private `think` scratchpad tool for runtime setting changes. */
	createThinkTool?: () => Promise<AgentTool | null>;
	/** Creates the native `video_read` tool when a model switch lands on a model that supports it. */
	createVideoReadTool?: () => Promise<AgentTool | null>;
	builtInToolNames?: Iterable<string>;
	/**
	 * Whether a native built-in of this name is still available behind a same-name
	 * extension override; the command transport needs one to run its commands.
	 */
	hasNativeTool?: (name: string) => boolean;
	presentationPinnedToolNames?: ReadonlySet<string>;
	/** MCP tool names whose current registry entries came from the manager snapshot. */
	mcpManagerToolNames?: Iterable<string>;
	/** Registers the hidden `goal` tool when goal mode is enabled at runtime. */
	ensureGoalRegistered?: () => Promise<boolean>;
	/**
	 * Re-resolves settings-gated tools against live settings, mutating the shared
	 * registry; `isBuiltIn` reports this session's built-in provenance.
	 */
	reconcileSettingsGatedTools?: (isBuiltIn: (name: string) => boolean) => Promise<SettingsGatedToolDelta>;
	rebuildSystemPrompt?: SystemPromptRebuilder;
	/** `model-instructions/*.md` text the prompt carries while `model` is active. */
	modelInstructions?: (model: Model) => readonly ModelInstruction[];
	getMcpServerInstructions?: () => Map<string, string> | undefined;
	/**
	 * Whether enabled MCP tools present as eval namespaces (`mcp.evalNamespaces`)
	 * while `eval` is top-level; read at every apply.
	 */
	bindsMcpToEval?: () => boolean;
	/** Live `mcp.namespaceThreshold`: MCP servers with more tools present as one namespace (0 disables). */
	mcpNamespaceThreshold?: () => number;
	/** Eval-bound names of the construction slate ({@link SessionTools.getEvalBoundToolNames}). */
	evalBoundToolNames?: Iterable<string>;
	toolCommands?: ToolCommandState;
	setActiveToolNames?: (names: Iterable<string>) => void;
	baseSystemPrompt: string[];
	systemPromptSources?: SystemPromptSources;
	/** Each setting the build of {@link baseSystemPrompt} read, with the value it read ({@link SystemPromptBuild}). */
	baseSettingsRead?: ReadonlyMap<AnySetting, unknown>;
	/** The head a resumed transcript was last sent with, kept while its cache may still be warm. */
	restoredHead?: PersistedHead;
	skills?: readonly Skill[];
	initialSkillVisibility?: SkillVisibilitySnapshot;
	explicitSkills?: Skill[];
	skillWarnings?: SkillWarning[];
	skillsSettings?: SkillsSettings;
	skillsReloadable?: boolean;
	/**
	 * Fixed `skills` came from a parent forwarding its own discovery to a
	 * subagent (perf only): `discoverStartupSkillPaths` still merges the
	 * subagent's own `resources_discover` directories into the inherited
	 * snapshot instead of dropping them.
	 */
	mergeDiscoveredSkillPaths?: boolean;
	/** Skills a parent hid from its listing: a fresh subagent starts with them hidden too. */
	inheritedHiddenSkillNames?: readonly string[];
}

export interface PreparedMemoryRecall {
	hiddenRecall: string | undefined;
	recallChanges: readonly RecallChangesReport[];
}

export interface SystemPromptPreparation {
	systemPrompt: string[];
	/** Memory backend note to deliver with the turn ({@link MemoryPromptPreparation.notice}). */
	memoryNotice?: MemoryPromptPreparation["notice"];
	/** A deferred recall's view for the request that owns it, including a successful empty recall. */
	recall?: PreparedMemoryRecall;
	canCommit?(): boolean;
	/** A tagged recall can be rendered against a new base without querying the backend again. */
	sourceBase?: string[];
	rerender?(): SystemPromptPreparation | undefined;
	/** Publish staged state at validated delivery; false declines the prepared turn without mutation. */
	commit?(): boolean;
}

export interface MountedMCPToolRouteSource {
	readonly name: string;
	readonly mcpServerName?: unknown;
	readonly mcpToolName?: unknown;
}

export interface MountedMCPToolRoute {
	readonly mcpServerName: string;
	readonly mcpToolName: string;
	readonly name: string;
}

export interface MCPToolCommandGuidanceMapping extends MountedMCPToolRoute {
	readonly label: string;
	/** Command name the route runs as. */
	readonly path: string;
}

export interface MCPToolCommandGuidanceProjection {
	readonly mappings: readonly MCPToolCommandGuidanceMapping[];
	readonly hasOmittedMappings: boolean;
}

const MAX_MCP_TOOL_COMMAND_GUIDANCE_MAPPING_DATA_LENGTH = 4000;
const MAX_MCP_TOOL_COMMAND_GUIDANCE_MAPPINGS = 64;

/** Yield exact mounted MCP ownership and route metadata. */
export function* collectMountedMCPToolRoutes(
	tools: Iterable<MountedMCPToolRouteSource>,
): Generator<MountedMCPToolRoute> {
	for (const tool of tools) {
		if (typeof tool.mcpServerName !== "string" || typeof tool.mcpToolName !== "string") continue;
		yield {
			mcpServerName: tool.mcpServerName,
			mcpToolName: tool.mcpToolName,
			name: tool.name,
		};
	}
}

function formatMCPToolCommandGuidanceLabel(label: string): string {
	return (JSON.stringify(label) ?? '""')
		.replaceAll("`", "\\u0060")
		.replaceAll("\u2028", "\\u2028")
		.replaceAll("\u2029", "\\u2029");
}

/**
 * Project exact live MCP routes into the bounded, Markdown-safe mapping data
 * rendered by the static MCP guidance prompt.
 */
export function projectMountedMCPToolCommandGuidance(
	routes: Iterable<MountedMCPToolRoute>,
): MCPToolCommandGuidanceProjection {
	const mappings: MCPToolCommandGuidanceMapping[] = [];
	let remainingMappingDataLength = MAX_MCP_TOOL_COMMAND_GUIDANCE_MAPPING_DATA_LENGTH;
	let hasOmittedMappings = false;
	for (const route of routes) {
		const label = formatMCPToolCommandGuidanceLabel(route.mcpToolName);
		const mappingDataLength = label.length + route.name.length;
		if (mappings.length >= MAX_MCP_TOOL_COMMAND_GUIDANCE_MAPPINGS || mappingDataLength > remainingMappingDataLength) {
			hasOmittedMappings = true;
			continue;
		}
		mappings.push({ ...route, label, path: route.name });
		remainingMappingDataLength -= mappingDataLength;
	}
	return { mappings, hasOmittedMappings };
}

const TOOL_ROSTER_NOTICE_MESSAGE_TYPE = "tool-roster-notice";
const TOOL_COMMAND_MOUNT_NOTICE_MESSAGE_TYPE = "tool-command-mount-notice";
const EVAL_PRELUDE_NOTICE_MESSAGE_TYPE = "eval-prelude-notice";
const MCP_INSTRUCTIONS_NOTICE_MESSAGE_TYPE = "mcp-instructions-notice";
const EVAL_PRELUDE_GUIDE_MESSAGE_TYPE = "eval-prelude-guide";
const SKILL_NOTICE_MESSAGE_TYPE = "skill-notice";
const TASK_AGENT_NOTICE_MESSAGE_TYPE = "task-agent-notice";
const PER_CALL_MODEL_NOTICE_MESSAGE_TYPE = "per-call-model-notice";
const SETTINGS_NOTICE_MESSAGE_TYPE = "settings-notice";
/**
 * Hidden notice of an instruction section (a section of the appended text, a context file, a rules block) whose live
 * text differs from what the committed head and the newest notice of that section in the context give: one message per
 * section, at the request's tail ({@link SessionTools.missingContextNotices}).
 */
const INSTRUCTION_SECTION_NOTICE_MESSAGE_TYPE = "instruction-section-notice";

/**
 * Longest a change the committed head holds back waits, unless the model is told of it in full: the first request made
 * this long after the change folds it, however warm the cache stays. Prefix-bound models are the exception
 * ({@link SessionTools.#foldAllowed}).
 */
const WITHHELD_CHANGE_MAX_AGE_MS = 5 * 60_000;

/** No settings: {@link CommittedHead.settingsRead} of a prompt whose build reported none. */
const NO_SETTINGS: ReadonlyMap<AnySetting, unknown> = new Map();

/** The heading `sdk.ts` renders MCP server instructions under: {@link SessionTools.takeMcpInstructionsNotice} tells them. */
const MCP_INSTRUCTIONS_HEADING = "MCP Server Instructions";

/**
 * Least time between two rediscoveries started by `skill://` names no loaded skill owns, so a typo
 * read in a loop (a shell resolving one URL per spawned command) costs one pass per interval
 * rather than one per read, while a skill installed after a miss is found once it has passed.
 */
const UNKNOWN_SKILL_REDISCOVERY_INTERVAL_MS = 2_000;

/**
 * Removes a `<repo-rules>` block left with no `<file>` section after {@link sectionFrame} dropped context files the
 * compared prompt lacks, along with the auto-loaded context-file line that follows it directly (not when `<dir-context>`
 * keeps that line after itself). The prompt template renderer collapses the blank lines around an optional block to
 * one, so the sibling blocks that remain keep one blank line between them.
 */
function stripEmptyRepoRules(block: string): string {
	const lines = block.split("\n");
	const contextEnd = lines.indexOf("</project-context>");
	if (contextEnd < 0) return block;
	const open = lines.indexOf("<repo-rules>");
	if (open < 0 || open >= contextEnd) return block;
	const close = lines.lastIndexOf("</repo-rules>", contextEnd - 1);
	if (close <= open) return block;
	for (let i = open + 1; i < close; i++) {
		if (lines[i].includes("\u0000")) return block;
	}
	let after = close + 1;
	while (after < contextEnd && lines[after].trim().length === 0) after++;
	if (after < contextEnd && lines[after].startsWith("Context files above auto-loaded.")) {
		after++;
	} else {
		after = close + 1;
	}
	let start = open;
	while (start > 0 && lines[start - 1].trim().length === 0) start--;
	while (after < contextEnd && lines[after].trim().length === 0) after++;
	return [...lines.slice(0, start), ...(after < contextEnd ? [""] : []), ...lines.slice(after)].join("\n");
}

/**
 * Removes a `# Skills & Rules` heading left with no section directly under it after {@link sectionFrame} dropped a
 * `<generic-rules>` block the compared prompt lacks, along with the blank lines that parted it from its neighbours.
 */
function stripEmptySkillsAndRules(block: string): string {
	const lines = block.split("\n");
	const runtime = lines.indexOf("⁂ Runtime");
	if (runtime < 0) return block;
	const heading = lines.indexOf("# Skills & Rules", runtime + 1);
	if (heading < 0) return block;
	let next = heading + 1;
	while (next < lines.length && lines[next].trim().length === 0) next++;
	if (next < lines.length && !lines[next].startsWith("# ")) return block;
	let start = heading;
	while (start > runtime + 1 && lines[start - 1].trim().length === 0) start--;
	return [...lines.slice(0, start), ...lines.slice(next)].join("\n");
}

/**
 * Collapses blank-line differences immediately before or after a `<generic-rules>` block that {@link sectionFrame}
 * dropped: `prompt.format` removes runs of two or more blank lines, so adding or removing `<generic-rules>` can
 * turn a single blank line between `<skills>` or `# Skills & Rules` and `<domain-rules>` or `# Internal URLs` into
 * zero blank lines (or back). Normalising blank lines between the lines inside the `# Skills & Rules` … `# Internal URLs`
 * span lets both frames compare equal without touching the rest of the block.
 */
function normalizeSkillsAndRulesSpacing(block: string): string {
	const lines = block.split("\n");
	const runtime = lines.indexOf("⁂ Runtime");
	if (runtime < 0) return block;
	const end = lines.indexOf("# Internal URLs", runtime + 1);
	if (end < 0) return block;
	const middle = lines.slice(runtime + 1, end).filter(line => line.trim().length > 0);
	return [...lines.slice(0, runtime + 1), ...middle, ...lines.slice(end)].join("\n");
}

/**
 * `blocks`, a system prompt's, with each instruction section's text (`sections`, its {@link promptSections} with
 * spans) replaced in place by a mark that names the section, but for a context file or `<generic-rules>` block
 * `others` (the section keys of the prompt it is compared with) lacks: a dropped context file leaves out the line
 * breaks before it and any emptied `<repo-rules>` wrapper with its auto-loaded line; a dropped `<generic-rules>`
 * block leaves out its span, any emptied `# Skills & Rules` heading, and blank-line shifts inside the runtime
 * skills/rules span, so the frame is the one the prompt without that section has.
 */
function sectionFrame(
	blocks: readonly string[],
	sections: readonly PromptSectionSpan[],
	others: ReadonlySet<string>,
	normalizeGenericRules: boolean,
): string[] {
	const frame = [...blocks];
	const droppedFileBlocks = new Set<number>();
	const droppedGenericRulesBlocks = new Set<number>();
	// Work backwards so that replacing a span does not move any span we have yet to replace.
	for (let i = sections.length - 1; i >= 0; i--) {
		const section = sections[i];
		const { blockIndex, start, end } = section;
		const block = frame[blockIndex];
		const key = promptSectionKey(section);
		if (section.kind === "file" && !others.has(key)) {
			frame[blockIndex] = block.slice(0, start).trimEnd() + block.slice(end);
			droppedFileBlocks.add(blockIndex);
			continue;
		}
		if (section.kind === "tag" && section.name === "<generic-rules>" && !others.has(key)) {
			frame[blockIndex] = block.slice(0, start).trimEnd() + block.slice(end);
			droppedGenericRulesBlocks.add(blockIndex);
			continue;
		}
		const mark = `\u0000${key}\u0000`;
		frame[blockIndex] = block.slice(0, start) + mark + block.slice(end);
	}
	for (const blockIndex of droppedFileBlocks) {
		frame[blockIndex] = stripEmptyRepoRules(frame[blockIndex]);
	}
	for (const blockIndex of droppedGenericRulesBlocks) {
		frame[blockIndex] = stripEmptySkillsAndRules(frame[blockIndex]);
	}
	if (normalizeGenericRules && frame.length > 0) {
		frame[0] = normalizeSkillsAndRulesSpacing(frame[0]);
	}
	return frame;
}

/**
 * Whether `built` differs from `base` in the texts of instruction sections alone ({@link changedSections}): putting
 * the text each changed section has in `built` in its place in `base` gives `built`. A context file is a whole
 * `<file>` element, so a build that adds or removes one under `<repo-rules>` (including the first or the last context
 * file, whose `<repo-rules>` wrapper and auto-loaded note carry no other state) differs in it alone, and its notice
 * gives it whole: a file a slow preparation step read after its deadline, which an earlier build went out without
 * (`buildSystemPrompt`'s fallback), is such a change. So is adding or removing the whole `<generic-rules>` block (the
 * first `RULES.md` added or the last removed, whose `# Skills & Rules` heading carries no other state). A build
 * that adds or removes any other section, or changes anything outside the sections, differs elsewhere: a section's
 * text holds its own lines alone, so the change gives no place, separator or surrounding text to apply it with. A
 * first skill is such a build: it adds the `<skills>` section with the template's `# Skills & Rules` heading, the line
 * before the list and the `Read relevant skills first` bullet around it.
 */
function differsInSectionsAlone(base: readonly string[], built: readonly string[]): boolean {
	const baseSections = promptSections(base, { withSpans: true });
	const builtSections = promptSections(built, { withSpans: true });
	const baseKeys = new Set(baseSections.map(section => promptSectionKey(section)));
	const builtKeys = new Set(builtSections.map(section => promptSectionKey(section)));
	const genericRulesKey = promptSectionKey({ kind: "tag", name: "<generic-rules>", ordinal: 1 });
	const normalizeGenericRules = baseKeys.has(genericRulesKey) !== builtKeys.has(genericRulesKey);
	return sameItems(
		sectionFrame(base, baseSections, builtKeys, normalizeGenericRules),
		sectionFrame(built, builtSections, baseKeys, normalizeGenericRules),
	);
}

/** First contiguous occurrence of `run` in `blocks` at or after `from`; -1 when absent or `run` is empty. */
function blockRunIndex(blocks: readonly string[], run: readonly string[], from = 0): number {
	if (run.length === 0) return -1;
	for (let start = from; start + run.length <= blocks.length; start++) {
		let index = 0;
		while (index < run.length && blocks[start + index] === run[index]) index++;
		if (index === run.length) return start;
	}
	return -1;
}

/** `blocks` with their only contiguous `run` replaced by `next`; undefined where they hold it never or more than once. */
function replaceBlockRun(
	blocks: readonly string[],
	run: readonly string[],
	next: readonly string[],
): string[] | undefined {
	const start = blockRunIndex(blocks, run);
	if (start < 0 || blockRunIndex(blocks, run, start + 1) >= 0) return undefined;
	return [...blocks.slice(0, start), ...next, ...blocks.slice(start + run.length)];
}

/** A context's custom messages by `customType`, each list in context order ({@link customMessagesByType}). */
export type CustomMessagesByType = ReadonlyMap<string, readonly CustomMessage[]>;

const NO_CUSTOM_MESSAGES: readonly CustomMessage[] = [];

/** Reads `messages` once into its custom messages by `customType`, each list in the order `messages` holds them. */
export function customMessagesByType(messages: readonly AgentMessage[]): Map<string, readonly CustomMessage[]> {
	const byType = new Map<string, CustomMessage[]>();
	for (const message of messages) {
		if (message.role !== "custom") continue;
		const list = byType.get(message.customType);
		if (list) list.push(message);
		else byType.set(message.customType, [message]);
	}
	return byType;
}

/** The custom messages of `customType` in `byType`, in context order. */
export function customMessagesOf(byType: CustomMessagesByType, customType: string): readonly CustomMessage[] {
	return byType.get(customType) ?? NO_CUSTOM_MESSAGES;
}

/** Equal elements by identity, in order. */
export function sameItems<T>(left: readonly T[], right: readonly T[]): boolean {
	return left.length === right.length && left.every((item, index) => Object.is(item, right[index]));
}

/** `setting` with `value`, as a {@link HeldSettingRecord} gives it: a credential by its id alone. */
function heldSettingRecord(setting: AnySetting, value: unknown): HeldSettingRecord {
	return setting.isCredential || value === undefined ? { id: setting.id } : { id: setting.id, value };
}

/** A changed setting as the settings notice and the held-tool refusal print it; a credential's values are withheld. */
interface SettingChangeView {
	id: string;
	secret: boolean;
	previous?: string;
	next?: string;
}

function settingChangeView(setting: AnySetting, previous: unknown, next: unknown): SettingChangeView {
	if (setting.isCredential) return { id: setting.id, secret: true };
	return {
		id: setting.id,
		secret: false,
		previous: previous === undefined ? "unset" : JSON.stringify(previous),
		next: next === undefined ? "unset" : JSON.stringify(next),
	};
}

/** Data of a {@link SETTINGS_NOTICE_MESSAGE_TYPE} message: never a credential's value. */
interface SettingsNoticeDetails {
	/** {@link CommittedHead.promptHash} of the head whose settings the notice puts right. */
	head: string;
	/** The ids it names. */
	settings: string[];
	/** Each setting it names but a credential, with the value it gives. */
	values: HeldSettingRecord[];
}

/** A settings notice's details, or undefined for a malformed one (another release's among them). */
function settingsNoticeDetails(message: CustomMessage): SettingsNoticeDetails | undefined {
	const { details } = message;
	if (!isRecord(details) || typeof details.head !== "string") return undefined;
	if (!isStringList(details.settings) || !isHeldSettingRecords(details.values)) return undefined;
	return { head: details.head, settings: details.settings, values: details.values };
}

/**
 * Data of an {@link INSTRUCTION_SECTION_NOTICE_MESSAGE_TYPE} message: the section of the base prompt it puts right, and
 * what it tells of it.
 */
interface InstructionSectionNoticeDetails extends PromptSectionRef {
	/** {@link CommittedHead.promptHash} of the head whose section the notice puts right. */
	head: string;
	/**
	 * What the notice tells: the section's live text is new (`added`) or replaces the prompt's (`changed`), the section
	 * no longer applies (`removed`), or the prompt's text applies again in place of what an earlier notice gave
	 * (`reverted`: the live text is the prompt's own once more).
	 */
	change: PromptSectionChange["change"] | "reverted";
	/** The section's text the notice gives; absent for a removed or reverted section. */
	text?: string;
}

/** An instruction-section notice's details, or undefined for a malformed one (another release's among them). */
function instructionSectionNoticeDetails(message: CustomMessage): InstructionSectionNoticeDetails | undefined {
	const { details } = message;
	if (!isRecord(details)) return undefined;
	const { head, kind, name, ordinal, change, text } = details;
	if (typeof head !== "string" || !isPromptSectionKind(kind) || typeof name !== "string") return undefined;
	if (typeof ordinal !== "number" || (text !== undefined && typeof text !== "string")) return undefined;
	if (change !== "added" && change !== "changed" && change !== "removed" && change !== "reverted") return undefined;
	return text === undefined ? { head, kind, name, ordinal, change } : { head, kind, name, ordinal, change, text };
}

/** The newest notice of each section among `messages` that puts right the committed head `head`, by section. */
function toldSections(messages: readonly AgentMessage[], head: string): Map<string, InstructionSectionNoticeDetails> {
	const told = new Map<string, InstructionSectionNoticeDetails>();
	for (const message of messages) {
		if (message.role !== "custom" || message.customType !== INSTRUCTION_SECTION_NOTICE_MESSAGE_TYPE) continue;
		const details = instructionSectionNoticeDetails(message);
		if (details?.head === head) told.set(promptSectionKey(details), details);
	}
	return told;
}

/**
 * Whether `told`, the newest notice of a section, gives the model the section's live text: `change`'s, or, with no
 * change (the live text is the prompt's own), the prompt's text (a reverted notice).
 */
function tellsSectionAsDue(told: InstructionSectionNoticeDetails, change: PromptSectionChange | undefined): boolean {
	return change ? told.change === change.change && told.text === change.text : told.change === "reverted";
}

/** The hidden notice telling `change` of `section` of the committed head `head`, with the section's `text`. */
function instructionSectionNotice(
	head: string,
	section: PromptSectionRef,
	change: InstructionSectionNoticeDetails["change"],
	text: string | undefined,
): CustomMessage<InstructionSectionNoticeDetails> {
	const { kind, name, ordinal } = section;
	const details: InstructionSectionNoticeDetails = { head, kind, name, ordinal, change };
	if (text !== undefined) details.text = text;
	return {
		role: "custom",
		customType: INSTRUCTION_SECTION_NOTICE_MESSAGE_TYPE,
		content: prompt.render(instructionSectionNoticePrompt, {
			heading: kind === "heading" ? name : undefined,
			ordinal: ordinal > 1 ? ordinal : undefined,
			file: kind === "file" ? name : undefined,
			tag: kind === "tag" ? name : undefined,
			added: change === "added",
			removed: change === "removed",
			reverted: change === "reverted",
			text,
		}),
		details,
		attribution: "agent",
		display: false,
		timestamp: Date.now(),
	};
}

/** Data of a {@link SYSTEM_PROMPT_NOTICE_MESSAGE_TYPE} message: which prompt it carries, and for whom. */
interface PromptChangeDetails {
	modelKey: string;
	/** {@link CommittedHead.promptHash} of the head it follows. */
	head: string;
	/** {@link CommittedHead.epoch} of that head. */
	epoch: string;
	/** Hash of the whole prompt it gives, as the session store keeps its text. */
	promptHash: string;
}

/** A prompt-change message's details, or undefined for a malformed one (another release's among them). */
function promptChangeDetails(message: CustomMessage): PromptChangeDetails | undefined {
	const { details } = message;
	if (!isRecord(details)) return undefined;
	const { modelKey, head, epoch, promptHash } = details;
	if (typeof modelKey !== "string" || typeof head !== "string") return undefined;
	if (typeof epoch !== "string" || typeof promptHash !== "string") return undefined;
	return { modelKey, head, epoch, promptHash };
}

/** Folds `addedNames`/`removedNames` into a pending delta: a removal cancels a pending addition and vice versa. */
function coalesceNameDelta(
	pending: { added: Set<string>; removed: Set<string> } | undefined,
	addedNames: readonly string[],
	removedNames: readonly string[],
): { added: Set<string>; removed: Set<string> } | undefined {
	const next = pending ?? { added: new Set<string>(), removed: new Set<string>() };
	for (const name of addedNames) {
		if (!next.removed.delete(name)) next.added.add(name);
	}
	for (const name of removedNames) {
		if (!next.added.delete(name)) next.removed.add(name);
	}
	return next.added.size > 0 || next.removed.size > 0 ? next : undefined;
}

/** Whether two prompts carry the same blocks in the same order. */
export function samePromptBlocks(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((block, index) => block === right[index]);
}

/** Tool names added/removed by one hidden {@link TOOL_ROSTER_NOTICE_MESSAGE_TYPE} message. */
interface ToolRosterNoticeDetails {
	added: string[];
	removed: string[];
	/** Declared tools whose live parameters differ from the declared ones. */
	changed: string[];
	/** Declared tools an earlier notice called removed or changed that are callable as declared again. */
	restored?: string[];
}

const NO_ROSTER_DIFFERENCE: ToolRosterNoticeDetails = { added: [], removed: [], changed: [] };

const parameterHashes = new WeakMap<object, string>();

/** Content hash of a tool's live parameter schema as the wire renders it, memoized per schema object. */
function parameterHash(tool: AgentTool): string {
	const parameters = tool.parameters as object;
	let hash = parameterHashes.get(parameters);
	if (hash === undefined) {
		try {
			hash = Bun.hash(JSON.stringify(toolWireSchema(tool))).toString(36);
		} catch {
			hash = "";
		}
		parameterHashes.set(parameters, hash);
	}
	return hash;
}

/**
 * Structured payload persisted on each {@link TOOL_COMMAND_MOUNT_NOTICE_MESSAGE_TYPE}
 * custom message. Lets a resumed session reconstruct which tool commands the
 * model has already been told about, so reconnecting hosts do not re-announce
 * (and re-splice a redundant developer message that busts the provider
 * prompt-cache prefix).
 */
interface ToolCommandMountNoticeDetails {
	added: string[];
	removed: string[];
}

/** A device a legacy mount notice's text lists as mounted (`added`) or no longer mounted (`removed`). */
type LegacyMountNoticeLine = readonly ["added" | "removed", string];

/** Each legacy mount notice's {@link legacyMountNoticeLines}, parsed once: a saved message is never edited. */
const legacyMountNoticeParses = new WeakMap<CustomMessage, readonly LegacyMountNoticeLine[]>();

/**
 * The devices a mount notice saved without structured details lists in the two stable inventory sections of its
 * rendered text, in order. Releases before structured notice details persisted only the rendered prompt; replaying
 * these keeps the first resume after upgrading from announcing every dynamic device once.
 */
function legacyMountNoticeLines(message: CustomMessage): readonly LegacyMountNoticeLine[] {
	const { content } = message;
	if (typeof content !== "string") return [];
	const parsed = legacyMountNoticeParses.get(message);
	if (parsed) return parsed;
	const lines: LegacyMountNoticeLine[] = [];
	let section: "added" | "removed" | undefined;
	for (const line of content.split("\n")) {
		if (line === "These tools became available:") {
			section = "added";
			continue;
		}
		if (line.startsWith("No longer mounted")) {
			section = "removed";
			continue;
		}
		if (line === "Configured inline device docs:" || line === "</system-notice>") break;
		if (line.startsWith("Read `xd://<tool>`")) {
			section = undefined;
			continue;
		}
		if (!section) continue;
		const match = /^- xd:\/\/(\S+?)(?:\s+—|$)/.exec(line);
		const name = match?.[1];
		if (name) lines.push([section, name]);
	}
	legacyMountNoticeParses.set(message, lines);
	return lines;
}

/** Prelude names added/removed by one hidden {@link EVAL_PRELUDE_NOTICE_MESSAGE_TYPE} message. */
interface EvalPreludeNoticeDetails {
	added: string[];
	removed: string[];
}

/** Server instructions one hidden {@link MCP_INSTRUCTIONS_NOTICE_MESSAGE_TYPE} message announced or withdrew. */
interface McpInstructionsNoticeDetails {
	announced: Array<{ server: string; instructions: string }>;
	removed: string[];
}

/** Order-independent signature of MCP server instructions, as the prompt's instructions section renders them. */
function mcpInstructionsSignature(instructions: ReadonlyMap<string, string>): string {
	const entries: string[] = [];
	for (const [server, text] of instructions) entries.push(`${server}=${text}`);
	return entries.sort().join("\u0006");
}

/** Preludes whose first-call guide one hidden {@link EVAL_PRELUDE_GUIDE_MESSAGE_TYPE} message carries. */
interface EvalPreludeGuideDetails {
	names: string[];
}

/** Skills one hidden {@link SKILL_NOTICE_MESSAGE_TYPE} message announced or withdrew. */
interface SkillNoticeDetails {
	announced: Array<{ name: string; description: string }>;
	removed: string[];
}

/**
 * Agents one hidden {@link SESSION_AGENT_NOTICE_TYPE} or {@link TASK_AGENT_NOTICE_MESSAGE_TYPE} message listed as
 * available, new or with an edited description, and the ones it withdrew.
 */
interface AgentNoticeDetails {
	added: string[];
	removed: string[];
	/** The description the notice gave each `added` agent; notices written before edits were announced lack it. */
	descriptions: Record<string, string>;
}

/**
 * What `live` changes in a list the model knows, `known`: each name it was given with the description it read,
 * undefined when that is not known. Returns the entries new to it, the ones whose description changed, and the
 * names `live` no longer has.
 */
function listingDelta<T extends { name: string; description: string }>(
	known: ReadonlyMap<string, string | undefined>,
	live: readonly T[],
): { added: T[]; updated: T[]; removed: string[] } {
	const liveNames = new Set(live.map(entry => entry.name));
	const added = live.filter(entry => !known.has(entry.name));
	const updated = live.filter(entry => {
		const description = known.get(entry.name);
		return description !== undefined && description !== entry.description;
	});
	const removed = [...known.keys()].filter(name => !liveNames.has(name));
	return { added, updated, removed };
}

/** Whether `value` is the approvals a {@link PER_CALL_MODEL_NOTICE_MESSAGE_TYPE} message restated. */
function isPerCallModelAdvertisement(value: unknown): value is PerCallModelAdvertisement {
	return (
		isRecord(value) &&
		Array.isArray(value.roles) &&
		value.roles.every(entry => isRecord(entry) && typeof entry.role === "string" && isStringList(entry.patterns)) &&
		isStringList(value.allowlist) &&
		typeof value.parentModelWithheld === "boolean"
	);
}

/**
 * Prompt-affecting state committed with each head. Tools render their
 * provider-visible text from this snapshot instead of live settings, so
 * mid-session toggles leave the cached prefix byte-stable and ride hidden
 * notices until the next fold absorbs them.
 */
interface PromptSurface {
	/** Skill names omitted from the rendered listing. */
	hiddenSkillNames: ReadonlySet<string>;
	/** Skill-URI hints in `bash`/`read` (mid-session `/skillful` toggles). */
	skillHintVisible: boolean;
	/** `find` hints in `grep`/`glob`/`bash` (mid-session `find.enabled: auto` withdrawals after a judge rejection). */
	findHintVisible: boolean;
	/** Eval preludes in the system prompt and eval description. */
	evalPreludes: readonly EvalPreludeDefinition[];
	/** User-tagged model agents listed in the task description. */
	sessionAgents: readonly AgentDefinition[];
	/** Tool names the eval description lists as callable from cells. */
	evalToolNames: readonly string[];
	/** Per-call model roles the task/eval descriptions advertise (mid-session role edits). */
	perCallModelAdvertisement: PerCallModelAdvertisement;
	/** MCP server instructions the system prompt's instructions section renders, by server. */
	mcpInstructions: ReadonlyMap<string, string>;
	/** Signature of the mounted MCP route guidance the system prompt renders. */
	mcpRoutes: string;
	/** Whether `security://` prompt guidance is enabled (reconciled via `cfgSessionToolGates`). */
	securityEnabled: boolean;
	/**
	 * What the system prompt renders from the model: its id (with `includeModelInPrompt`), delegation
	 * policy, inline-descriptor choice and matched template. Equal across a model switch ⇒ the new
	 * model's head reuses the rendered prompt.
	 */
	modelPrompt: string | undefined;
	/**
	 * Discovered agents listed in the task description: the latest discovery scan for the session's cwd and
	 * extension roots, or the list committed before while no scan was published for the current ones (an
	 * `extensions` edit or a cwd move); undefined when no task tool scanned them.
	 */
	discoveredAgents: readonly AgentDefinition[] | undefined;
	/** Per-call models the task and eval descriptions approve; undefined while per-call models are off. */
	perCallModels: PerCallModelAdvertisement | undefined;
}

/**
 * Where a replaced system prompt ends the reasoning a prefix-bound model's later requests may replay: that of messages
 * up to `through` stays out, and `epoch` names what follows ({@link SessionTools.setTurnSystemPromptOverride}).
 */
export interface ReasoningBoundary {
	readonly through: number;
	readonly epoch: string;
}

/**
 * The request head committed for one model: the base system prompt and pinned tool specs every
 * request to that model sends, plus what they were rendered from, so the notices diff live state
 * against what the model was actually shown. Replaced only by a fold (see {@link SessionTools}).
 */
interface CommittedHead {
	readonly modelKey: string;
	/** The bytes requests send. */
	readonly systemPrompt: string[];
	/**
	 * The render {@link systemPrompt} was built from. The two differ only on a prefix-bound model, whose head takes a
	 * turn's `before_agent_start` override as its own bytes.
	 */
	readonly base: string[];
	/** Each setting the render read, with the value it read: what the settings notice compares the live values with. */
	readonly settingsRead: ReadonlyMap<AnySetting, unknown>;
	/** On a prefix-bound model, {@link SessionToolsHost.contextEpoch} when this head was folded. */
	readonly epoch: string | undefined;
	/** On a prefix-bound model, where the newest prompt replacement ended the reasoning it may replay. */
	readonly reasoningBoundary: ReasoningBoundary | undefined;
	readonly sources: SystemPromptSources | undefined;
	readonly wire: WireTools | undefined;
	readonly surface: PromptSurface;
	readonly promptSkills: readonly Skill[];
	readonly signature: string | undefined;
	readonly toolCommandNames: ReadonlySet<string>;
	readonly routedToolCommandNames: ReadonlySet<string>;
	/** Active tool names the head declares. */
	readonly activeToolNames: readonly string[];
	/** {@link parameterHash} of each declared tool's live schema when it was declared. */
	readonly parameterHashes: ReadonlyMap<string, string>;
	/** {@link SessionToolsHost.forcedSeq} when this head was folded. */
	readonly foldedAtSeq: number;
	/** Whether a request has sent this head; until then replacing it changes no sent bytes. */
	readonly sent: boolean;
	readonly promptHash: string;
	readonly toolsHash: string;
}

/** Content hashes of a head's two halves: equal hashes, equal bytes on the wire. */
export function headHashes(
	systemPrompt: readonly string[],
	wire: WireTools | undefined,
): { promptHash: string; toolsHash: string } {
	return { promptHash: systemPromptHash(systemPrompt), toolsHash: wire ? wireToolsHash(wire) : "" };
}

/** What `head`'s persisted form carries besides its bytes ({@link PersistedHeadData}); empty parts are left out. */
function headExtrasOf(head: CommittedHead): Pick<PersistedHeadData, "base" | "settings" | "epoch" | "reasoningBoundary"> {
	const settings = Array.from(head.settingsRead, ([setting, value]) => heldSettingRecord(setting, value));
	return {
		...(samePromptBlocks(head.base, head.systemPrompt) ? {} : { base: head.base }),
		...(settings.length > 0 ? { settings } : {}),
		...(head.epoch ? { epoch: head.epoch } : {}),
		...(head.reasoningBoundary ? { reasoningBoundary: head.reasoningBoundary } : {}),
	};
}

/** A base prompt rendered for a candidate surface, not yet committed. */
interface RenderedHead {
	/** {@link wireModelKey} of the model it was rendered for: a switch meanwhile leaves it to that model. */
	readonly modelKey: string | undefined;
	readonly built: SystemPromptBuild;
	readonly candidate: PromptSurface;
	readonly signature: string;
	readonly activeToolNames: string[];
}

/** A committed head as persisted on the branch, so a resumed transcript keeps sending its bytes. */
export interface PersistedHeadData {
	/** The omp version that rendered the head; a resume under another version folds it (absent in older entries). */
	readonly version?: string;
	readonly modelKey: string;
	readonly systemPrompt: string[];
	readonly wire: WireTools | undefined;
	/**
	 * {@link parameterHash} of each declared tool's schema when it was declared, so a restored head
	 * still tells the model about a schema that changed under the same name. Absent in older entries.
	 */
	readonly parameterHashes?: Readonly<Record<string, string>>;
	/** {@link CommittedHead.base}, where it is not `systemPrompt`. */
	readonly base?: string[];
	/** {@link CommittedHead.settingsRead}: a credential by its id alone. Absent in older entries. */
	readonly settings?: readonly HeldSettingRecord[];
	/** {@link CommittedHead.epoch}. */
	readonly epoch?: string;
	/** {@link CommittedHead.reasoningBoundary}. */
	readonly reasoningBoundary?: ReasoningBoundary;
}

/** A {@link PersistedHeadData} as read back, with its {@link headHashes} (computed on read, not stored). */
export interface PersistedHead extends PersistedHeadData {
	readonly promptHash: string;
	readonly toolsHash: string;
}

/** The fields of a persisted head this module added to upstream's, each left out when absent or malformed. */
function persistedHeadExtras(
	data: Record<string, unknown>,
): Pick<PersistedHeadData, "base" | "settings" | "epoch" | "reasoningBoundary"> {
	const { base, settings, epoch, reasoningBoundary: boundary } = data;
	return {
		...(isStringList(base) ? { base } : {}),
		...(isHeldSettingRecords(settings) ? { settings } : {}),
		...(typeof epoch === "string" ? { epoch } : {}),
		...(isRecord(boundary) &&
		typeof boundary.through === "number" &&
		Number.isFinite(boundary.through) &&
		typeof boundary.epoch === "string"
			? { reasoningBoundary: { through: boundary.through, epoch: boundary.epoch } }
			: {}),
	};
}

/** The head a `committed-head` session entry carries, or undefined when its data is malformed. */
export function persistedHeadOf(data: unknown): PersistedHead | undefined {
	if (!isRecord(data) || typeof data.modelKey !== "string" || !Array.isArray(data.systemPrompt)) return undefined;
	const systemPrompt = data.systemPrompt.filter((block): block is string => typeof block === "string");
	if (systemPrompt.length !== data.systemPrompt.length) return undefined;
	let parameterHashes: Record<string, string> | undefined;
	if (isRecord(data.parameterHashes)) {
		parameterHashes = {};
		for (const [name, hash] of Object.entries(data.parameterHashes)) {
			if (typeof hash !== "string") return undefined;
			parameterHashes[name] = hash;
		}
	}
	const version = typeof data.version === "string" ? data.version : undefined;
	const extras = persistedHeadExtras(data);
	const wire = data.wire;
	if (wire === undefined) {
		return {
			version,
			modelKey: data.modelKey,
			systemPrompt,
			wire: undefined,
			parameterHashes,
			...extras,
			...headHashes(systemPrompt, undefined),
		};
	}
	if (
		!isRecord(wire) ||
		typeof wire.modelKey !== "string" ||
		!Array.isArray(wire.tools) ||
		!Array.isArray(wire.standby) ||
		typeof wire.intentTracing !== "boolean" ||
		typeof wire.pruned !== "boolean"
	) {
		return undefined;
	}
	// Written by this module from `Agent.commitWireTools()`; the specs are replayed verbatim, not interpreted.
	const restored = wire as unknown as WireTools;
	return {
		version,
		modelKey: data.modelKey,
		systemPrompt,
		wire: restored,
		parameterHashes,
		...extras,
		...headHashes(systemPrompt, restored),
	};
}

/** Opaque head state from {@link SessionTools.captureHeads}. */
export interface HeadsSnapshot {
	readonly heads: ReadonlyMap<string, CommittedHead>;
	readonly headModelKey: string | undefined;
	readonly drift: boolean;
}

/** What a fold reports to the host. */
export interface HeadFold {
	readonly modelKey: string;
	readonly systemPrompt: readonly string[];
	readonly wire: WireTools | undefined;
	readonly promptHash: string;
	readonly toolsHash: string;
	/** See {@link PersistedHeadData.parameterHashes}. */
	readonly parameterHashes?: Readonly<Record<string, string>>;
	/** See {@link PersistedHeadData.base}. */
	readonly base?: string[];
	/** See {@link PersistedHeadData.settings}. */
	readonly settings?: readonly HeldSettingRecord[];
	/** See {@link PersistedHeadData.epoch}. */
	readonly epoch?: string;
	/** See {@link PersistedHeadData.reasoningBoundary}. */
	readonly reasoningBoundary?: ReasoningBoundary;
	/** Whether the head's bytes differ from the head it replaced for the same model. */
	readonly changed: boolean;
	readonly cause: string;
}

interface PendingNoticePreview<T> {
	notice: CustomMessage<T> | undefined;
	/**
	 * Exact rendered content included in the context estimate. Re-projecting and
	 * comparing this key after maintenance catches every semantically relevant
	 * change — mount membership, base-catalog suppression, summaries, and schemas
	 * — without false-invalidating a byte-identical notice after a hidden rebuild.
	 */
	contentKey: string;
}

interface ToolCommandMountNoticeProjection {
	notice: CustomMessage<ToolCommandMountNoticeDetails> | undefined;
	announcedMounts: Set<string>;
}

/**
 * Owns tool registration, presentation, prompt rendering, skills, and permissions.
 *
 * The request head (base system prompt + pinned tool specs) only changes at a **fold**. Any live
 * change (settings, roster, MCP, skills, memory, workspace roots) proposes one: it folds when the
 * host allows (`headFoldAllowed`: empty transcript, cold cache, or a forced event since this head
 * was folded) and is otherwise held, riding hidden notices until the next allowed fold, at the latest
 * {@link WITHHELD_CHANGE_MAX_AGE_MS} after a change the notices do not tell in full. Each model
 * keeps its own head, so switching back to a model whose cache is still warm reuses it unchanged.
 *
 * A prefix-bound model ({@link isAppendOnlyModel}) loses its reasoning when an earlier input item changes, so its sent
 * head folds only in a new context epoch (a compaction or a reset), whatever the cache does. A change reaches it as
 * one message at the tail with the whole current prompt ({@link SessionTools.missingContextNotices}). The one
 * exception is a `before_agent_start` result that asks to replace the prefix
 * ({@link SessionTools.setTurnSystemPromptOverride}).
 */
export class SessionTools {
	readonly #host: SessionToolsHost;
	#autoApprove: boolean;
	#toolRegistry: Map<string, AgentTool>;
	#createVibeTools: (() => AgentTool[]) | undefined;
	#createThinkTool: SessionToolsOptions["createThinkTool"];
	#createVideoReadTool: SessionToolsOptions["createVideoReadTool"];
	#installedVibeToolNames = new Set<string>();
	/** An MCP refresh landed while vibe narrowed the active set; vibe exit activates its manager tools. */
	#vibeDeferredMcpRefresh = false;
	#builtInToolNames: Set<string>;
	#hasNativeTool: SessionToolsOptions["hasNativeTool"];
	#rpcHostToolNames = new Set<string>();
	#mcpManagerToolNames = new Set<string>();
	#extensionMcpTools = new Map<string, AgentTool>();
	#toolCommands: ToolCommandState | undefined;
	#pendingToolCommandMountDelta: { added: Set<string>; removed: Set<string> } | undefined;
	/** Committed head per model (see {@link CommittedHead}); the current model's mirrors the fields below. */
	readonly #heads = new Map<string, CommittedHead>();
	/** Model the current committed head was folded for; undefined before the first fold. */
	#headModelKey: string | undefined;
	/** Live state changed since the current head was folded, and the change is held. */
	#headDrift = false;
	/**
	 * The latest render of the live state, while its prompt differs from the held head's {@link CommittedHead.base}: what
	 * the section notices and the prompt-change notice tell.
	 */
	#heldRender: RenderedHead | undefined;
	/** The held change also moves tool specs. */
	#heldWireMoved = false;
	/** The held change was not rendered since it last moved: the next request does so before its notices. */
	#heldUnmeasured = false;
	/**
	 * When each head's held change was first found to hold something its notices do not tell in full, by model key
	 * ({@link WITHHELD_CHANGE_MAX_AGE_MS}).
	 */
	readonly #heldSince = new Map<string, number>();
	/** Tools a settings change took away, each with the earlier value of every setting its gate read and it moved. */
	readonly #gatedOff = new Map<string, ReadonlyMap<AnySetting, unknown>>();
	/** Every tool a settings gate enabled or disabled in this process. */
	readonly #movedGates = new Set<string>();
	/** `provider\0modelId` of models whose provider refused to carry tool changes ({@link noteToolCarryRefused}). */
	readonly #carryRefused = new Set<string>();
	/** Models whose provider refused to redefine a declared tool, as `provider\0id`. */
	readonly #redefinitionRefused = new Set<string>();
	/**
	 * {@link SessionToolsHost.forcedSeq} when the heads were last started over (construction or
	 * {@link restartHeads}): the fold sequence of a head the branch persisted before then.
	 */
	#restartSeq: number;
	/**
	 * Roster difference the last roster notice told the model, so each is told once and a reversal
	 * (a removed tool enabled again before a fold) is told too. Empty once a fold declares the roster.
	 */
	#rosterAdvertised: ToolRosterNoticeDetails = NO_ROSTER_DIFFERENCE;
	/**
	 * The unsent head a request captured ({@link noteHeadInFlight}) and has not sent yet: replacing it
	 * would change bytes that request is about to send, so it counts as sent until the request goes
	 * out ({@link markHeadSent}) or its run ends without sending it ({@link clearHeadInFlight}).
	 */
	#inFlightHead: { modelKey: string; promptHash: string; foldedAtSeq: number } | undefined;
	/**
	 * Tool commands the model has already been told are mounted.
	 * Seeded lazily from persisted history on resume (see
	 * {@link #ensureAnnouncedMountsSeeded}) and updated as notices are emitted, so
	 * a host reconnect that re-mounts the same command does not re-announce it.
	 */
	#announcedMounts = new Set<string>();
	#announcedMountsSeeded = false;
	/** Presented mounted command names → member tool names of the last applied slate; resolves presented names of tools the registry already dropped. */
	#presentedMounts: ReadonlyMap<string, readonly string[]> = new Map();
	#mcpNamespaceThreshold: SessionToolsOptions["mcpNamespaceThreshold"];
	#presentationPinnedToolNames: ReadonlySet<string> | undefined;
	#runtimeSelectedToolNames: ReadonlySet<string> | undefined;
	#baseSystemPrompt: string[];
	#systemPromptSources: SystemPromptSources | undefined;
	/** Each setting the render of {@link #baseSystemPrompt} read, with the value it read. */
	#promptSettingsRead: ReadonlyMap<AnySetting, unknown>;
	/**
	 * Per-turn system prompt returned by a `before_agent_start` extension hook
	 * ("replace the system prompt for this turn"). While set, base-prompt
	 * rebuilds keep this override on the agent instead of the rebuilt base, so a
	 * rebuild landing in the prompt window (compaction/promotion, memory
	 * promotion, MCP/RPC tool refresh, hindsight MM-TTL refresh) cannot silently
	 * drop it before the request. Cleared when the turn ends.
	 */
	#turnSystemPromptOverride: string[] | undefined;
	/** The latest per-turn override and the base its hook was given; kept after the turn ends. */
	#lastTurnSystemPromptOverride: { prompt: string[]; base: string[] } | undefined;
	/**
	 * The prompt the turn asks for: the override or the base. The agent's own is another one while a prefix-bound
	 * model's sent head stands in for it ({@link #applyTurnPrompt}).
	 */
	#turnPrompt: string[];
	/** A run preparation committed the system prompt of the turn in progress ({@link turnPromptPrepared}). */
	#turnPromptPrepared = false;
	/** The boundary {@link prefixReplacement} gave last, so a preview and its commit get the same one. */
	#pendingBoundary: { prompt: string[]; promptHash: string; boundary: ReasoningBoundary } | undefined;
	/** {@link #headId} of each head it was asked for. */
	readonly #headIds = new WeakMap<CommittedHead, string>();
	/** The section changes last read ({@link #heldSectionChanges}) and what they were read from. */
	#heldSections:
		| { base: string[]; render: RenderedHead; changes: ReadonlyMap<string, PromptSectionChange> }
		| undefined;
	#headSignature: string | undefined;
	/** A tool-surface apply committed since {@link takeStepNotices} last looked. */
	#stepNoticesDue = false;
	/** Full enabled set, including tools demoted from the model-visible surface. */
	#enabledToolNames = new Set<string>();
	/** Enabled MCP tools presented only as eval namespace methods: neither top-level nor a tool command. */
	#evalBoundNames = new Set<string>();
	/** Enabled mountable tools presented top-level only because `bash`, the command transport, is not enabled. */
	#transportDemotedNames = new Set<string>();
	#bindsMcpToEval: SessionToolsOptions["bindsMcpToEval"];
	/**
	 * Tool command names the current base system prompt renders in its catalog
	 * (the last rebuild's {@link BuildSystemPromptResult.toolCommandCatalogNames}). Consulted
	 * when a pending mount notice is delivered: a command the outgoing prompt already
	 * lists is recorded as announced without a redundant notice line. Empty when the
	 * prompt carries no catalog (no mounts, or a custom prompt that omits the section).
	 */
	#basePromptToolCommandNames: ReadonlySet<string> = new Set();
	/**
	 * Mounted MCP commands whose route line, with its catalog summary, the
	 * committed base prompt renders. A command mounted since needs a notice even
	 * when the live route projection lists it: the committed head never declared it.
	 */
	#basePromptRoutedToolCommandNames: ReadonlySet<string> = new Set();
	#toolRegistryMutationScope = new AsyncLocalStorage<boolean>();
	/**
	 * Render-scoped candidate prompt surface. Rebuild frames run inside
	 * `.run(candidate, …)` so tool getters read the candidate during render and
	 * signature computation; everything outside the frame reads the committed
	 * {@link #promptSurface}. Abandoned frames simply exit their scope — no
	 * rollback write that could clobber a newer commit.
	 */
	#promptSurfaceScope = new AsyncLocalStorage<PromptSurface>();
	#toolRegistryMutationTail: Promise<void> = Promise.resolve();
	#rebuildSystemPrompt: SessionToolsOptions["rebuildSystemPrompt"];
	readonly #modelInstructions: SessionToolsOptions["modelInstructions"];
	#getMcpServerInstructions: SessionToolsOptions["getMcpServerInstructions"];
	/**
	 * Session-lifetime factory shared by every custom-tool wrapper. Defining it
	 * outside the refresh frame prevents wrappers from retaining rollback maps
	 * from earlier MCP generations through a shared lexical environment.
	 */
	readonly #getCustomToolContext = (): CustomToolContext => ({
		sessionManager: this.#host.sessionManager,
		modelRegistry: this.#host.modelRegistry,
		model: this.#host.model(),
		isIdle: () => !this.#host.isStreaming(),
		hasQueuedMessages: () => this.#host.queuedMessageCount() > 0,
		abort: () => {
			this.#host.agent.abort();
		},
		settings: this.#host.settings,
		localProtocolOptions: this.#host.localProtocolOptions(),
	});
	#setActiveToolNames: SessionToolsOptions["setActiveToolNames"];
	#ensureGoalRegistered: SessionToolsOptions["ensureGoalRegistered"];
	#reconcileSettingsGatedTools: SessionToolsOptions["reconcileSettingsGatedTools"];
	#skills: readonly Skill[];
	#promptSkills: readonly Skill[];
	#skillWarnings: SkillWarning[];
	#skillsSettings: SkillsSettings | undefined;
	#skillsReloadable: boolean;
	/** Explicit `skillPaths` skills, re-added to every discovery so a reload keeps them. */
	#explicitSkills: Skill[];
	/** Skill names extensions hid from the listing (`ctx.hideSkill`); replaced, never mutated, on change. */
	#hiddenSkillNames: ReadonlySet<string>;
	/** On warm revival, the parked prompt's hides until the first primary call captures the prompt. */
	#restoredPromptHiddenSkillNames: ReadonlySet<string> | undefined;
	/** The skill rediscovery in flight, shared by concurrent misses (see {@link shareSkillRediscovery}). */
	#skillsRediscovery: Promise<readonly Skill[]> | undefined;
	/** Earliest time (ms since epoch) a name no loaded skill owns may start another rediscovery. */
	#nextUnknownSkillRediscovery = 0;
	/**
	 * Prompt surface committed by the last system-prompt rebuild. The
	 * provider-visible system prompt is deliberately byte-stable across
	 * mid-session `/skillful` and eval-prelude toggles (a notice rides the next
	 * turn instead), so the provider-side text in `BashTool.description`,
	 * `ReadTool.parameters`, and `EvalTool.description` must render from the same
	 * committed state — reading live settings per request would move the provider
	 * tool prefix without a fold. Only a fold updates it.
	 */
	#promptSurface: PromptSurface;
	#mergeDiscoveredSkillPaths: boolean;
	/**
	 * Pristine inherited skill snapshot for merge-marked subagent sessions,
	 * captured on the first discovery merge. Every merge rebuilds from this
	 * base so contributions that disappear (deleted file, handler no longer
	 * returning the directory) drop back out on reload.
	 */
	#inheritedSkillsBase: Skill[] | undefined;
	/** Skill directories the last `resources_discover` round returned; reused by ordinary rescans. */
	#extensionSkillDirectories: string[] | undefined;
	#acpPermissionDecisions = new Map<string, "allow_always" | "reject_always">();

	constructor(host: SessionToolsHost, options: SessionToolsOptions) {
		this.#host = host;
		this.#autoApprove = options.autoApprove === true;
		this.#toolRegistry = options.toolRegistry ?? new Map();
		this.#createVibeTools = options.createVibeTools;
		this.#createThinkTool = options.createThinkTool;
		this.#createVideoReadTool = options.createVideoReadTool;
		this.#builtInToolNames = new Set(options.builtInToolNames ?? []);
		this.#hasNativeTool = options.hasNativeTool;
		this.#mcpManagerToolNames = new Set(options.mcpManagerToolNames ?? []);
		if (options.mcpManagerToolNames === undefined) {
			for (const name of this.#toolRegistry.keys()) {
				if (isMCPToolName(name)) this.#mcpManagerToolNames.add(name);
			}
		}
		for (const [name, tool] of this.#toolRegistry) {
			if (isMCPToolName(name) && !this.#mcpManagerToolNames.has(name)) {
				this.#extensionMcpTools.set(name, tool);
			}
		}
		this.#presentationPinnedToolNames = options.presentationPinnedToolNames;
		this.#ensureGoalRegistered = options.ensureGoalRegistered;
		this.#reconcileSettingsGatedTools = options.reconcileSettingsGatedTools;
		this.#rebuildSystemPrompt = options.rebuildSystemPrompt;
		this.#modelInstructions = options.modelInstructions;
		this.#getMcpServerInstructions = options.getMcpServerInstructions;
		this.#bindsMcpToEval = options.bindsMcpToEval;
		this.#mcpNamespaceThreshold = options.mcpNamespaceThreshold;
		this.#toolCommands = options.toolCommands;
		if (this.#toolCommands && this.#toolCommands.tools !== this.#toolRegistry) {
			throw new Error("tool command state must reference the canonical session tool map");
		}
		if (this.#toolCommands) this.#toolCommands.decorateExecution = tool => this.#wrapToolForAcpPermission(tool);
		this.#setActiveToolNames = options.setActiveToolNames;
		this.#baseSystemPrompt = options.baseSystemPrompt;
		this.#turnPrompt = options.baseSystemPrompt;
		this.#systemPromptSources = options.systemPromptSources;
		this.#promptSettingsRead = options.baseSettingsRead ?? NO_SETTINGS;
		this.#skills = options.skills ?? [];
		this.#promptSkills = this.#skills;
		this.#hiddenSkillNames =
			options.initialSkillVisibility?.hiddenNames ?? new Set(options.inheritedHiddenSkillNames);
		this.#restoredPromptHiddenSkillNames = options.initialSkillVisibility?.promptHiddenNames;
		this.#skillWarnings = options.skillWarnings ?? [];
		this.#skillsSettings = options.skillsSettings;
		this.#skillsReloadable = options.skillsReloadable ?? true;
		this.#explicitSkills = options.explicitSkills ?? [];
		this.#mergeDiscoveredSkillPaths = options.mergeDiscoveredSkillPaths === true;
		// Seed from the construction slate (top-level tools plus tool command mounts).
		// Left empty, getEnabledToolNames() falls back to live agent.state.tools,
		// so an early reconcile (think after the startup model resolution)
		// landing while the live set is transiently narrow
		// commits that narrow set as the sticky slate — the session keeps almost
		// no tools and the prompt rebuild without `read` empties the skill list.
		for (const tool of host.agent.state.tools) this.#enabledToolNames.add(tool.name);
		for (const name of this.#toolCommands?.mountedNames ?? []) this.#enabledToolNames.add(name);
		for (const name of options.evalBoundToolNames ?? []) {
			this.#evalBoundNames.add(name);
			this.#enabledToolNames.add(name);
		}
		this.#presentedMounts = this.#collectPresentedMounts();
		this.#promptSurface = this.#derivePromptSurface();
		this.#basePromptRoutedToolCommandNames = this.#routedSummaryToolCommandNames();
		this.#restartSeq = host.forcedSeq();
		const restored = options.restoredHead;
		const model = host.model();
		if (restored && model && restored.modelKey === wireModelKey(model)) {
			// A resumed transcript was sent with this head: keep its bytes, and let the first
			// allowed fold absorb whatever the fresh startup render changed.
			this.#adoptPersistedHead(restored);
		} else {
			// Tool specs pinned before session wiring finished (e.g. eval's session tool list): the
			// head is unsent, so the first reconcile pins them again for free.
			const head = this.#recordCommittedHead(
				host.agent.commitWireTools(),
				host.agent.state.tools.map(tool => tool.name),
				false,
			);
			// Nothing was sent from this process yet: an inherited key still matches.
			if (head) host.onHeadFolded({ ...this.#foldOf(head), changed: false, cause: "start" });
		}
	}

	/**
	 * Seeds the head signature of the startup head once host closures referencing the session
	 * have bound (no-op afterwards), so a no-op reconcile before the first fold does not
	 * re-render it.
	 */
	seedHeadSignature(): void {
		if (this.#headSignature !== undefined) return;
		const initialMountedTools = [...(this.#toolCommands?.mountedNames ?? [])].flatMap(name => {
			const tool = this.#toolRegistry.get(name);
			return tool ? [tool] : [];
		});
		this.#headSignature = this.#computeAppliedToolSignature(
			this.#host.agent.state.tools.map(tool => tool.name),
			this.#host.agent.state.tools,
			initialMountedTools,
		);
		const head = this.#headModelKey && this.#heads.get(this.#headModelKey);
		if (head) this.#heads.set(head.modelKey, { ...head, signature: this.#headSignature });
	}

	/** Mutable registry shared with controller hosts that inspect available tools. */
	get registry(): Map<string, AgentTool> {
		return this.#toolRegistry;
	}

	/** Current stable base system prompt. */
	get baseSystemPrompt(): string[] {
		return this.#baseSystemPrompt;
	}

	/**
	 * Replaces the controller-owned base prompt and its sources without applying them to the agent.
	 * Pass the sources built with `prompt`; a prompt built before an appended memory promotion keeps
	 * the current sources, since promotion only appends a block.
	 */
	restoreBaseSystemPrompt(
		prompt: string[],
		sources: SystemPromptSources | undefined,
		options?: { apply?: boolean },
	): void {
		this.#baseSystemPrompt = prompt;
		this.#systemPromptSources = sources;
		if (options?.apply) this.#applyAgentSystemPrompt(prompt);
	}

	/** The base prompt with what its commit recorded, and the tool set, for a session switch that may roll back. */
	get basePromptState(): SessionToolsSnapshot {
		const delta = this.#pendingToolCommandMountDelta;
		return {
			systemPrompt: this.#baseSystemPrompt,
			sources: this.#systemPromptSources,
			turnPrompt: this.#turnPrompt,
			settingsRead: this.#promptSettingsRead,
			surface: this.#promptSurface,
			signature: this.#headSignature,
			toolCommandNames: this.#basePromptToolCommandNames,
			routedToolCommandNames: this.#basePromptRoutedToolCommandNames,
			promptSkills: this.#promptSkills,
			hiddenSkillNames: this.#hiddenSkillNames,
			restoredPromptHiddenSkillNames: this.#restoredPromptHiddenSkillNames,
			evalBoundNames: this.#evalBoundNames,
			transportDemotedNames: this.#transportDemotedNames,
			runtimeSelectedToolNames: this.#runtimeSelectedToolNames,
			rosterAdvertised: this.#rosterAdvertised,
			mountDelta: delta && { added: new Set(delta.added), removed: new Set(delta.removed) },
			stepNoticesDue: this.#stepNoticesDue,
			toolSet: {
				toolCommands: this.#toolCommands,
				enabled: new Set(this.#enabledToolNames),
				mounted: this.#toolCommands ? [...this.#toolCommands.mountedNames] : undefined,
				registry: new Map(this.#toolRegistry),
				builtIn: new Set(this.#builtInToolNames),
			},
		};
	}

	/**
	 * Puts back {@link basePromptState} without applying the prompt to the agent. Call after {@link restoreHeads}: the
	 * roster and mount notices then compare with what the outgoing transcript was told and with the tools it had, not
	 * with what the abandoned switch rendered.
	 */
	restoreBasePromptState(state: SessionToolsSnapshot): void {
		this.#baseSystemPrompt = state.systemPrompt;
		this.#systemPromptSources = state.sources;
		this.#turnPrompt = state.turnPrompt;
		this.#promptSettingsRead = state.settingsRead;
		this.#promptSurface = state.surface;
		this.#headSignature = state.signature;
		this.#basePromptToolCommandNames = state.toolCommandNames;
		this.#basePromptRoutedToolCommandNames = state.routedToolCommandNames;
		this.#promptSkills = state.promptSkills;
		this.#hiddenSkillNames = state.hiddenSkillNames;
		this.#restoredPromptHiddenSkillNames = state.restoredPromptHiddenSkillNames;
		this.#evalBoundNames = new Set(state.evalBoundNames);
		this.#transportDemotedNames = new Set(state.transportDemotedNames);
		this.#runtimeSelectedToolNames = state.runtimeSelectedToolNames;
		this.#rosterAdvertised = state.rosterAdvertised;
		this.#pendingToolCommandMountDelta = state.mountDelta && {
			added: new Set(state.mountDelta.added),
			removed: new Set(state.mountDelta.removed),
		};
		this.#stepNoticesDue = state.stepNoticesDue;
		const { toolSet } = state;
		this.#toolCommands = toolSet.toolCommands;
		this.#enabledToolNames = new Set(toolSet.enabled);
		if (toolSet.mounted) this.#setMountedNames(toolSet.mounted);
		// The command state shares the canonical registry, which is refilled in place.
		this.#toolRegistry.clear();
		for (const [name, tool] of toolSet.registry) this.#toolRegistry.set(name, tool);
		this.#builtInToolNames = new Set(toolSet.builtIn);
		this.#presentedMounts = this.#collectPresentedMounts();
		// The caller gave the agent its previous tools back.
		this.#setActiveToolNames?.(this.getActiveToolNames());
	}

	/** Sources committed with the base prompt; appended blocks (memory promotion) keep them valid. */
	get systemPromptSources(): SystemPromptSources | undefined {
		return this.#systemPromptSources;
	}

	/**
	 * Pushes `base` to the agent as the effective system prompt, unless an active
	 * per-turn {@link #turnSystemPromptOverride} takes precedence. Every base
	 * rebuild applies its result through here so a mid-turn rebuild preserves the
	 * override.
	 */
	#applyAgentSystemPrompt(base: string[]): void {
		this.#applyTurnPrompt(this.#turnSystemPromptOverride ?? base);
	}

	/**
	 * Makes `prompt` the turn's system prompt. A prefix-bound model's requests keep the bytes of its sent head, and
	 * {@link missingContextNotices} tells it `prompt`; a head no request has sent takes `prompt` as its own bytes.
	 */
	#applyTurnPrompt(prompt: string[]): void {
		this.#turnPrompt = prompt;
		const model = this.#host.model();
		const head = this.#currentHead();
		if (!model || !isAppendOnlyModel(model) || head?.modelKey !== wireModelKey(model)) {
			this.#host.agent.setSystemPrompt(prompt);
			return;
		}
		if (this.#headSent(head)) {
			this.#host.agent.setSystemPrompt(head.systemPrompt);
			return;
		}
		if (!samePromptBlocks(head.systemPrompt, prompt)) {
			const next: CommittedHead = { ...head, systemPrompt: prompt, ...headHashes(prompt, head.wire) };
			this.#heads.set(next.modelKey, next);
			this.#host.onHeadFolded({ ...this.#foldOf(next), changed: false, cause: "turn" });
		}
		this.#host.agent.setSystemPrompt(prompt);
	}

	/** The prompt the turn asks for: its override or the base, also while a prefix-bound model keeps other bytes. */
	get turnSystemPrompt(): string[] {
		return this.#turnPrompt;
	}

	/**
	 * Registers the per-turn `before_agent_start` system-prompt override and
	 * applies it to the agent. Base rebuilds during the turn preserve it until
	 * {@link clearTurnSystemPromptOverride}.
	 *
	 * `replacePrefix` is the hook's `replaceSystemPromptPrefix`: on a prefix-bound model whose sent head has other
	 * bytes, the override replaces them once, at the price of the reasoning produced so far
	 * ({@link prefixReplacement}). Every other model folds the override in anyway.
	 */
	setTurnSystemPromptOverride(prompt: string[], base: string[], options?: { replacePrefix?: boolean }): void {
		const boundary = options?.replacePrefix ? this.prefixReplacement(prompt) : undefined;
		this.#turnSystemPromptOverride = prompt;
		this.#lastTurnSystemPromptOverride = { prompt, base };
		this.#turnPromptPrepared = true;
		if (boundary) this.#replaceHeadPrefix(boundary);
		this.#applyTurnPrompt(prompt);
	}

	/**
	 * Where the reasoning of the current prefix-bound model ends when `systemPrompt` replaces its sent head
	 * ({@link setTurnSystemPromptOverride}); undefined where nothing would be replaced. Commits nothing.
	 */
	prefixReplacement(systemPrompt: string[]): ReasoningBoundary | undefined {
		const model = this.#host.model();
		const head = this.#currentHead();
		if (!model || !isAppendOnlyModel(model) || head?.modelKey !== wireModelKey(model)) return undefined;
		if (!this.#headSent(head) || this.#samePrompt(systemPrompt, head.systemPrompt)) return undefined;
		const pending = this.#pendingBoundary;
		if (pending?.prompt === systemPrompt && pending.promptHash === head.promptHash) return pending.boundary;
		let through = head.reasoningBoundary?.through ?? 0;
		for (const message of this.#host.agent.state.messages) through = Math.max(through, message.timestamp);
		const boundary: ReasoningBoundary = { through, epoch: crypto.randomUUID() };
		this.#pendingBoundary = { prompt: systemPrompt, promptHash: head.promptHash, boundary };
		return boundary;
	}

	/** Folds the current model's head for the override just set; what was held stays held against the same base. */
	#replaceHeadPrefix(boundary: ReasoningBoundary): void {
		const drift = this.#headDrift;
		const heldRender = this.#heldRender;
		const heldWireMoved = this.#heldWireMoved;
		const heldUnmeasured = this.#heldUnmeasured;
		const wire = this.#host.agent.commitWireTools();
		invalidateToolSchemaMetadata(this.#host.agent.state.tools);
		const head = this.#recordCommittedHead(wire, this.getActiveToolNames(), false, { reasoningBoundary: boundary });
		this.#headDrift = drift;
		this.#heldRender = heldRender;
		this.#heldWireMoved = heldWireMoved;
		this.#heldUnmeasured = heldUnmeasured;
		if (head) this.#host.onHeadFolded({ ...this.#foldOf(head), changed: true, cause: "extension" });
	}

	/**
	 * Where the newest prompt replacement ended the reasoning a request to the prefix-bound `model` may replay
	 * ({@link CommittedHead.reasoningBoundary}); undefined on every other model.
	 */
	reasoningBoundary(model: Model): ReasoningBoundary | undefined {
		if (!isAppendOnlyModel(model)) return undefined;
		const head = this.#heads.get(wireModelKey(model));
		return head ? head.reasoningBoundary : this.#host.persistedHead(model)?.reasoningBoundary;
	}

	/** The system prompt a request that asks for `prompt` sends: a prefix-bound model's sent head, else `prompt`. */
	requestSystemPrompt(prompt: string[]): string[] {
		const model = this.#host.model();
		const head = model && isAppendOnlyModel(model) ? this.#heads.get(wireModelKey(model)) : undefined;
		return head && this.#headSent(head) ? head.systemPrompt : prompt;
	}

	/**
	 * Commits the base prompt as the turn's system prompt, for a preparation whose hooks returned none: base rebuilds
	 * during the turn apply theirs.
	 */
	setTurnBasePrompt(): void {
		this.#turnSystemPromptOverride = undefined;
		this.#turnPromptPrepared = true;
		this.#applyAgentSystemPrompt(this.#baseSystemPrompt);
	}

	/** Whether a run preparation committed the system prompt of the turn in progress ({@link #turnPromptPrepared}). */
	get turnPromptPrepared(): boolean {
		return this.#turnPromptPrepared;
	}

	/**
	 * Rebases the active per-turn override onto the base a fold just rendered: the fold lands after the run's
	 * preparation built the override, and the request must carry the new base. Where the override holds the base its
	 * hook was given as exactly one contiguous run of blocks (a hook that adds blocks before or after the base), that
	 * run gives way to the new base's blocks. An override that rewrote, dropped, or duplicated the base goes out as the
	 * extension returned it until the next run's preparation: the handlers are not run again here, which would
	 * change their contract.
	 */
	#rebaseTurnOverride(): void {
		const override = this.#turnSystemPromptOverride;
		const last = this.#lastTurnSystemPromptOverride;
		const base = this.#baseSystemPrompt;
		if (!override || last?.prompt !== override || samePromptBlocks(last.base, base)) return;
		const rebased = replaceBlockRun(override, last.base, base);
		if (!rebased) return;
		this.#turnSystemPromptOverride = rebased;
		this.#lastTurnSystemPromptOverride = { prompt: rebased, base };
	}

	/**
	 * The base prompt a system prompt the agent sent was built from: the hook's input when it is a
	 * per-turn override, what the committed head was built from when it is that head's, else the prompt
	 * itself, since every other prompt applied to the agent is a base.
	 */
	baseOfSystemPrompt(prompt: string[]): string[] {
		if (prompt === this.#lastTurnSystemPromptOverride?.prompt) return this.#lastTurnSystemPromptOverride.base;
		const head = this.#currentHead();
		return prompt === head?.systemPrompt ? head.base : prompt;
	}

	/**
	 * Drops the active per-turn override. Turn-end `finally` leaves the override on the
	 * agent so idle-time `/compact`, handoff, and `/btw` share that turn's cached prefix;
	 * pass `{ applyBase: true }` on the next turn's commit when no override is returned.
	 */
	clearTurnSystemPromptOverride(options?: { applyBase?: boolean }): void {
		this.#turnSystemPromptOverride = undefined;
		this.#turnPromptPrepared = false;
		if (options?.applyBase) this.#applyAgentSystemPrompt(this.#baseSystemPrompt);
	}

	/** Captures the active turn-prompt state so a withdrawn queued-batch commit can roll it back cleanly. */
	snapshotTurnSystemPrompt(): TurnSystemPromptSnapshot {
		return {
			override: this.#turnSystemPromptOverride,
			lastOverride: this.#lastTurnSystemPromptOverride,
			prepared: this.#turnPromptPrepared,
			turnPrompt: this.#turnPrompt,
			head: this.#currentHead(),
		};
	}

	/** Restores turn-prompt state captured by {@link snapshotTurnSystemPrompt}. */
	restoreTurnSystemPrompt(snapshot: TurnSystemPromptSnapshot): void {
		this.#turnSystemPromptOverride = snapshot.override;
		this.#lastTurnSystemPromptOverride = snapshot.lastOverride;
		this.#turnPromptPrepared = snapshot.prepared;
		const { head } = snapshot;
		const current = this.#currentHead();
		// The withdrawn commit folded the base (a memory promotion): the earlier base is no head's any more.
		const baseMoved = head !== undefined && current !== undefined && current.base !== head.base;
		const model = this.#host.model();
		if (
			model &&
			isAppendOnlyModel(model) &&
			head &&
			current &&
			!baseMoved &&
			current !== head &&
			current.modelKey === head.modelKey &&
			!this.#headSent(current)
		) {
			// No request sent the bytes the withdrawn override gave the head.
			this.#heads.set(head.modelKey, head);
			this.#host.agent.setWireTools(head.wire);
			this.#host.onHeadFolded({ ...this.#foldOf(head), changed: false, cause: "turn" });
		}
		this.#applyTurnPrompt(snapshot.override ?? (baseMoved ? this.#baseSystemPrompt : snapshot.turnPrompt));
	}

	/** The live skill registry: what `skill://` and `/skill:` resolve. */
	get skills(): readonly Skill[] {
		return this.#skills;
	}

	/** Skill names extensions hid from the `<skills>` listing and skill notices; still loadable. */
	get hiddenSkillNames(): ReadonlySet<string> {
		return this.#hiddenSkillNames;
	}

	/** Captures the live hides and the hides rendered by the committed base; undefined means both are empty. */
	snapshotSkillVisibility(): SkillVisibilitySnapshot | undefined {
		const promptHiddenNames = this.#promptSurface.hiddenSkillNames;
		if (this.#hiddenSkillNames.size === 0 && promptHiddenNames.size === 0) return undefined;
		return { hiddenNames: this.#hiddenSkillNames, promptHiddenNames };
	}

	/**
	 * Hides (or shows again) skill `name` in the `<skills>` listing and skill notices, for this session
	 * only. The listing follows at the next allowed fold; a skill shown again meanwhile is announced by
	 * the skill notice.
	 */
	setSkillHidden(name: string, hidden: boolean): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			if (this.#hiddenSkillNames.has(name) === hidden) return;
			const next = new Set(this.#hiddenSkillNames);
			if (hidden) next.add(name);
			else next.delete(name);
			this.#hiddenSkillNames = next;
			await this.proposeHeadRefresh();
		});
	}

	/**
	 * Forgets every skill hidden in the previous logical session (`/new`, session switch, tree navigation).
	 * The prompt's snapshot is left alone: a path that rebuilds the prompt syncs it, and one that does not
	 * (a branch) announces the re-shown skills through the skill notice.
	 */
	clearHiddenSkills(): void {
		this.#restoredPromptHiddenSkillNames = undefined;
		this.#hiddenSkillNames = NO_HIDDEN_SKILLS;
	}

	/** Whether {@link refreshSkills} rediscovers the list; false when it was fixed at creation (a subagent's). */
	get skillsReloadable(): boolean {
		return this.#skillsReloadable;
	}

	/**
	 * Stores a re-pointed fixed skill list (see `rediscoverSkills`): lookups follow at once, the
	 * prompt's skill list at the next allowed fold. Runs in the registry-mutation queue, so it cannot
	 * land between a reload merge's read of the inherited base and its write of the list.
	 */
	replaceSkills(skills: readonly Skill[]): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			this.adoptSkills(skills);
			await this.proposeHeadRefresh();
			this.#host.notifyCommandMetadataChanged();
		});
	}

	/**
	 * Stores a fixed skill list for a caller that refreshes the head and notifies itself. The inherited
	 * base a discovery merge rebuilds from follows the same re-pointing, so a later `/reload-plugins`
	 * does not bring back an entry whose file is gone.
	 */
	adoptSkills(skills: readonly Skill[]): void {
		const base = this.#inheritedSkillsBase;
		if (base) {
			const previousByName = new Map(this.#skills.map(skill => [skill.name, skill]));
			const nextByName = new Map(skills.map(skill => [skill.name, skill]));
			this.#inheritedSkillsBase = base.flatMap(skill => {
				// An inherited entry an extension's skill replaced was not in the list: keep it as inherited.
				if (previousByName.get(skill.name)?.filePath !== skill.filePath) return [skill];
				const next = nextByName.get(skill.name);
				return next ? [next] : [];
			});
		}
		this.#skills = [...skills];
		this.#host.processSnapshots?.setSkills(this.#skills);
	}

	/** Runs `rediscover`, or joins the rediscovery already in flight, so concurrent misses share one pass. */
	shareSkillRediscovery(rediscover: () => Promise<readonly Skill[]>): Promise<readonly Skill[]> {
		this.#skillsRediscovery ??= rediscover().finally(() => {
			this.#skillsRediscovery = undefined;
		});
		return this.#skillsRediscovery;
	}

	/**
	 * Skills rediscovered for a `skill://` name the list lacks (one created or installed since the
	 * list was taken, or a typo): joins a pass in flight, else starts one unless another such miss
	 * started one within {@link UNKNOWN_SKILL_REDISCOVERY_INTERVAL_MS}. Undefined when skipped.
	 */
	rediscoverSkillsForUnknownName(): Promise<readonly Skill[]> | undefined {
		if (!this.#skillsRediscovery) {
			const now = Date.now();
			if (now < this.#nextUnknownSkillRediscovery) return undefined;
			this.#nextUnknownSkillRediscovery = now + UNKNOWN_SKILL_REDISCOVERY_INTERVAL_MS;
		}
		return this.shareSkillRediscovery(() => this.#adoptNewSkills());
	}

	/**
	 * Discovers this session's skills again and adopts them when they differ from the list (a skill
	 * added, or one removed, which a stale-skill miss joining this pass must see gone); otherwise the
	 * list and the process snapshot stay as they were. The base prompt is not rebuilt here: a rebuild
	 * re-reads rules and context files, and a read-only miss must not invalidate the prompt cache.
	 * The new list goes to the session's process-snapshot hold, published only while that hold is the
	 * newest, so another session's stays.
	 */
	#adoptNewSkills(): Promise<readonly Skill[]> {
		return this.runToolRegistryMutation(async () => {
			clearPluginRootsAndCaches();
			resetCapabilities();
			const { discovered, skillsSettings } = await this.#discoverSkills();
			const held = new Set(this.#skills.map(skill => `${skill.name}\0${skill.filePath}`));
			if (
				discovered.skills.length === this.#skills.length &&
				discovered.skills.every(skill => held.has(`${skill.name}\0${skill.filePath}`))
			) {
				return this.#skills;
			}
			this.#skills = discovered.skills;
			this.#skillWarnings = discovered.warnings;
			this.#skillsSettings = skillsSettings;
			this.#host.processSnapshots?.setSkills(this.#skills);
			this.#noteSkillListMoved();
			this.#host.notifyCommandMetadataChanged();
			return this.#skills;
		});
	}

	/**
	 * The skill registry moved without a head proposal. A prefix-bound model gets no skill notice: its prompt-change
	 * message carries the list, so the next request renders it.
	 */
	#noteSkillListMoved(): void {
		const model = this.#host.model();
		if (!model || !isAppendOnlyModel(model)) return;
		this.#headDrift = true;
		this.#heldUnmeasured = true;
	}

	/** A fresh discovery of this session's skills, with the skills settings it ran under. */
	async #discoverSkills(): Promise<{ discovered: LoadSkillsResult; skillsSettings: SkillsSettings }> {
		const skillsSettings = cfgSkills.get(this.#host.settings);
		const discovered = await loadSkills({
			...skillsSettings,
			cwd: this.#host.sessionManager.getCwd(),
			disabledExtensions: cfgDisabledExtensions.get(this.#host.settings),
			extensionRoots: this.#host.effectiveExtensionRoots(),
			extensionDirectories: this.#extensionSkillDirectories,
		});
		return {
			discovered: { ...discovered, skills: withExplicitSkills(discovered.skills, this.#explicitSkills) },
			skillsSettings,
		};
	}

	/** Diagnostics produced while loading the current skills. */
	get skillWarnings(): SkillWarning[] {
		return this.#skillWarnings;
	}

	/** Settings snapshot used for the current skill discovery. */
	get skillsSettings(): SkillsSettings | undefined {
		return this.#skillsSettings;
	}

	/**
	 * Skill-URI hint visibility (see {@link #promptSurface}). Tools read this
	 * instead of the live `skillful` setting so the provider tool prefix stays
	 * byte-stable between system-prompt rebuilds.
	 *
	 * Inside a rebuild frame ({@link #promptSurfaceScope}) this returns the
	 * candidate so the rendered prompt and computed signature see the new
	 * state; outside, the committed snapshot.
	 */
	get skillHintVisible(): boolean {
		return (this.#promptSurfaceScope.getStore() ?? this.#promptSurface).skillHintVisible;
	}

	/**
	 * Whether `grep`/`glob`/`bash` descriptions point at `find` (see
	 * {@link #promptSurface}); the candidate inside a rebuild frame. Withdrawing
	 * `find` while the cache is warm leaves these descriptions as the committed
	 * head rendered them until a fold absorbs the change.
	 */
	get findHintVisible(): boolean {
		return (this.#promptSurfaceScope.getStore() ?? this.#promptSurface).findHintVisible;
	}

	/**
	 * Eval preludes the system prompt and eval description advertise (see
	 * {@link #promptSurface}); the candidate inside a rebuild frame.
	 */
	get advertisedEvalPreludes(): readonly EvalPreludeDefinition[] {
		return (this.#promptSurfaceScope.getStore() ?? this.#promptSurface).evalPreludes;
	}

	/**
	 * User-tagged model agents the task description advertises (see
	 * {@link #promptSurface}); the candidate inside a rebuild frame.
	 */
	get advertisedSessionAgents(): readonly AgentDefinition[] {
		return (this.#promptSurfaceScope.getStore() ?? this.#promptSurface).sessionAgents;
	}
	/**
	 * Per-call model roles the task/eval descriptions advertise (see
	 * {@link #promptSurface}); the candidate inside a rebuild frame.
	 */
	get advertisedPerCallModel(): PerCallModelAdvertisement {
		return (this.#promptSurfaceScope.getStore() ?? this.#promptSurface).perCallModelAdvertisement;
	}

	/**
	 * Tool names the eval description advertises (see {@link #promptSurface});
	 * the candidate inside a rebuild frame. Tools enabled since the last rebuild
	 * stay callable from cells and ride the mount notice until a rebuild absorbs them.
	 */
	get advertisedEvalToolNames(): readonly string[] {
		return (this.#promptSurfaceScope.getStore() ?? this.#promptSurface).evalToolNames;
	}

	/**
	 * Discovered agents the task description advertises (see {@link #promptSurface});
	 * the candidate inside a rebuild frame. A rescan since rides {@link takeTaskAgentNotice}.
	 */
	get advertisedDiscoveredAgents(): readonly AgentDefinition[] | undefined {
		return (this.#promptSurfaceScope.getStore() ?? this.#promptSurface).discoveredAgents;
	}

	/**
	 * Per-call models the task and eval descriptions approve (see {@link #promptSurface});
	 * the candidate inside a rebuild frame. A change since rides {@link takePerCallModelNotice}.
	 */
	get advertisedPerCallModels(): PerCallModelAdvertisement | undefined {
		return (this.#promptSurfaceScope.getStore() ?? this.#promptSurface).perCallModels;
	}

	/**
	 * Derives the candidate surface without publishing it. Discovered agents fall back to the committed list while no
	 * scan is published under the current cwd and extension roots, so a scan a subagent publishes there later reaches
	 * the model by {@link takeTaskAgentNotice} instead of the task description. The skill hint follows the skills a
	 * render lists.
	 */
	#derivePromptSurface(): PromptSurface {
		return {
			hiddenSkillNames: this.#restoredPromptHiddenSkillNames ?? this.#hiddenSkillNames,
			skillHintVisible: cfgSkillful.get(this.#host.settings) === true && this.#skills.length > 0,
			findHintVisible: this.getEnabledToolNames().includes("find"),
			evalPreludes: this.#host.evalPreludes(),
			sessionAgents: this.#host.sessionAgents(),
			// Eval-bound tools stay callable by name; their namespaces advertise them.
			evalToolNames: this.getEvalBridgeToolNames().filter(name => !this.#evalBoundNames.has(name)),
			perCallModelAdvertisement: getPerCallModelAdvertisement(
				this.#host.settings,
				this.#host.model(),
				this.#host.modelRegistry,
			),
			// A copy: the committed snapshot must not follow a source that mutates its map.
			mcpInstructions: new Map(this.#getMcpServerInstructions?.()),
			mcpRoutes: this.#mountedMCPRouteSignature(),
			securityEnabled: cfgSecurityEnabled.get(this.#host.settings) === true,
			modelPrompt: this.#modelPromptKey(),
			discoveredAgents:
				publishedAgentDiscovery(this.#host.sessionManager.getCwd(), this.#host.effectiveExtensionRoots()) ??
				this.#promptSurface?.discoveredAgents,
			perCallModels: this.#perCallModelsAdvertised()
				? getPerCallModelAdvertisement(this.#host.settings, this.#host.model(), this.#host.modelRegistry)
				: undefined,
		};
	}

	/** Whether one of the enabled task/eval descriptions lists per-call model approvals. */
	#perCallModelsAdvertised(tools?: readonly string[]): boolean {
		return (["task", "eval"] as const).some(
			tool => (!tools || tools.includes(tool)) && perCallModelEnabled(this.#host.settings, tool),
		);
	}

	#modelPromptKey(): string | undefined {
		const model = this.#host.model();
		if (!model) return undefined;
		const settings = this.#host.settings;
		const id = formatModelString(model);
		const template = matchModelPattern(systemPromptTemplatePatterns.get(settings), id) ?? "";
		const shown = cfgIncludeModelInPrompt.get(settings) ? id : "";
		const inline = shouldInlineToolDescriptors(cfgInlineToolDescriptors.get(settings), model.id);
		// JSON keeps instruction text from colliding with the separator.
		const instructions = JSON.stringify(this.#modelInstructions?.(model) ?? []);
		return `${shown}|${resolveDelegationBias(model)}|${inline}|${template}|${instructions}`;
	}

	/** The bounded mounted-MCP projection the route guidance renders: labels, command names, omission flag. */
	#mountedMCPRouteSignature(): string {
		const projection = projectMountedMCPToolCommandGuidance(
			collectMountedMCPToolRoutes(this.#toolCommands ? listUngroupedToolCommands(this.#toolCommands) : []),
		);
		const commands = this.#toolCommands ? mountedMCPCommands(this.#toolCommands) : [];
		return (
			JSON.stringify({
				mappings: projection.mappings.map(mapping => [mapping.label, mapping.path] as const),
				hasOmittedMappings: projection.hasOmittedMappings,
				commands: commands.map(command => [command.name, command.tree.size] as const),
			}) ?? "{}"
		);
	}
	/** Drops cached per-session ACP `allow_always`/`reject_always` decisions. */
	clearAcpPermissionDecisions(): void {
		this.#acpPermissionDecisions.clear();
	}

	/** Drops cached ACP decisions and re-wraps active tools after the client changes. */
	refreshAcpPermissionGates(): void {
		this.#acpPermissionDecisions.clear();
		const activeTools = this.getActiveToolNames()
			.map(name => this.#toolRegistry.get(name))
			.filter((tool): tool is AgentTool => tool !== undefined)
			.map(tool => this.#wrapToolForAcpPermission(tool));
		this.#host.agent.setTools(activeTools);
	}

	#getActiveNonMCPToolNames(): string[] {
		return this.getEnabledToolNames().filter(name => !isMCPToolName(name) && this.#toolRegistry.has(name));
	}

	/** Names of tools currently exposed at the top level. */
	getActiveToolNames(): string[] {
		return this.#host.agent.state.tools.map(t => t.name);
	}
	/** Enabled top-level and tool command names. */
	getEnabledToolNames(): string[] {
		// Union live mounts so commands mounted out-of-band (plugins writing
		// to toolCommands state directly) survive the next apply.
		const mountedNames = this.#toolCommands?.mountedNames;
		const base = this.#enabledToolNames.size > 0 ? [...this.#enabledToolNames] : this.getActiveToolNames();
		if (!mountedNames || mountedNames.size === 0) return base;
		return [...new Set([...base, ...mountedNames])];
	}

	/** Tool command state while the active `bash` tool runs the commands; undefined while tools present top-level. */
	get activeToolCommands(): ToolCommandState | undefined {
		if (!this.#toolCommands || !toolCommandHostAvailable(this.#builtInToolNames, this.#hasNativeTool)) {
			return undefined;
		}
		return this.getActiveToolNames().includes("bash") ? this.#toolCommands : undefined;
	}

	/** Names currently presented as tool commands. */
	getMountedToolCommandNames(): string[] {
		return [...(this.#toolCommands?.mountedNames ?? [])];
	}

	/** Enabled MCP tools presented as eval namespace methods (`mcp.evalNamespaces`); the SDK builds their preludes. */
	getEvalBoundToolNames(): string[] {
		return [...this.#evalBoundNames];
	}

	/** Whether the edit tool is registered. */
	get hasEditTool(): boolean {
		return this.#toolRegistry.has("edit");
	}

	/**
	 * Looks up a registered tool by its canonical name.
	 *
	 * An unmatched `mcp__` name is retried under its canonical registry keys: the
	 * identity prompt primes the Claude Code spelling `mcp__<server>__<tool>`
	 * while `createMCPToolName` mints a single separator, so the doubled form is
	 * a dead end for a tool the session does expose. That retry goes through the
	 * shared {@link resolveMCPToolAlias}, so an alias two registered tools both
	 * answer resolves to nothing here exactly as it does at dispatch — this
	 * method is public and also picks transcript renderers, so a first-match
	 * shortcut could render or return the wrong tool.
	 */
	getToolByName(name: string): AgentTool | undefined {
		const direct = this.#toolRegistry.get(name);
		if (direct) return direct;
		return resolveMCPToolAlias(name, candidate => this.#toolRegistry.get(candidate));
	}

	/**
	 * Looks up an enabled tool through the same ACP permission gate as direct calls.
	 *
	 * Accepts the spellings direct dispatch accepts: the canonical name and the
	 * Claude Code `mcp__<server>__<tool>` alias. The alias resolves in one
	 * {@link resolveMCPToolAlias} pass over every enabled tool (top-level plus
	 * tool commands), so an alias two enabled tools answer resolves to nothing.
	 */
	getToolForEvalBridge(name: string): AgentTool | undefined {
		const enabled = new Set(this.getEnabledToolNames());
		const named = resolveToolWireName(this.#toolRegistry, name);
		// A registered name never falls through to an alias guess, even when disabled.
		if (named) return enabled.has(named.name) ? this.#wrapToolForAcpPermission(named) : undefined;
		const alias = resolveMCPToolAlias(name, candidate =>
			enabled.has(candidate) ? this.#toolRegistry.get(candidate) : undefined,
		);
		return alias && this.#wrapToolForAcpPermission(alias);
	}

	/** Canonical and unambiguous wire names accepted by the eval bridge. */
	getEvalBridgeToolNames(): string[] {
		const names = new Set<string>();
		for (const name of this.getEnabledToolNames()) {
			const tool = this.#toolRegistry.get(name);
			if (!tool || !isEvalBridgeToolCallable(tool)) continue;
			names.add(name);
			if (tool.customWireName && resolveToolWireName(this.#toolRegistry, tool.customWireName) === tool) {
				names.add(tool.customWireName);
			}
		}
		return [...names];
	}

	/**
	 * Whether a registry entry came from a built-in factory.
	 *
	 * Resolves `customWireName` aliases too: a built-in tool may present on the
	 * wire under a different name (e.g. `edit` exposes itself as `apply_patch` in
	 * apply_patch mode), and tool cards render the call under that wire name. An
	 * extension registering the literal alias name shadows it — the agent loop
	 * routes exact-name matches ahead of wire aliases — so a registered non-built-in
	 * tool with that name wins and the alias no longer counts as built-in.
	 */
	hasBuiltInTool(name: string): boolean {
		const tool = resolveToolWireName(this.#toolRegistry, name);
		return tool !== undefined && this.#builtInToolNames.has(tool.name);
	}

	/** Updates source provenance when a live registry entry is replaced or restored. */
	setToolBuiltIn(name: string, builtIn: boolean): void {
		if (builtIn) {
			this.#builtInToolNames.add(name);
		} else {
			this.#builtInToolNames.delete(name);
		}
	}

	/** Whether the live registry entry is owned by the RPC host. */
	hasRpcHostTool(name: string): boolean {
		return this.#rpcHostToolNames.has(name);
	}

	/** Whether the current MCP entry came from the manager snapshot. */
	hasMCPManagerTool(name: string): boolean {
		return this.#mcpManagerToolNames.has(name);
	}

	/** Restores manager ownership after a lifecycle registration rollback. */
	setMCPManagerTool(name: string, managerOwned: boolean): void {
		if (managerOwned) {
			this.#mcpManagerToolNames.add(name);
		} else {
			this.#mcpManagerToolNames.delete(name);
		}
	}

	/** Current extension-owned MCP entry retained across manager refreshes. */
	getExtensionMCPTool(name: string): AgentTool | undefined {
		return this.#extensionMcpTools.get(name);
	}

	/** Updates extension ownership when a lifecycle registration commits or rolls back. */
	setExtensionMCPTool(name: string, tool: AgentTool | undefined): void {
		if (!isMCPToolName(name)) return;
		if (tool) {
			this.#extensionMcpTools.set(name, tool);
			this.#mcpManagerToolNames.delete(name);
		} else {
			this.#extensionMcpTools.delete(name);
		}
	}

	/** Serializes every registry and presentation mutation for this session. */
	runToolRegistryMutation<T>(mutation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
		if (this.#toolRegistryMutationScope.getStore()) return untilAborted(signal, mutation);
		const serialized = this.#toolRegistryMutationTail.then(() => {
			signal?.throwIfAborted();
			return this.#toolRegistryMutationScope.run(true, mutation);
		});
		const operation = untilAborted(signal, serialized);
		this.#toolRegistryMutationTail = serialized.then(
			() => undefined,
			() => undefined,
		);
		return operation;
	}

	/** Names of every registered tool. */
	getAllToolNames(): string[] {
		return Array.from(this.#toolRegistry.keys());
	}

	/**
	 * Full metadata for every registered tool, including source provenance.
	 *
	 * Backs the `getAllTools()` ExtensionAPI method. Returns {@link ToolInfo}
	 * objects (not bare names) so extensions authored against upstream
	 * `@earendil-works/pi-coding-agent` — which promises `ToolInfo[]` — can read
	 * `sourceInfo.source` unchanged.
	 */
	getAllToolInfos(): ToolInfo[] {
		return Array.from(this.#toolRegistry, ([name, tool]) => {
			const source = this.#builtInToolNames.has(name)
				? "builtin"
				: isMCPToolName(name)
					? "mcp"
					: this.#rpcHostToolNames.has(name)
						? "sdk"
						: "extension";
			const sourceInfo: SourceInfo = {
				path: registeredFilesystemSourcePath(this.#host.extensionRunner(), name) ?? `<${source}:${name}>`,
				source,
				scope: "temporary",
				origin: "top-level",
			};
			const info: ToolInfo = {
				name,
				// Lazy: some descriptions are rendered on read (eval); listing tools must not pay for that.
				get description() {
					return tool.description;
				},
				// `ToolInfo` is public and mutable: an assignment replaces the getter with a plain value.
				set description(value) {
					Object.defineProperty(this, "description", {
						value,
						writable: true,
						enumerable: true,
						configurable: true,
					});
				},
				parameters: tool.parameters,
				sourceInfo,
			};
			// MCP-backed tools (MCPTool and its adapters) carry the
			// server, original name and read-only annotation; expose them so
			// extensions can act on the hint the runtime already keeps.
			const mcp = tool as { mcpServerName?: unknown; mcpToolName?: unknown; mcpReadOnlyHint?: unknown };
			if (typeof mcp.mcpServerName === "string") info.mcpServerName = mcp.mcpServerName;
			if (typeof mcp.mcpToolName === "string") info.mcpToolName = mcp.mcpToolName;
			if (typeof mcp.mcpReadOnlyHint === "boolean") info.mcpReadOnlyHint = mcp.mcpReadOnlyHint;
			return info;
		});
	}

	#wrapRuntimeTool(tool: AgentTool): AgentTool {
		const wrapped = wrapToolWithMetaNotice(tool);
		const extensionRunner = this.#host.extensionRunner();
		return extensionRunner ? new ExtensionToolWrapper(wrapped, extensionRunner) : wrapped;
	}

	/** Installs and activates the ephemeral vibe tool set. */
	activateVibeTools(baseToolNames: string[]): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			const createVibeTools = this.#createVibeTools;
			if (!createVibeTools) {
				throw new Error("Vibe tools are unavailable in this session.");
			}

			const tools = createVibeTools();
			const vibeToolNames = tools.map(tool => tool.name);
			if (new Set(vibeToolNames).size !== vibeToolNames.length) {
				throw new Error("Vibe tool names must be unique.");
			}

			for (const tool of tools) {
				if (this.#toolRegistry.has(tool.name)) continue;
				this.#toolRegistry.set(tool.name, this.#wrapRuntimeTool(tool));
				this.#builtInToolNames.add(tool.name);
				this.#installedVibeToolNames.add(tool.name);
			}

			await this.#applyActiveToolsByName([...new Set([...baseToolNames, ...vibeToolNames])]);
		});
	}

	/** Uninstalls vibe tools and activates the replacement set. */
	deactivateVibeTools(nextToolNames: string[]): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			this.#uninstallVibeTools();
			await this.#applyActiveToolsByName([
				...nextToolNames,
				...(this.#vibeDeferredMcpRefresh ? this.#mcpManagerToolNames : []),
			]);
			this.#vibeDeferredMcpRefresh = false;
		});
	}

	/** Removes vibe tools without restoring a source-session snapshot. */
	removeVibeToolsPreservingActive(): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			const removed = new Set(this.#installedVibeToolNames);
			this.#uninstallVibeTools();
			const nextEnabled = this.getEnabledToolNames().filter(name => !removed.has(name));
			await this.#applyActiveToolsByName([
				...nextEnabled,
				...(this.#vibeDeferredMcpRefresh ? this.#mcpManagerToolNames : []),
			]);
			this.#vibeDeferredMcpRefresh = false;
		});
	}

	#uninstallVibeTools(): void {
		for (const name of this.#installedVibeToolNames) {
			this.#toolRegistry.delete(name);
			this.#builtInToolNames.delete(name);
		}
		this.#installedVibeToolNames.clear();
	}

	#getEditModeSession() {
		return {
			settings: this.#host.settings,
			getActiveModelString: () => {
				const model = this.#host.model();
				return model ? formatModelString(model) : undefined;
			},
		} as const;
	}

	/** Resolves the edit mode for the active model and settings; `"none"` when the edit tool is disabled. */
	resolveActiveEditMode(): EditModeSetting {
		return resolveEditMode(this.#getEditModeSession());
	}

	/** Enabled MCP tools in their current presentation partition. */
	getSelectedMCPToolNames(): string[] {
		// Every connected MCP tool is enabled; presentation (top-level vs tool command) is
		// decided by loadMode. Return the enabled MCP tools in the current set.
		return this.getEnabledToolNames().filter(name => isMCPToolName(name) && this.#toolRegistry.has(name));
	}

	/**
	 * Wrap a tool with a permission-gate proxy when an ACP client is connected.
	 * Only wraps tools whose name is in PERMISSION_REQUIRED_TOOLS and only when
	 * the bridge exposes `requestPermission`. No-ops for all other cases.
	 *
	 * Bash follows its own approval resolution, including pattern allows, denials,
	 * and critical overrides. The schema's implicit yolo default retains ACP's
	 * client permission gate for unmatched bash commands; explicitly selecting
	 * yolo opts out. Other tools keep their existing ACP gate behavior.
	 */
	#wrapToolForAcpPermission<T extends AgentTool>(tool: T): T {
		const bridge = this.#host.clientBridge();
		// Match the capability+method gating pattern used by read/write/bash.
		if (!bridge?.capabilities.requestPermission || !bridge.requestPermission) return tool;
		if (PERMISSION_REQUIRED_TOOLS[tool.name] !== true) return tool;
		// Default-config ACP sessions still ask for executable calls even though
		// the schema defaults to yolo; explicit yolo is an intentional opt-in.
		if (tool.name !== "bash" && this.#isExplicitAutoApproveMode()) {
			const userPolicies: Record<string, unknown> = cfgToolsApproval.get(this.#host.settings);
			const toolPolicy = userPolicies[tool.name];
			if (!toolPolicy || toolPolicy === "allow") return tool;
		}
		return new Proxy(tool, {
			get: (target, prop) => {
				if (prop !== "execute") return target[prop as keyof T];
				return async (
					toolCallId: string,
					args: unknown,
					signal: AbortSignal | undefined,
					onUpdate: never,
					ctx: AgentToolContext | undefined,
				) => {
					const manager = this.#host.sessionManager;
					const sessionId = manager.getSessionId();
					const cwd = manager.getCwd();
					const checkApprovalContext = () => {
						if (!manager.continuesSession(sessionId) || cwd !== manager.getCwd()) {
							throw new Error("Session or working directory changed before the tool could run");
						}
					};
					const restrictions = approvalRestrictions(this.#host.settings, cwd);
					// A restricted call is approved per call: a remembered ACP answer never covers it.
					let cacheable = restrictedFolderReason(target, args, restrictions) === undefined;
					const { approvalMode: mode, userPolicies } = this.#resolveApproval(bridge);
					const acpResolved = resolveApproval(
						target,
						isRecord(args) ? { ...args } : args,
						mode,
						userPolicies,
						getApprovalGrants(this.#host.settings.getAgentDir(), sessionId),
						restrictions,
						ctx,
					);
					if (acpResolved.policy === "deny") throw denyError(acpResolved, target.name);
					if (target.name === "bash") {
						if (acpResolved.policy === "allow") {
							return await target.execute(toolCallId, args as never, signal, onUpdate, ctx as never);
						}
						// A prompt forced by a critical command or an explicit pattern
						// remains per-call, even after the client selects Always allow.
						cacheable = !acpResolved.override;
					}
					const permissionIntent = getPermissionIntent(target.name, args);
					if (!permissionIntent) {
						return await target.execute(toolCallId, args as never, signal, onUpdate, ctx as never);
					}
					// Preserve the exact arguments authorized by a selected or
					// persisted ACP grant; inner handlers may mutate `args` in place.
					const approvedCtx = (ctx ? { ...ctx, acpApprovedArgs: structuredCloneJSON(args) } : ctx) as never;
					const command =
						target.name === "bash" && args && typeof args === "object" && !Array.isArray(args)
							? stringProperty(args, "command")
							: undefined;
					const commandContent = command
						? [{ type: "content" as const, content: { type: "text" as const, text: `$ ${command}` } }]
						: undefined;
					// Short-circuit on persisted decisions.
					const persisted = cacheable ? this.#acpPermissionDecisions.get(permissionIntent.cacheKey) : undefined;
					if (persisted === "reject_always") {
						throw new ToolError(`Tool call rejected by user (preference)`);
					}
					if (signal?.aborted) {
						throw new ToolAbortError("Permission request cancelled");
					}
					if (cfgToolInterceptorEnabled.get(this.#host.settings)) {
						const aliases = [acpResolved.policyKey, target.customWireName].filter(
							(alias): alias is string => typeof alias === "string" && alias.length > 0 && alias !== target.name,
						);
						const interception = await untilAborted(signal, () =>
							checkToolInterception(target.name, args, {
								availableTools: ctx?.toolNames ?? this.getActiveToolNames(),
								toolAliases: aliases,
								policy: persisted === "allow_always" ? "allow" : "prompt",
								rules: cfgToolInterceptorRules.get(this.#host.settings),
								judge: () => this.#host.extensionRunner()?.getJudge("tool-interceptor", this.#host.settings),
								timeoutMs: cfgJudgmentAttemptTimeoutMs.get(this.#host.settings),
								warnScope: this.#host.settings,
								signal,
							}),
						);
						checkApprovalContext();
						if (interception.block) {
							throw denyError(
								{
									policy: "deny",
									tier: acpResolved.tier,
									override: true,
									source: "tool",
									reason: formatInterceptionDenyReason(interception),
									...(acpResolved.policyKey ? { policyKey: acpResolved.policyKey } : {}),
								},
								target.name,
							);
						}
					}
					if (persisted === "allow_always") {
						return await target.execute(toolCallId, args as never, signal, onUpdate, approvedCtx);
					}
					if (ctx?.approvalUnavailable) {
						throw new ToolError(`Tool "${target.name}" requires approval, but ${ctx.approvalUnavailable}.`);
					}
					let settleApproval: (approved: boolean, reason?: string) => Promise<void> = async () => {};
					let rememberAllow = false;
					try {
						const outcome = await requestPermissionWithSteering(
							this.#host,
							signal,
							ctx,
							requestSignal =>
								this.#host.waitForUser(() => {
									checkApprovalContext();
									return bridge.requestPermission!(
										{
											toolCallId,
											toolName: target.name,
											title: permissionIntent.title,
											...(target.name === "bash" ? { kind: "execute" } : {}),
											status: "pending",
											rawInput: args,
											...(commandContent ? { content: commandContent } : {}),
											locations: extractPermissionLocations(args, cwd, permissionIntent.paths),
										},
										PERMISSION_OPTIONS,
										requestSignal,
									);
								}),
							async () => {
								settleApproval = await this.#announceAcpApproval(
									toolCallId,
									target.name,
									mode,
									acpResolved.reason,
									permissionIntent.title,
									ctx,
									checkApprovalContext,
								);
							},
						);
						checkApprovalContext();
						if (outcome.outcome === "cancelled") throw new ToolAbortError("Permission request cancelled");
						const selectedOption = PERMISSION_OPTIONS_BY_ID.get(outcome.optionId);
						if (!selectedOption) {
							throw new ToolError(`Tool permission response used unknown option ID: ${outcome.optionId}`);
						}
						rememberAllow = cacheable && selectedOption.kind === "allow_always";
						if (cacheable && selectedOption.kind === "reject_always") {
							this.#acpPermissionDecisions.set(permissionIntent.cacheKey, "reject_always");
						}
						if (selectedOption.kind === "reject_once" || selectedOption.kind === "reject_always") {
							throw new ToolError(`Tool call rejected by user (${target.name})`);
						}
					} catch (error) {
						await settleApproval(false, error instanceof Error ? error.message : String(error));
						throw error;
					}
					await settleApproval(true);
					checkApprovalContext();
					if (rememberAllow) this.#acpPermissionDecisions.set(permissionIntent.cacheKey, "allow_always");
					return await target.execute(toolCallId, args as never, signal, onUpdate, approvedCtx);
				};
			},
		}) as T;
	}

	getApprovalMode(): ApprovalMode {
		return this.#resolveApproval(this.#host.clientBridge()).approvalMode;
	}

	/** Approval inputs as enforced: a permission-capable ACP client turns the implicit yolo default into `always-ask`. */
	#resolveApproval(bridge: ClientBridge | undefined) {
		const resolved = resolveApprovalFromContext({ settings: this.#host.settings, autoApprove: this.#autoApprove });
		if (
			resolved.approvalMode === "yolo" &&
			bridge?.capabilities.requestPermission &&
			bridge.requestPermission &&
			!this.#isExplicitAutoApproveMode()
		) {
			resolved.approvalMode = "always-ask";
		}
		return resolved;
	}

	#isExplicitAutoApproveMode(): boolean {
		return (
			this.#autoApprove ||
			(cfgToolsApprovalMode.isConfigured(this.#host.settings) &&
				cfgToolsApprovalMode.get(this.#host.settings) === "yolo")
		);
	}

	/**
	 * Records an ACP permission wait in the session journal and reports it to extensions as
	 * `tool_approval_requested`, returning the reporter for its resolution, so journal readers and
	 * status/hook extensions see the wait the same way they see the interactive gate in
	 * `ExtensionToolWrapper`. The requested record is on disk before this returns, so before the
	 * client's dialog opens; journal reasons are redacted like the interactive gate's. Neither event
	 * emission is awaited: a handler that holds its turn must not delay the client's dialog or the
	 * approved call. The runner's per-extension delivery order still hands each extension the
	 * resolution after the request. The ACP client owns the dialog, so the event is not `answerable`
	 * and its prompt is the client's title.
	 */
	async #announceAcpApproval(
		toolCallId: string,
		toolName: string,
		approvalMode: ApprovalMode,
		reason: string | undefined,
		title: string,
		ctx: AgentToolContext | undefined,
		checkApprovalContext: () => void,
	): Promise<(approved: boolean, reason?: string) => Promise<void>> {
		const records = this.#host.sessionManager;
		const sessionId = records.getSessionId();
		const secrets = ctx?.toolSecrets;
		const requestedReason = reason === undefined ? undefined : (secrets?.sanitizeText(reason) ?? reason);
		const ownerSessionId = await recordToolApprovalRequested(records, {
			toolCallId,
			...(ctx?.parentToolCallId !== undefined && { parentToolCallId: ctx.parentToolCallId }),
			toolName,
			approvalMode,
			...(requestedReason ? { reason: requestedReason } : {}),
		});
		const recordResolved = async (approved: boolean, resolvedReason: string | undefined): Promise<void> => {
			const journalReason =
				resolvedReason === undefined ? undefined : (secrets?.sanitizeText(resolvedReason) ?? resolvedReason);
			await recordToolApprovalResolved(records, ownerSessionId, {
				toolCallId,
				toolName,
				approved,
				...(journalReason ? { reason: journalReason } : {}),
				by: "local",
			});
		};
		try {
			checkApprovalContext();
		} catch (error) {
			await recordResolved(false, error instanceof Error ? error.message : String(error));
			throw error;
		}
		const runner = this.#host.extensionRunner();
		if (!runner?.hasHandlers("tool_approval_requested") && !runner?.hasHandlers("tool_approval_resolved")) {
			return recordResolved;
		}
		const approvalId = crypto.randomUUID();
		const report = (event: ToolApprovalRequestedEvent | ToolApprovalResolvedEvent): void => {
			runner.emit(event).catch(error => {
				logger.warn("Failed to emit ACP approval event", { type: event.type, toolCallId, error: String(error) });
			});
		};
		report({
			type: "tool_approval_requested",
			sessionId,
			approvalId,
			toolCallId,
			toolName,
			...(reason ? { reason } : {}),
			approvalMode,
			prompt: { full: title, compact: title },
			safetyChecks: false,
			answerable: false,
		});
		return async (approved, resolvedReason) => {
			report({
				type: "tool_approval_resolved",
				sessionId,
				approvalId,
				toolCallId,
				toolName,
				approved,
				...(resolvedReason ? { reason: resolvedReason } : {}),
				by: "local",
			});
			await recordResolved(approved, resolvedReason);
		};
	}

	/** Applies an enabled tool set and reconciles its tool command partition. */
	applyActiveToolsByName(toolNames: string[], signal?: AbortSignal): Promise<void> {
		return this.runToolRegistryMutation(() => this.#applyActiveToolsByName(toolNames, undefined, signal), signal);
	}

	/**
	 * Applies an enabled tool set: executable tools follow at once; the head folds only when
	 * `foldCause` is given or a fold is allowed (see {@link #headFoldAllowed}), else the change is held.
	 */
	async #applyActiveToolsByName(
		toolNames: string[],
		foldCause?: string,
		signal?: AbortSignal,
		leavingPlanMode = false,
	): Promise<void> {
		const force = foldCause !== undefined;
		signal?.throwIfAborted();
		// Special tools are never selected: their presentation follows the command
		// transport and whether each has something to act on.
		toolNames = normalizeToolNames(toolNames).filter(name => !SPECIAL_TOOL_NAMES.has(name));
		// Goal mode may have been enabled after session creation, leaving the
		// registry without `goal`. Register it before resolving the selection so
		// `#enterGoalMode`'s `[...tools, "goal"]` request is honored instead of
		// silently dropped (issue #9444).
		if (toolNames.includes("goal") && !this.#toolRegistry.has("goal")) {
			const goalRegistration = this.#ensureGoalRegistered?.();
			if (goalRegistration) await untilAborted(signal, goalRegistration);
		}
		const selectedTools = presentationOrder(toolNames, this.#builtInToolNames).flatMap(name => {
			const tool = this.#toolRegistry.get(name);
			return tool ? [{ name, tool }] : [];
		});
		// Tool commands run inside the `bash` tool: mounting engages only while it
		// is enabled and a tool that can run them is still there; every mountable
		// tool presents top-level otherwise.
		const commandTransportActive =
			this.#toolCommands !== undefined &&
			toolCommandHostAvailable(this.#builtInToolNames, this.#hasNativeTool) &&
			selectedTools.some(({ name }) => name === "bash");
		const isPresentationPinned = (name: string): boolean =>
			this.#presentationPinnedToolNames?.has(name) === true || this.#runtimeSelectedToolNames?.has(name) === true;
		// The setting, not a pin, decides MCP presentation: with `eval` (essential, so
		// never mounted) selected, `mcp.evalNamespaces` replaces both surfaces with eval
		// namespaces, and servers above `mcp.namespaceThreshold` gain one beside their
		// bash command while leaving the top-level list.
		const evalSelected = selectedTools.some(({ name }) => name === "eval");
		const exclusive = evalSelected && this.#bindsMcpToEval?.() === true;
		const namespaced = namespacedMCPToolNames(
			selectedTools.map(({ tool }) => tool),
			this.#mcpNamespaceThreshold?.() ?? 0,
		);
		const evalBound = new Set(
			evalSelected
				? selectedTools
						.filter(({ name, tool }) => isEvalNamespaceTool(tool) && (exclusive || namespaced.has(name)))
						.map(({ name }) => name)
				: [],
		);
		const mountEligible = selectedTools.filter(
			({ name, tool }) =>
				this.#toolCommands !== undefined &&
				!(exclusive && evalBound.has(name)) &&
				!isPresentationPinned(name) &&
				isMountableAsToolCommand(tool),
		);
		const mountNames = new Set(commandTransportActive ? mountEligible.map(({ name }) => name) : []);
		const transportDemotedNames = new Set(
			commandTransportActive ? [] : mountEligible.filter(({ name }) => !evalBound.has(name)).map(({ name }) => name),
		);
		const tools: AgentTool[] = [];
		const validToolNames: string[] = [];
		for (const { name, tool } of selectedTools) {
			if (mountNames.has(name) || evalBound.has(name)) continue;
			tools.push(this.#wrapToolForAcpPermission(tool));
			validToolNames.push(name);
		}
		if (!commandTransportActive) {
			// A restore that leaves plan mode builds the roster plan mode is leaving for, while plan state still guards `write`.
			const planModeEnabled = !leavingPlanMode && this.#host.planModeEnabled();
			for (const name of SPECIAL_TOOL_NAMES) {
				const special = this.#toolRegistry.get(name);
				if (!special || !specialToolApplies(name, { tools, planModeEnabled })) continue;
				tools.push(this.#wrapToolForAcpPermission(special));
				validToolNames.push(name);
			}
		}

		const previousMounted = new Set(this.#toolCommands?.mountedNames ?? []);
		const previousPresented = this.#livePresentedMounts();
		const previousActiveToolNames = this.getActiveToolNames();
		const previousEnabledToolNames = this.#enabledToolNames;
		const previousEvalBoundNames = this.#evalBoundNames;
		const previousTransportDemotedNames = this.#transportDemotedNames;
		this.#enabledToolNames = new Set([...validToolNames, ...mountNames, ...evalBound]);
		this.#evalBoundNames = evalBound;
		this.#transportDemotedNames = transportDemotedNames;
		this.#setMountedNames(mountNames);
		this.#setActiveToolNames?.(validToolNames);

		// Executable tools follow live state at once; the wire head only moves at a fold.
		const candidate = this.#derivePromptSurface();
		const mountedTools = [...mountNames].flatMap(name => {
			const tool = this.#toolRegistry.get(name);
			return tool ? [tool] : [];
		});
		const signature = this.#promptSurfaceScope.run(candidate, () =>
			this.#computeAppliedToolSignature(validToolNames, tools, mountedTools),
		);
		const changed = signature !== this.#headSignature;
		// `context.applyToolChangesImmediately` trades the cached prefix for tools that apply at once,
		// where the provider cannot carry the change after the prefix for free. A prefix-bound model would also
		// lose its reasoning.
		const model = this.#host.model();
		const immediate =
			cfgApplyToolChangesImmediately.get(this.#host.settings) === true &&
			!(model && (isAppendOnlyModel(model) || this.#carries(model)));
		const fold = (force || changed) && (this.#headFoldAllowed(force) || immediate);
		// A new model's first head reuses the rendered prompt when nothing it renders from changed.
		const reusePrompt =
			foldCause === "model" && !changed && candidate.modelPrompt === this.#promptSurface.modelPrompt;
		let rendered: RenderedHead | undefined;
		try {
			if (fold && !reusePrompt && this.#rebuildSystemPrompt) {
				rendered = await untilAborted(signal, this.#renderHead(validToolNames, candidate, signature));
			}
			signal?.throwIfAborted();
		} catch (error) {
			this.#setMountedNames(previousMounted);
			this.#setActiveToolNames?.(previousActiveToolNames);
			this.#enabledToolNames = previousEnabledToolNames;
			this.#evalBoundNames = previousEvalBoundNames;
			this.#transportDemotedNames = previousTransportDemotedNames;
			throw error;
		}

		if (this.#host.isDisposed()) {
			this.#setMountedNames(previousMounted);
			this.#setActiveToolNames?.(previousActiveToolNames);
			this.#enabledToolNames = previousEnabledToolNames;
			this.#evalBoundNames = previousEvalBoundNames;
			this.#transportDemotedNames = previousTransportDemotedNames;
			return;
		}

		this.#notifyToolCommandMountDelta(previousPresented);
		const currentTools = this.#host.agent.state.tools;
		const replaced =
			currentTools.length !== tools.length || currentTools.some((tool, index) => tool !== tools[index]);
		if (replaced) this.#host.agent.setTools(tools);
		this.#host.agent.setStandbyTools(standbyTools(this.#toolRegistry, validToolNames));
		// The model changed during the render: its head is that other model's to fold ({@link reconcileHead}).
		const outrun = rendered !== undefined && rendered.modelKey !== this.#modelKey();
		if (outrun) {
			this.#headDrift = true;
		} else if (rendered) {
			this.#commitHead(rendered, foldCause ?? "roster");
		} else if (fold) {
			// No prompt renderer, or a model switch that renders the same prompt: only the tool half moves.
			this.#headSignature = signature;
			if (!this.#rebuildSystemPrompt) this.#promptSurface = candidate;
			this.#commitHead(undefined, foldCause ?? "roster");
		} else if (changed || replaced) {
			const head = this.#currentHead();
			if (changed) this.#headDrift = true;
			// The roster notice tells a roster change. A change of the same tools' texts, and every change on a
			// prefix-bound model, is told from a render of it.
			if (
				changed &&
				((model && isAppendOnlyModel(model)) || (head && samePromptBlocks(head.activeToolNames, validToolNames)))
			) {
				this.#heldUnmeasured = true;
			}
			// A replaced tool may differ only in its schema, which the signature leaves out.
			this.#commitHead(undefined, "tool-change", true);
			if (head && this.#settingsMoved(head)) this.#startHeldClock(head);
		}
		this.#stepNoticesDue = true;
	}

	/** Live presented command names mapped to the registry tools each stands for. */
	#collectPresentedMounts(): Map<string, readonly string[]> {
		const presented = new Map<string, readonly string[]>();
		if (!this.#toolCommands) return presented;
		const commandMembers = new Map(
			mountedMCPCommands(this.#toolCommands).map(command => [
				command.name,
				[
					...command.tree.members.map(member => member.tool.name),
					...command.tree.groups.flatMap(group => group.members.map(member => member.tool.name)),
				],
			]),
		);
		for (const { name } of toolCommandEntries(this.#toolCommands)) {
			presented.set(name, commandMembers.get(name) ?? [name]);
		}
		return presented;
	}

	/** Live presented mounts plus mounted names whose tools the registry already dropped, named as the last snapshot presented them. */
	#livePresentedMounts(): Map<string, readonly string[]> {
		const presented = this.#collectPresentedMounts();
		if (!this.#toolCommands) return presented;
		const snapshotOwner = new Map<string, string>();
		for (const [name, members] of this.#presentedMounts) {
			for (const member of members) snapshotOwner.set(member, name);
		}
		for (const name of this.#toolCommands.mountedNames) {
			if (this.#toolCommands.tools.has(name)) continue;
			const owner = snapshotOwner.get(name) ?? name;
			if (!presented.has(owner)) presented.set(owner, this.#presentedMounts.get(owner) ?? [name]);
		}
		return presented;
	}

	#setMountedNames(names: Iterable<string>): void {
		const mountedNames = this.#toolCommands?.mountedNames;
		if (!mountedNames) return;
		mountedNames.clear();
		for (const name of names) mountedNames.add(name);
	}

	#setBasePromptToolCommandNames(names: readonly string[] | undefined): void {
		this.#basePromptToolCommandNames = new Set(names);
		this.#basePromptRoutedToolCommandNames = this.#routedSummaryToolCommandNames();
	}

	/** Mounted MCP commands the live route projection lists with their catalog summary. */
	#routedSummaryToolCommandNames(): ReadonlySet<string> {
		if (!this.#toolCommands) return new Set();
		const docsPlan = planToolCommandPromptDocs(
			this.#toolCommands,
			cfgToolsCommandDocs.get(this.#host.settings),
			cfgToolsCommandInline.get(this.#host.settings),
		);
		return new Set(
			projectMountedMCPToolCommandGuidance(
				collectMountedMCPToolRoutes(listUngroupedToolCommands(this.#toolCommands)),
			)
				.mappings.filter(mapping => docsPlan.catalog.has(mapping.name))
				.map(mapping => mapping.name),
		);
	}

	/** {@link wireModelKey} of the session's current model. */
	#modelKey(): string | undefined {
		const model = this.#host.model();
		return model && wireModelKey(model);
	}

	/** The committed head of the model it was last reconciled for. */
	#currentHead(): CommittedHead | undefined {
		return this.#headModelKey === undefined ? undefined : this.#heads.get(this.#headModelKey);
	}

	/**
	 * Whether a head of `model` some request sent, folded at `foldedAtSeq` in context epoch `epoch`, may be replaced:
	 * the host decides from the transcript, the model's cache state and the forced-event sequence. A prefix-bound
	 * model's reasoning is lost with its prefix, so its head stays for the whole context epoch, also with a cold cache.
	 */
	#foldAllowed(model: Model, foldedAtSeq: number, epoch: string | undefined): boolean {
		if (isAppendOnlyModel(model)) return (epoch ?? "") !== this.#host.contextEpoch();
		return this.#host.headFoldAllowed(wireModelKey(model), foldedAtSeq);
	}

	/** Whether the current head's held change has waited its longest ({@link WITHHELD_CHANGE_MAX_AGE_MS}). */
	#heldChangeDue(head: CommittedHead): boolean {
		const since = this.#headDrift ? this.#heldSince.get(head.modelKey) : undefined;
		if (since === undefined) return false;
		const now = Date.now();
		// The clock was set back: the wait starts over rather than last as long as the clock moved.
		if (since > now) this.#heldSince.set(head.modelKey, now);
		return now - since >= WITHHELD_CHANGE_MAX_AGE_MS;
	}

	/**
	 * Whether the current head may be replaced now. `force` folds regardless (explicit user
	 * rebuilds and forced events); otherwise {@link #foldAllowed} decides, or the time a change
	 * was held for.
	 */
	#headFoldAllowed(force: boolean): boolean {
		if (force) return true;
		const model = this.#host.model();
		if (!model) return true;
		const key = wireModelKey(model);
		const head = this.#heads.get(key);
		if (key !== this.#headModelKey) {
			// A model change not yet reconciled (a model-dependent tool reconciling first): the incoming
			// model's kept head decides, so a still-warm one is not overwritten.
			if (head) return this.#foldAllowed(model, head.foldedAtSeq, head.epoch);
			const persisted = this.#host.persistedHead(model);
			return !persisted || this.#foldAllowed(model, this.#persistedFoldedAtSeq(persisted), persisted.epoch);
		}
		// A head no request has sent can be replaced for free.
		if (!head || !this.#headSent(head)) return true;
		if (this.#foldAllowed(model, head.foldedAtSeq, head.epoch)) return true;
		return !isAppendOnlyModel(model) && this.#heldChangeDue(head);
	}

	/** Whether a request sent `head`, or captured it and is about to. */
	#headSent(head: CommittedHead): boolean {
		const inFlight = this.#inFlightHead;
		return (
			head.sent ||
			(inFlight?.modelKey === head.modelKey &&
				inFlight.promptHash === head.promptHash &&
				inFlight.foldedAtSeq === head.foldedAtSeq)
		);
	}

	/** Renders the base prompt for `activeToolNames` against `candidate`, without publishing anything. */
	async #renderHead(
		activeToolNames: string[],
		candidate: PromptSurface,
		signature: string,
	): Promise<RenderedHead | undefined> {
		const rebuildSystemPrompt = this.#rebuildSystemPrompt;
		if (!rebuildSystemPrompt) return undefined;
		const modelKey = this.#modelKey();
		const built = await this.#promptSurfaceScope.run(candidate, () =>
			rebuildSystemPrompt(activeToolNames, this.#toolRegistry, this.#toolCommands, candidate.hiddenSkillNames),
		);
		return { modelKey, built, candidate, signature, activeToolNames };
	}

	/**
	 * Publishes a rendered head (or, without a renderer, the live tools alone) as the committed
	 * head for the current model: base prompt, pinned wire tools, and the surface the notices diff
	 * against. The only writer of a fold.
	 *
	 * `toolsOnly` moves just the tool half, on a model whose API carries mid-conversation tool
	 * changes ({@link carriesToolChanges}: Anthropic tool controls, OpenAI `additional_tools`): the prompt, the
	 * held drift and the fold sequence stay as they are. A declared tool whose spec moved is redefined where the
	 * API allows ({@link redefinableTools}) and keeps its pinned spec elsewhere. A no-op when nothing moved.
	 */
	#commitHead(rendered: RenderedHead | undefined, cause: string, toolsOnly = false): void {
		const model = this.#host.model();
		const previous = model ? this.#heads.get(wireModelKey(model)) : undefined;
		if (toolsOnly) {
			if (!model || !previous || previous.modelKey !== this.#headModelKey || !this.#carries(model)) return;
			const redefines = this.#redefinitionRefused.has(`${model.provider}\0${model.id}`)
				? () => false
				: redefinableTools(model, this.#host.agent.state.messages);
			const wire = this.#host.agent.carryWireTools(redefines);
			const { toolsHash } = headHashes(previous.systemPrompt, wire);
			if (toolsHash === previous.toolsHash) return;
			// Where declared tools keep their pinned specs, they keep the parameters they were declared with.
			const head: CommittedHead = {
				...previous,
				wire,
				activeToolNames: this.getActiveToolNames(),
				// A withdrawn tool stays declared: its hash is kept for when it comes back reshaped.
				parameterHashes: new Map([
					...previous.parameterHashes,
					...this.#liveParameterHashes(name => (redefines(name) ? undefined : previous.parameterHashes.get(name))),
				]),
				toolsHash,
			};
			this.#heads.set(head.modelKey, head);
			// The carry declares the roster; changed parameters it could not redefine, once told, still hold.
			this.#rosterAdvertised = {
				...NO_ROSTER_DIFFERENCE,
				changed: this.#rosterAdvertised.changed.filter(name => !redefines(name)),
			};
			this.#host.onHeadFolded({ ...this.#foldOf(head), changed: false, cause });
			return;
		}
		if (rendered) {
			const { built } = rendered;
			this.#baseSystemPrompt = built.systemPrompt;
			this.#systemPromptSources = built.sources;
			this.#promptSettingsRead = built.settingsRead ?? NO_SETTINGS;
			this.#promptSurface = rendered.candidate;
			this.#headSignature = rendered.signature;
			this.#setBasePromptToolCommandNames(built.toolCommandCatalogNames);
			this.#host.clearMemoryPromotionSnapshot();
			if (built.advisorMemory) this.#host.setAdvisorMemoryPrompt?.(built.advisorMemory.prompt);
			this.#rebaseTurnOverride();
		}
		// Notice baselines follow only what a render (or a renderer-less head) actually declares.
		if (rendered || !this.#rebuildSystemPrompt) {
			this.#promptSkills = this.#skills;
		}
		const wire = this.#host.agent.commitWireTools();
		invalidateToolSchemaMetadata(this.#host.agent.state.tools);
		const head = this.#recordCommittedHead(wire, rendered?.activeToolNames ?? this.getActiveToolNames(), false);
		// Applied once the head is recorded: a prefix-bound model sends the head's bytes.
		this.#applyAgentSystemPrompt(this.#baseSystemPrompt);
		if (!head) return;
		// Only a replaced head some request sent can have moved sent bytes; a model's first head has
		// nothing to differ from (a model switch retires the inherited key on its own).
		const changed =
			previous !== undefined &&
			this.#headSent(previous) &&
			(previous.promptHash !== head.promptHash || previous.toolsHash !== head.toolsHash);
		this.#host.onHeadFolded({ ...this.#foldOf(head), changed, cause });
	}

	/** {@link parameterHash} of each live tool; a name `kept` answers for keeps the hash it was declared with. */
	#liveParameterHashes(kept?: (name: string) => string | undefined): Map<string, string> {
		return new Map(this.#host.agent.state.tools.map(tool => [tool.name, kept?.(tool.name) ?? parameterHash(tool)]));
	}

	#foldOf(head: CommittedHead): Omit<HeadFold, "changed" | "cause"> {
		const { modelKey, systemPrompt, wire, promptHash, toolsHash, parameterHashes } = head;
		return {
			modelKey,
			systemPrompt,
			wire,
			promptHash,
			toolsHash,
			parameterHashes: Object.fromEntries(parameterHashes),
			...headExtrasOf(head),
		};
	}

	/**
	 * Stores the committed fields as the current model's head; `sent` when its bytes are already on the
	 * wire. `restored` is a head the branch persisted earlier: its bytes, fold sequence, epoch and declared
	 * schemas. A prefix-bound model's new head takes the turn's override as its bytes, and keeps the last
	 * `reasoningBoundary` unless it is given one: replies from before it stay in the transcript.
	 */
	#recordCommittedHead(
		wire: WireTools | undefined,
		activeToolNames: readonly string[],
		sent: boolean,
		{ restored, reasoningBoundary }: { restored?: PersistedHead; reasoningBoundary?: ReasoningBoundary } = {},
	): CommittedHead | undefined {
		const model = this.#host.model();
		if (!model) return undefined;
		const prefixBound = isAppendOnlyModel(model);
		const systemPrompt =
			restored?.systemPrompt ??
			(prefixBound ? (this.#turnSystemPromptOverride ?? this.#baseSystemPrompt) : this.#baseSystemPrompt);
		const head: CommittedHead = {
			modelKey: wireModelKey(model),
			systemPrompt,
			base: this.#baseSystemPrompt,
			settingsRead: this.#promptSettingsRead,
			epoch: prefixBound ? (restored ? restored.epoch : this.#host.contextEpoch()) : undefined,
			reasoningBoundary: prefixBound
				? (reasoningBoundary ?? restored?.reasoningBoundary ?? this.reasoningBoundary(model))
				: undefined,
			sources: this.#systemPromptSources,
			wire,
			surface: this.#promptSurface,
			promptSkills: this.#promptSkills,
			signature: this.#headSignature,
			toolCommandNames: this.#basePromptToolCommandNames,
			routedToolCommandNames: this.#basePromptRoutedToolCommandNames,
			activeToolNames: [...activeToolNames],
			// Older entries did not persist the declared schemas: the live ones are the best guess.
			parameterHashes: restored?.parameterHashes
				? new Map(Object.entries(restored.parameterHashes))
				: this.#liveParameterHashes(),
			foldedAtSeq: restored ? this.#persistedFoldedAtSeq(restored) : this.#host.forcedSeq(),
			sent,
			...headHashes(systemPrompt, wire),
		};
		this.#heads.set(head.modelKey, head);
		this.#headModelKey = head.modelKey;
		this.#headDrift = false;
		this.#forgetHeldRender();
		if (!restored) this.#heldSince.delete(head.modelKey);
		this.#rosterAdvertised = NO_ROSTER_DIFFERENCE;
		return head;
	}

	/**
	 * Makes a head the branch persisted for the current model its committed head, bytes unchanged:
	 * the transcript was sent with it, and the first allowed fold absorbs whatever live state changed.
	 */
	#adoptPersistedHead(restored: PersistedHead): void {
		const base = restored.base ?? restored.systemPrompt;
		this.#baseSystemPrompt = base;
		this.#promptSettingsRead = new Map(
			(restored.settings ?? []).flatMap(({ id, value }): [AnySetting, unknown][] => {
				const setting = lookupSetting(id);
				// A credential's earlier value was never stored, so nothing can tell whether it moved.
				return setting && !setting.isCredential ? [[setting, value]] : [];
			}),
		);
		this.#host.agent.setWireTools(restored.wire);
		this.#recordCommittedHead(
			restored.wire,
			restored.wire?.tools.map(tool => tool.name) ?? this.getActiveToolNames(),
			true,
			{ restored },
		);
		this.#applyAgentSystemPrompt(base);
		this.#headDrift = true;
		this.#heldUnmeasured = true;
	}

	/** Forgets what {@link #liveHeadDiffers} found: the head it compared with is no longer the current one. */
	#forgetHeldRender(): void {
		this.#heldRender = undefined;
		this.#heldWireMoved = false;
		this.#heldUnmeasured = false;
	}

	/**
	 * The fold sequence a persisted head counts as folded at: the restart, so a fold needs a forced event
	 * or a cold cache. A head another omp version rendered (or one without a version) counts as folded
	 * before the restart's forced events: an upgrade is a forced event, so it folds at its next use when
	 * this version renders different bytes, and an identical render keeps its cache.
	 */
	#persistedFoldedAtSeq(persisted: PersistedHead): number {
		return persisted.version === VERSION ? this.#restartSeq : this.#restartSeq - 1;
	}

	/** Makes `head` (folded earlier for the now-current model) the committed head again, bytes unchanged. */
	#restoreCommittedHead(head: CommittedHead): void {
		this.#baseSystemPrompt = head.base;
		this.#promptSettingsRead = head.settingsRead;
		this.#systemPromptSources = head.sources;
		this.#promptSurface = head.surface;
		this.#promptSkills = head.promptSkills;
		this.#headSignature = head.signature;
		this.#basePromptToolCommandNames = head.toolCommandNames;
		this.#basePromptRoutedToolCommandNames = head.routedToolCommandNames;
		this.#headModelKey = head.modelKey;
		this.#applyAgentSystemPrompt(head.base);
		this.#host.agent.setWireTools(head.wire);
		this.#headDrift = true;
		this.#forgetHeldRender();
		this.#heldUnmeasured = true;
		this.#rosterAdvertised = NO_ROSTER_DIFFERENCE;
	}

	/**
	 * Folds held drift when that has become allowed: called before each model call, after a model
	 * change and after a forced event. A no-op while the head is current; a change that must stay held
	 * is rendered where that was not done yet, so the request's notices can tell it.
	 */
	reconcileHead(): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			let key: string | undefined;
			do {
				key = this.#modelKey();
				await this.#reconcileHead();
				// A model switch during the render leaves the new model without a head of its own.
			} while (!this.#host.isDisposed() && this.#modelKey() !== key);
		});
	}

	async #reconcileHead(): Promise<void> {
		if (this.#host.isDisposed()) return;
		const model = this.#host.model();
		// Hosts without an explicit capture still fold the startup head against its own tools.
		this.seedHeadSignature();
		const switched = model !== undefined && wireModelKey(model) !== this.#headModelKey;
		// Drift held on the head being left must be rendered, not reused, for the new model.
		const reusable = switched && !this.#headDrift;
		if (switched) this.#switchHead(model);
		// A head no request has sent re-pins the live tool specs for free (the startup head is
		// pinned before session wiring finishes).
		const current = this.#currentHead();
		if (!this.#headDrift && current && !this.#headSent(current)) {
			this.#commitHead(undefined, "start");
			return;
		}
		// A prefix-bound model's head lives for one context epoch: the first request after a compaction
		// or a reset folds it with or without a change, so that no later one in that epoch has to.
		if (model && current && isAppendOnlyModel(model) && this.#foldAllowed(model, current.foldedAtSeq, current.epoch)) {
			this.#headDrift = true;
		}
		if (!this.#headDrift) return;
		if (this.#headFoldAllowed(false)) {
			await this.#applyActiveToolsByName(this.getEnabledToolNames(), reusable ? "model" : "fold");
			return;
		}
		if (!this.#heldUnmeasured) return;
		try {
			await this.#measureHeldChange();
		} catch (error) {
			// The request goes out with the head as it is; the next one renders again.
			logger.warn("Held prompt change could not be rendered", { error: String(error) });
		}
	}

	/** Renders the live state against the held head: whether a change is held at all, what it is, and since when. */
	async #measureHeldChange(): Promise<void> {
		this.#headDrift = await this.#liveHeadDiffers();
		this.#heldUnmeasured = false;
		const head = this.#currentHead();
		if (!head) return;
		const told = this.#headDrift ? this.#heldChangeTold(head) : true;
		if (told === false) this.#startHeldClock(head);
		else if (told) this.#heldSince.delete(head.modelKey);
	}

	/** The longest wait of `head`'s held change begins, unless it has already. A prefix-bound model's has no end. */
	#startHeldClock(head: CommittedHead): void {
		const model = this.#host.model();
		if (!model || isAppendOnlyModel(model) || this.#heldSince.has(head.modelKey)) return;
		this.#heldSince.set(head.modelKey, Date.now());
	}

	/** Whether a setting `head`'s render read has another value now, or a settings gate moved a tool it declares. */
	#settingsMoved(head: CommittedHead): boolean {
		const settings = this.#host.settings;
		for (const [setting, value] of head.settingsRead) {
			if (!settingValuesEqual(setting.get(settings), value)) return true;
		}
		if (this.#movedGates.size === 0) return false;
		const enabled = new Set(this.getEnabledToolNames());
		const declared = new Set([...head.activeToolNames, ...head.toolCommandNames]);
		for (const name of this.#movedGates) if (declared.has(name) !== enabled.has(name)) return true;
		return false;
	}

	/**
	 * Whether the notices give the model the held change of `head` in full, as the last render has it. A settings
	 * change never counts as told: its notice names it, but the tools and the prompt follow at the fold. Undefined
	 * where the tool roster moved too, which its own notice tells: what else moved cannot be told apart from it.
	 */
	#heldChangeTold(head: CommittedHead): boolean | undefined {
		if (this.#settingsMoved(head)) return false;
		const render = this.#heldRender?.built;
		const catalog = render ? new Set(render.toolCommandCatalogNames) : head.toolCommandNames;
		if (
			!samePromptBlocks(head.activeToolNames, this.getActiveToolNames()) ||
			catalog.size !== head.toolCommandNames.size ||
			!Array.from(catalog).every(name => head.toolCommandNames.has(name)) ||
			head.surface.mcpRoutes !== this.#mountedMCPRouteSignature()
		) {
			return undefined;
		}
		if (this.#heldWireMoved) return false;
		return !render || differsInSectionsAlone(head.base, render.systemPrompt);
	}

	/**
	 * Pins the live tools with `owner`'s spec for every tool whose schema matches, so a fork opens
	 * with its owner's cached prefix, and records that as the committed head.
	 */
	adoptWireTools(owner: WireTools): void {
		this.#host.agent.adoptWireTools(owner);
		// The owner's wording is already in its cache: the fork's head counts as sent.
		const head = this.#recordCommittedHead(this.#host.agent.wireTools, this.getActiveToolNames(), true);
		// Persisted, so a revived or resumed fork keeps the owner's wording.
		if (head) this.#host.onHeadFolded({ ...this.#foldOf(head), changed: false, cause: "fork" });
	}

	/** Every model's head and the current one, for a caller that may roll a transcript change back. */
	captureHeads(): HeadsSnapshot {
		return {
			heads: new Map(this.#heads),
			headModelKey: this.#headModelKey,
			drift: this.#headDrift,
		};
	}

	/** Reinstates {@link captureHeads}' state, re-applying the current model's head to the agent. */
	restoreHeads(snapshot: HeadsSnapshot): void {
		this.#heads.clear();
		for (const [key, head] of snapshot.heads) this.#heads.set(key, head);
		const head = snapshot.headModelKey === undefined ? undefined : snapshot.heads.get(snapshot.headModelKey);
		if (head) this.#restoreCommittedHead(head);
		this.#headModelKey = snapshot.headModelKey;
		this.#headDrift = snapshot.drift;
		this.#heldUnmeasured = snapshot.drift;
	}

	/** The current model's committed head, as persisted. */
	get committedHead(): PersistedHead | undefined {
		const head = this.#currentHead();
		if (!head) return undefined;
		const { modelKey, systemPrompt, wire, promptHash, toolsHash, parameterHashes } = head;
		return {
			modelKey,
			systemPrompt,
			wire,
			promptHash,
			toolsHash,
			parameterHashes: Object.fromEntries(parameterHashes),
			...headExtrasOf(head),
		};
	}

	/**
	 * A request captured the committed head for its model call. It is not sent yet: the call may
	 * still be gated, cancelled or fail its setup, which {@link clearHeadInFlight} reports.
	 */
	noteHeadInFlight(): void {
		// A warm revival renders the parked listing's hides until its first request captured it.
		this.#restoredPromptHiddenSkillNames = undefined;
		const head = this.#headModelKey === undefined ? undefined : this.#heads.get(this.#headModelKey);
		this.#inFlightHead =
			head && !head.sent
				? { modelKey: head.modelKey, promptHash: head.promptHash, foldedAtSeq: head.foldedAtSeq }
				: undefined;
	}

	/** The request that captured the head went out: from now on replacing it changes sent bytes. */
	markHeadSent(): void {
		const inFlight = this.#inFlightHead;
		this.#inFlightHead = undefined;
		const head = inFlight && this.#heads.get(inFlight.modelKey);
		// A forced fold while the request was in flight replaced the head it sent; the new one is unsent.
		if (head && !head.sent && head.promptHash === inFlight.promptHash && head.foldedAtSeq === inFlight.foldedAtSeq) {
			this.#heads.set(head.modelKey, { ...head, sent: true });
		}
	}

	/** The run ended: a head a request captured but never sent is replaceable again. */
	clearHeadInFlight(): void {
		this.#inFlightHead = undefined;
	}

	/**
	 * Forgets every model's head after the transcript changed underneath (new session, reset,
	 * switch, branch move): heads describe what a transcript was sent with. `restored` is the new
	 * transcript's persisted head for the current model; it stays committed until a fold is allowed.
	 */
	restartHeads(restored: PersistedHead | undefined): void {
		this.#heads.clear();
		this.#heldSince.clear();
		this.#forgetHeldRender();
		this.#headDrift = true;
		this.#restartSeq = this.#host.forcedSeq();
		const model = this.#host.model();
		if (!restored || !model || restored.modelKey !== wireModelKey(model)) {
			this.#headModelKey = undefined;
			return;
		}
		this.#adoptPersistedHead(restored);
	}

	/**
	 * Makes the current model's head current after a model change: its own head when one is kept
	 * (folded in this process, else persisted on the branch before a resume) and still warm, so a
	 * round trip back to it reads its cache; otherwise the next reconcile folds one for it (first
	 * use, cold cache, or a forced event since its fold).
	 */
	#switchHead(model: Model): void {
		const key = wireModelKey(model);
		const kept = this.#heads.get(key);
		if (kept) {
			if (!this.#foldAllowed(model, kept.foldedAtSeq, kept.epoch)) {
				this.#restoreCommittedHead(kept);
				return;
			}
		} else {
			const persisted = this.#host.persistedHead(model);
			if (persisted && !this.#foldAllowed(model, this.#persistedFoldedAtSeq(persisted), persisted.epoch)) {
				this.#adoptPersistedHead(persisted);
				return;
			}
		}
		this.#headModelKey = undefined;
		this.#forgetHeldRender();
		this.#headDrift = true;
	}

	/**
	 * Record a mid-session tool command mount delta for the model. Non-MCP mount
	 * churn remains notice-only, leaving the system prompt and provider cache
	 * prefix byte-stable; mounted MCP route changes additionally rebuild the
	 * global route guidance through the applied-tool signature. The delta is NOT
	 * steered immediately — a steered notice landing at a run's stop boundary
	 * (or while the session is idle) forces an unsolicited extra assistant turn
	 * — so it is coalesced into {@link #pendingToolCommandMountDelta} and rides along
	 * with the next prompt (usage stays one `<tool> --help` away).
	 * Full docs join the system prompt opportunistically on a rebuild. Names are
	 * presented command names: `previous` comes from {@link #livePresentedMounts} at
	 * apply start, and the live result becomes the new {@link #presentedMounts}.
	 */
	#notifyToolCommandMountDelta(previous: ReadonlyMap<string, readonly string[]>): void {
		if (!this.#toolCommands) return;
		const current = this.#collectPresentedMounts();
		this.#presentedMounts = current;
		const addedNames = [...current.keys()].filter(name => !previous.has(name));
		const removedNames = [...previous.keys()].filter(name => !current.has(name));
		if (addedNames.length === 0 && removedNames.length === 0) return;
		// Coalesce against the unannounced delta: an unmount cancels a pending
		// mount the model never learned about, and a remount cancels a pending
		// unmount.
		this.#pendingToolCommandMountDelta = coalesceNameDelta(
			this.#pendingToolCommandMountDelta,
			addedNames,
			removedNames,
		);
		if (cfgStartupQuiet.get(this.#host.settings) || !cfgToolsCommandNotices.get(this.#host.settings)) return;
		// The startup connect reports its servers itself ("MCP finished …"): their first mounts are no change to announce.
		const isStartupMount = (members: readonly string[] | undefined): boolean =>
			members !== undefined && members.every(member => this.#host.mcpStartupMount(member));
		const shownAdded = addedNames.filter(name => !isStartupMount(current.get(name)));
		const shownRemoved = removedNames.filter(name => !isStartupMount(previous.get(name)));
		if (shownAdded.length === 0 && shownRemoved.length === 0) return;
		const parts: string[] = [];
		if (shownAdded.length > 0) parts.push(`added ${shownAdded.join(", ")}`);
		if (shownRemoved.length > 0) parts.push(`removed ${shownRemoved.join(", ")}`);
		this.#host.emitNotice("info", `Tool commands: ${parts.join("; ")}`, "toolCommands");
	}

	/**
	 * Forget the announced-mount baseline for a replaced transcript. Called when
	 * session history is swapped wholesale (`/new`, `switchSession`, `branch`): the
	 * previous transcript's persisted notices no longer apply, so the next notice
	 * re-seeds from the new history and a tool reconnecting into it announces
	 * again.
	 *
	 * The pending delta is deliberately preserved: it holds mounts that are still
	 * live but not yet delivered to the model, and `branch()` does not rebuild the
	 * base system prompt, so dropping it would leave the branched transcript
	 * unaware of a still-mounted command that no later refresh would re-queue.
	 */
	resetAnnouncedMounts(): void {
		this.#announcedMounts.clear();
		this.#announcedMountsSeeded = false;
	}

	/**
	 * Seed {@link #announcedMounts} from persisted mount notices the first time a
	 * notice is consumed. On resume the in-memory mount set is rebuilt from
	 * scratch, so without replaying history every already-announced tool command
	 * would look freshly mounted and re-announce.
	 */
	#ensureAnnouncedMountsSeeded(): void {
		if (this.#announcedMountsSeeded) return;
		this.#announcedMountsSeeded = true;
		for (const message of this.#host.agent.state.messages) {
			if (message.role !== "custom" || message.customType !== TOOL_COMMAND_MOUNT_NOTICE_MESSAGE_TYPE) continue;
			const details = message.details;
			if (
				isRecord(details) &&
				Array.isArray(details.added) &&
				details.added.every(name => typeof name === "string") &&
				Array.isArray(details.removed) &&
				details.removed.every(name => typeof name === "string")
			) {
				for (const name of details.added) this.#announcedMounts.add(name);
				for (const name of details.removed) this.#announcedMounts.delete(name);
				continue;
			}
			for (const [change, name] of legacyMountNoticeLines(message)) {
				if (change === "added") this.#announcedMounts.add(name);
				else this.#announcedMounts.delete(name);
			}
		}
	}

	/**
	 * The hidden notice for a held roster change: tools enabled since the committed head (callable
	 * once a fold declares them), tools no longer enabled (refused when called), declared tools whose
	 * parameters changed, and what an earlier notice said that no longer holds (a removed tool enabled
	 * again). Derived from the committed head, the live roster and the last notice, and told once per
	 * difference.
	 */
	takePendingToolRosterNotice(): CustomMessage<ToolRosterNoticeDetails> | undefined {
		const head = this.#currentHead();
		if (!head) return undefined;
		// Held drift a fold may now absorb (a forced event since, a cold cache) folds before this
		// request's model call: it declares the live roster itself, so there is nothing to tell.
		if (this.#headDrift && this.#headFoldAllowed(false)) return undefined;
		const declared = new Set(head.activeToolNames);
		const liveTools = this.#host.agent.state.tools;
		const live = liveTools.map(tool => tool.name);
		const liveSet = new Set(live);
		const added = live.filter(name => !declared.has(name));
		// Calls are checked against the live schema while the model still sees the declared one.
		const changed = liveTools
			.filter(tool => {
				const declaredHash = head.parameterHashes.get(tool.name);
				return declaredHash !== undefined && declaredHash !== parameterHash(tool);
			})
			.map(tool => tool.name);
		const advertised = this.#rosterAdvertised;
		// A tool announced as enabled and disabled again before a fold is withdrawn like a declared one.
		const removed = [
			...head.activeToolNames.filter(name => !liveSet.has(name)),
			...advertised.added.filter(name => !liveSet.has(name) && !declared.has(name)),
		];
		if (
			samePromptBlocks(added, advertised.added) &&
			samePromptBlocks(removed, advertised.removed) &&
			samePromptBlocks(changed, advertised.changed)
		) {
			return undefined;
		}
		const changedSet = new Set(changed);
		const restored = [...advertised.removed, ...advertised.changed].filter(
			(name, index, names) =>
				names.indexOf(name) === index && declared.has(name) && liveSet.has(name) && !changedSet.has(name),
		);
		this.#rosterAdvertised = { added, removed, changed };
		if (added.length === 0 && removed.length === 0 && changed.length === 0 && restored.length === 0) {
			return undefined;
		}
		return {
			role: "custom",
			customType: TOOL_ROSTER_NOTICE_MESSAGE_TYPE,
			content: prompt.render(toolRosterNoticePrompt, {
				added: added.length > 0 ? added.join(", ") : undefined,
				removed: removed.length > 0 ? removed.join(", ") : undefined,
				changed: changed.length > 0 ? changed.join(", ") : undefined,
				restored: restored.length > 0 ? restored.join(", ") : undefined,
			}),
			details: { added, removed, changed, ...(restored.length > 0 ? { restored } : {}) },
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		};
	}

	/**
	 * The notices a request's context lacks, given its custom messages `byType` and its enabled tool names, each built
	 * from the messages of its own kind: what changed since the committed head in the eval preludes, the MCP server
	 * instructions, the session's and discovered agents and the per-call models, and
	 * - on a prefix-bound model, the whole current system prompt where the model holds an earlier one
	 *   ({@link #promptChangeNotice}); `preview` is the prompt a staged input asks for, and the base it was built from;
	 * - on every other model, the skills ({@link takeSkillNotice}), the settings a held change withholds
	 *   ({@link takeSettingsNotice}) and each instruction section whose live text differs.
	 * The prompt carries most of them before its message; a request whose context lost one since (a compaction between
	 * tool calls), or that a change since leaves untold, gets it here.
	 */
	missingContextNotices(
		byType: CustomMessagesByType = customMessagesByType(this.#host.agent.state.messages),
		enabledToolNames: readonly string[] = this.getEnabledToolNames(),
		preview?: { readonly systemPrompt: string[]; readonly baseSystemPrompt: string[] },
	): CustomMessage[] {
		const model = this.#host.model();
		const prefixBound = model !== undefined && isAppendOnlyModel(model);
		const notices: (CustomMessage | undefined)[] = [
			prefixBound
				? this.#promptChangeNotice(customMessagesOf(byType, SYSTEM_PROMPT_NOTICE_MESSAGE_TYPE), preview)
				: undefined,
			this.takeEvalPreludeNotice(customMessagesOf(byType, EVAL_PRELUDE_NOTICE_MESSAGE_TYPE)),
			this.takeMcpInstructionsNotice(customMessagesOf(byType, MCP_INSTRUCTIONS_NOTICE_MESSAGE_TYPE)),
			this.takeSessionAgentNotice(customMessagesOf(byType, SESSION_AGENT_NOTICE_TYPE)),
			this.takeTaskAgentNotice(customMessagesOf(byType, TASK_AGENT_NOTICE_MESSAGE_TYPE), enabledToolNames),
			this.takePerCallModelNotice(customMessagesOf(byType, PER_CALL_MODEL_NOTICE_MESSAGE_TYPE), enabledToolNames),
		];
		if (!prefixBound) {
			notices.push(
				this.takeSkillNotice(customMessagesOf(byType, SKILL_NOTICE_MESSAGE_TYPE)),
				this.takeSettingsNotice(customMessagesOf(byType, SETTINGS_NOTICE_MESSAGE_TYPE)),
				...this.#instructionSectionNotices(customMessagesOf(byType, INSTRUCTION_SECTION_NOTICE_MESSAGE_TYPE)),
			);
		}
		return notices.filter(notice => notice !== undefined);
	}

	/** `blocks` as the session store keeps them: a head read back from it holds this text. */
	#stored(blocks: readonly string[]): readonly string[] {
		const mask = this.#host.sessionManager.storeMask();
		return mask ? blocks.map(block => mask.maskText(block)) : blocks;
	}

	/** Whether two prompts are the same but for what the session store masks. */
	#samePrompt(left: readonly string[], right: readonly string[]): boolean {
		return samePromptBlocks(left, right) || samePromptBlocks(this.#stored(left), this.#stored(right));
	}

	/** What a notice names `head` by: the hash of its prompt as stored, which a resumed process reads back. */
	#headId(head: CommittedHead): string {
		const known = this.#headIds.get(head);
		if (known !== undefined) return known;
		const id = systemPromptHash(this.#stored(head.systemPrompt));
		this.#headIds.set(head, id);
		return id;
	}

	/** Whether the next request's fold declares the live state itself, so a notice of it would have nothing to tell. */
	#foldPending(): boolean {
		return this.#headDrift && this.#headFoldAllowed(false);
	}

	/**
	 * The message giving a prefix-bound model the whole current system prompt, where the one it was last given is
	 * another: the newest such message after its head, else the head's own. The head's bytes stay, so the reasoning
	 * after them does. The current prompt is the turn's, or `preview`'s, on the live build of the base where that
	 * differs from the committed one.
	 */
	#promptChangeNotice(
		told: readonly CustomMessage[],
		preview: { readonly systemPrompt: string[]; readonly baseSystemPrompt: string[] } | undefined,
	): CustomMessage<PromptChangeDetails> | undefined {
		const head = this.#currentHead();
		if (!head || head.modelKey !== this.#modelKey() || !this.#headSent(head) || this.#foldPending()) return undefined;
		const turnPrompt = preview?.systemPrompt ?? this.#turnPrompt;
		const base = preview?.baseSystemPrompt ?? this.baseOfSystemPrompt(turnPrompt);
		const live = this.#heldRender?.built.systemPrompt;
		const current = (live && replaceBlockRun(turnPrompt, base, live)) ?? turnPrompt;
		const id = this.#headId(head);
		const epoch = head.epoch ?? "";
		let known = id;
		for (const message of told) {
			const details = promptChangeDetails(message);
			if (details?.modelKey === head.modelKey && details.head === id && details.epoch === epoch) {
				known = details.promptHash;
			}
		}
		const promptHash = systemPromptHash(this.#stored(current));
		if (promptHash === known) return undefined;
		return {
			role: "custom",
			customType: SYSTEM_PROMPT_NOTICE_MESSAGE_TYPE,
			content: prompt.render(systemPromptChangePrompt, { text: current.join("\n\n") }),
			details: { modelKey: head.modelKey, head: id, epoch, promptHash },
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		};
	}

	/**
	 * What the live build differs in from `head`'s base in its instruction sections ({@link changedSections}), by
	 * section, but for the skills and the MCP server instructions, which have notices of their own, and for what
	 * differs only in what the session store masks.
	 */
	#heldSectionChanges(head: CommittedHead): ReadonlyMap<string, PromptSectionChange> {
		const render = this.#heldRender;
		if (!render) return new Map();
		const read = this.#heldSections;
		if (read?.base === head.base && read.render === render) return read.changes;
		const live = render.built.systemPrompt;
		const byKey = (changes: PromptSectionChange[]) =>
			new Map(changes.map(change => [promptSectionKey(change), change] as const));
		const changes = byKey(changedSections(head.base, live));
		const base = this.#stored(head.base);
		const stored = base === head.base ? changes : byKey(changedSections(base, this.#stored(live)));
		for (const [key, change] of changes) {
			const told =
				change.kind === "skills" ||
				(change.kind === "heading" && change.name.split(HEADING_PATH_SEPARATOR).includes(MCP_INSTRUCTIONS_HEADING));
			if (told || !stored.has(key)) changes.delete(key);
		}
		this.#heldSections = { base: head.base, render, changes };
		return changes;
	}

	/**
	 * The instruction-section notices a request lacks, given those its context holds (`told`). For each section (a
	 * section of the appended text, a context file, a rules block), the model was last told its text in the committed
	 * head, overlaid by the newest notice of that section in the context that puts that head right. Where that differs
	 * from the section's live text, one notice gives the live text (`changed`, `added`, `removed`), or tells the section
	 * `reverted` where the live text is the head's own again; where it is the same, none.
	 */
	#instructionSectionNotices(told: readonly AgentMessage[]): CustomMessage<InstructionSectionNoticeDetails>[] {
		const head = this.#currentHead();
		if (!head || (!this.#heldRender && told.length === 0) || this.#foldPending()) return [];
		const id = this.#headId(head);
		const changes = this.#heldSectionChanges(head);
		const given = toldSections(told, id);
		const notices: CustomMessage<InstructionSectionNoticeDetails>[] = [];
		for (const [key, change] of changes) {
			const newest = given.get(key);
			if (newest && tellsSectionAsDue(newest, change)) continue;
			notices.push(instructionSectionNotice(id, change, change.change, change.text));
		}
		for (const [key, newest] of given) {
			if (changes.has(key) || tellsSectionAsDue(newest, undefined)) continue;
			notices.push(instructionSectionNotice(id, newest, "reverted", undefined));
		}
		return notices;
	}

	/**
	 * The instruction-section notices a side request (`/btw`, handoff, remote compaction) lacks, given the messages in
	 * its snapshot: the same live texts {@link #instructionSectionNotices} tells the main loop. Empty on prefix-bound
	 * models, which are told of a change by the whole prompt ({@link #promptChangeNotice}).
	 */
	missingInstructionSectionNotices(messages: readonly AgentMessage[]): CustomMessage[] {
		const model = this.#host.model();
		if (model && isAppendOnlyModel(model)) return [];
		return this.#instructionSectionNotices(
			messages.filter(
				message => message.role === "custom" && message.customType === INSTRUCTION_SECTION_NOTICE_MESSAGE_TYPE,
			),
		);
	}

	/**
	 * Plain-text instruction-section notices a compaction request lacks, given the messages it summarizes: rendered
	 * from {@link missingInstructionSectionNotices} for requests that carry extra instructions outside the message
	 * prefix (Anthropic on-demand compaction, which must keep the summarized prefix byte-identical to what live
	 * requests sent).
	 */
	missingInstructionSectionNoticeTexts(messages: readonly AgentMessage[]): string[] {
		return this.missingInstructionSectionNotices(messages)
			.map(notice => (typeof notice.content === "string" ? notice.content : ""))
			.filter(text => text.length > 0);
	}

	/**
	 * `messages`, a request's context, without the notices that put right another head than the one it sends: of a
	 * head a fold replaced since, or of another model or context epoch. The request's head carries the current texts,
	 * and the fold wrote the whole prompt anyway, so leaving them out costs no cache write. The transcript keeps them;
	 * `messages` itself is not changed, and is returned as it is when it holds no such notice.
	 */
	withoutReleasedSectionNotices(messages: AgentMessage[]): AgentMessage[] {
		const head = this.#currentHead();
		const released = (message: AgentMessage): boolean => {
			if (message.role !== "custom") return false;
			switch (message.customType) {
				case INSTRUCTION_SECTION_NOTICE_MESSAGE_TYPE:
					return !head || instructionSectionNoticeDetails(message)?.head !== this.#headId(head);
				case SETTINGS_NOTICE_MESSAGE_TYPE:
					return !head || settingsNoticeDetails(message)?.head !== this.#headId(head);
				case SYSTEM_PROMPT_NOTICE_MESSAGE_TYPE: {
					const details = promptChangeDetails(message);
					return (
						!head ||
						details?.modelKey !== head.modelKey ||
						details.epoch !== (head.epoch ?? "") ||
						details.head !== this.#headId(head)
					);
				}
				default:
					return false;
			}
		};
		return messages.some(released) ? messages.filter(message => !released(message)) : messages;
	}

	/**
	 * The hidden notice of the settings the committed head was rendered with that have another value now: each with
	 * the value the model was told of it (a credential's values withheld), and when the head follows at the latest.
	 * Gives only what changed since the last such notice of that head in `messages`, also once a setting is set back
	 * and nothing is held any more. The tools the change takes away or brings are the roster notice's
	 * ({@link takePendingToolRosterNotice}). None on a prefix-bound model, which gets the whole prompt instead.
	 */
	takeSettingsNotice(
		messages: readonly AgentMessage[] = this.#host.agent.state.messages,
	): CustomMessage<SettingsNoticeDetails> | undefined {
		const model = this.#host.model();
		const head = this.#currentHead();
		if (!model || isAppendOnlyModel(model) || !head || head.settingsRead.size === 0 || this.#foldPending()) {
			return undefined;
		}
		const id = this.#headId(head);
		const named = new Set<string>();
		const told = new Map<string, unknown>();
		for (const message of messages) {
			if (message.role !== "custom" || message.customType !== SETTINGS_NOTICE_MESSAGE_TYPE) continue;
			const details = settingsNoticeDetails(message);
			if (details?.head !== id) continue;
			for (const setting of details.settings) named.add(setting);
			for (const { id: setting, value } of details.values) told.set(setting, value);
		}
		const changes: SettingChangeView[] = [];
		const values: HeldSettingRecord[] = [];
		for (const [setting, built] of head.settingsRead) {
			const isNamed = named.has(setting.id);
			// Nothing held: the head renders the same under the value now, so only a notice can be wrong about it.
			if (!isNamed && !this.#headDrift) continue;
			// No notice records a credential's value, so a second change of one cannot be seen.
			if (isNamed && setting.isCredential) continue;
			const value = setting.get(this.#host.settings);
			const known = told.has(setting.id) ? told.get(setting.id) : built;
			if (settingValuesEqual(value, known)) continue;
			changes.push(settingChangeView(setting, known, value));
			if (!setting.isCredential) values.push(heldSettingRecord(setting, value));
		}
		if (changes.length === 0) return undefined;
		return {
			role: "custom",
			customType: SETTINGS_NOTICE_MESSAGE_TYPE,
			content: prompt.render(settingsNoticePrompt, {
				changes,
				released: !this.#headDrift,
				rebuildBy: this.#rebuildBy(head),
			}),
			details: { head: id, settings: changes.map(change => change.id), values },
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		};
	}

	/** When `head`'s held change folds at the latest; undefined while it has no such time. */
	#rebuildBy(head: CommittedHead): string | undefined {
		const since = this.#heldSince.get(head.modelKey);
		return since === undefined ? undefined : new Date(since + WITHHELD_CHANGE_MAX_AGE_MS).toISOString();
	}

	/**
	 * Why a call to `name` is refused: a settings change took the tool away, and the committed head still lists it. It
	 * names each setting its gate read that has another value now, from the value before the change; with more than one,
	 * each moved a gate the tool needs, so it says the tool is disabled by one of them. Undefined for every other tool.
	 */
	heldToolRefusal(name: string): string | undefined {
		const bareName = resolveToolWireName(this.#toolRegistry, name)?.name ?? name;
		const gates = this.#gatedOff.get(bareName);
		const head = this.#currentHead();
		if (!gates || !head || this.getEnabledToolNames().includes(bareName)) return undefined;
		const inToolList =
			head.activeToolNames.includes(bareName) || head.wire?.tools.some(tool => tool.name === bareName) === true;
		if (!inToolList && !head.toolCommandNames.has(bareName)) return undefined;
		const changes: SettingChangeView[] = [];
		for (const [setting, previous] of gates) {
			const value = setting.get(this.#host.settings);
			if (!settingValuesEqual(value, previous)) changes.push(settingChangeView(setting, previous, value));
		}
		return prompt.render(heldToolRefusalPrompt, {
			tool: bareName,
			changes,
			inToolList,
			rebuildBy: this.#rebuildBy(head),
		});
	}

	/**
	 * Builds the hidden notice reconciling the eval preludes the model knows with
	 * the live set. Delivered with the next user prompt instead of rebuilding the
	 * system prompt, so toggling `/computer` mid-session keeps the provider
	 * cache prefix intact.
	 *
	 * Known preludes are the committed base snapshot, then every prelude notice
	 * still in context (`messages`, the agent's own unless given), applied in order. Deriving this from the transcript
	 * rather than tracked state stays truthful across base rebuilds (which absorb
	 * the live set), compaction (which drops old notices), and resume.
	 */
	takeEvalPreludeNotice(
		messages: readonly AgentMessage[] = this.#host.agent.state.messages,
	): CustomMessage<EvalPreludeNoticeDetails> | undefined {
		const base = this.#baseSystemPrompt.join("\n\n");
		const known = new Map(this.#promptSurface.evalPreludes.map(definition => [definition.name, base]));
		for (const message of messages) {
			if (message.role !== "custom" || message.customType !== EVAL_PRELUDE_NOTICE_MESSAGE_TYPE) continue;
			const details = message.details;
			if (!isRecord(details) || !Array.isArray(details.added) || !Array.isArray(details.removed)) continue;
			for (const name of details.added) if (typeof name === "string") known.set(name, String(message.content));
			for (const name of details.removed) if (typeof name === "string") known.delete(name);
		}
		const live = this.#host.evalPreludes();
		const liveNames = new Set(live.map(definition => definition.name));
		const added = live.filter(
			definition =>
				!known.has(definition.name) ||
				(Boolean(definition.guidance) && !known.get(definition.name)?.includes(definition.guidance!.trim())),
		);
		const removed = [...known.keys()].filter(name => !liveNames.has(name));
		if (added.length === 0 && removed.length === 0) return undefined;
		// Topic docs are served through `read`; sessions without it get them inline,
		// matching the eval description's `inlineTopics` fallback.
		const canRead = this.getActiveToolNames().includes("read");
		const entries = added.map(definition => ({
			name: definition.name,
			summary: evalPreludeSummary(definition),
			firstCall: canRead && Boolean(definition.firstCallDocumentation?.trim()),
		}));
		return {
			role: "custom",
			customType: EVAL_PRELUDE_NOTICE_MESSAGE_TYPE,
			content: prompt.render(evalPreludeNoticePrompt, {
				added: entries,
				anyFirstCall: entries.some(entry => entry.firstCall),
				removed,
				canRead,
				sections: added.flatMap(definition => [
					...(canRead ? [] : [definition.documentation.trim()]),
					...(definition.guidance ? [definition.guidance.trim()] : []),
				]),
			}),
			details: { added: added.map(definition => definition.name), removed },
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		};
	}

	/**
	 * Builds the hidden notice of MCP server instructions the live servers send that the
	 * model has not seen: new or changed instructions in full, and servers whose
	 * instructions were withdrawn. Mid-session the system prompt's instructions section
	 * stays byte-stable, so a server mounted or reconnected after the conversation
	 * started is announced here. Known instructions are the committed base snapshot,
	 * then every such notice still in context, applied in order, as in
	 * {@link takeEvalPreludeNotice}.
	 */
	takeMcpInstructionsNotice(
		messages: readonly AgentMessage[] = this.#host.agent.state.messages,
	): CustomMessage<McpInstructionsNoticeDetails> | undefined {
		const known = new Map(this.#promptSurface.mcpInstructions);
		for (const message of messages) {
			if (message.role !== "custom" || message.customType !== MCP_INSTRUCTIONS_NOTICE_MESSAGE_TYPE) continue;
			const details = message.details;
			if (!isRecord(details) || !Array.isArray(details.announced) || !Array.isArray(details.removed)) continue;
			for (const entry of details.announced) {
				if (isRecord(entry) && typeof entry.server === "string" && typeof entry.instructions === "string") {
					known.set(entry.server, entry.instructions);
				}
			}
			for (const server of details.removed) if (typeof server === "string") known.delete(server);
		}
		const live = this.#getMcpServerInstructions?.() ?? new Map<string, string>();
		const announced = [...live]
			.filter(([server, instructions]) => known.get(server) !== instructions)
			.map(([server, instructions]) => ({ server, instructions }));
		const removed = [...known.keys()].filter(server => !live.has(server));
		if (announced.length === 0 && removed.length === 0) return undefined;
		return {
			role: "custom",
			customType: MCP_INSTRUCTIONS_NOTICE_MESSAGE_TYPE,
			content: prompt.render(mcpInstructionsNoticePrompt, { announced, removed }),
			details: { announced, removed },
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		};
	}

	/**
	 * Hidden notices for the tool-surface changes committed since the last delivery,
	 * for the run's step boundary: a tool call that mounted an MCP server (or a server
	 * that connected mid-run) is explained before the next model call rather than with
	 * the next user prompt. Same message types as the user-prompt path, so nothing is
	 * announced twice. Empty when no tool-surface apply ran since the last call.
	 */
	takeStepNotices(): CustomMessage[] {
		if (!this.#stepNoticesDue) return [];
		this.#stepNoticesDue = false;
		const baseDelivered = this.#turnSystemPromptOverride === undefined;
		const mount = this.#projectPendingToolCommandMountNotice(baseDelivered, baseDelivered);
		if (mount) this.#consumeToolCommandMountProjection(mount);
		const notices: Array<CustomMessage | undefined> = [
			mount?.notice,
			this.takePendingToolRosterNotice(),
			this.takeEvalPreludeNotice(),
			this.takeMcpInstructionsNotice(),
		];
		return notices.filter(notice => notice !== undefined);
	}

	/** Preludes with a first-call guide that this conversation has called; cleared when the conversation changes. */
	#evalPreludesCalled = new Set<string>();
	#evalPreludeGuideHits = new Map<string, { index: number; message: CustomMessage; content: string; guide: string }>();

	noteEvalPreludeCall(name: string): void {
		this.#evalPreludesCalled.add(name);
	}

	clearEvalPreludeCalls(): void {
		this.#evalPreludesCalled.clear();
		this.#evalPreludeGuideHits.clear();
	}

	/**
	 * Builds the hidden message carrying the first-call guide of each prelude
	 * this conversation has called, unless a guide message still in context
	 * holds that guide whole. Like {@link takeEvalPreludeNotice}, what was sent
	 * is read from the transcript's own typed messages, never from tool output
	 * or a delivery flag: a message the loop discarded, or a compaction, rewind
	 * or shake that dropped or shortened a guide, sends it again at the next
	 * delivery point, and a resumed session does not repeat it.
	 */
	takeEvalPreludeGuide(): CustomMessage<EvalPreludeGuideDetails> | undefined {
		const called = this.#evalPreludesCalled;
		if (called.size === 0 || !this.getActiveToolNames().includes("read")) return undefined;
		const messages = this.#host.agent.state.messages;
		const definitions = this.#host.evalPreludes();
		const guides: Array<{ name: string; guide: string }> = [];
		for (const definition of definitions) {
			const guide = called.has(definition.name) ? definition.firstCallDocumentation?.trim() : undefined;
			if (!guide) continue;
			const hit = this.#evalPreludeGuideHits.get(definition.name);
			if (
				hit &&
				messages[hit.index] === hit.message &&
				hit.message.customType === EVAL_PRELUDE_GUIDE_MESSAGE_TYPE &&
				hit.message.content === hit.content &&
				hit.guide === guide
			) {
				continue;
			}
			let found = false;
			for (let index = messages.length - 1; index >= 0; index--) {
				const message = messages[index];
				if (message.role !== "custom" || message.customType !== EVAL_PRELUDE_GUIDE_MESSAGE_TYPE) continue;
				const details = message.details;
				if (!isRecord(details) || !Array.isArray(details.names) || !details.names.includes(definition.name))
					continue;
				const expected = details.names.flatMap(name => {
					const prelude = definitions.find(candidate => candidate.name === name);
					const text = prelude?.firstCallDocumentation?.trim();
					return prelude && text ? [{ name: prelude.name, guide: text }] : [];
				});
				if (expected.length !== details.names.length) continue;
				const content = prompt.render(evalPreludeGuidePrompt, { guides: expected });
				if (message.content !== content) continue;
				this.#evalPreludeGuideHits.set(definition.name, { index, message, content, guide });
				found = true;
				break;
			}
			if (!found) {
				this.#evalPreludeGuideHits.delete(definition.name);
				guides.push({ name: definition.name, guide });
			}
		}
		if (guides.length === 0) return undefined;
		return {
			role: "custom",
			customType: EVAL_PRELUDE_GUIDE_MESSAGE_TYPE,
			content: prompt.render(evalPreludeGuidePrompt, { guides }),
			details: { names: guides.map(guide => guide.name) },
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		};
	}

	/**
	 * Builds the hidden notice reconciling the user-tagged model agents the task
	 * description advertises with the live set. Delivered with the next user
	 * prompt instead of rewriting the task description, so tagging a model
	 * mid-session keeps the provider cache prefix intact.
	 *
	 * Known agents are the committed base snapshot, then every agent notice still
	 * in context, applied in order ({@link #agentRosterNotice}) — mirroring {@link takeEvalPreludeNotice}.
	 */
	takeSessionAgentNotice(
		messages: Iterable<AgentMessage> = this.#host.agent.state.messages,
		only?: ReadonlySet<string>,
	): CustomMessage<AgentNoticeDetails> | undefined {
		// Queued-mention callers pass messages queued ahead of their prompt plus an `only` filter;
		// context-derived callers pass the context slice alone with no `only` filter.
		const history = only ? [...this.#host.agent.state.messages, ...messages] : messages;
		return this.#agentRosterNotice(
			SESSION_AGENT_NOTICE_TYPE,
			sessionAgentNoticePrompt,
			this.#promptSurface.sessionAgents,
			this.#host.sessionAgents(),
			history,
			only,
		);
	}

	/** A withdrawable input carries only the new aliases it can authorize. */
	previewSessionAgentNotice(agents: readonly AgentDefinition[]): CustomMessage<AgentNoticeDetails> | undefined {
		if (agents.length === 0) return undefined;
		return this.#agentRosterNotice(SESSION_AGENT_NOTICE_TYPE, sessionAgentNoticePrompt, [], agents, []);
	}

	/**
	 * Builds the hidden notice reconciling the discovered agents the task
	 * description advertises with the latest discovery scan. Delivered with the
	 * next user prompt instead of rewriting the task description, so a rescan
	 * mid-session (an agent file added through the agents hub, a plugin reload)
	 * keeps the provider cache prefix intact. Spawning reads its own fresh scan,
	 * so a new agent works before and after the notice. Only the task
	 * description lists them, so a session without the task tool gets none.
	 *
	 * Known agents are the committed base snapshot, then every such notice still
	 * in context, applied in order ({@link #agentRosterNotice}).
	 */
	takeTaskAgentNotice(
		messages: readonly AgentMessage[] = this.#host.agent.state.messages,
		enabledToolNames: readonly string[] = this.getEnabledToolNames(),
	): CustomMessage<AgentNoticeDetails> | undefined {
		if (!enabledToolNames.includes("task") || this.#foldPending()) return undefined;
		const committed = this.#promptSurface.discoveredAgents;
		const live = publishedAgentDiscovery(this.#host.sessionManager.getCwd(), this.#host.effectiveExtensionRoots());
		// Without a committed scan the description lists the latest one itself.
		if (!committed || !live) return undefined;
		return this.#agentRosterNotice(TASK_AGENT_NOTICE_MESSAGE_TYPE, taskAgentNoticePrompt, committed, live, messages);
	}

	/**
	 * The hidden `customType` notice of what `live` changes in the agents the model knows: `committed`, then what
	 * every `customType` notice in `messages` listed and withdrew, in order. Both sides keep only the agents the
	 * session may spawn now ({@link spawnableAgents}), as the task description lists them, so an agent the settings
	 * disable is never announced. An agent whose description
	 * changed is listed again with the new one, since the model picks agents by it. `template` renders the notice.
	 */
	#agentRosterNotice(
		customType: string,
		template: string,
		committed: readonly AgentDefinition[],
		live: readonly AgentDefinition[],
		messages: Iterable<AgentMessage>,
		only?: ReadonlySet<string>,
	): CustomMessage<AgentNoticeDetails> | undefined {
		const disabledAgents = cfgTaskDisabledAgents.get(this.#host.settings);
		const policy = resolveSpawnPolicy(this.#host.sessionSpawns());
		// Each agent the model knows, with the description it was given: undefined when an older notice listed it.
		const known = new Map<string, string | undefined>(
			spawnableAgents(committed, disabledAgents, policy).map(agent => [agent.name, agent.description]),
		);
		for (const message of messages) {
			if (message.role !== "custom" || message.customType !== customType) continue;
			const details = message.details;
			if (!isRecord(details) || !Array.isArray(details.added) || !Array.isArray(details.removed)) continue;
			const descriptions: Record<string, unknown> = isRecord(details.descriptions) ? details.descriptions : {};
			for (const name of details.added) {
				if (typeof name !== "string") continue;
				const description = descriptions[name];
				known.set(name, typeof description === "string" ? description : known.get(name));
			}
			for (const name of details.removed) if (typeof name === "string") known.delete(name);
		}
		const delta = listingDelta(known, spawnableAgents(live, disabledAgents, policy));
		const added = only ? delta.added.filter(agent => only.has(agent.name)) : delta.added;
		const updated = only ? delta.updated.filter(agent => only.has(agent.name)) : delta.updated;
		const removed = only ? [] : delta.removed;
		if (added.length === 0 && updated.length === 0 && removed.length === 0) return undefined;
		const entry = (agent: AgentDefinition) => ({ name: agent.name, description: agent.description });
		const announced = [...added, ...updated];
		return {
			role: "custom",
			customType,
			content: prompt.render(template, { added: added.map(entry), updated: updated.map(entry), removed }),
			details: {
				added: announced.map(agent => agent.name),
				removed,
				descriptions: Object.fromEntries(announced.map(agent => [agent.name, agent.description])),
			},
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		};
	}

	/**
	 * Builds the hidden notice restating the per-call models the task and eval
	 * descriptions approve, when the live approvals differ from the ones the
	 * model last read: the committed base snapshot, or the newest such notice
	 * still in context. Delivered with the next user prompt instead of rewriting
	 * the descriptions, so an operator's role or allowlist edit mid-session keeps
	 * the provider cache prefix intact. The list is restated whole because roles,
	 * allowlist and the own-model clause change together; a notice that a later
	 * rebuild outdated costs at most one restatement of what the descriptions list.
	 * A session with no task or eval tool that lists them gets none.
	 */
	takePerCallModelNotice(
		messages: readonly AgentMessage[] = this.#host.agent.state.messages,
		enabledToolNames: readonly string[] = this.getEnabledToolNames(),
	): CustomMessage<PerCallModelAdvertisement> | undefined {
		let known = this.#promptSurface.perCallModels;
		// Without a committed snapshot the descriptions list the live approvals themselves.
		if (!known || !this.#perCallModelsAdvertised(enabledToolNames) || this.#foldPending()) return undefined;
		for (const message of messages) {
			if (message.role !== "custom" || message.customType !== PER_CALL_MODEL_NOTICE_MESSAGE_TYPE) continue;
			if (isPerCallModelAdvertisement(message.details)) known = message.details;
		}
		const live = getPerCallModelAdvertisement(this.#host.settings, this.#host.model(), this.#host.modelRegistry);
		if (Bun.deepEquals(live, known)) return undefined;
		return {
			role: "custom",
			customType: PER_CALL_MODEL_NOTICE_MESSAGE_TYPE,
			content: prompt.render(perCallModelNoticePrompt, { ...live }),
			details: live,
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		};
	}

	/**
	 * Builds the hidden notice of skills the live registry has gained, changed or lost since the system
	 * prompt and the notices still in context listed them. A changed description is announced again
	 * because the model routes on it. Gated like the prompt's skill list: `skillful` on and an enabled
	 * tool, top-level or mounted as a command, that reads `skill://`. None on a prefix-bound model, whose
	 * prompt-change message carries the list.
	 */
	takeSkillNotice(
		messages: readonly AgentMessage[] = this.#host.agent.state.messages,
	): CustomMessage<SkillNoticeDetails> | undefined {
		const model = this.#host.model();
		if (model && isAppendOnlyModel(model)) return undefined;
		if (cfgSkillful.get(this.#host.settings) !== true) return undefined;
		if (!this.getEnabledToolNames().some(name => toolReadsSkillUris(this.getToolByName(name)))) return undefined;
		const promptHidden = this.#promptSurface.hiddenSkillNames;
		const known = new Map(
			this.#promptSkills
				.filter(skill => isSkillListed(skill, promptHidden))
				.map(skill => [skill.name, skill.description]),
		);
		for (const message of messages) {
			if (message.role !== "custom" || message.customType !== SKILL_NOTICE_MESSAGE_TYPE) continue;
			const details = message.details;
			if (!isRecord(details) || !Array.isArray(details.announced) || !Array.isArray(details.removed)) continue;
			for (const entry of details.announced) {
				if (isRecord(entry) && typeof entry.name === "string" && typeof entry.description === "string") {
					known.set(entry.name, entry.description);
				}
			}
			for (const name of details.removed) if (typeof name === "string") known.delete(name);
		}
		const live = this.#skills.filter(skill => isSkillListed(skill, this.#hiddenSkillNames));
		const liveNames = new Set(live.map(skill => skill.name));
		const added = live.filter(skill => !known.has(skill.name));
		const updated = live.filter(skill => known.has(skill.name) && known.get(skill.name) !== skill.description);
		// A skill an extension hid is still loadable: hiding it never tells the model it is gone.
		const stillLoadable = new Set(
			this.#skills.filter(skill => this.#hiddenSkillNames.has(skill.name)).map(skill => skill.name),
		);
		const removed = [...known.keys()].filter(name => !liveNames.has(name) && !stillLoadable.has(name));
		if (added.length === 0 && updated.length === 0 && removed.length === 0) return undefined;
		return {
			role: "custom",
			customType: SKILL_NOTICE_MESSAGE_TYPE,
			content: prompt.render(skillNoticePrompt, { added, updated, removed }),
			details: {
				announced: [...added, ...updated].map(({ name, description }) => ({ name, description })),
				removed,
			},
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		};
	}

	/** Previews the hidden tool command mount notice and its rendered-content fingerprint. */
	peekPendingToolCommandMountNotice(options: {
		baseCatalogDelivered: boolean;
		baseRoutesDelivered: boolean;
	}): PendingNoticePreview<ToolCommandMountNoticeDetails> | undefined {
		const projection = this.#projectPendingToolCommandMountNotice(
			options.baseCatalogDelivered,
			options.baseRoutesDelivered,
		);
		if (!projection) return undefined;
		return {
			notice: projection.notice,
			contentKey: this.#toolCommandNoticeContentKey(projection.notice),
		};
	}

	/**
	 * Consumes the mount notice only when its rendered content still matches the
	 * preview included in the context estimate.
	 */
	takePendingToolCommandMountNotice(options: {
		baseCatalogDelivered: boolean;
		baseRoutesDelivered: boolean;
		expectedContentKey: string;
	}): CustomMessage<ToolCommandMountNoticeDetails> | undefined {
		const projection = this.#projectPendingToolCommandMountNotice(
			options.baseCatalogDelivered,
			options.baseRoutesDelivered,
		);
		if (!projection) return undefined;
		const contentMatches = this.#toolCommandNoticeContentKey(projection.notice) === options.expectedContentKey;
		if (!contentMatches) {
			// Changed rendered content can follow mount/catalog changes or a
			// same-named MCP tool reconnect whose schema replacement does not change
			// mount membership or the applied-tool signature.
			// If maintenance delivered a rebuilt base, commit additions carried by
			// that prompt before deferring the remaining notice content.
			if (options.baseCatalogDelivered) this.#recordBasePromptToolCommandAdditions();
			return undefined;
		}
		// A hidden base rebuild can leave the projected notice byte-identical. The
		// exact content was already budgeted, so consume it rather than withholding
		// both the catalog and its availability notice from this request.
		this.#consumeToolCommandMountProjection(projection);
		return projection.notice;
	}

	/** Marks a projected mount delta delivered: the pending delta clears and its mounts count as announced. */
	#consumeToolCommandMountProjection(projection: ToolCommandMountNoticeProjection): void {
		this.#pendingToolCommandMountDelta = undefined;
		this.#announcedMounts = projection.announcedMounts;
	}

	/** Stable fingerprint of a mount notice's rendered text, ignoring its timestamp. */
	#toolCommandNoticeContentKey(notice: CustomMessage<ToolCommandMountNoticeDetails> | undefined): string {
		if (!notice) return "";
		const { content } = notice;
		if (typeof content === "string") return content;
		return content.map(part => (part.type === "text" ? part.text : "")).join("\u0000");
	}

	#recordBasePromptToolCommandAdditions(): void {
		const pending = this.#pendingToolCommandMountDelta;
		if (!pending) return;
		this.#ensureAnnouncedMountsSeeded();
		let changed = false;
		for (const name of pending.added) {
			if (!this.#basePromptToolCommandNames.has(name)) continue;
			pending.added.delete(name);
			this.#announcedMounts.add(name);
			changed = true;
		}
		if (!changed) return;
		this.#pendingToolCommandMountDelta = pending.added.size > 0 || pending.removed.size > 0 ? pending : undefined;
	}

	/**
	 * `baseCatalogDelivered`: the request carries the base prompt's tool-command catalog;
	 * `baseRoutesDelivered`: it carries the base's route lines too, which ride a later block (the
	 * append prompt), so an override can keep one and drop the other.
	 */
	#projectPendingToolCommandMountNotice(
		baseCatalogDelivered: boolean,
		baseRoutesDelivered: boolean,
	): ToolCommandMountNoticeProjection | undefined {
		const pending = this.#pendingToolCommandMountDelta;
		if (!pending) return undefined;
		this.#ensureAnnouncedMountsSeeded();
		const announcedMounts = new Set(this.#announcedMounts);
		// A pending add for a command the outgoing base prompt already lists in its
		// catalog needs no notice line — but only when the final provider prompt
		// still carries that base catalog. A `before_agent_start` replacement that
		// drops the base's first block drops it, so its additions must remain in
		// the notice. Record prompt-carried commands announced here, after the
		// final prompt is known and immediately before delivery. The pending
		// delta remains untouched by rebuilds, letting
		// {@link #notifyToolCommandMountDelta} cancel a mount followed by an unmount before
		// any request is sent (issue #7139 reviews).
		if (baseCatalogDelivered || baseRoutesDelivered) {
			// Route guidance ships in the same request's append prompt: a pending
			// add whose route line the committed base prompt already carries with
			// its catalog summary needs no notice line — the route renders the
			// same name and summary. Deferred MCP discovery is the common path —
			// the post-connect mount lands before the next user turn while the
			// base catalog (which the check above consults) never lists routed
			// tools — so without this check the notice would duplicate every route
			// line verbatim. Three commands keep their notice lines: ones the
			// bounded route projection omits (no shipped route line to lean on),
			// ones whose docs the prompt inlines (their route line has no summary;
			// the notice is what delivers their docs), and ones mounted after the
			// head was committed (the committed head never declared their route).
			for (const name of pending.added) {
				if (
					(baseCatalogDelivered && this.#basePromptToolCommandNames.has(name)) ||
					(baseRoutesDelivered && this.#basePromptRoutedToolCommandNames.has(name))
				) {
					announcedMounts.add(name);
				}
			}
		}
		// Only announce a net change relative to what the model already knows (from
		// this session and persisted history): a re-mount of an already-announced
		// command — the common resume/reconnect case — and an unmount for a command
		// it was never told about are both suppressed, keeping the provider prompt
		// cache prefix byte-stable across resumes.
		const addedNames = [...pending.added].filter(name => !announcedMounts.has(name));
		const removedNames = [...pending.removed].filter(name => announcedMounts.has(name));
		for (const name of addedNames) announcedMounts.add(name);
		for (const name of removedNames) announcedMounts.delete(name);
		if (addedNames.length === 0 && removedNames.length === 0) {
			return { notice: undefined, announcedMounts };
		}
		const summaries = new Map(
			this.#toolCommands ? toolCommandEntries(this.#toolCommands).map(entry => [entry.name, entry.summary]) : [],
		);
		const added = addedNames.map(name => ({ name, summary: summaries.get(name) ?? "" }));
		const removed = removedNames.map(name => ({ name }));
		const docs = this.#toolCommands
			? toolCommandDocsFor(
					this.#toolCommands,
					new Set(addedNames),
					cfgToolsCommandDocs.get(this.#host.settings),
					cfgToolsCommandInline.get(this.#host.settings),
				)
			: "";
		return {
			notice: {
				role: "custom",
				customType: TOOL_COMMAND_MOUNT_NOTICE_MESSAGE_TYPE,
				content: prompt.render(toolCommandMountNoticePrompt, { added, removed, docs }),
				details: { added: addedNames, removed: removedNames },
				attribution: "agent",
				display: false,
				timestamp: Date.now(),
			},
			announcedMounts,
		};
	}

	/** Applies discovery with the cached extension directories and explicit `--skill` entries. */
	async #applyDiscoveredSkills(): Promise<void> {
		const { discovered, skillsSettings } = await this.#discoverSkills();
		// Equal rediscoveries must keep the list whose frozen copy spawned and parked subagents share.
		const skills = discovered.skills;
		if (
			skills.length !== this.#skills.length ||
			!skills.every((skill, index) => Bun.deepEquals(skill, this.#skills[index], true))
		) {
			this.#skills = skills;
		}
		this.#skillWarnings = discovered.warnings;
		this.#skillsSettings = skillsSettings;

		this.#host.processSnapshots?.setSkills(this.#skills);
	}

	/**
	 * Merges extension directories into a fixed inherited snapshot. User-configured
	 * entries keep precedence; the child's contributions can replace provider and
	 * parent-extension entries. Honors the same disablement gates as a full rescan
	 * ({@link SessionTools.#applyDiscoveredSkills} → `loadSkills`): the
	 * master `skills.enabled` flag and `disabledExtensions` entries of the
	 * form `skill:<name>`, so a skill the user disabled cannot re-enter
	 * through this merge. Returns whether any skill was actually added.
	 */
	async #mergeDiscoveredSkillDirectories(extensionDirectories: string[]): Promise<boolean> {
		const skillsSettings = this.#skillsSettings ?? cfgSkills.get(this.#host.settings);
		if (skillsSettings.enabled === false) return false;
		const ignoredSkills = skillsSettings.ignoredSkills ?? [];
		const includeSkills = skillsSettings.includeSkills ?? [];
		const disabledSkillNames = new Set(
			cfgDisabledExtensions
				.get(this.#host.settings)
				.filter(id => id.startsWith("skill:"))
				.map(id => id.slice(6)),
		);
		const matchesIncludePatterns = (name: string): boolean =>
			includeSkills.length === 0 || includeSkills.some(pattern => new Bun.Glob(pattern).match(name));
		const matchesIgnorePatterns = (name: string): boolean =>
			ignoredSkills.some(pattern => new Bun.Glob(pattern).match(name));

		// Rebuild from the pristine inherited snapshot every time rather than
		// merging into the live array: a directory that stops contributing (or
		// a deleted SKILL.md) must drop back out on `/reload-plugins`, exactly
		// as a reloadable session rebuilds from the current discovery result.
		// Captured lazily on the first merge — `#skills` is still the pristine
		// inherited snapshot then, whether that happens at startup or on the
		// first contributing reload.
		this.#inheritedSkillsBase ??= [...this.#skills];
		const base = this.#inheritedSkillsBase;
		const indexByName = new Map<string, number>();
		for (const [index, skill] of base.entries()) indexByName.set(skill.name, index);
		const rebuilt = [...base];
		// First contribution wins among discovered directories (mirrors
		// `loadSkills`'s first-configured-source policy) — for replacements of
		// inherited entries exactly as for newly added names.
		const claimed = new Set<string>();
		// Two discovered directories that are symlinks to the same underlying
		// `SKILL.md`, lacking `name` frontmatter, derive different names from
		// their own directory basenames — `claimed` (by name) would not catch
		// that. Dedup by the resolved real file path too. An inherited entry's
		// real path only blocks a discovered alias under a DIFFERENT name; the
		// same name at the same path is that skill's fresh parse and replaces the
		// inherited copy below, so reloaded metadata is not left stale
		// (PR #9379 review).
		const inheritedNameByRealPath = new Map<string, string>();
		for (const skill of base) {
			const real = await realpathIfExists(skill.filePath);
			if (real !== null) inheritedNameByRealPath.set(real, skill.name);
		}
		const claimedRealPaths = new Set<string>();
		const added: Skill[] = [];
		for (const dir of extensionDirectories) {
			const { skills } = await loadSkillsFromDir({ dir: expandTilde(dir), source: "extension:user" });
			for (const skill of skills) {
				if (disabledSkillNames.has(skill.name)) continue;
				if (matchesIgnorePatterns(skill.name)) continue;
				if (!matchesIncludePatterns(skill.name)) continue;
				if (claimed.has(skill.name)) continue;
				const realFilePath = await realpathIfExists(skill.filePath);
				if (realFilePath !== null) {
					if (claimedRealPaths.has(realFilePath)) continue;
					const inheritedName = inheritedNameByRealPath.get(realFilePath);
					if (inheritedName !== undefined && inheritedName !== skill.name) continue;
					claimedRealPaths.add(realFilePath);
				}
				const existingIndex = indexByName.get(skill.name);
				if (existingIndex !== undefined) {
					// Mirror a full child `loadSkills` pass (extensibility/skills.ts):
					// an inherited `custom:` entry stays (first configured source
					// wins), but an inherited `extension:` entry came from the
					// *parent's* discovery pass — the child's own rescan would only
					// ever see the child's extension directories, so the child's
					// contribution replaces it. Default provider entries are
					// replaced as before.
					if (base[existingIndex].source.startsWith("custom:")) continue;
					rebuilt[existingIndex] = skill;
					claimed.add(skill.name);
					continue;
				}
				claimed.add(skill.name);
				added.push(skill);
			}
		}
		// Match `loadSkills`'s deterministic ordering (extensibility/skills.ts):
		// an appended directory can sort before an inherited entry (e.g. `alpha`
		// appended after inherited `zeta`), so re-sort the merged array rather
		// than leaving the inherited snapshot's order followed by append order.
		const next = [...rebuilt, ...added].sort((a, b) => compareSkillOrder(a.name, a.filePath, b.name, b.filePath));
		// `Skill` carries no body content (loaded on demand via filePath), so
		// identity + description + the frontmatter flags that change the
		// rendered/reachable surface (`hide`, folded from `disable-model-invocation`
		// too — extensibility/skills.ts) are the observable prompt surface to
		// compare. A frontmatter-only edit (PR #9379 review) must still count as
		// a change even when name/filePath/description are untouched.
		const unchanged =
			next.length === this.#skills.length &&
			next.every(
				(skill, index) =>
					skill.name === this.#skills[index].name &&
					skill.filePath === this.#skills[index].filePath &&
					skill.description === this.#skills[index].description &&
					(skill.hide ?? false) === (this.#skills[index].hide ?? false),
			);
		if (unchanged) return false;
		this.#skills = next;
		return true;
	}

	/**
	 * Rediscovers reloadable skills and proposes the new list for the head: the registry follows at
	 * once, the system prompt's skill list at the next allowed fold, and {@link takeSkillNotice}
	 * tells the model meanwhile.
	 *
	 * With `rediscover`, `resources_discover` (reason `"reload"`) always fires when a runner exists,
	 * even for a fixed skill snapshot, so non-skill side effects still run on reload; only the skill
	 * rescan is skipped for those sessions. A plain rescan (`manage_skill`, `/skills install`/`update`)
	 * reuses the directories the last discovery round returned instead of re-running every extension's
	 * reload handler (PR #9379 review).
	 */
	refreshSkills(options?: RefreshSkillsOptions): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			const runner = this.#host.extensionRunner();
			if (!options?.rediscover || !runner) {
				await this.#rediscoverSkills();
				await this.proposeHeadRefresh();
				this.#host.notifyCommandMetadataChanged();
				return;
			}
			resetCapabilities();
			// A `resources_discover` handler can call sendMessage/sendUserMessage (e.g.
			// to announce a directory it just found); a triggered turn would read the
			// pre-reload skill snapshot (PR #9379 review). The runner holds those sends
			// until the rediscovered skills and prompt are applied, then starts them.
			// The reload does not wait for that turn: it runs like any other turn, and
			// the command that asked for the reload returns once the reload is applied.
			await runner.sends.withHeld(async () => {
				const discoveredResources = await runner.emitResourcesDiscover(
					this.#host.sessionManager.getCwd(),
					"reload",
				);
				const extensionDirectories = discoveredResources.skillPaths.map(entry => entry.path);
				this.#extensionSkillDirectories = extensionDirectories;
				if (this.#skillsReloadable) {
					await this.#applyDiscoveredSkills();
				} else if (this.#mergeDiscoveredSkillPaths) {
					// A subagent's inherited snapshot is fixed for perf, not frozen:
					// mirror `discoverStartupSkillPaths` so `/reload-plugins` in a task,
					// eval, or vibe child still folds new or changed extension skill
					// directories into the snapshot instead of silently discarding them.
					// An EMPTY result reconciles too — previously contributed skills
					// whose directory is no longer returned must drop back out.
					await this.#mergeDiscoveredSkillDirectories(extensionDirectories);
				}
				await this.proposeHeadRefresh();
				this.#host.notifyCommandMetadataChanged();
			});
		});
	}

	/**
	 * One-time post-`session_start` `resources_discover` emission (reason
	 * `"startup"`), called by every mode's extension-lifecycle init
	 * (`initializeExtensions`, ACP, interactive, task/eval/vibe subagents)
	 * right after `session_start` fires — matching the event's public
	 * contract (fires after `session_start`, when runtime actions and the
	 * error listener are wired). The event always fires when a runner
	 * exists, so non-skill side effects always run. What happens to
	 * discovered `skillPaths` then depends on why the snapshot is fixed:
	 * - Reloadable (no fixed snapshot): full rescan via
	 *   {@link SessionTools.#applyDiscoveredSkills}.
	 * - Fixed because a subagent inherited its parent's snapshot for perf
	 *   (`mergeDiscoveredSkillPaths`): merge the newly discovered
	 *   directories into the inherited snapshot — the subagent's own
	 *   extensions (possibly seeing a different `cwd`, e.g. a worktree)
	 *   must still be able to contribute skills.
	 * - Fixed because an SDK caller explicitly supplied `options.skills` to
	 *   opt out of discovery: stays untouched, matching that caller's
	 *   request.
	 * Otherwise this stays a cheap no-op (no capability reset, no rescan, no
	 * prompt rebuild) unless a handler actually contributed a directory.
	 */
	async discoverStartupSkillPaths(extensions?: readonly Extension[]): Promise<void> {
		const runner = this.#host.extensionRunner();
		if (!runner) return;
		// Deferred sources loaded before startup join its full pass instead.
		if (extensions && (extensions.length === 0 || this.#extensionSkillDirectories === undefined)) return;
		const discoveredResources = await runner.emitResourcesDiscover(
			this.#host.sessionManager.getCwd(),
			"startup",
			extensions,
		);
		const discoveredDirectories = discoveredResources.skillPaths.map(entry => entry.path);
		const extensionDirectories = extensions
			? [...(this.#extensionSkillDirectories ?? []), ...discoveredDirectories]
			: discoveredDirectories;
		this.#extensionSkillDirectories = extensionDirectories;
		if (extensionDirectories.length === 0) return;
		if (this.#skillsReloadable) {
			resetCapabilities();
			await this.#applyDiscoveredSkills();
		} else {
			if (!this.#mergeDiscoveredSkillPaths) return;
			if (!(await this.#mergeDiscoveredSkillDirectories(extensionDirectories))) return;
		}
		await this.proposeHeadRefresh();
		this.#host.notifyCommandMetadataChanged();
	}

	/** Rediscovers reloadable skills without proposing a head change; the caller decides when to fold. */
	rediscoverSkills(): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			const listed = this.#skills;
			await this.#rediscoverSkills();
			if (this.#skills !== listed) this.#noteSkillListMoved();
			this.#host.notifyCommandMetadataChanged();
		});
	}

	async #rediscoverSkills(): Promise<void> {
		resetCapabilities();
		if (!this.#skillsReloadable) return;
		await this.#applyDiscoveredSkills();
	}

	/** Selects enabled tools, ignoring names absent from the registry. */
	setActiveToolsByName(toolNames: string[]): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			await this.#applyToolPresentation(
				normalizeToolNames(toolNames),
				this.#toolCommands?.mountedNames ?? new Set(),
			);
		});
	}

	/**
	 * Restore an enabled tool set with its exact top-level versus tool command partition.
	 *
	 * Both inputs are required because {@link setActiveToolsByName} only receives the
	 * enabled name list and classifies mounts from the current presentation set.
	 * Rollback/restore callers must pass the snapshotted mounted subset so names that
	 * were top-level stay pinned (`#runtimeSelectedToolNames`) and names that were tool
	 * commands remain mount-eligible, even when the live mount set has drifted.
	 *
	 * Names outside `mountedToolNames` are pinned top-level for this application;
	 * names in the mounted subset remain eligible for toolCommands mounting. A changed
	 * tool schema or prompt-visible metadata reaches the wire at the next fold.
	 *
	 * Delegates the actual apply through {@link applyActiveToolsByName} and restores
	 * the prior runtime selection if that apply throws.
	 */
	setActiveToolPresentation(toolNames: string[], mountedToolNames: string[], signal?: AbortSignal): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			await this.#applyToolPresentation(
				normalizeToolNames(toolNames),
				new Set(normalizeToolNames(mountedToolNames)),
				signal,
			);
		}, signal);
	}

	/**
	 * Restores a non-MCP presentation snapshot plus the MCP selection and non-built-in tools registered after it.
	 * `leavingPlanMode` presents the roster without plan-mode special tools while the caller keeps plan state until the restore commits.
	 */
	restoreNonMCPToolPresentation(
		nonMCPToolNames: string[],
		nonMCPMountedToolNames: string[],
		registeredToolNames: readonly string[],
		options?: { leavingPlanMode?: boolean },
	): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			const registered = new Set(registeredToolNames);
			const isLateNonBuiltIn = (name: string) =>
				!isMCPToolName(name) && !this.hasBuiltInTool(name) && !registered.has(name);
			const currentMCPToolNames = this.getSelectedMCPToolNames();
			const currentMountedMCPToolNames = this.getMountedToolCommandNames().filter(isMCPToolName);
			await this.#applyToolPresentation(
				normalizeToolNames([
					...nonMCPToolNames,
					...currentMCPToolNames,
					...this.getEnabledToolNames().filter(isLateNonBuiltIn),
				]),
				new Set(
					normalizeToolNames([
						...nonMCPMountedToolNames,
						...currentMountedMCPToolNames,
						...this.getMountedToolCommandNames().filter(isLateNonBuiltIn),
					]),
				),
				undefined,
				options?.leavingPlanMode,
			);
		});
	}

	/**
	 * Shared body for {@link setActiveToolsByName} and {@link setActiveToolPresentation}:
	 * pins non-mounted names as the runtime selection (leaving names top-level only while
	 * `bash` is off mount-eligible) and applies the set, rolling the selection back if
	 * apply throws.
	 */
	async #applyToolPresentation(
		normalized: string[],
		mounted: ReadonlySet<string>,
		signal?: AbortSignal,
		leavingPlanMode?: boolean,
	): Promise<void> {
		const previousRuntimeSelectedToolNames = this.#runtimeSelectedToolNames;
		this.#runtimeSelectedToolNames = new Set(
			normalized.filter(name => !mounted.has(name) && !this.#transportDemotedNames.has(name)),
		);
		try {
			await this.#applyActiveToolsByName(normalized, undefined, signal, leavingPlanMode);
		} catch (error) {
			this.#runtimeSelectedToolNames = previousRuntimeSelectedToolNames;
			throw error;
		}
	}

	/** Replaces memory-backend tools while preserving unrelated selections. */
	replaceMemoryTools(tools: AgentTool[]): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			const removed = new Set<string>(MEMORY_BACKEND_TOOL_NAMES.filter(name => this.#builtInToolNames.has(name)));
			const nextActive = this.getEnabledToolNames().filter(name => !removed.has(name));
			for (const name of removed) {
				this.#toolRegistry.delete(name);
				this.#builtInToolNames.delete(name);
			}

			for (const tool of tools) {
				if (!MEMORY_BACKEND_TOOL_NAMES.some(name => name === tool.name) || this.#toolRegistry.has(tool.name)) {
					continue;
				}
				const wrapped = this.#wrapRuntimeTool(tool);
				this.#toolRegistry.set(wrapped.name, wrapped);
				this.#builtInToolNames.add(wrapped.name);
				nextActive.push(wrapped.name);
			}
			await this.#applyActiveToolsByName([...new Set(nextActive)]);
		});
	}

	/**
	 * Reconciles the private `think` scratchpad with the `externalThinking`
	 * setting and the active model. Enabling constructs the tool once;
	 * disabling removes it from the active set but keeps its registry entry.
	 *
	 * @returns false when enabling was requested but this session cannot build the tool.
	 */
	reconcileThinkTool(isCurrent?: () => boolean): Promise<boolean> {
		return this.#setGatedToolActive(
			"think",
			cfgExternalThinking.get(this.#host.settings) && supportsExternalThinking(this.#host.model()),
			this.#createThinkTool,
			isCurrent,
		);
	}

	/**
	 * Keeps the native `video_read` tool active exactly while the active model can call it, so a
	 * model without native video reads is never told about a tool its requests do not carry.
	 *
	 * @returns false when enabling was requested but this session cannot build the tool.
	 */
	reconcileVideoReadTool(isCurrent?: () => boolean): Promise<boolean> {
		return this.#setGatedToolActive(
			"video_read",
			supportsVideoRead(this.#host.model()),
			this.#createVideoReadTool,
			isCurrent,
		);
	}

	/**
	 * Activates or deactivates built-in `name`, constructing it with `create` the first time it is enabled.
	 * A caller whose decision was superseded meanwhile (`isCurrent`) changes nothing.
	 */
	#setGatedToolActive(
		name: string,
		enabled: boolean,
		create: (() => Promise<AgentTool | null>) | undefined,
		isCurrent?: () => boolean,
	): Promise<boolean> {
		return this.runToolRegistryMutation(async () => {
			if (isCurrent?.() === false) return true;
			const active = this.getEnabledToolNames();
			if (!enabled) {
				if (active.includes(name)) {
					await this.#applyActiveToolsByName(active.filter(tool => tool !== name));
				}
				return true;
			}
			if (!this.#toolRegistry.has(name)) {
				const tool = await create?.();
				if (isCurrent?.() === false) return true;
				if (tool?.name !== name) return false;
				const wrapped = this.#wrapRuntimeTool(tool);
				this.#toolRegistry.set(wrapped.name, wrapped);
				this.#builtInToolNames.add(wrapped.name);
			}
			if (!active.includes(name)) {
				await this.#applyActiveToolsByName([...active, name]);
			}
			return true;
		});
	}

	/**
	 * Re-resolves settings-gated tools (built-in factories, image/speech generation,
	 * tool command mounting) against live settings: registers newly allowed tools,
	 * unregisters disallowed ones, and reapplies the enabled set. By default, any
	 * registry or tool-command delta forces a single prompt rebuild (keeping mounted
	 * command catalogs, inactive built-in provenance, and inline hints in sync),
	 * while empty-delta reconciles use `"on-change"` so live tool metadata and
	 * reconcile-owned prompt flags (`security.enabled`) still rebuild without
	 * rebuilding on true no-ops. With `refreshPrompt: false` (judge rejections,
	 * role edits) the change is applied as an implicit one: a no-op delta returns
	 * early, and a warm head stays held while the roster change rides its notices.
	 * Unrelated selections and MCP/extension tools are preserved. A call to a tool a settings gate
	 * takes away is refused with the settings that moved ({@link heldToolRefusal}), from the values
	 * `settingsChange` gives them, else from those the committed head was rendered with.
	 */
	reconcileBuiltinTools({
		refreshPrompt = true,
		settingsChange,
	}: { refreshPrompt?: boolean } & SettingsChangeOptions = {}): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			const reconcile = this.#reconcileSettingsGatedTools;
			if (!reconcile || this.#host.isDisposed()) return;
			// Sampled before the delta: it still carries names mounted under the
			// tool command state the reconcile may release.
			const enabled = new Set(this.getEnabledToolNames());
			const delta = await reconcile(name => this.#builtInToolNames.has(name));
			const before = new Map(this.#currentHead()?.settingsRead);
			for (const { setting, previous } of settingsChange ?? []) before.set(setting, previous);
			for (const name of delta.removed) {
				const gates = enabled.has(name) ? delta.gates?.get(name) : undefined;
				if (gates) {
					this.#movedGates.add(name);
					const moved = Array.from(gates.keys())
						.filter(setting => before.has(setting))
						.map(setting => [setting, before.get(setting)] as const);
					if (settingsChange || moved.length > 0) this.#gatedOff.set(name, new Map(moved));
				}
				enabled.delete(name);
				this.#builtInToolNames.delete(name);
			}
			for (const { name, builtIn, activate } of delta.added) {
				this.setToolBuiltIn(name, builtIn);
				this.#gatedOff.delete(name);
				if (!activate) continue;
				if (!enabled.has(name) && delta.gates?.has(name)) this.#movedGates.add(name);
				enabled.add(name);
			}
			const toolCommandChanged = delta.toolCommands !== this.#toolCommands;
			if (toolCommandChanged) {
				this.#toolCommands = delta.toolCommands;
				if (delta.toolCommands) delta.toolCommands.decorateExecution = tool => this.#wrapToolForAcpPermission(tool);
			}
			const hasDelta = toolCommandChanged || delta.added.length > 0 || delta.removed.length > 0;
			if (!refreshPrompt && !hasDelta) return;
			await this.#applyActiveToolsByName([...enabled]);
		});
	}

	/**
	 * Proposes a head re-render after prompt inputs changed (settings, skills, memory, workspace
	 * roots, MCP instructions): it folds now when allowed (see {@link #headFoldAllowed}), else the
	 * change is held for the next allowed fold. `commitIf` lets an asynchronous producer discard
	 * a stale render after its inputs were superseded. `onCommit` publishes the producer's own state as the
	 * render becomes the head, after every other step that can throw; a throw from it leaves the head as it
	 * was. While the change is held it runs only if the head already renders the same.
	 */
	proposeHeadRefresh(commitIf?: () => boolean, options?: { onCommit?: () => void }): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			if (!this.#headFoldAllowed(false)) {
				this.#commitHead(undefined, "tool-change", true);
				// Held only when it would change what the head sends: a theme or keybinding change
				// renders the same bytes, and reverting a setting clears what it held.
				await this.#measureHeldChange();
				// A held input change can reshape declared tools (e.g. a setting rewrites a schema).
				if (this.#headDrift) this.#stepNoticesDue = true;
				else if (!this.#host.isDisposed() && (!commitIf || commitIf())) options?.onCommit?.();
				return;
			}
			// Without a prompt renderer the head is the fixed prompt plus the live tools.
			if (!this.#rebuildSystemPrompt) {
				if (this.#host.isDisposed() || (commitIf && !commitIf())) return;
				options?.onCommit?.();
				this.#commitHead(undefined, "refresh");
				return;
			}
			const prepared = await this.#prepareBaseSystemPrompt(undefined, options?.onCommit);
			if (commitIf && !commitIf()) return;
			prepared?.commit?.();
		});
	}

	/** Whether tool changes on `model` ride after the cached prefix: its provider carries them and has not refused to. */
	#carries(model: Model): boolean {
		if (!carriesToolChanges(model) || this.#carryRefused.has(`${model.provider}\0${model.id}`)) return false;
		const wire = this.#heads.get(wireModelKey(model))?.wire;
		// An owned in-band dialect renders the tools into the system prompt: a tool change rewrites it. Pruned
		// descriptions ride the system prompt's catalogue too: a carried tool would arrive undescribed, except on a
		// prefix-bound model, whose prompt-change message brings the catalogue.
		return wire?.dialect === undefined && (wire?.pruned !== true || isAppendOnlyModel(model));
	}

	/**
	 * The provider refused to carry tool changes for a model (OpenAI rejected `additional_tools`) and
	 * redeclares its tools from now on: later tool changes on it are held like any uncarried model's.
	 */
	noteToolCarryRefused(provider: string, modelId: string): void {
		this.#carryRefused.add(`${provider}\0${modelId}`);
	}

	/** The provider refused to redefine a declared tool for a model: later changes to one wait for a fold. */
	noteToolRedefinitionRefused(provider: string, modelId: string): void {
		this.#redefinitionRefused.add(`${provider}\0${modelId}`);
	}

	/** Whether live state differs from the committed head and the change is held for a warm cache. */
	get headChangeHeld(): boolean {
		return this.#headDrift;
	}

	/** Whether the current model's provider carries tool changes after the cached prefix. */
	get carriesToolChanges(): boolean {
		const model = this.#host.model();
		return model !== undefined && this.#carries(model);
	}

	/** Moves the head's tools to the live ones without a fold, as far as the current model's provider carries that. */
	carryLiveTools(): Promise<void> {
		return this.runToolRegistryMutation(async () => this.#commitHead(undefined, "tool-change", true));
	}

	/**
	 * Whether a fold now would change what the model gets: its prompt, its tools or their form. Specs a
	 * carried head merely keeps declared do not count. Renders; commits nothing.
	 */
	liveHeadDiffers(): Promise<boolean> {
		return this.runToolRegistryMutation(() => this.#liveHeadDiffers());
	}

	async #liveHeadDiffers(): Promise<boolean> {
		const model = this.#host.model();
		const head = model ? this.#heads.get(wireModelKey(model)) : undefined;
		if (!head || head.modelKey !== this.#headModelKey) return true;
		const rendered = await this.#renderLiveHead();
		// The model changed during the render: the comparison would be with another model's head.
		if (rendered && rendered.modelKey !== head.modelKey) return true;
		const promptMoved = rendered !== undefined && !this.#samePrompt(rendered.built.systemPrompt, head.base);
		this.#heldRender = promptMoved ? rendered : undefined;
		this.#heldWireMoved = true;
		let wire: WireTools | undefined;
		try {
			wire = this.#host.agent.liveWireTools();
		} catch {
			// An unserializable schema cannot be compared; a fold reports it.
			return true;
		}
		this.#heldWireMoved =
			model && wire && head.wire && this.#carries(model)
				? !sameActiveTools(head.wire, wire)
				: headHashes(head.systemPrompt, wire).toolsHash !== head.toolsHash;
		return promptMoved || this.#heldWireMoved;
	}

	/** Renders the base prompt for the live tools, without publishing it. */
	async #renderLiveHead(): Promise<RenderedHead | undefined> {
		if (this.#host.isDisposed() || !this.#rebuildSystemPrompt) return undefined;
		const activeToolNames = this.getActiveToolNames();
		this.#setActiveToolNames?.(activeToolNames);
		const candidate = this.#derivePromptSurface();
		const promptTools = activeToolNames
			.map(name => this.#toolRegistry.get(name))
			.filter((tool): tool is AgentTool => tool != null);
		const mountedTools = [...(this.#toolCommands?.mountedNames ?? [])].flatMap(name => {
			const tool = this.#toolRegistry.get(name);
			return tool ? [tool] : [];
		});
		const signature = this.#promptSurfaceScope.run(candidate, () =>
			this.#computeAppliedToolSignature(activeToolNames, promptTools, mountedTools),
		);
		return this.#renderHead(activeToolNames, candidate, signature);
	}

	/** Renders the base prompt for the live tools; committing it folds the head. */
	async #prepareBaseSystemPrompt(
		isCurrent?: () => boolean,
		onCommit?: () => void,
	): Promise<SystemPromptPreparation | undefined> {
		if (isCurrent?.() === false) return;
		const previousBaseSystemPrompt = this.#baseSystemPrompt;
		const rendered = await this.#renderLiveHead();
		if (!rendered) return;
		return {
			systemPrompt: rendered.built.systemPrompt,
			commit: () => {
				// Publish only to a live, current session whose base this preparation still owns: a
				// handler may have folded while this preparation awaited its commit.
				if (this.#host.isDisposed() || isCurrent?.() === false) return false;
				if (this.#baseSystemPrompt !== previousBaseSystemPrompt) return true;
				// The model changed meanwhile: the render is for the earlier one, and the next reconcile renders again.
				if (rendered.modelKey !== this.#modelKey()) {
					this.#headDrift = true;
					return true;
				}
				onCommit?.();
				this.#commitHead(rendered, "refresh");
				return true;
			},
		};
	}

	/** Whether a request sent the current head and it may not fold now: a block added to it would wait. */
	get #promptBound(): boolean {
		return !this.#headFoldAllowed(false);
	}

	/**
	 * Whether the branch carries the backend's recall as a hidden message, which a reused one stays, even on resume.
	 */
	#recallDeliveredHidden(): boolean {
		return (
			findDeliveredRecall(this.#host.sessionManager.getBranchView(), () => this.#host.memoryRecallScope()) !==
			undefined
		);
	}

	/** Stages memory prompt injection; the owning turn commits it together with extension policy. */
	async buildSystemPromptForAgentStart(
		promptText: string,
		isCurrent: () => boolean,
		signal?: AbortSignal,
		staged = false,
	): Promise<SystemPromptPreparation> {
		const backend = await resolveMemoryBackend(this.#host.settings);
		if (!isCurrent() || !backend.beforeAgentStartPrompt) return { systemPrompt: this.#baseSystemPrompt };

		try {
			const memory = await backend.beforeAgentStartPrompt(
				this.#host.memoryBackendSession(),
				promptText,
				signal,
				staged,
			);
			if (!isCurrent()) return { systemPrompt: this.#baseSystemPrompt };
			const injected = memory?.context;
			if (staged && memory) return this.#stageMemoryRecall(memory, isCurrent);
			// No recall this turn, or one that found nothing: the base prompt stays as it is. A recall the conversation
			// carries as a hidden message stays its recall unless the backend adopted an empty one in its place.
			if (!memory || !injected) {
				return {
					systemPrompt: this.#baseSystemPrompt,
					memoryNotice: memory?.notice,
					commit: () => {
						if (!isCurrent()) return false;
						if (!memory) return true;
						if (!memory.commit()) return false;
						this.#adoptMemoryRecall(memory, undefined);
						return true;
					},
				};
			}
			// A recall a system block would carry only by rewriting the cached prompt rides the conversation as a hidden
			// message (`adoptMemoryRecall`): an explicit late recovery, a reused one the branch delivered that way, and a
			// fresh one while the head may not fold, where a new block would rewrite the whole conversation's cache and
			// drop its replayed thinking. Each request sends it where its context lacks it, and a prompt render leaves it
			// out of the memory instructions (`recallDelivered`). A reused recall the branch delivered as a system block is
			// in the bound head already: every render appends it from now on, as that head's did.
			const bound = this.#promptBound;
			const hidden = memory.hidden === true || (memory.reused ? this.#recallDeliveredHidden() : bound);
			if (hidden || bound) {
				return {
					systemPrompt: this.#baseSystemPrompt,
					memoryNotice: memory.notice,
					commit: () => {
						if (!isCurrent() || !memory.commit()) return false;
						this.#adoptBoundRecall(memory, injected, hidden);
						return true;
					},
				};
			}

			let refreshed: SystemPromptPreparation | undefined;
			try {
				refreshed = await this.runToolRegistryMutation(() => this.#prepareBaseSystemPrompt(isCurrent));
			} catch (refreshErr) {
				logger.debug("Memory backend prompt refresh after beforeAgentStartPrompt failed", {
					backend: backend.id,
					error: String(refreshErr),
				});
			}
			if (!isCurrent()) return { systemPrompt: this.#baseSystemPrompt };

			// The recall goes out as the prompt's own last block, which every render appends once it is adopted: a render
			// made after the session adopted it (a reused recall the transcript carries) ends with it already.
			const preparedBase = refreshed?.systemPrompt ?? this.#baseSystemPrompt;
			const stablePrompt = appendRecallBlock(preparedBase, injected);
			return {
				systemPrompt: stablePrompt,
				memoryNotice: memory.notice,
				commit: () => {
					if (!isCurrent() || !memory.commit()) return false;
					this.#adoptMemoryRecall(memory, { text: injected, hidden: false });
					refreshed?.commit?.();
					// A handler may have refreshed tools or policy. Promote the recall onto
					// that winning base, never replace it with the preparation's snapshot.
					const currentBase = this.#baseSystemPrompt;
					this.#promoteRecall(
						currentBase === preparedBase ? stablePrompt : appendRecallBlock(currentBase, injected),
					);
					return true;
				},
			};
		} catch (err) {
			logger.debug("Memory backend beforeAgentStartPrompt failed", {
				backend: backend.id,
				error: String(err),
			});
			return { systemPrompt: this.#baseSystemPrompt };
		}
	}

	/** Folds `base`, the committed base with a recall as its last block. */
	#promoteRecall(base: string[]): void {
		this.#host.captureMemoryPromotionSnapshot(this.#baseSystemPrompt);
		this.#baseSystemPrompt = base;
		this.#commitHead(undefined, "memory");
	}

	/**
	 * Adopts a recall on a head it leaves as it is: as a hidden message, or as the block the head carries already.
	 * Renders append that block from now on, so what the head withholds is rendered again.
	 */
	#adoptBoundRecall(memory: MemoryPromptPreparation, text: string, hidden: boolean): void {
		const carried = this.#host.memoryRecall();
		this.#adoptMemoryRecall(memory, { text, hidden });
		if (hidden || (carried?.hidden === false && carried.text === text)) return;
		this.#headDrift = true;
		this.#heldUnmeasured = true;
	}

	/** A speculative recall renders and folds nothing until its input commits, and can be rendered on a new base. */
	#stageMemoryRecall(memory: MemoryPromptPreparation, isCurrent: () => boolean): SystemPromptPreparation {
		const base = this.#baseSystemPrompt;
		const wasBound = this.#promptBound;
		const injected = memory.context;
		const hidden = !!injected && (memory.reused ? this.#recallDeliveredHidden() : wasBound);
		const systemPrompt = injected && !hidden && !wasBound ? appendRecallBlock(base, injected) : base;
		const changes = this.#memoryRecallChanges(memory);
		const ownsRecall = () => isCurrent() && memory.canCommit?.() !== false;
		const canCommit = () => ownsRecall() && (!injected || memory.reused === true || wasBound === this.#promptBound);
		return {
			systemPrompt,
			sourceBase: base,
			memoryNotice: memory.notice,
			recall: { hiddenRecall: hidden ? injected : undefined, recallChanges: changes },
			rerender: () => (ownsRecall() ? this.#stageMemoryRecall(memory, isCurrent) : undefined),
			canCommit,
			commit: () => {
				if (!canCommit() || !memory.commit()) return false;
				if (injected && systemPrompt === base) {
					this.#adoptBoundRecall(memory, injected, hidden);
					return true;
				}
				this.#adoptMemoryRecall(memory, injected ? { text: injected, hidden } : undefined);
				if (systemPrompt !== base) this.#promoteRecall(systemPrompt);
				return true;
			},
		};
	}

	/**
	 * Records what the recall the backend just adopted leaves the conversation carrying: `recall`, as a hidden message
	 * or as the system prompt's own last block (undefined when it found nothing), and a reused recall's change
	 * reports, the branch's and the one this turn delivers. A fresh recall carries none.
	 */
	#adoptMemoryRecall(memory: MemoryPromptPreparation, recall: ConversationRecall | undefined): void {
		this.#host.adoptMemoryRecall(recall, this.#memoryRecallChanges(memory));
	}

	#memoryRecallChanges(memory: MemoryPromptPreparation): RecallChangesReport[] {
		if (!memory.reused) return [];
		const changes = findDeliveredRecallChanges(this.#host.sessionManager.getBranchView(), () =>
			this.#host.memoryRecallScope(),
		);
		const notice = memory.notice;
		if (notice && !changes.some(report => report.content === notice.content)) changes.push(notice);
		return changes;
	}

	/**
	 * Compose a stable signature for the inputs that `rebuildSystemPrompt` reads.
	 * Two calls producing identical signatures are guaranteed to produce identical
	 * system prompt bytes, so the rebuild can be skipped.
	 *
	 * The signature covers:
	 *   1. Active tool names in order (the prompt renders them in this order).
	 *   2. Active tool labels, descriptions, wire-visible names, and `skill://`
	 *      read capability — all are rendered into the prompt body (see
	 *      `system-prompt.md` `{{label}}: \`{{name}}\`` and `toolPromptNames` in
	 *      `buildSystemPrompt`). The wire name comes from `tool.customWireName` and
	 *      overrides the internal name on the model wire (e.g. `edit` exposes itself
	 *      as `apply_patch` to GPT-5 in apply_patch mode); a stale wire name would
	 *      desync prompt guidance from actual tool routing. Likewise a flipped
	 *      `readsSkillUris` changes skill catalog/URI guidance with identical
	 *      names and descriptions, so it must rebuild too.
	 *   3. The bounded mounted-MCP projection: escaped original-name labels,
	 *      command names, and the omission flag in catalog order. These are
	 *      the exact values rendered by the global command guidance; catalog
	 *      churn wholly behind the fallback does not change the prompt.
	 *   4. MCP server instructions text (per server), since `rebuildSystemPrompt`
	 *      embeds these in the appended prompt under "## MCP Server Instructions".
	 *      A server upgrade can change instructions while keeping tools identical.
	 *   5. Sorted names of mounted skill-reader commands: mounting, unmounting,
	 *      or flipping such a reader changes skill catalog/URI guidance without
	 *      touching the direct inventory, so it must rebuild. Mount churn of
	 *      capability-less tools leaves this segment empty and the prompt stable.
	 *
	 * Settings-driven tool metadata is covered automatically: built-in tools that
	 * depend on settings expose `description`/`label` via getters (see `TaskTool`,
	 * `SearchToolBm25Tool`, `EditTool`), and the signature reads them live on every
	 * call - so a settings flip that mutates the rendered string differs the signature
	 * the next time {@link applyActiveToolsByName} runs. Do not refactor `describeTool`
	 * to cache per-tool strings without preserving this property.
	 *
	 * Inputs NOT covered: tool input schemas and other settings-driven render inputs
	 * (their setting listeners propose through {@link proposeHeadRefresh}); memory
	 * instructions read from disk; and SDK-init-time closure constants in `sdk.ts`.
	 * A fold re-renders everything regardless of the signature.
	 *
	 * The calendar date is deliberately NOT part of the signature: the date/cwd
	 * reminder rides on the first user turn at request time (`date-cwd-reminder`),
	 * so a session spanning midnight must NOT rebuild a prompt that no longer
	 * embeds the date — the reminder picks up the new day on its own.
	 */
	#computeAppliedToolSignature(
		toolNames: string[],
		tools: AgentTool[],
		mountedTools: readonly AgentTool[] = [],
	): string {
		// Order-preserving join: any reorder must produce a different signature so
		// the rebuild fires and the new tool list reaches the API.
		const nameSegment = toolNames.join("\u0001");
		const describeTool = (tool: AgentTool): string =>
			`${tool.name}=${tool.label ?? ""}|${tool.description ?? ""}|${tool.customWireName ?? ""}|${toolReadsSkillUris(tool)}`;
		const descriptionSegment = tools.map(describeTool).join("\u0002");
		// MCP inputs come from the surface in scope, so a trigger can hold the committed ones.
		const surface = this.#promptSurfaceScope.getStore() ?? this.#promptSurface;
		const mountedMCPRouteSegment = surface.mcpRoutes;
		// Sorted by server name so transport flap order does not perturb the signature.
		const instructionsSegment = mcpInstructionsSignature(surface.mcpInstructions);
		// The non-MCP remainder of the tool command inventory is deliberately NOT part
		// of the signature: its mount/unmount announces itself through
		// `#notifyToolCommandMountDelta` rather than rewriting the system prompt, keeping
		// the provider cache prefix byte-stable. Mounted MCP routes are the narrow
		// exception above, bounded to the exact projection rendered in the global
		// route guidance so churn wholly behind its fallback does not rebuild.
		// Mounted reader commands stay out of the direct inventory, but a mounted
		// skill reader still drives catalog/URI guidance: hash only the sorted
		// names of mounted readers so their mount/unmount/flip rebuilds, while
		// mount churn of capability-less tools keeps the prompt byte-stable.
		const mountedReaderSegment = mountedTools
			.filter(tool => toolReadsSkillUris(tool))
			.map(tool => tool.name)
			.sort()
			.join("\u0002");
		const securitySegment = surface.securityEnabled ? "1" : "0";
		return `${nameSegment}\u0003${descriptionSegment}\u0007${instructionsSegment}\u0008${mountedMCPRouteSegment}\u0009${mountedReaderSegment}\u000a${securitySegment}`;
	}

	/**
	 * Replace MCP tools in the registry, enabling newly discovered manager tools
	 * while preserving the selection of existing ones. Refreshes are serialized
	 * so an older asynchronous prompt rebuild cannot commit after a newer catalog
	 * snapshot. During vibe mode, new tools wait for vibe exit.
	 */
	refreshMCPTools(mcpTools: CustomTool[]): Promise<void> {
		const snapshot = [...mcpTools];
		return this.runToolRegistryMutation(() =>
			this.#host.isDisposed() ? Promise.resolve() : this.#applyMCPToolRefresh(snapshot),
		);
	}

	async #applyMCPToolRefresh(mcpTools: CustomTool[]): Promise<void> {
		const previousMcpTools = new Map<string, AgentTool>();
		for (const [name, tool] of this.#toolRegistry) {
			if (isMCPToolName(name)) previousMcpTools.set(name, tool);
		}
		const previousMcpManagerToolNames = new Set(this.#mcpManagerToolNames);
		const previousActiveMcpToolNames = new Set(this.getEnabledToolNames().filter(isMCPToolName));
		const restorePreviousMcpTools = () => {
			for (const name of this.#toolRegistry.keys()) {
				if (isMCPToolName(name)) this.#toolRegistry.delete(name);
			}
			for (const [name, tool] of previousMcpTools) this.#toolRegistry.set(name, tool);
			this.#mcpManagerToolNames = previousMcpManagerToolNames;
		};

		const extensionRunner = this.#host.extensionRunner();
		const managerTools = deduplicateMCPToolsByName(mcpTools).map(customTool => {
			const wrapped = wrapToolWithMetaNotice(
				CustomToolAdapter.wrap(customTool, this.#getCustomToolContext) as AgentTool,
			);
			return (extensionRunner ? new ExtensionToolWrapper(wrapped, extensionRunner) : wrapped) as AgentTool;
		});
		const managerToolSet = new Set(managerTools);
		const reconciledTools = deduplicateMCPToolsByName([...this.#extensionMcpTools.values(), ...managerTools]);

		for (const name of this.#toolRegistry.keys()) {
			if (isMCPToolName(name)) this.#toolRegistry.delete(name);
		}
		this.#mcpManagerToolNames.clear();
		for (const tool of reconciledTools) {
			this.#toolRegistry.set(tool.name, tool);
			if (managerToolSet.has(tool)) this.#mcpManagerToolNames.add(tool.name);
		}

		// Refresh replaces implementations, not an extension's selection; the
		// apply below fixes the presentation order (`presentationOrder`).
		// Names previously supplied by extensions keep their selection if ownership changes.
		const vibeActive = this.#installedVibeToolNames.size > 0;
		const nextActive = this.#getActiveNonMCPToolNames();
		for (const name of this.#toolRegistry.keys()) {
			if (
				isMCPToolName(name) &&
				(previousActiveMcpToolNames.has(name) ||
					(!vibeActive && this.#mcpManagerToolNames.has(name) && !previousMcpTools.has(name)))
			) {
				nextActive.push(name);
			}
		}
		try {
			await this.#applyActiveToolsByName(nextActive);
			if (this.#host.isDisposed()) {
				restorePreviousMcpTools();
			} else {
				if (vibeActive) this.#vibeDeferredMcpRefresh = true;
				// The settled mutation promise may retain this async frame; drop
				// rollback references as soon as the new generation commits.
				previousMcpTools.clear();
			}
		} catch (error) {
			restorePreviousMcpTools();
			throw error;
		}
	}

	/** Replaces RPC host-owned tools and refreshes the active set before the next model call. */
	refreshRpcHostTools(rpcTools: AgentTool[]): Promise<void> {
		const snapshot = [...rpcTools];
		return this.runToolRegistryMutation(() => this.#applyRpcHostToolRefresh(snapshot));
	}

	async #applyRpcHostToolRefresh(rpcTools: AgentTool[]): Promise<void> {
		const nextToolNames = rpcTools.map(tool => tool.name);
		const uniqueToolNames = new Set(nextToolNames);
		if (uniqueToolNames.size !== nextToolNames.length) {
			throw new Error("RPC host tool names must be unique");
		}

		for (const name of uniqueToolNames) {
			// MCP refreshes replace every `mcp__` registry entry wholesale, so a host
			// tool in that namespace would be dropped by the next catalog refresh.
			if (isMCPToolName(name)) {
				throw new Error(`RPC host tool "${name}" uses the "mcp__" prefix, which is reserved for MCP tools`);
			}
			if (this.#toolRegistry.has(name) && !this.#rpcHostToolNames.has(name)) {
				throw new Error(`RPC host tool "${name}" conflicts with an existing tool`);
			}
		}

		const previousRpcHostToolNames = new Set(this.#rpcHostToolNames);
		const previousActiveToolNames = this.getEnabledToolNames();
		const previousRpcHostTools = new Map(
			[...previousRpcHostToolNames].flatMap(name => {
				const tool = this.#toolRegistry.get(name);
				return tool ? [[name, tool] as const] : [];
			}),
		);
		for (const name of previousRpcHostToolNames) {
			this.#toolRegistry.delete(name);
		}
		this.#rpcHostToolNames.clear();

		const extensionRunner = this.#host.extensionRunner();
		for (const tool of rpcTools) {
			const metaWrapped = wrapToolWithMetaNotice(tool);
			const finalTool = (
				extensionRunner ? new ExtensionToolWrapper(metaWrapped, extensionRunner) : metaWrapped
			) as AgentTool;
			this.#toolRegistry.set(finalTool.name, finalTool);
			this.#rpcHostToolNames.add(finalTool.name);
		}

		const activeNonRpcToolNames = previousActiveToolNames.filter(name => !previousRpcHostToolNames.has(name));
		const preservedRpcToolNames = previousActiveToolNames.filter(
			name => previousRpcHostToolNames.has(name) && this.#rpcHostToolNames.has(name),
		);
		const autoActivatedRpcToolNames = rpcTools
			.filter(tool => !tool.hidden && !previousRpcHostToolNames.has(tool.name))
			.map(tool => tool.name);
		try {
			await this.#applyActiveToolsByName(
				Array.from(new Set([...activeNonRpcToolNames, ...preservedRpcToolNames, ...autoActivatedRpcToolNames])),
			);
		} catch (error) {
			for (const name of this.#rpcHostToolNames) this.#toolRegistry.delete(name);
			this.#rpcHostToolNames = previousRpcHostToolNames;
			for (const [name, tool] of previousRpcHostTools) this.#toolRegistry.set(name, tool);
			throw error;
		}
	}
}

function registeredFilesystemSourcePath(runner: ExtensionRunner | undefined, name: string): string | undefined {
	const path = runner?.getRegisteredTool(name)?.sourceInfo.path;
	return path && isFilesystemSourcePath(path) ? path : undefined;
}
