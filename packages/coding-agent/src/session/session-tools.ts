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
import { normalizeSystemPrompts } from "@oh-my-pi/pi-ai/utils";
import { sameActiveTools } from "@oh-my-pi/pi-agent-core/wire-tools";
import {
	isRecord,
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
import type { Settings } from "../config/settings";
import type { CustomTool, CustomToolContext } from "../extensibility/custom-tools/types";
import { realpathIfExists } from "../discovery/contained-path";
import { clearPluginRootsAndCaches, compareSkillOrder } from "../discovery/helpers";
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
	getActiveSkills,
	isSkillListed,
	type LoadSkillsResult,
	loadSkills,
	loadSkillsFromDir,
	type Skill,
	type SkillWarning,
	setActiveSkills,
	withExplicitSkills,
} from "../extensibility/skills";
import { isEvalNamespaceTool } from "../mcp/eval-namespaces";
import { namespacedMCPToolNames } from "../mcp/namespaces";
import { deduplicateMCPToolsByName, resolveMCPToolAlias } from "../mcp/tool-bridge";
import { MEMORY_RECALL_MESSAGE_TYPE } from "../memory-backend/recall-entry";
import { resolveMemoryBackend } from "../memory-backend/resolve";
import { MEMORY_BACKEND_TOOL_NAMES } from "../memory-backend/tool-names";
import { invalidateToolSchemaMetadata, type SystemPromptSources } from "./context-usage";
import type { MemoryBackendStartOptions, MemoryPromptPreparation } from "../memory-backend/types";
import { publishedAgentDiscovery } from "../task/discovery-snapshots";
import { getPerCallModelAdvertisement, type PerCallModelAdvertisement } from "../task/model-approval";
import { perCallModelEnabled } from "../task/settings";
import type { AgentDefinition } from "../task/types";
import evalPreludeNoticePrompt from "../prompts/system/eval-prelude-notice.md" with { type: "text" };
import heldToolRefusalPrompt from "../prompts/system/held-tool-refusal.md" with { type: "text" };
import mcpInstructionsNoticePrompt from "../prompts/system/mcp-instructions-notice.md" with { type: "text" };
import perCallModelNoticePrompt from "../prompts/system/per-call-model-notice.md" with { type: "text" };
import sessionAgentNoticePrompt from "../prompts/system/session-agent-notice.md" with { type: "text" };
import skillNoticePrompt from "../prompts/system/skill-notice.md" with { type: "text" };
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
import { type CustomMessage, SYSTEM_PROMPT_CHANGE_MESSAGE_TYPE } from "./messages";
import {
	hasSystemPromptChangeNotice,
	hasSystemPromptSectionNotice,
	type SystemPromptChangeDetails,
	systemPromptChangeNotice,
	systemPromptSectionNotice,
} from "./prompt-change-notice";
import { SESSION_AGENT_NOTICE_TYPE } from "./queued-messages";
import type { SessionManager } from "./session-manager";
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
	cfgSessionToolGates,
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
	/** Called after every fold; persists the head and clears an inherited cache key when its bytes changed. */
	onHeadFolded(fold: HeadFold): void;
	/** The newest head the branch persisted for `model` (see {@link PersistedHead}), if any. */
	persistedHead(model: Model): PersistedHead | undefined;
	clearMemoryPromotionSnapshot(): void;
	captureMemoryPromotionSnapshot(prompt: string[]): void;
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
}

/**
 * Renders the base prompt for an active tool set. `toolCommands` is the tool command state
 * to render: the live state, or the committed head's roster when a fold
 * re-renders it. `hiddenSkillNames` is the visibility selected for this render.
 * `carriedRecalls` are memory recalls the conversation carries as hidden messages, which the
 * render leaves out of the memory instructions.
 * Supplied by `sdk.ts`; called on every head render.
 */
export type SystemPromptRebuilder = (
	toolNames: string[],
	tools: Map<string, AgentTool>,
	toolCommands: ToolCommandState | undefined,
	hiddenSkillNames: ReadonlySet<string> | undefined,
	carriedRecalls?: readonly string[],
) => Promise<BuildSystemPromptResult>;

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

/** Options for {@link SessionTools.refreshSkills}. */
export interface RefreshSkillsOptions {
	/**
	 * Re-emit `resources_discover` (reason `"reload"`) so extensions can contribute
	 * changed directories: a plugin enable/disable, and every
	 * `refreshSkillsAndCommands` (`/reload`, cwd change, extension-source edit).
	 */
	rediscover?: boolean;
}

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
	/** Whether a lazy MCP server waits for its first use; its instructions then still hold. */
	isMcpServerDormant?: (server: string) => boolean;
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
	/** The head a resumed transcript was last sent with, kept while its cache may still be warm. */
	restoredHead?: PersistedHead;
	skills?: Skill[];
	/**
	 * Whether this session republishes its skills as the process-wide list; false for a session that binds no process
	 * state, which never publishes it. Default: true.
	 */
	publishesSkills?: boolean;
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
	/** Skill names the parent hid from its listing; {@link initialSkillVisibility} takes their place on a warm revival. */
	inheritedHiddenSkillNames?: readonly string[];
}

interface SystemPromptPreparation {
	systemPrompt: string[];
	/** Memory backend note to deliver with the turn ({@link MemoryPromptPreparation.notice}). */
	memoryNotice?: MemoryPromptPreparation["notice"];
	/**
	 * A recall the committed head cannot take without a fold, to deliver after the turn's newest content as a hidden
	 * message ({@link MEMORY_RECALL_MESSAGE_TYPE}), so the cached prompt keeps its bytes.
	 */
	memoryRecall?: CustomMessage;
	/** Publish staged state at validated delivery; false declines the prepared turn without mutation. */
	commit?(): boolean;
	/** Give back what {@link commit} published when its turn is cancelled before it is sent. */
	rollback?(): void;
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

/**
 * Least time between two rediscoveries started by `skill://` names no loaded skill owns, so a typo
 * read in a loop (a shell resolving one URL per spawned command) costs one pass per interval
 * rather than one per read, while a skill installed after a miss is found once it has passed.
 */
const UNKNOWN_SKILL_REDISCOVERY_INTERVAL_MS = 2_000;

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

/** Agent pseudonyms added/removed by one hidden {@link SESSION_AGENT_NOTICE_TYPE} message. */
interface SessionAgentNoticeDetails {
	added: string[];
	removed: string[];
}

/**
 * Discovered agents one hidden {@link TASK_AGENT_NOTICE_MESSAGE_TYPE} message listed as available, new or with an
 * edited description, and the ones it withdrew.
 */
interface TaskAgentNoticeDetails {
	added: string[];
	removed: string[];
	/** The description the notice gave each `added` agent. */
	descriptions: Record<string, string>;
}

/** Whether `value` is the approvals a {@link PER_CALL_MODEL_NOTICE_MESSAGE_TYPE} message restated. */
function isPerCallModelAdvertisement(value: unknown): value is PerCallModelAdvertisement {
	const isStringList = (list: unknown): list is string[] =>
		Array.isArray(list) && list.every(entry => typeof entry === "string");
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
	/**
	 * Discovered agents the task description lists: the latest discovery scan published for the
	 * session's cwd and extension roots; undefined when no task tool scanned them.
	 */
	discoveredAgents: readonly AgentDefinition[] | undefined;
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
}

/**
 * The request head committed for one model: the base system prompt and pinned tool specs every
 * request to that model sends, plus what they were rendered from, so the notices diff live state
 * against what the model was actually shown. Replaced only by a fold (see {@link SessionTools}).
 */
interface CommittedHead {
	readonly modelKey: string;
	readonly systemPrompt: string[];
	readonly sources: SystemPromptSources | undefined;
	readonly wire: WireTools | undefined;
	readonly surface: PromptSurface;
	readonly promptSkills: Skill[];
	readonly signature: string | undefined;
	readonly toolCommandNames: ReadonlySet<string>;
	readonly routedToolCommandNames: ReadonlySet<string>;
	/** Active tool names the head declares. */
	readonly activeToolNames: readonly string[];
	/** Active tool names the system prompt was rendered with: a carried tool change moves the declared ones alone. */
	readonly promptToolNames: readonly string[];
	/** {@link parameterHash} of each declared tool's live schema when it was declared. */
	readonly parameterHashes: ReadonlyMap<string, string>;
	/** {@link SessionToolsHost.forcedSeq} when this head was folded. */
	readonly foldedAtSeq: number;
	/** Whether a request has sent this head; until then replacing it changes no sent bytes. */
	readonly sent: boolean;
	/**
	 * On a model that reads its input append-only, the leading developer run the head's first full request sent
	 * after the payload hook; every later full request sends it again ({@link SessionTools.keepSentSystemPrompt}).
	 */
	readonly sentSystemPrompt?: readonly string[];
	/**
	 * The newest message's timestamp when a hook last had the leading prompt replaced ({@link
	 * SessionTools.foldReplacedPrompt}): the reasoning and the prompt notices up to it belong to the replaced prompt and
	 * are sent no more. The model's later heads keep it.
	 */
	readonly replacedAt?: number;
	readonly promptHash: string;
	readonly toolsHash: string;
}

/** A setting whose change can take a tool out: its id and its live value. */
interface ToolGatingSetting {
	readonly id: string;
	get(settings: Settings): unknown;
}

/** Each setting's value, as JSON, by setting id. */
function settingValues(settings: Settings, sources: readonly ToolGatingSetting[]): Map<string, string> {
	return new Map(sources.map(setting => [setting.id, JSON.stringify(setting.get(settings)) ?? "unset"]));
}

/** `` `id`: `before` → `after` `` for each setting whose value moved between two {@link settingValues} reads. */
function settingChanges(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): string[] {
	return [...after].flatMap(([id, next]) => {
		const previous = before.get(id) ?? "unset";
		return previous === next ? [] : [`\`${id}\`: \`${previous}\` → \`${next}\``];
	});
}

/** The system prompt a request sent over a head, named by the head's prompt hash and fold sequence. */
interface SentPrompt {
	readonly promptHash: string;
	readonly foldedAtSeq: number;
	readonly prompt: string[];
	/** Whether the prompt is a per-turn override ({@link SessionTools.baseOfSystemPrompt}). */
	readonly override: boolean;
}

/** Content hashes of a head's two halves: equal hashes, equal bytes on the wire. */
export function headHashes(
	systemPrompt: readonly string[],
	wire: WireTools | undefined,
): { promptHash: string; toolsHash: string } {
	return { promptHash: systemPromptHash(systemPrompt), toolsHash: wire ? wireToolsHash(wire) : "" };
}

/** A base prompt rendered for a candidate surface, not yet committed. */
interface RenderedHead {
	readonly built: BuildSystemPromptResult;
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
	/**
	 * The system prompt the head was built from, where {@link systemPrompt} is the leading run its first full
	 * request sent on a model that reads its input append-only. Absent elsewhere and in older entries.
	 */
	readonly built?: string[];
	/**
	 * With {@link built}: the per-turn override (a `before_agent_start` hook's prompt) the head's requests sent in place
	 * of {@link built}, so a resumed session tells a later turn's change of it ({@link SentPrompt}). Absent where they
	 * sent {@link built}, and in older entries.
	 */
	readonly override?: string[];
	readonly wire: WireTools | undefined;
	/**
	 * {@link parameterHash} of each declared tool's schema when it was declared, so a restored head
	 * still tells the model about a schema that changed under the same name. Absent in older entries.
	 */
	readonly parameterHashes?: Readonly<Record<string, string>>;
	/** {@link CommittedHead.promptToolNames}. Absent in older entries. */
	readonly promptToolNames?: readonly string[];
	/** {@link CommittedHead.replacedAt}. Absent where no hook had the prompt replaced. */
	readonly replacedAt?: number;
}

/** A {@link PersistedHeadData} as read back, with the {@link headHashes} of its built prompt (computed on read). */
export interface PersistedHead extends PersistedHeadData {
	readonly promptHash: string;
	readonly toolsHash: string;
}

/** The head a `committed-head` session entry carries, or undefined when its data is malformed. */
export function persistedHeadOf(data: unknown): PersistedHead | undefined {
	if (!isRecord(data) || typeof data.modelKey !== "string" || !Array.isArray(data.systemPrompt)) return undefined;
	const systemPrompt = data.systemPrompt.filter((block): block is string => typeof block === "string");
	if (systemPrompt.length !== data.systemPrompt.length) return undefined;
	let built: string[] | undefined;
	if (data.built !== undefined) {
		if (!Array.isArray(data.built) || !data.built.every(block => typeof block === "string")) return undefined;
		built = data.built as string[];
	}
	// Only beside `built`; a malformed override is dropped, as the head stands without it.
	const override =
		built && Array.isArray(data.override) && data.override.every(block => typeof block === "string")
			? (data.override as string[])
			: undefined;
	const sent = {
		...(built ? { built, ...(override ? { override } : {}) } : {}),
		...(typeof data.replacedAt === "number" ? { replacedAt: data.replacedAt } : {}),
	};
	let parameterHashes: Record<string, string> | undefined;
	if (isRecord(data.parameterHashes)) {
		parameterHashes = {};
		for (const [name, hash] of Object.entries(data.parameterHashes)) {
			if (typeof hash !== "string") return undefined;
			parameterHashes[name] = hash;
		}
	}
	const version = typeof data.version === "string" ? data.version : undefined;
	const promptToolNames =
		Array.isArray(data.promptToolNames) && data.promptToolNames.every(name => typeof name === "string")
			? (data.promptToolNames as string[])
			: undefined;
	const wire = data.wire;
	if (wire === undefined) {
		return {
			version,
			modelKey: data.modelKey,
			systemPrompt,
			...sent,
			wire: undefined,
			parameterHashes,
			promptToolNames,
			...headHashes(built ?? systemPrompt, undefined),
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
		...sent,
		wire: restored,
		parameterHashes,
		promptToolNames,
		...headHashes(built ?? systemPrompt, restored),
	};
}

/** The text of a developer input item, in the short form a request builds or the explicit `message` form. */
function developerItemText(item: unknown): string | undefined {
	if (!isRecord(item) || item.role !== "developer" || (item.type !== undefined && item.type !== "message")) {
		return undefined;
	}
	if (typeof item.content === "string") return item.content;
	const [part, ...rest] = Array.isArray(item.content) ? item.content : [];
	return rest.length === 0 && isRecord(part) && part.type === "input_text" && typeof part.text === "string"
		? part.text
		: undefined;
}

/**
 * Where a full request's leading system prompt is, given the developer text of each input item: the run of
 * developer items that holds a block of `systemPrompt` (found by its text in either form), with any edited items
 * before it; with no such block, the developer items at the front; with none there either, nowhere.
 */
function systemPromptRun(
	texts: readonly (string | undefined)[],
	systemPrompt: readonly string[],
): { start: number; end: number } | undefined {
	const found = texts.findIndex(text => text !== undefined && systemPrompt.includes(text));
	let start = found >= 0 ? found : texts[0] !== undefined ? 0 : -1;
	if (start < 0) return undefined;
	while (start > 0 && texts[start - 1] !== undefined) start--;
	let end = start;
	while (end < texts.length && texts[end] !== undefined) end++;
	return { start, end };
}

/**
 * The leading run a full request sent for the `built` system prompt, after the payload hook. Undefined when the
 * hook removed a built block or put the built blocks out of their order; items it put before or between them,
 * and blocks it edited, belong to the run.
 */
function sentSystemPromptRun(input: readonly unknown[], built: readonly string[]): string[] | undefined {
	const texts = input.map(developerItemText);
	const run = systemPromptRun(texts, built);
	const sent = run ? texts.slice(run.start, run.end).filter((text): text is string => text !== undefined) : [];
	if (sent.length < built.length) return undefined;
	let last = -1;
	for (const block of built) {
		const at = sent.indexOf(block, last + 1);
		if (at >= 0) last = at;
		else if (sent.includes(block)) return undefined;
	}
	return sent;
}

/** `item`, a developer item {@link developerItemText} reads, with `text` in place of its text. */
function withDeveloperText(item: Record<string, unknown>, text: string): Record<string, unknown> {
	if (typeof item.content === "string") return { ...item, content: text };
	const [part] = item.content as Record<string, unknown>[];
	return { ...item, content: [{ ...part, text }] };
}

/**
 * `input` with `kept` as its leading developer items, whatever the payload hook left: the hook's run
 * ({@link systemPromptRun}) is replaced in place, and the kept items go first only when there is none. Each
 * kept item takes the form the request built for it (the message form, a cache breakpoint): the built item
 * with its text, else the built item in its place with the kept text, else the short form. Undefined when
 * `input` already sends them.
 */
function withSentSystemPrompt(
	input: readonly unknown[],
	kept: readonly string[],
	built: readonly unknown[],
): unknown[] | undefined {
	const builtTexts = built.map(developerItemText);
	const builtRun = systemPromptRun(builtTexts, kept);
	const forms = builtRun ? built.slice(builtRun.start, builtRun.end) : [];
	const items = kept.map((text, index) => {
		const same = forms.find(item => developerItemText(item) === text);
		if (same) return same;
		const placed = forms.length === kept.length ? forms[index] : undefined;
		return isRecord(placed) ? withDeveloperText(placed, text) : { role: "developer", content: text };
	});
	const run = systemPromptRun(input.map(developerItemText), kept);
	if (!run) return [...items, ...input];
	const { start, end } = run;
	if (Bun.deepEquals(input.slice(start, end), items)) return undefined;
	return [...input.slice(0, start), ...items, ...input.slice(end)];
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
	/** See {@link PersistedHeadData.promptToolNames}. */
	readonly promptToolNames?: readonly string[];
	/** See {@link CommittedHead.replacedAt}. */
	readonly replacedAt?: number;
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

/** A recall a committed turn will deliver as a hidden message, and whether that turn is still current. */
interface StagedRecall {
	readonly recall: string;
	readonly isCurrent: () => boolean;
}

/** The hidden message that delivers `recall` after the turn's newest content ({@link MEMORY_RECALL_MESSAGE_TYPE}). */
function memoryRecallMessage(recall: string): CustomMessage {
	return {
		role: "custom",
		customType: MEMORY_RECALL_MESSAGE_TYPE,
		content: recall,
		attribution: "agent",
		display: false,
		timestamp: Date.now(),
	};
}

/**
 * Owns tool registration, presentation, prompt rendering, skills, and permissions.
 *
 * The request head (base system prompt + pinned tool specs) only changes at a **fold**. Any live
 * change (settings, roster, MCP, skills, memory, workspace roots) proposes one: it folds when the
 * host allows (`headFoldAllowed`: empty transcript, cold cache, or a forced event since this head
 * was folded) and is otherwise held, riding hidden notices until the next allowed fold. Each model
 * keeps its own head, so switching back to a model whose cache is still warm reuses it unchanged.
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
	/** The prompt-change notice prepared over the current head, for {@link takePromptChangeNotice}. */
	#promptChangeNotice:
		| { modelKey: string; headHash: string; notice: CustomMessage<SystemPromptChangeDetails> | undefined }
		| undefined;
	/**
	 * The base prompt the live instructions rendered over the current head, named by the head's model, prompt hash and
	 * fold sequence, where the head may hold a change of it ({@link #renderPromptChangeNotice}). A turn whose prompt a
	 * model that reads its input append-only keeps tells its changes with the turn's sections ({@link #keepSentPrompt}).
	 */
	#liveBasePrompt: (Omit<SentPrompt, "override"> & { modelKey: string }) | undefined;
	/**
	 * The newest notice a turn start or step took ({@link takePromptChangeNotice}), and what says whether the input
	 * that holds it can still reach the context. Until its message is in the context, a preparation counts it as told
	 * while that input can; {@link returnPromptChangeNotice} gives it back.
	 */
	#takenPromptChangeNotice:
		| { notice: CustomMessage<SystemPromptChangeDetails>; onItsWay: (() => boolean) | undefined }
		| undefined;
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
	 * A recall a committed turn preparation will deliver as a hidden message, until the message reaches the
	 * conversation, the turn stops being current or gives the recall back: a fold in between must leave it out
	 * of the prompt too.
	 */
	#stagedRecall: StagedRecall | undefined;
	/**
	 * The unsent head a request captured ({@link noteHeadInFlight}) and has not sent yet: replacing it
	 * would change bytes that request is about to send, so it counts as sent until the request goes
	 * out ({@link markHeadSent}) or its run ends without sending it ({@link clearHeadInFlight}).
	 */
	#inFlightHead: { modelKey: string; promptHash: string; foldedAtSeq: number } | undefined;
	/** The system prompt the request {@link noteHeadInFlight} captured, with its model, until it goes out. */
	#inFlightPrompt: (SentPrompt & { modelKey: string }) | undefined;
	/**
	 * The system prompt the latest request over each model's head sent, by model: a model that reads its input
	 * append-only keeps it when a turn changes its prompt ({@link #keepSentPrompt}).
	 */
	readonly #sentPrompts = new Map<string, SentPrompt>();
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
	#lastTurnSystemPromptOverride: { prompt: string[]; base: string[]; replaces: boolean } | undefined;
	/** See {@link turnPromptPrepared}. */
	#turnPromptPrepared = false;
	#headSignature: string | undefined;
	/** A tool-surface apply committed since {@link takeStepNotices} last looked. */
	#stepNoticesDue = false;
	/** Full enabled set, including tools demoted from the model-visible surface. */
	#enabledToolNames = new Set<string>();
	/** Enabled MCP tools presented only as eval namespace methods: neither top-level nor a tool command. */
	#evalBoundNames = new Set<string>();
	/** Enabled mountable tools presented top-level only because `bash`, the command transport, is not enabled. */
	#transportDemotedNames = new Set<string>();
	/**
	 * For each tool a settings change took out of the enabled set, that change as a refusal names it (one entry per
	 * setting the same reconcile applied). A tool enabled again loses its entry; a tool taken out in any other way
	 * (a host, an extension, an MCP server, a model switch) has none.
	 */
	#settingRemovals = new Map<string, readonly string[]>();
	/**
	 * The tools the latest request that went out declared ({@link markHeadSent}): its payload's list as the agent sent
	 * it, tool commands a Cursor request adds included, and the withdrawn tools its provider re-declares that the
	 * request before it declared (a carried removal); the calls its reply makes were emitted against them, even after
	 * a carry replaced the head. Unset before this process's first request.
	 */
	#requestToolNames: readonly string[] | undefined;
	/**
	 * The tools declared by the head the request in flight captured ({@link noteHeadInFlight}), until it goes out: what
	 * it declares when the agent reports no tool list.
	 */
	#inFlightToolNames: readonly string[] | undefined;
	/** The tool-gating settings' values the last built-in reconcile applied ({@link reconcileBuiltinTools}). */
	#appliedToolGateValues: Map<string, string>;
	/** The `externalThinking` value the last `think` reconcile applied ({@link reconcileThinkTool}). */
	#appliedExternalThinking: Map<string, string>;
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
	#isMcpServerDormant: SessionToolsOptions["isMcpServerDormant"];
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
	#skills: Skill[];
	readonly #publishesSkills: boolean;
	#promptSkills: Skill[];
	#skillWarnings: SkillWarning[];
	#skillsSettings: SkillsSettings | undefined;
	#skillsReloadable: boolean;
	/** Explicit `skillPaths` skills, re-added to every discovery so a reload keeps them. */
	#explicitSkills: Skill[];
	readonly #mergeDiscoveredSkillPaths: boolean;
	/**
	 * Pristine inherited skill snapshot for merge-marked subagent sessions,
	 * captured on the first discovery merge. Every merge rebuilds from this
	 * base so contributions that disappear (deleted file, handler no longer
	 * returning the directory) drop back out on reload.
	 */
	#inheritedSkillsBase: Skill[] | undefined;
	/** Skill directories the last `resources_discover` round returned; reused by ordinary rescans. */
	#extensionSkillDirectories: string[] | undefined;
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
	#acpPermissionDecisions = new Map<string, "allow_always" | "reject_always">();

	constructor(host: SessionToolsHost, options: SessionToolsOptions) {
		this.#host = host;
		this.#appliedToolGateValues = settingValues(host.settings, cfgSessionToolGates.sources);
		this.#appliedExternalThinking = settingValues(host.settings, cfgExternalThinking.sources);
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
		this.#isMcpServerDormant = options.isMcpServerDormant;
		this.#bindsMcpToEval = options.bindsMcpToEval;
		this.#mcpNamespaceThreshold = options.mcpNamespaceThreshold;
		this.#toolCommands = options.toolCommands;
		if (this.#toolCommands && this.#toolCommands.tools !== this.#toolRegistry) {
			throw new Error("tool command state must reference the canonical session tool map");
		}
		if (this.#toolCommands) this.#toolCommands.decorateExecution = tool => this.#wrapToolForAcpPermission(tool);
		this.#setActiveToolNames = options.setActiveToolNames;
		this.#baseSystemPrompt = options.baseSystemPrompt;
		this.#systemPromptSources = options.systemPromptSources;
		this.#skills = options.skills ?? [];
		this.#publishesSkills = options.publishesSkills !== false;
		this.#promptSkills = this.#skills;
		this.#hiddenSkillNames =
			options.initialSkillVisibility?.hiddenNames ??
			(options.inheritedHiddenSkillNames?.length ? new Set(options.inheritedHiddenSkillNames) : NO_HIDDEN_SKILLS);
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
		this.#host.agent.setSystemPrompt(this.#turnSystemPromptOverride ?? base);
	}

	/**
	 * Registers the per-turn `before_agent_start` system-prompt override and
	 * applies it to the agent. Base rebuilds during the turn preserve it until
	 * {@link clearTurnSystemPromptOverride}. A model that reads its input append-only keeps the prompt it was sent
	 * instead, and is told the change ({@link #keepSentPrompt}). `replaces`: the hook opted in to replace that prompt,
	 * which {@link foldReplacedPrompt} did where its bytes differ.
	 */
	setTurnSystemPromptOverride(prompt: string[], base: string[], replaces = false): void {
		const kept = this.#keepSentPrompt(prompt, true);
		// The kept prompt is the one the latest override built, or a base: the agent sends it, not this override.
		if (!kept) this.#lastTurnSystemPromptOverride = { prompt, base, replaces };
		this.#turnSystemPromptOverride = kept ?? prompt;
		this.#turnPromptPrepared = true;
		this.#host.agent.setSystemPrompt(kept ?? prompt);
	}

	/**
	 * Runs `commit`, which puts the system prompt of a turn on the agent, and hands `onCommitted` the call that takes it
	 * off again if the turn never starts. A request with no preparation of its own (an idle `/compact`, `/btw`) would
	 * go out with it. The call puts back the prompt it replaced, or the base if that was rebuilt since, and leaves a
	 * later turn's prompt alone.
	 */
	commitTurnSystemPrompt<T>(commit: () => T | undefined, onCommitted: (undo: () => void) => void): T | undefined {
		const { agent } = this.#host;
		const replaced = agent.state.systemPrompt;
		const base = this.#baseSystemPrompt;
		const lastOverride = this.#lastTurnSystemPromptOverride;
		const result = commit();
		if (result === undefined) return undefined;
		const committed = agent.state.systemPrompt;
		onCommitted(() => {
			if (this.#turnSystemPromptOverride === committed) this.#turnSystemPromptOverride = undefined;
			if (agent.state.systemPrompt !== committed) return;
			this.#turnPromptPrepared = false;
			if (this.#baseSystemPrompt !== base) {
				agent.setSystemPrompt(this.#baseSystemPrompt);
				return;
			}
			this.#lastTurnSystemPromptOverride = lastOverride;
			agent.setSystemPrompt(replaced);
		});
		return result;
	}

	/**
	 * The base prompt a system prompt the agent sent was built from: the hook's input when it is a
	 * per-turn override, else the prompt itself, since every other prompt applied to the agent is a base.
	 */
	baseOfSystemPrompt(prompt: string[]): string[] {
		return prompt === this.#lastTurnSystemPromptOverride?.prompt ? this.#lastTurnSystemPromptOverride.base : prompt;
	}

	/**
	 * Drops the active per-turn override. Turn-end `finally` leaves the override on the
	 * agent so idle-time `/compact`, handoff, and `/btw` share that turn's cached prefix;
	 * pass `{ applyBase: true }` on the next turn's commit when no override is returned.
	 */
	clearTurnSystemPromptOverride(options?: { applyBase?: boolean }): void {
		this.#turnSystemPromptOverride = options?.applyBase
			? this.#keepSentPrompt(this.#baseSystemPrompt, false)
			: undefined;
		this.#turnPromptPrepared = options?.applyBase === true;
		if (options?.applyBase) this.#applyAgentSystemPrompt(this.#baseSystemPrompt);
	}

	/** Whether a preparation put the system prompt of the turn in progress on the agent, with an override or without. */
	get turnPromptPrepared(): boolean {
		return this.#turnPromptPrepared;
	}

	/**
	 * For a model that reads its input append-only, the system prompt the latest request over its current head sent,
	 * which the turn keeps in place of `turnPrompt`, the prompt the turn would send: changing it would change the
	 * leading items of every later request. The notice of the sections `turnPrompt` changes is prepared for the turn to
	 * take; where the head holds a change of its base, the notice tells the base's changed sections too, in place of the
	 * whole-prompt notice. Undefined where the head has sent nothing, and where neither `turnPrompt` (an `override`),
	 * nor the kept prompt, nor a notice told over the head comes from an override: the head's own notices tell a change
	 * of its base ({@link #renderPromptChangeNotice}).
	 */
	#keepSentPrompt(turnPrompt: string[], override: boolean): string[] | undefined {
		if (!isAppendOnlyModel(this.#host.model())) return undefined;
		const head = this.#headModelKey === undefined ? undefined : this.#heads.get(this.#headModelKey);
		const sent = head && this.#sentPrompts.get(head.modelKey);
		if (!head?.sent || !sent || sent.promptHash !== head.promptHash || sent.foldedAtSeq !== head.foldedAtSeq) {
			return undefined;
		}
		const context = this.#promptChangeContext();
		if (!override && !sent.override && !hasSystemPromptSectionNotice(head.promptHash, context)) return undefined;
		const live = this.#liveBasePrompt;
		// A held change of the base goes in the same notice as the turn's sections, in place of the whole-prompt one.
		const base =
			this.#headDrift &&
			live?.modelKey === head.modelKey &&
			live.promptHash === head.promptHash &&
			live.foldedAtSeq === head.foldedAtSeq
				? live.prompt
				: undefined;
		let notice: CustomMessage<SystemPromptChangeDetails> | null | undefined;
		try {
			notice = systemPromptSectionNotice(
				head,
				sent.prompt,
				turnPrompt,
				context,
				this.#host.sessionManager.storeMask(),
				base,
			);
		} catch (error) {
			logger.debug("Prompt sections for the change notice failed", { error: String(error) });
			return undefined;
		}
		// A whole-prompt notice told a prompt whose sections are unknown: the prepared one, which holds the whole live
		// prompt, goes first, and a later turn tells the sections over it.
		if (notice === null) return sent.prompt;
		if (notice || base) this.#promptChangeNotice = { modelKey: head.modelKey, headHash: head.promptHash, notice };
		return sent.prompt;
	}

	/**
	 * Folds the head of a model that reads its input append-only for `prompt`, with which a `before_agent_start` hook
	 * asked to replace the leading prompt: the exception from the rule that a sent prompt is kept. Folds nothing where
	 * the head sent this prompt, or has sent nothing yet. The fold takes a held change of the base with it, over which
	 * the hooks then have to build their prompt again. Resolves to whether it folded.
	 */
	foldReplacedPrompt(prompt: readonly string[]): Promise<boolean> {
		return this.runToolRegistryMutation(async () => {
			const model = this.#host.model();
			const head = this.#currentHead();
			if (!model || !isAppendOnlyModel(model) || head?.modelKey !== wireModelKey(model)) return false;
			const { messages } = this.#host.agent.state;
			const recorded = this.#sentPrompts.get(head.modelKey);
			if (head.sent) {
				// A record from before heads recorded what they sent says only what the head was built from.
				if (this.#sameStoredPrompt(recorded?.prompt ?? head.systemPrompt, prompt)) return false;
			} else {
				// Replies of this model with no head on record are an earlier release's: what they were sent with is unknown.
				const replied = messages.some(
					message =>
						message.role === "assistant" && message.provider === model.provider && message.model === model.id,
				);
				if (!replied || recorded || head.replacedAt !== undefined) return false;
			}
			const replacedAt = messages.reduce((last, { timestamp }) => Math.max(last, timestamp), head.replacedAt ?? 0);
			// As unsent, the head is free to fold, and the fold's first full request records its own leading run.
			this.#heads.set(head.modelKey, { ...head, sent: false, sentSystemPrompt: undefined, replacedAt });
			this.#sentPrompts.delete(head.modelKey);
			this.#promptChangeNotice = undefined;
			this.#takenPromptChangeNotice = undefined;
			await this.proposeHeadRefresh();
			return true;
		});
	}

	/** Whether two prompts are the same in the session store's form: a resumed head holds its secrets masked. */
	#sameStoredPrompt(left: readonly string[], right: readonly string[]): boolean {
		if (samePromptBlocks(left, right)) return true;
		try {
			const mask = this.#host.sessionManager.storeMask();
			if (!mask) return false;
			const masked = (block: string) => mask.maskText(block);
			return samePromptBlocks(left.map(masked), right.map(masked));
		} catch (error) {
			logger.debug("Masking a replaced prompt to compare it failed", { error: String(error) });
			return false;
		}
	}

	/** {@link CommittedHead.replacedAt} of the current head. */
	get promptReplacedAt(): number | undefined {
		return this.#currentHead()?.replacedAt;
	}

	/** The live skill registry: what `skill://` and `/skill:` resolve. */
	get skills(): Skill[] {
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
	 * prompt's skill list at the next allowed fold. The inherited base a discovery merge rebuilds from
	 * follows the same re-pointing, so a later reload does not bring back an entry whose file is gone.
	 * Runs in the registry-mutation queue, so it cannot land between a reload merge's read of the base
	 * and its write of the list.
	 */
	replaceSkills(skills: readonly Skill[]): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			const base = this.#inheritedSkillsBase;
			const previousByName = new Map(this.#skills.map(skill => [skill.name, skill]));
			const nextByName = new Map(skills.map(skill => [skill.name, skill]));
			this.adoptSkills(skills);
			this.#inheritedSkillsBase = base?.flatMap(skill => {
				// An inherited entry an extension's skill replaced was not in the list: keep it as inherited.
				if (previousByName.get(skill.name)?.filePath !== skill.filePath) return [skill];
				const next = nextByName.get(skill.name);
				return next ? [next] : [];
			});
			await this.proposeHeadRefresh();
			this.#host.notifyCommandMetadataChanged();
		});
	}

	/** Stores a fixed skill list, the base of later discovery merges, for a caller that refreshes the head and notifies itself. */
	adoptSkills(skills: readonly Skill[]): void {
		this.#skills = [...skills];
		this.#inheritedSkillsBase = undefined;
		if (this.#publishesSkills && this.#host.agentKind() === "main") {
			setActiveSkills(this.#skills);
		}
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
	 * The process snapshot follows only while it is this session's list, so another session's stays
	 * published, and never for a session that does not publish its skills.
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
			const published = this.#publishesSkills && getActiveSkills() === this.#skills;
			this.#skills = discovered.skills;
			this.#skillWarnings = discovered.warnings;
			this.#skillsSettings = skillsSettings;
			if (published) setActiveSkills(this.#skills);
			this.#host.notifyCommandMetadataChanged();
			return this.#skills;
		});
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

	/** Derives the candidate surface without publishing it. */
	#derivePromptSurface(): PromptSurface {
		return {
			hiddenSkillNames: this.#restoredPromptHiddenSkillNames ?? this.#hiddenSkillNames,
			skillHintVisible: cfgSkillful.get(this.#host.settings) === true && this.#promptSkills.length > 0,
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
			discoveredAgents: publishedAgentDiscovery(
				this.#host.sessionManager.getCwd(),
				this.#host.effectiveExtensionRoots(),
			),
			// A copy: the committed snapshot must not follow a source that mutates its map.
			mcpInstructions: new Map(this.#getMcpServerInstructions?.()),
			mcpRoutes: this.#mountedMCPRouteSignature(),
			securityEnabled: cfgSecurityEnabled.get(this.#host.settings) === true,
			modelPrompt: this.#modelPromptKey(),
		};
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
					let resumeDeadline: (() => void) | undefined;
					try {
						const outcome = await requestPermissionWithSteering(
							this.#host,
							signal,
							ctx,
							requestSignal => {
								// The loop's execution clock excludes the time a person takes to decide.
								resumeDeadline = ctx?.toolCall?.holdDeadline?.();
								return this.#host.waitForUser(() => {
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
								});
							},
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
						).finally(() => resumeDeadline?.());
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
		// where the provider cannot carry the change after the prefix for free. An append-only model has no
		// such trade: its earlier input never changes before a compaction.
		const model = this.#host.model();
		const immediate =
			cfgApplyToolChangesImmediately.get(this.#host.settings) === true &&
			!(model && (this.#carries(model) || isAppendOnlyModel(model)));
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
		// A tool enabled again no longer carries the setting change that took it out.
		for (const name of this.#enabledToolNames) this.#settingRemovals.delete(name);
		const currentTools = this.#host.agent.state.tools;
		const replaced =
			currentTools.length !== tools.length || currentTools.some((tool, index) => tool !== tools[index]);
		if (replaced) this.#host.agent.setTools(tools);
		this.#host.agent.setStandbyTools(standbyTools(this.#toolRegistry, validToolNames));
		if (rendered) {
			this.#commitHead(rendered, foldCause ?? "roster");
		} else if (fold) {
			// No prompt renderer, or a model switch that renders the same prompt: only the tool half moves.
			this.#headSignature = signature;
			if (!this.#rebuildSystemPrompt) this.#promptSurface = candidate;
			this.#commitHead(undefined, foldCause ?? "roster");
		} else if (changed || replaced) {
			if (changed) this.#headDrift = true;
			// A replaced tool may differ only in its schema, which the signature leaves out.
			this.#commitHead(undefined, "tool-change", true);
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

	/**
	 * Whether the current head may be replaced now. `force` folds regardless (explicit user
	 * rebuilds and forced events); otherwise the host decides from the transcript, the model's
	 * cache state and the forced-event sequence.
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
			if (head) return this.#host.headFoldAllowed(key, head.foldedAtSeq);
			const persisted = this.#host.persistedHead(model);
			return !persisted || this.#host.headFoldAllowed(key, this.#persistedFoldedAtSeq(persisted));
		}
		// A head no request has sent can be replaced for free.
		return !head || !this.#headSent(head) || this.#host.headFoldAllowed(key, head.foldedAtSeq);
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
		const built = await this.#promptSurfaceScope.run(candidate, () =>
			rebuildSystemPrompt(
				activeToolNames,
				this.#toolRegistry,
				this.#toolCommands,
				candidate.hiddenSkillNames,
				this.#carriedRecalls(),
			),
		);
		return { built, candidate, signature, activeToolNames };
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
			this.#promptSurface = rendered.candidate;
			this.#headSignature = rendered.signature;
			this.#setBasePromptToolCommandNames(built.toolCommandCatalogNames);
			this.#host.clearMemoryPromotionSnapshot();
		}
		// Notice baselines follow only what a render (or a renderer-less head) actually declares.
		if (rendered || !this.#rebuildSystemPrompt) {
			this.#promptSkills = this.#skills;
		}
		this.#applyAgentSystemPrompt(this.#baseSystemPrompt);
		const wire = this.#host.agent.commitWireTools();
		invalidateToolSchemaMetadata(this.#host.agent.state.tools);
		const head = this.#recordCommittedHead(wire, rendered?.activeToolNames ?? this.getActiveToolNames(), false);
		if (!head) return;
		// The new head keeps no leading run: a sent append-only head folds only after a compaction, and the fold's
		// first full request records the run of the new epoch ({@link keepSentSystemPrompt}).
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
		const { modelKey, systemPrompt, wire, promptHash, toolsHash, parameterHashes, promptToolNames, replacedAt } =
			head;
		return {
			modelKey,
			systemPrompt,
			wire,
			promptHash,
			toolsHash,
			parameterHashes: Object.fromEntries(parameterHashes),
			promptToolNames,
			replacedAt,
		};
	}

	/**
	 * Stores the committed fields as the current model's head; `sent` when its bytes are already on the
	 * wire. `restored` is a head the branch persisted earlier: its fold sequence and declared schemas.
	 */
	#recordCommittedHead(
		wire: WireTools | undefined,
		activeToolNames: readonly string[],
		sent: boolean,
		restored?: {
			foldedAtSeq: number;
			parameterHashes: Readonly<Record<string, string>> | undefined;
			promptToolNames: readonly string[] | undefined;
			replacedAt: number | undefined;
		},
	): CommittedHead | undefined {
		const model = this.#host.model();
		if (!model) return undefined;
		const head: CommittedHead = {
			modelKey: wireModelKey(model),
			systemPrompt: this.#baseSystemPrompt,
			sources: this.#systemPromptSources,
			wire,
			surface: this.#promptSurface,
			promptSkills: this.#promptSkills,
			signature: this.#headSignature,
			toolCommandNames: this.#basePromptToolCommandNames,
			routedToolCommandNames: this.#basePromptRoutedToolCommandNames,
			activeToolNames: [...activeToolNames],
			promptToolNames: [...(restored?.promptToolNames ?? activeToolNames)],
			// Older entries did not persist the declared schemas: the live ones are the best guess.
			parameterHashes: restored?.parameterHashes
				? new Map(Object.entries(restored.parameterHashes))
				: this.#liveParameterHashes(),
			foldedAtSeq: restored?.foldedAtSeq ?? this.#host.forcedSeq(),
			replacedAt: restored ? restored.replacedAt : this.#heads.get(wireModelKey(model))?.replacedAt,
			sent,
			...headHashes(this.#baseSystemPrompt, wire),
		};
		this.#heads.set(head.modelKey, head);
		this.#headModelKey = head.modelKey;
		this.#headDrift = false;
		this.#rosterAdvertised = NO_ROSTER_DIFFERENCE;
		return head;
	}

	/**
	 * Makes a head the branch persisted for the current model its committed head, bytes unchanged:
	 * the transcript was sent with it, and the first allowed fold absorbs whatever live state changed.
	 */
	#adoptPersistedHead(restored: PersistedHead): void {
		// The head keeps the prompt it was built from; an entry with `built` recorded the run its requests sent.
		const built = restored.built ?? restored.systemPrompt;
		this.#baseSystemPrompt = built;
		this.#applyAgentSystemPrompt(built);
		this.#host.agent.setWireTools(restored.wire);
		const head = this.#recordCommittedHead(
			restored.wire,
			restored.wire?.tools.map(tool => tool.name) ?? this.getActiveToolNames(),
			true,
			{
				foldedAtSeq: this.#persistedFoldedAtSeq(restored),
				parameterHashes: restored.parameterHashes,
				promptToolNames: restored.promptToolNames,
				replacedAt: restored.replacedAt,
			},
		);
		if (head && restored.built) {
			this.#heads.set(head.modelKey, { ...head, sentSystemPrompt: restored.systemPrompt });
			// What the head's requests sent, so the first turn that changes it keeps it and is told the change.
			this.#sentPrompts.set(head.modelKey, {
				promptHash: head.promptHash,
				foldedAtSeq: head.foldedAtSeq,
				prompt: restored.override ?? built,
				override: restored.override !== undefined,
			});
		}
		this.#headDrift = true;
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
		this.#baseSystemPrompt = head.systemPrompt;
		this.#systemPromptSources = head.sources;
		this.#promptSurface = head.surface;
		this.#promptSkills = head.promptSkills;
		this.#headSignature = head.signature;
		this.#basePromptToolCommandNames = head.toolCommandNames;
		this.#basePromptRoutedToolCommandNames = head.routedToolCommandNames;
		this.#headModelKey = head.modelKey;
		this.#applyAgentSystemPrompt(head.systemPrompt);
		this.#host.agent.setWireTools(head.wire);
		this.#headDrift = true;
		this.#rosterAdvertised = NO_ROSTER_DIFFERENCE;
	}

	/**
	 * Folds held drift when that has become allowed: called before each model call, after a model
	 * change and after a forced event. A no-op while the head is current or the change must stay held.
	 */
	reconcileHead(): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			if (this.#host.isDisposed()) return;
			// Once the context holds the recall a turn committed to deliver, the context alone says whether it still
			// does: a compaction can take the message out, and the prompt rendered after it must carry the recall.
			if (this.#stagedRecall) this.#carriedRecalls();
			const model = this.#host.model();
			// Hosts without an explicit capture still fold the startup head against its own tools.
			this.seedHeadSignature();
			const switched = model !== undefined && wireModelKey(model) !== this.#headModelKey;
			// Drift held on the head being left must be rendered, not reused, for the new model.
			const reusable = switched && !this.#headDrift;
			if (switched) this.#switchHead(model);
			// A head no request has sent re-pins the live tool specs for free (the startup head is
			// pinned before session wiring finishes).
			const current = this.#headModelKey === undefined ? undefined : this.#heads.get(this.#headModelKey);
			if (!this.#headDrift && current && !this.#headSent(current)) {
				this.#commitHead(undefined, "start");
				return;
			}
			if (!this.#headDrift) return;
			if (!this.#headFoldAllowed(false)) {
				// A resumed head can lack tools this process started with. An append-only model carries them, as a
				// held refresh does; any other model keeps the head and is told the change by notice.
				if (isAppendOnlyModel(model)) this.#commitHead(undefined, "tool-change", true);
				return;
			}
			await this.#applyActiveToolsByName(this.getEnabledToolNames(), reusable ? "model" : "fold");
		});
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
	}

	/** The current model's committed head, as persisted. */
	get committedHead(): PersistedHead | undefined {
		const head = this.#headModelKey === undefined ? undefined : this.#heads.get(this.#headModelKey);
		if (!head) return undefined;
		const { modelKey, systemPrompt, wire, promptHash, toolsHash, parameterHashes, promptToolNames, replacedAt } =
			head;
		return {
			modelKey,
			systemPrompt,
			wire,
			promptHash,
			toolsHash,
			parameterHashes: Object.fromEntries(parameterHashes),
			promptToolNames,
			replacedAt,
		};
	}

	/**
	 * On a model that reads its input append-only, keeps a full request's leading developer run as the head's
	 * first full request sent it. `built` is the request as built and `sent` the request after the payload hook;
	 * the result's `payload` puts the kept run back in place of the run the hook left (undefined when nothing
	 * changes). `fold` is the fold this request writes: with no run kept yet, the run `sent` sends becomes the
	 * kept one. The result's `sent` is the run that fold records; undefined when the request keeps none. With it,
	 * `override` is the per-turn override the request sent in place of the fold's prompt, which the fold records too.
	 */
	keepSentSystemPrompt(
		model: Model,
		built: unknown,
		sent: unknown,
		fold?: Pick<HeadFold, "systemPrompt" | "promptHash">,
	): { payload?: Record<string, unknown>; sent?: readonly string[]; override?: readonly string[] } {
		if (!isAppendOnlyModel(model) || !isRecord(sent)) return {};
		const chained = sent.previous_response_id != null;
		const sentInput = Array.isArray(sent.input) ? sent.input : undefined;
		if (!chained && !sentInput) return {};
		const head = this.#heads.get(wireModelKey(model));
		// A fold made while the request was in flight replaced the head it sends.
		if (!head || (fold && fold.promptHash !== head.promptHash)) return {};
		const kept = head.sentSystemPrompt;
		// Recorded when the request went out (`markHeadSent`), before its payload hook ran.
		const sentPrompt = fold && this.#sentPrompts.get(head.modelKey);
		const override =
			sentPrompt?.override &&
			sentPrompt.promptHash === head.promptHash &&
			sentPrompt.foldedAtSeq === head.foldedAtSeq
				? sentPrompt.prompt
				: undefined;
		// A chained request sends no leading run: its chain starts with the run its first full request sent.
		if (chained || !sentInput) return kept && fold ? { sent: kept, override } : {};
		if (!kept) {
			// A prompt that replaces the base's may have fewer blocks than it: the run is the replacement's own.
			const replacement = this.#lastTurnSystemPromptOverride;
			const blocks =
				replacement?.replaces && replacement.prompt === override
					? normalizeSystemPrompts(override)
					: fold?.systemPrompt;
			const run = blocks && sentSystemPromptRun(sentInput, blocks);
			if (run) this.#heads.set(head.modelKey, { ...head, sentSystemPrompt: run });
			return { sent: run, override: run ? override : undefined };
		}
		const builtInput = isRecord(built) && Array.isArray(built.input) ? built.input : [];
		const input = withSentSystemPrompt(sentInput, kept, builtInput);
		return { payload: input && { ...sent, input }, sent: kept, override };
	}

	/**
	 * A request captured the committed head for its model call. It is not sent yet: the call may
	 * still be gated, cancelled or fail its setup, which {@link clearHeadInFlight} reports.
	 */
	noteHeadInFlight(): void {
		// A warm revival renders the parked listing's hides until its first request captured it.
		this.#restoredPromptHiddenSkillNames = undefined;
		const head = this.#headModelKey === undefined ? undefined : this.#heads.get(this.#headModelKey);
		// What this request declares when the agent reports no tool list as it goes out ({@link markHeadSent}).
		this.#inFlightToolNames = head?.activeToolNames;
		this.#inFlightHead =
			head && !head.sent
				? { modelKey: head.modelKey, promptHash: head.promptHash, foldedAtSeq: head.foldedAtSeq }
				: undefined;
		// The agent sends the prompt it holds now. A prompt a turn kept is the one sent before: an override where that
		// one was, after a resume too, where no hook of this process built it.
		const prompt = this.#host.agent.state.systemPrompt;
		const previous = head && this.#sentPrompts.get(head.modelKey);
		this.#inFlightPrompt = head && {
			modelKey: head.modelKey,
			promptHash: head.promptHash,
			foldedAtSeq: head.foldedAtSeq,
			prompt,
			override: (previous?.prompt === prompt && previous.override) || this.baseOfSystemPrompt(prompt) !== prompt,
		};
	}

	/**
	 * The request that captured the head went out: from now on replacing it changes sent bytes. `declaredToolNames` are
	 * the tools it declares, as the agent sent them: a call its reply makes to one taken out meanwhile is refused.
	 * `carriedToolNames` are the withdrawn tools its provider re-declares beside them (Anthropic carries a removal after
	 * the cached prefix and keeps the definition): the ones the request before it declared stay declared, so a call to
	 * one is refused too, not answered as not found. Standby tools the provider declares were never enabled and stay
	 * out.
	 */
	markHeadSent(declaredToolNames?: readonly string[], carriedToolNames?: readonly string[]): void {
		const inFlight = this.#inFlightHead;
		this.#inFlightHead = undefined;
		const head = inFlight && this.#heads.get(inFlight.modelKey);
		// A forced fold while the request was in flight replaced the head it sent; the new one is unsent.
		if (head && !head.sent && head.promptHash === inFlight.promptHash && head.foldedAtSeq === inFlight.foldedAtSeq) {
			this.#heads.set(head.modelKey, { ...head, sent: true });
		}
		const sent = this.#inFlightPrompt;
		this.#inFlightPrompt = undefined;
		const sentHead = sent && this.#heads.get(sent.modelKey);
		if (sentHead && sentHead.promptHash === sent.promptHash && sentHead.foldedAtSeq === sent.foldedAtSeq) {
			this.#sentPrompts.set(sent.modelKey, sent);
		}
		const sentNames = declaredToolNames ?? this.#inFlightToolNames;
		const previous = this.#requestToolNames;
		const carried = carriedToolNames?.filter(name => previous?.includes(name) && !sentNames?.includes(name));
		const declared = sentNames && carried?.length ? [...sentNames, ...carried] : sentNames;
		if (declared) this.#requestToolNames = declared;
		this.#inFlightToolNames = undefined;
	}

	/** The run ended: a head a request captured but never sent is replaceable again. */
	clearHeadInFlight(): void {
		this.#inFlightHead = undefined;
		this.#inFlightPrompt = undefined;
		this.#inFlightToolNames = undefined;
	}

	/**
	 * Forgets every model's head after the transcript changed underneath (new session, reset,
	 * switch, branch move): heads describe what a transcript was sent with. `restored` is the new
	 * transcript's persisted head for the current model; it stays committed until a fold is allowed.
	 */
	restartHeads(restored: PersistedHead | undefined): void {
		this.#heads.clear();
		this.#sentPrompts.clear();
		// No request over the new transcript went out yet: its replayed calls answer to the restored head.
		this.#requestToolNames = undefined;
		this.#headDrift = true;
		// A notice prepared or taken over the old transcript tells the new one nothing, and the new one's preparation
		// does not count it as told.
		this.#promptChangeNotice = undefined;
		this.#takenPromptChangeNotice = undefined;
		this.#liveBasePrompt = undefined;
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
			if (!this.#host.headFoldAllowed(key, kept.foldedAtSeq)) {
				this.#restoreCommittedHead(kept);
				return;
			}
		} else {
			const persisted = this.#host.persistedHead(model);
			if (persisted && !this.#host.headFoldAllowed(key, this.#persistedFoldedAtSeq(persisted))) {
				this.#adoptPersistedHead(persisted);
				return;
			}
		}
		this.#headModelKey = undefined;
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
			}
		}
	}

	/**
	 * Why a call to `name` must not run, for a tool the request that made the call declared while the session no
	 * longer enables it in any presentation (taken out since): the setting change that took it out when one did
	 * ({@link #settingRemovals}), and, while the committed head still declares it (a held change; its pinned tool list
	 * counts, which holds the tool commands a Cursor head adds), that it stays listed until the prompt is rebuilt. The
	 * request's declarations are the tools the latest request that went out declared ({@link #requestToolNames}), so a
	 * carry that replaced the head meanwhile does not let the call run, nor does a tool command deselected after a
	 * Cursor request declared it; before this process's first request over the transcript (calls replayed on resume)
	 * the committed head stands in. Undefined for every other tool, a tool moved into a tool command included. Read
	 * from live state at each call, so it holds when asked.
	 *
	 * `refusedAtPreparation`: the call was refused when prepared and does not run whatever the answer. The answer is
	 * its result: the refusal while the tool is still off, or that it is back, only when a presentation enables it.
	 */
	heldToolRefusal(name: string, refusedAtPreparation = false): string | undefined {
		if (this.getEnabledToolNames().includes(name)) {
			return refusedAtPreparation ? prompt.render(heldToolRefusalPrompt, { tool: name, back: true }) : undefined;
		}
		const head = this.#currentHead();
		const held =
			head !== undefined &&
			(head.activeToolNames.includes(name) || head.wire?.tools.some(tool => tool.name === name) === true);
		if (!(this.#requestToolNames?.includes(name) ?? held)) return undefined;
		const changes = this.#settingRemovals.get(name) ?? [];
		return prompt.render(heldToolRefusalPrompt, {
			tool: name,
			changes: changes.length > 0 ? changes.join("; ") : undefined,
			several: changes.length > 1,
			held,
		});
	}

	/**
	 * The hidden notice for a held roster change: tools enabled since the committed head (callable
	 * once a fold declares them), tools no longer enabled (refused when called), declared tools whose
	 * parameters changed, and what an earlier notice said that no longer holds (a removed tool enabled
	 * again). Derived from the committed head, the live roster and the last notice, and told once per
	 * difference.
	 */
	takePendingToolRosterNotice(): CustomMessage<ToolRosterNoticeDetails> | undefined {
		const head = this.#headModelKey === undefined ? undefined : this.#heads.get(this.#headModelKey);
		if (!head) return undefined;
		// Held drift a fold may now absorb (a forced event since, a cold cache) folds before this
		// request's model call: it declares the live roster itself, so there is nothing to tell.
		if (this.#headDrift && this.#headFoldAllowed(false)) return undefined;
		const declared = new Set(head.activeToolNames);
		const liveTools = this.#host.agent.state.tools;
		const live = liveTools.map(tool => tool.name);
		const liveSet = new Set(live);
		// An append-only model gets an added tool with the request itself (see {@link reconcileHead}).
		const added = isAppendOnlyModel(this.#host.model()) ? [] : live.filter(name => !declared.has(name));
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
	 * Builds the hidden notice reconciling the eval preludes the model knows with
	 * the live set. Delivered with the next user prompt instead of rebuilding the
	 * system prompt, so toggling `/computer` mid-session keeps the provider
	 * cache prefix intact.
	 *
	 * Known preludes are the committed base snapshot, then every prelude notice
	 * still in context, applied in order. Deriving this from the transcript
	 * rather than tracked state stays truthful across base rebuilds (which absorb
	 * the live set), compaction (which drops old notices), and resume.
	 */
	takeEvalPreludeNotice(): CustomMessage<EvalPreludeNoticeDetails> | undefined {
		const base = this.#baseSystemPrompt.join("\n\n");
		const known = new Map(this.#promptSurface.evalPreludes.map(definition => [definition.name, base]));
		for (const message of this.#host.agent.state.messages) {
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
	takeMcpInstructionsNotice(): CustomMessage<McpInstructionsNoticeDetails> | undefined {
		const known = new Map(this.#promptSurface.mcpInstructions);
		for (const message of this.#host.agent.state.messages) {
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
		const removed = [...known.keys()].filter(server => !live.has(server) && !this.#isMcpServerDormant?.(server));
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
	 * announced twice. A prompt change held during the run goes first. Empty when no
	 * tool-surface apply or held prompt change happened since the last call.
	 */
	takeStepNotices(): CustomMessage[] {
		if (!this.#stepNoticesDue) return [];
		this.#stepNoticesDue = false;
		const baseDelivered = this.#turnSystemPromptOverride === undefined;
		const mount = this.#projectPendingToolCommandMountNotice(baseDelivered, baseDelivered);
		if (mount) this.#consumeToolCommandMountProjection(mount);
		const notices: Array<CustomMessage | undefined> = [
			this.takePromptChangeNotice(),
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
	 * in context, then every notice in `ahead` (messages queued to reach the model
	 * before this one), applied in order — mirroring {@link takeEvalPreludeNotice}.
	 * `only` limits the notice to announcing those agents, leaving every other
	 * change to the message that carries it. `staged` adds agents that a queued
	 * input will publish when it reaches the transcript.
	 */
	takeSessionAgentNotice(
		ahead: Iterable<AgentMessage> = [],
		only?: ReadonlySet<string>,
		staged: readonly AgentDefinition[] = [],
	): CustomMessage<SessionAgentNoticeDetails> | undefined {
		const known = new Set(this.#promptSurface.sessionAgents.map(agent => agent.name));
		for (const messages of [this.#host.agent.state.messages, ahead]) {
			for (const message of messages) {
				if (message.role !== "custom" || message.customType !== SESSION_AGENT_NOTICE_TYPE) continue;
				const details = message.details;
				if (!isRecord(details) || !Array.isArray(details.added) || !Array.isArray(details.removed)) continue;
				for (const name of details.added) if (typeof name === "string") known.add(name);
				for (const name of details.removed) if (typeof name === "string") known.delete(name);
			}
		}
		const live = [...this.#host.sessionAgents(), ...staged];
		const liveNames = new Set(live.map(agent => agent.name));
		const added = live.filter(agent => !known.has(agent.name) && (!only || only.has(agent.name)));
		const removed = only ? [] : [...known].filter(name => !liveNames.has(name));
		if (added.length === 0 && removed.length === 0) return undefined;
		return {
			role: "custom",
			customType: SESSION_AGENT_NOTICE_TYPE,
			content: prompt.render(sessionAgentNoticePrompt, {
				added: added.map(agent => ({ name: agent.name, description: agent.description })),
				removed,
			}),
			details: { added: added.map(agent => agent.name), removed },
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		};
	}

	/**
	 * Builds the hidden notice reconciling the discovered agents the task
	 * description lists with the latest discovery scan. Spawning reads its own
	 * fresh scan, so a new agent works before and after the notice.
	 *
	 * Only an append-only model ({@link isAppendOnlyModel}) is told: it keeps the
	 * task description it was sent until a compaction, so a rescan mid-session
	 * (an agent file added through the agents hub, a plugin reload) would not
	 * reach it otherwise. Other models take the new list at their next fold.
	 *
	 * Known agents are the committed base snapshot, then every such notice still
	 * in context, applied in order, as in {@link takeSessionAgentNotice}. An
	 * agent whose description changed is listed again with the new one.
	 */
	takeTaskAgentNotice(): CustomMessage<TaskAgentNoticeDetails> | undefined {
		if (!isAppendOnlyModel(this.#host.model())) return undefined;
		// Only the task description lists them.
		if (!this.getEnabledToolNames().includes("task")) return undefined;
		const committed = this.#promptSurface.discoveredAgents;
		const live = publishedAgentDiscovery(this.#host.sessionManager.getCwd(), this.#host.effectiveExtensionRoots());
		// Without a committed scan the description lists the latest one itself.
		if (!committed || !live) return undefined;
		// Each agent the model knows, with the description it was given: undefined when a notice did not say.
		const known = new Map<string, string | undefined>(committed.map(agent => [agent.name, agent.description]));
		for (const message of this.#host.agent.state.messages) {
			if (message.role !== "custom" || message.customType !== TASK_AGENT_NOTICE_MESSAGE_TYPE) continue;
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
		const liveNames = new Set(live.map(agent => agent.name));
		const added = live.filter(agent => !known.has(agent.name));
		// The model picks agents by their descriptions, so an edited one is listed again.
		const updated = live.filter(agent => {
			const description = known.get(agent.name);
			return description !== undefined && description !== agent.description;
		});
		const removed = [...known.keys()].filter(name => !liveNames.has(name));
		if (added.length === 0 && updated.length === 0 && removed.length === 0) return undefined;
		const announced = [...added, ...updated];
		return {
			role: "custom",
			customType: TASK_AGENT_NOTICE_MESSAGE_TYPE,
			content: prompt.render(taskAgentNoticePrompt, {
				added: added.map(agent => ({ name: agent.name, description: agent.description })),
				updated: updated.map(agent => ({ name: agent.name, description: agent.description })),
				removed,
			}),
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
	 * still in context. The list is restated whole because roles, allowlist and
	 * the own-model clause change together. Approval itself follows the live
	 * settings at once.
	 *
	 * Only an append-only model ({@link isAppendOnlyModel}) is told, as in
	 * {@link takeTaskAgentNotice}: it keeps the descriptions it was sent until a
	 * compaction, so an operator's role or allowlist edit mid-session would not
	 * reach it otherwise.
	 */
	takePerCallModelNotice(): CustomMessage<PerCallModelAdvertisement> | undefined {
		if (!isAppendOnlyModel(this.#host.model())) return undefined;
		const settings = this.#host.settings;
		const enabled = this.getEnabledToolNames();
		const listed =
			(enabled.includes("task") && perCallModelEnabled(settings, "task")) ||
			(enabled.includes("eval") && perCallModelEnabled(settings, "eval"));
		if (!listed) return undefined;
		let known = this.#promptSurface.perCallModelAdvertisement;
		for (const message of this.#host.agent.state.messages) {
			if (message.role !== "custom" || message.customType !== PER_CALL_MODEL_NOTICE_MESSAGE_TYPE) continue;
			if (isPerCallModelAdvertisement(message.details)) known = message.details;
		}
		const live = getPerCallModelAdvertisement(settings, this.#host.model(), this.#host.modelRegistry);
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
	 * Prepares the notice the next turn start takes ({@link takePromptChangeNotice}) for input that gets no
	 * preparation of its own: the messages of agents and extensions that join a run which has one.
	 */
	preparePromptChangeNotice(): Promise<void> {
		return this.#preparePromptChangeNotice();
	}

	/** Whether the current head may hold a prompt change its model was not told: preparing a notice may find one. */
	get promptChangeNoticeMayBeDue(): boolean {
		return this.#untoldPromptChangeHead() !== undefined;
	}

	/** {@link #renderPromptChangeNotice} under the tool registry's mutation lock, where a notice may be due. */
	async #preparePromptChangeNotice(): Promise<void> {
		if (!this.#untoldPromptChangeHead()) {
			this.#promptChangeNotice = undefined;
			this.#liveBasePrompt = undefined;
			return;
		}
		try {
			await this.runToolRegistryMutation(() => this.#renderPromptChangeNotice());
		} catch (error) {
			logger.debug("Prompt render for the change notice failed", { error: String(error) });
		}
	}

	/**
	 * The current head where it may hold a prompt change its model was not told: held drift, or a notice told over
	 * the head that may no longer hold.
	 */
	#untoldPromptChangeHead(): CommittedHead | undefined {
		const head = this.#headModelKey === undefined ? undefined : this.#heads.get(this.#headModelKey);
		if (!head) return undefined;
		if (!this.#headDrift && !hasSystemPromptChangeNotice(head.promptHash, this.#noticeMessages())) {
			return undefined;
		}
		return head;
	}

	/**
	 * Renders the live instructions with the tools and surface the current head's prompt was rendered with, where
	 * the head may hold a prompt change its model was not told, and prepares the notice of it. The caller holds the
	 * tool registry's mutation lock. An earlier preparation's notice stays takeable until this one has its own: a
	 * turn start or a step that comes while this renders takes that one. The rendered prompt is kept for a turn's
	 * section notice ({@link #liveBasePrompt}).
	 */
	async #renderPromptChangeNotice(): Promise<void> {
		this.#liveBasePrompt = undefined;
		const head = this.#untoldPromptChangeHead();
		if (!head) {
			this.#promptChangeNotice = undefined;
			return;
		}
		try {
			// Skills as they were when the render began: one a change adds meanwhile is told again, never lost.
			const skillsByName = new Map(this.#skills.map(skill => [skill.name, skill]));
			const rendered = await this.#renderHead([...head.promptToolNames], head.surface, head.signature ?? "");
			if (!rendered) return;
			const mask = this.#host.sessionManager.storeMask();
			// The skills the rendered text lists; without the render's sources the notice records none.
			const skills = rendered.built.sources?.sources.flatMap(source => {
				const skill = source.kind === "skills" ? skillsByName.get(source.label) : undefined;
				return skill ? [skill] : [];
			});
			const notice = systemPromptChangeNotice(
				head,
				rendered.built.systemPrompt,
				this.#promptChangeContext(),
				mask,
				skills,
			);
			this.#promptChangeNotice = { modelKey: head.modelKey, headHash: head.promptHash, notice };
			this.#liveBasePrompt = {
				modelKey: head.modelKey,
				promptHash: head.promptHash,
				foldedAtSeq: head.foldedAtSeq,
				prompt: rendered.built.systemPrompt,
			};
		} catch (error) {
			logger.debug("Prompt render for the change notice failed", { error: String(error) });
		}
	}

	/**
	 * What a new notice is told over: the context, and the newest taken notice while its message is not in it yet
	 * (a turn that starts takes its input into the context only as its first request goes out) and its input can
	 * still reach it.
	 */
	#promptChangeContext(): readonly AgentMessage[] {
		const messages = this.#noticeMessages();
		const taken = this.#takenPromptChangeNotice;
		if (!taken) return messages;
		if (messages.includes(taken.notice) || taken.onItsWay?.() === false) {
			this.#takenPromptChangeNotice = undefined;
			return messages;
		}
		return [...messages, taken.notice];
	}

	/** The context's messages that may hold a notice told over the current head, not over a prompt it replaced. */
	#noticeMessages(): readonly AgentMessage[] {
		const { messages } = this.#host.agent.state;
		const replacedAt = this.promptReplacedAt;
		return replacedAt === undefined ? messages : messages.filter(({ timestamp }) => timestamp > replacedAt);
	}

	/**
	 * The hidden notice holding the whole prompt the live instructions render, when the head holds a change of it
	 * that its model was not told (see `prompt-change-notice.ts`). None where the next model call folds the change.
	 * `onItsWay` says whether the input that holds the notice can still reach the context, where the caller cannot
	 * give the notice back when it does not: a queued batch's, which the core drops when its run stops first.
	 */
	takePromptChangeNotice(onItsWay?: () => boolean): CustomMessage<SystemPromptChangeDetails> | undefined {
		const prepared = this.#promptChangeNotice;
		this.#promptChangeNotice = undefined;
		const head = this.#headModelKey === undefined ? undefined : this.#heads.get(this.#headModelKey);
		if (!prepared || prepared.modelKey !== head?.modelKey || prepared.headHash !== head.promptHash) return undefined;
		// Held drift the next model call folds is told by that fold.
		if (this.#headDrift && this.#headFoldAllowed(false)) return undefined;
		const { notice } = prepared;
		if (notice) {
			// The clock can have gone back since the fold; the requests leave out a notice from before it.
			if (head.replacedAt !== undefined) notice.timestamp = Math.max(notice.timestamp, head.replacedAt + 1);
			this.#takenPromptChangeNotice = { notice, onItsWay };
		}
		return notice;
	}

	/**
	 * Gives back the notice {@link takePromptChangeNotice} returned, where it is one of `unsent`, the input of a turn
	 * that did not start: the next turn start or step takes it. Nothing changes where its message reached the context,
	 * where a later preparation holds a notice of its own, which holds the whole newer prompt, or where the transcript
	 * changed since the take ({@link restartHeads} and {@link forgetTakenPromptChangeNotice} forget the taken notice).
	 */
	returnPromptChangeNotice(unsent: readonly AgentMessage[]): void {
		const notice = this.#takenPromptChangeNotice?.notice;
		if (!notice || !unsent.includes(notice)) return;
		this.#takenPromptChangeNotice = undefined;
		if (this.#host.agent.state.messages.includes(notice)) return;
		const head = this.#headModelKey === undefined ? undefined : this.#heads.get(this.#headModelKey);
		if (!head || head.promptHash !== notice.details?.headHash) return;
		const prepared = this.#promptChangeNotice;
		if (prepared?.notice && prepared.modelKey === head.modelKey && prepared.headHash === head.promptHash) return;
		this.#promptChangeNotice = { modelKey: head.modelKey, headHash: head.promptHash, notice };
		this.#stepNoticesDue = true;
	}

	/**
	 * The transcript was compacted: forgets the taken notice, so a preparation from now on counts as told only the
	 * notices the new context holds. A compaction drops a notice that reached the old context; one whose input still
	 * comes is in the new context when it lands, and at worst is told once more.
	 */
	forgetTakenPromptChangeNotice(): void {
		this.#takenPromptChangeNotice = undefined;
	}

	/**
	 * Builds the hidden notice of skills the live registry has gained, changed or lost since the system
	 * prompt and the notices still in context listed them. A changed description is announced again
	 * because the model routes on it. Gated like the prompt's skill list: `skillful` on and an enabled
	 * tool, top-level or mounted as a command, that reads `skill://`.
	 */
	takeSkillNotice(): CustomMessage<SkillNoticeDetails> | undefined {
		// An append-only model is told a changed skill list with its whole prompt ({@link takePromptChangeNotice}).
		if (isAppendOnlyModel(this.#host.model())) return undefined;
		if (cfgSkillful.get(this.#host.settings) !== true) return undefined;
		if (!this.getEnabledToolNames().some(name => toolReadsSkillUris(this.getToolByName(name)))) return undefined;
		const promptHidden = this.#promptSurface.hiddenSkillNames;
		const known = new Map(
			this.#promptSkills
				.filter(skill => isSkillListed(skill, promptHidden))
				.map(skill => [skill.name, skill.description]),
		);
		const headHash = this.#headModelKey === undefined ? undefined : this.#heads.get(this.#headModelKey)?.promptHash;
		// The context and a prompt change notice taken for this turn: a notice told over the current head holds the
		// whole prompt, whose skill list the model works from instead of the head's.
		for (const message of this.#promptChangeContext()) {
			if (message.role !== "custom") continue;
			const details = message.details;
			if (message.customType === SYSTEM_PROMPT_CHANGE_MESSAGE_TYPE) {
				if (!isRecord(details) || details.headHash !== headHash || !Array.isArray(details.skills)) continue;
				known.clear();
				for (const entry of details.skills) {
					if (isRecord(entry) && typeof entry.name === "string" && typeof entry.description === "string") {
						known.set(entry.name, entry.description);
					}
				}
				continue;
			}
			if (message.customType !== SKILL_NOTICE_MESSAGE_TYPE) continue;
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

	/** The roster difference told so far; read around a prompt's notice takes, for {@link returnPromptNotices}. */
	get toldRoster(): ToolRosterNoticeDetails {
		return this.#rosterAdvertised;
	}

	/**
	 * Counts the mount and roster notices of a prompt that never ran as untold, so the next request carries them. Called
	 * for the newest prompt first. What a later notice has told since stays told, and a mount or unmount that was undone
	 * since needs no notice.
	 */
	returnPromptNotices(
		mount: CustomMessage<ToolCommandMountNoticeDetails> | undefined,
		roster: { before: ToolRosterNoticeDetails; after: ToolRosterNoticeDetails },
	): void {
		if (this.#rosterAdvertised === roster.after) this.#rosterAdvertised = roster.before;
		if (!mount?.details) return;
		const { added, removed } = mount.details;
		for (const name of added) this.#announcedMounts.delete(name);
		for (const name of removed) this.#announcedMounts.add(name);
		const pending = this.#pendingToolCommandMountDelta;
		this.#pendingToolCommandMountDelta = coalesceNameDelta(
			pending,
			added.filter(name => this.#presentedMounts.has(name) || pending?.removed.has(name)),
			removed.filter(name => !this.#presentedMounts.has(name) || pending?.added.has(name)),
		);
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

	/**
	 * Rediscovers reloadable skills and proposes the new list for the head: the registry follows at
	 * once, the system prompt's skill list at the next allowed fold, and {@link takeSkillNotice}
	 * tells the model meanwhile.
	 *
	 * With `rediscover`, `resources_discover` (reason `"reload"`) always fires when a runner exists,
	 * even for a fixed skill snapshot, so non-skill side effects still run on reload. A plain rescan
	 * (`manage_skill`, `/skills install`/`update`) reuses the directories the last discovery round
	 * returned instead of re-running every extension's reload handler.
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
			// A `resources_discover` handler can send a message that starts a turn (e.g. to announce a
			// directory it just found). The runner holds those sends until the rediscovered skills are
			// applied, then starts them; the reload does not wait for that turn.
			await runner.sends.withHeld(async () => {
				const discovered = await runner.emitResourcesDiscover(this.#host.sessionManager.getCwd(), "reload");
				const directories = discovered.skillPaths.map(entry => entry.path);
				this.#extensionSkillDirectories = directories;
				await this.#rediscoverSkills();
				// An empty round reconciles too: skills whose directory is no longer returned drop back out.
				if (!this.#skillsReloadable && this.#mergeDiscoveredSkillPaths) {
					await this.#mergeDiscoveredSkillDirectories(directories);
				}
				await this.proposeHeadRefresh();
				this.#host.notifyCommandMetadataChanged();
			});
		});
	}

	/**
	 * One-time post-`session_start` `resources_discover` emission (reason `"startup"`), called by
	 * every mode's extension-lifecycle init (`initializeExtensions`, ACP, interactive, subagents)
	 * right after `session_start` fires. The event always fires when a runner exists, so non-skill
	 * side effects always run. What happens to discovered `skillPaths` then depends on why the
	 * snapshot is fixed:
	 * - Reloadable (no fixed snapshot): full rescan.
	 * - Fixed because a subagent inherited its parent's snapshot for perf
	 *   (`mergeDiscoveredSkillPaths`): merge the newly discovered directories into the inherited
	 *   snapshot — the subagent's own extensions (possibly seeing a different `cwd`, e.g. a worktree)
	 *   must still be able to contribute skills.
	 * - Fixed because an SDK caller explicitly supplied `options.skills` to opt out of discovery:
	 *   stays untouched, matching that caller's request.
	 * Otherwise this stays a cheap no-op (no rescan, no prompt rebuild) unless a handler actually
	 * contributed a directory.
	 *
	 * `extensions` limits the round to startup-deferred sources that just bound, so earlier handlers
	 * are not replayed and their directories stay.
	 */
	async discoverStartupSkillPaths(extensions?: readonly Extension[]): Promise<void> {
		const runner = this.#host.extensionRunner();
		if (!runner) return;
		// Deferred sources loaded before startup join its full pass instead.
		if (extensions && (extensions.length === 0 || this.#extensionSkillDirectories === undefined)) return;
		const discovered = await runner.emitResourcesDiscover(this.#host.sessionManager.getCwd(), "startup", extensions);
		const discoveredDirectories = discovered.skillPaths.map(entry => entry.path);
		const directories = extensions
			? [...(this.#extensionSkillDirectories ?? []), ...discoveredDirectories]
			: discoveredDirectories;
		this.#extensionSkillDirectories = directories;
		if (directories.length === 0) return;
		await this.runToolRegistryMutation(async () => {
			if (this.#skillsReloadable) {
				await this.#rediscoverSkills();
			} else if (!this.#mergeDiscoveredSkillPaths || !(await this.#mergeDiscoveredSkillDirectories(directories))) {
				return;
			}
			// A head kept from an earlier process was rendered after that process's startup round: the
			// skills this round adds count as listed there, not as news for {@link takeSkillNotice}.
			this.#promptSkills = this.#skills;
			const head = this.#headModelKey === undefined ? undefined : this.#heads.get(this.#headModelKey);
			if (head) this.#heads.set(head.modelKey, { ...head, promptSkills: this.#promptSkills });
			await this.proposeHeadRefresh();
			this.#host.notifyCommandMetadataChanged();
		});
	}

	/**
	 * Merges extension directories into a fixed inherited snapshot. User-configured
	 * entries keep precedence; the child's contributions can replace provider and
	 * parent-extension entries. Honors the same disablement gates as a full rescan
	 * (`loadSkills`): the master `skills.enabled` flag and `disabledExtensions`
	 * entries of the form `skill:<name>`, so a skill the user disabled cannot
	 * re-enter through this merge. Returns whether the list changed.
	 */
	async #mergeDiscoveredSkillDirectories(extensionDirectories: readonly string[]): Promise<boolean> {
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
		// inherited copy below, so reloaded metadata is not left stale.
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
					// replaced as well.
					if (base[existingIndex].source.startsWith("custom:")) continue;
					rebuilt[existingIndex] = skill;
					claimed.add(skill.name);
					continue;
				}
				claimed.add(skill.name);
				added.push(skill);
			}
		}
		// `loadSkills`'s deterministic ordering: an appended directory can sort
		// before an inherited entry.
		const next = [...rebuilt, ...added].sort((a, b) => compareSkillOrder(a.name, a.filePath, b.name, b.filePath));
		// `Skill` carries no body content (loaded on demand via filePath), so
		// these fields are the whole prompt surface to compare; `hide` alone can
		// change through a frontmatter-only edit.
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

	/** Rediscovers reloadable skills without proposing a head change; the caller decides when to fold. */
	rediscoverSkills(): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			await this.#rediscoverSkills();
			this.#host.notifyCommandMetadataChanged();
		});
	}

	async #rediscoverSkills(): Promise<void> {
		resetCapabilities();
		if (!this.#skillsReloadable) return;
		const { discovered, skillsSettings } = await this.#discoverSkills();
		this.#skills = discovered.skills;
		this.#skillWarnings = discovered.warnings;
		this.#skillsSettings = skillsSettings;
		if (this.#publishesSkills && this.#host.agentKind() === "main") {
			setActiveSkills(this.#skills);
		}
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
	reconcileThinkTool(): Promise<boolean> {
		// The `externalThinking` change this reconcile applies, if any: a refusal of the removed `think` names it.
		const externalThinking = settingValues(this.#host.settings, cfgExternalThinking.sources);
		const changes = settingChanges(this.#appliedExternalThinking, externalThinking);
		this.#appliedExternalThinking = externalThinking;
		return this.#setGatedToolActive(
			"think",
			cfgExternalThinking.get(this.#host.settings) && supportsExternalThinking(this.#host.model()),
			this.#createThinkTool,
			changes,
		);
	}

	/**
	 * Keeps the native `video_read` tool active exactly while the active model can call it, so a
	 * model without native video reads is never told about a tool its requests do not carry.
	 *
	 * @returns false when enabling was requested but this session cannot build the tool.
	 */
	reconcileVideoReadTool(): Promise<boolean> {
		return this.#setGatedToolActive("video_read", supportsVideoRead(this.#host.model()), this.#createVideoReadTool);
	}

	/**
	 * Activates or deactivates built-in `name`, constructing it with `create` the first time it is enabled.
	 * `removalChanges` are the setting changes a deactivation applies, which a refusal of the removed tool names.
	 */
	#setGatedToolActive(
		name: string,
		enabled: boolean,
		create: (() => Promise<AgentTool | null>) | undefined,
		removalChanges?: readonly string[],
	): Promise<boolean> {
		return this.runToolRegistryMutation(async () => {
			const active = this.getEnabledToolNames();
			if (!enabled) {
				if (active.includes(name)) {
					await this.#applyActiveToolsByName(active.filter(tool => tool !== name));
					if (removalChanges && !this.getEnabledToolNames().includes(name)) {
						this.#settingRemovals.set(name, removalChanges);
					}
				}
				return true;
			}
			if (!this.#toolRegistry.has(name)) {
				const tool = await create?.();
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
	 * Unrelated selections and MCP/extension tools are preserved.
	 */
	reconcileBuiltinTools({ refreshPrompt = true }: { refreshPrompt?: boolean } = {}): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			const reconcile = this.#reconcileSettingsGatedTools;
			if (!reconcile || this.#host.isDisposed()) return;
			// Sampled before the delta: it still carries names mounted under the
			// tool command state the reconcile may release.
			const enabled = new Set(this.getEnabledToolNames());
			// The tool-gating changes this reconcile applies: a refusal of a tool it takes out names them.
			const gateValues = settingValues(this.#host.settings, cfgSessionToolGates.sources);
			const delta = await reconcile(name => this.#builtInToolNames.has(name));
			const changes = settingChanges(this.#appliedToolGateValues, gateValues);
			this.#appliedToolGateValues = gateValues;
			for (const name of delta.removed) {
				enabled.delete(name);
				this.#builtInToolNames.delete(name);
			}
			for (const { name, builtIn, activate } of delta.added) {
				this.setToolBuiltIn(name, builtIn);
				if (activate) enabled.add(name);
			}
			const toolCommandChanged = delta.toolCommands !== this.#toolCommands;
			if (toolCommandChanged) {
				this.#toolCommands = delta.toolCommands;
				if (delta.toolCommands) delta.toolCommands.decorateExecution = tool => this.#wrapToolForAcpPermission(tool);
			}
			const hasDelta = toolCommandChanged || delta.added.length > 0 || delta.removed.length > 0;
			if (!refreshPrompt && !hasDelta) return;
			await this.#applyActiveToolsByName([...enabled]);
			const live = new Set(this.getEnabledToolNames());
			for (const name of delta.removed) {
				if (!live.has(name)) this.#settingRemovals.set(name, changes);
			}
		});
	}

	/**
	 * Proposes a head re-render after prompt inputs changed (settings, skills, memory, workspace
	 * roots, MCP instructions): it folds now when allowed (see {@link #headFoldAllowed}), else the
	 * change is held for the next allowed fold. `commitIf` lets an asynchronous producer discard
	 * a stale render after its inputs were superseded.
	 */
	proposeHeadRefresh(commitIf?: () => boolean): Promise<void> {
		return this.runToolRegistryMutation(async () => {
			if (!this.#headFoldAllowed(false)) {
				this.#commitHead(undefined, "tool-change", true);
				// Held only when it would change what the head sends: a theme or keybinding change
				// renders the same bytes, and reverting a setting clears what it held.
				this.#headDrift = await this.#liveHeadDiffers();
				// A held input change can reshape declared tools (e.g. a setting rewrites a schema), and a
				// run in progress tells a held prompt change at its next step (see `takeStepNotices`).
				if (this.#headDrift) {
					this.#stepNoticesDue = true;
					await this.#renderPromptChangeNotice();
					// A step that came while the notice rendered took the earlier one, or none: this one goes at the next.
					if (this.#promptChangeNotice?.notice) this.#stepNoticesDue = true;
				}
				return;
			}
			// Without a prompt renderer the head is the fixed prompt plus the live tools.
			if (!this.#rebuildSystemPrompt) {
				if (!this.#host.isDisposed() && (!commitIf || commitIf())) this.#commitHead(undefined, "refresh");
				return;
			}
			const prepared = await this.#prepareBaseSystemPrompt();
			if (commitIf && !commitIf()) return;
			prepared?.commit?.();
		});
	}

	/** Whether tool changes on `model` ride after the cached prefix: its provider carries them and has not refused to. */
	#carries(model: Model): boolean {
		if (!carriesToolChanges(model) || this.#carryRefused.has(`${model.provider}\0${model.id}`)) return false;
		const wire = this.#heads.get(wireModelKey(model))?.wire;
		// An owned in-band dialect renders the tools into the system prompt: a tool change rewrites it. Pruned
		// descriptions ride the system prompt's catalogue too: a carried tool would arrive undescribed.
		return wire?.dialect === undefined && wire?.pruned !== true;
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
		const prepared = await this.#prepareBaseSystemPrompt();
		let wire: WireTools | undefined;
		try {
			wire = this.#host.agent.liveWireTools();
		} catch {
			// An unserializable schema cannot be compared; a fold reports it.
			return true;
		}
		const live = headHashes(prepared?.systemPrompt ?? this.#baseSystemPrompt, wire);
		if (live.promptHash !== head.promptHash) return true;
		if (model && wire && head.wire && this.#carries(model)) return !sameActiveTools(head.wire, wire);
		return live.toolsHash !== head.toolsHash;
	}

	/** Renders the base prompt for the live tools; committing it folds the head. */
	async #prepareBaseSystemPrompt(isCurrent?: () => boolean): Promise<SystemPromptPreparation | undefined> {
		if (this.#host.isDisposed() || !this.#rebuildSystemPrompt || isCurrent?.() === false) return;
		const activeToolNames = this.getActiveToolNames();
		this.#setActiveToolNames?.(activeToolNames);
		const previousBaseSystemPrompt = this.#baseSystemPrompt;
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
		const rendered = await this.#renderHead(activeToolNames, candidate, signature);
		if (!rendered) return;
		return {
			systemPrompt: rendered.built.systemPrompt,
			commit: () => {
				// Publish only to a live, current session whose base this preparation still owns: a
				// handler may have folded while this preparation awaited its commit.
				if (this.#host.isDisposed() || isCurrent?.() === false) return false;
				if (this.#baseSystemPrompt !== previousBaseSystemPrompt) return true;
				this.#commitHead(rendered, "refresh");
				return true;
			},
		};
	}

	/** The current model's committed head. */
	#currentHead(): CommittedHead | undefined {
		return this.#headModelKey === undefined ? undefined : this.#heads.get(this.#headModelKey);
	}

	/**
	 * Renders the head again when a fold since `previous` made it and no request has sent it: that fold
	 * rendered memory that a cancelled turn has since given back, which the next request must not carry.
	 * Decided in the serialized head work, after a fold still rendering when this is called has published.
	 */
	#refoldUnsentHeadSince(previous: CommittedHead | undefined): void {
		this.runToolRegistryMutation(async () => {
			const head = this.#currentHead();
			if (!head || head === previous || this.#headSent(head)) return;
			await this.proposeHeadRefresh();
		}).catch(error => {
			logger.debug("Head refresh after a given-back memory recall failed", { error: String(error) });
		});
	}

	/**
	 * Stages memory prompt injection; the owning turn commits it together with extension policy. A turn that no
	 * prompt starts passes no `promptText`: nothing is recalled for it.
	 */
	async buildSystemPromptForAgentStart(
		promptText: string | undefined,
		isCurrent: () => boolean,
		signal?: AbortSignal,
	): Promise<SystemPromptPreparation> {
		await this.#preparePromptChangeNotice();
		if (promptText === undefined) return { systemPrompt: this.#baseSystemPrompt };
		const backend = await resolveMemoryBackend(this.#host.settings);
		if (!isCurrent() || !backend.beforeAgentStartPrompt) return { systemPrompt: this.#baseSystemPrompt };

		try {
			const memory = await backend.beforeAgentStartPrompt(this.#host.memoryBackendSession(), promptText, signal);
			if (!isCurrent() || !memory) return { systemPrompt: this.#baseSystemPrompt };
			const injected = memory.context;
			const carried = injected !== undefined && this.#historyRecalls().includes(injected);
			// Promotion appends to the head, so it only lands where a fold is free (a transcript's
			// first turn) and the conversation does not carry the recall already. Elsewhere a recall
			// the conversation has not seen goes after the turn's newest content as a hidden message,
			// so the cached prompt keeps its bytes.
			if (!injected || carried || !this.#headFoldAllowed(false)) {
				const hidden =
					injected && !carried && !this.#baseSystemPrompt.some(block => block.includes(injected))
						? memoryRecallMessage(injected)
						: undefined;
				let staged: StagedRecall | undefined;
				let headAtCommit: CommittedHead | undefined;
				return {
					systemPrompt: this.#baseSystemPrompt,
					memoryNotice: memory.notice,
					memoryRecall: hidden,
					commit: () => {
						if (!isCurrent() || !memory.commit()) return false;
						if (injected && hidden) {
							staged = { recall: injected, isCurrent };
							this.#stagedRecall = staged;
						}
						headAtCommit = this.#currentHead();
						return true;
					},
					// A turn that never reached the agent leaves nothing for a fold to hold back.
					rollback: () => {
						if (staged && this.#stagedRecall === staged) this.#stagedRecall = undefined;
						memory.rollback?.();
						this.#refoldUnsentHeadSince(headAtCommit);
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

			const preparedBase = refreshed?.systemPrompt ?? this.#baseSystemPrompt;
			const stablePrompt = [...preparedBase, injected];
			// A promoted recall is not given back: the head keeps it for the next turn's request.
			return {
				systemPrompt: stablePrompt,
				memoryNotice: memory.notice,
				commit: () => {
					if (!isCurrent() || !memory.commit()) return false;
					refreshed?.commit?.();
					// A handler may have refreshed tools or policy. Promote the recall onto
					// that winning base, never replace it with the preparation's snapshot.
					const currentBase = this.#baseSystemPrompt;
					this.#host.captureMemoryPromotionSnapshot(currentBase);
					this.#baseSystemPrompt = currentBase === preparedBase ? stablePrompt : [...currentBase, injected];
					this.#commitHead(undefined, "memory");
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

	/** The recalls the conversation's context carries as hidden recall messages (a turn or an earlier process sent them). */
	#historyRecalls(): string[] {
		const recalls: string[] = [];
		for (const message of this.#host.agent.state.messages) {
			if (message.role !== "custom" || message.customType !== MEMORY_RECALL_MESSAGE_TYPE) continue;
			if (typeof message.content === "string" && message.content) recalls.push(message.content);
		}
		return recalls;
	}

	/**
	 * The recalls a rendered prompt leaves out of the memory instructions: those the context carries as hidden
	 * messages, and the one a current turn has committed to deliver but not yet added to the context.
	 */
	#carriedRecalls(): string[] {
		const recalls = this.#historyRecalls();
		const staged = this.#stagedRecall;
		if (staged && (recalls.includes(staged.recall) || !staged.isCurrent())) this.#stagedRecall = undefined;
		else if (staged) recalls.push(staged.recall);
		return recalls;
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
